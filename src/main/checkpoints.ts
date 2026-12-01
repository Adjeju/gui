import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, realpath, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { MAX_CHECKPOINT_FILE_BYTES } from '../shared/bounded'
import { IS_WINDOWS } from '../shared/platform'
import { developerTools } from './developer-tools'
import { findGit } from './executables'
import { endInput, execFile } from './process'
import { mayHoldSecrets } from './secret-files'

export interface FileChange {
  path: string // POSIX path relative to project root
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
}

interface Repo {
  root: string // realpath of the project root (git work tree)
  gitDir: string // shadow git dir
}

interface LineCounts {
  additions: number
  deletions: number
}

const EXCLUDES = [
  'node_modules/',
  '.git/',
  '.next/',
  '.turbo/',
  '.vercel/',
  '.svelte-kit/',
  '.nuxt/',
  '.output/',
  'dist/',
  'build/',
  'out/',
  'coverage/',
  '.cache/',
  '.parcel-cache/',
  '*.log',
  '.DS_Store',
  // Never copy secrets into the shadow repo, even if the project doesn't ignore them. A
  // project's own .gitignore outranks this file (`!.env` would bring it back), so snapshots
  // also leave out whatever `mayHoldSecrets` matches; these only save looking.
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '*.p12',
  '.ssh/',
  '.aws/',
  '.npmrc',
]

// Inherited vars that would point git at a repo other than the shadow one.
const STRIPPED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

const MAX_BUFFER = 64 * 1024 * 1024
const PATH_CHUNK = 200
const SHA_RE = /^[0-9a-f]{4,64}$/i
/**
 * Bigger new or changed files aren't kept: a video or database rewritten every turn would
 * add its whole size to the store each time. Undo leaves them as they are.
 */
const MAX_FILE_BYTES = MAX_CHECKPOINT_FILE_BYTES
/** How git lists a folder with a repository of its own: a link to its commit, not its files. */
const LINK = '160000 '
/** Each checkpoint is a commit of its own under this prefix, so one nothing needs can go. */
const KEEP_REF = 'refs/gui/checkpoints/'
/** How often a project's store is pruned, at most. */
const PRUNE_EVERY_MS = 7 * 24 * 60 * 60 * 1000
/** A checkpoint this new is kept even unreferenced: its chat may not have been saved yet. */
const PRUNE_GRACE_S = 24 * 60 * 60

/** Name of a project's shadow repo inside the checkpoint store, from its real path. */
export function shadowRepoName(realRoot: string) {
  return `${createHash('sha1').update(realRoot).digest('hex').slice(0, 16)}.git`
}

/**
 * Git calls queued per project, shared by every Checkpoints on it: two tabs on one folder
 * (a monorepo's apps, say) use the same shadow repo, and git can't run two commits at once.
 * Keyed by real path, so a folder opened through a symlink shares its queue too.
 */
const queues = new Map<string, Promise<unknown>>()
/** Per project, the turn that holds it and those waiting; see `turnSlot`. */
const turnSlots = new Map<string, Promise<void>>()

interface GitOptions {
  /** Run against the project's files (the default), or the shadow repo alone */
  workTree?: boolean
  /** Paths are taken as written (the default); off for Gui's own pathspec magic */
  literal?: boolean
  /** Written to git's stdin */
  input?: string
  /** Another repository to read from instead of the shadow one: a nested one's `.git` */
  gitDir?: string
}

export interface CheckpointOptions {
  /**
   * Every checkpoint the project's saved chats still refer to, for pruning the rest; null
   * when that can't be known (an unreadable chat), which skips pruning.
   */
  referenced?: () => Promise<Set<string> | null>
  /**
   * Folders (relative to the project) a restore never removes, even left empty: a canvas's
   * `frames/`, which undoing its first turn would otherwise take away with the turn's pages.
   */
  keepDirs?: string[]
}

export class Checkpoints {
  private readonly projectRoot: string
  private readonly key: string
  private readonly storeDir: string
  /** Git's environment; a project may open before the shell's is read (shell-env.ts). */
  private readonly env: Promise<NodeJS.ProcessEnv>
  private readonly options: CheckpointOptions
  private repo: Repo | null = null
  private gitBin: string | null = null

  constructor(
    projectRoot: string,
    storeDir: string,
    env: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv> = process.env,
    options: CheckpointOptions = {},
  ) {
    this.projectRoot = resolve(projectRoot)
    this.key = realpathOr(this.projectRoot)
    this.storeDir = resolve(storeDir)
    this.env = Promise.resolve(env).then(gitEnv)
    this.options = options
  }

  init(): Promise<void> {
    return this.enqueue(async () => {
      await this.setup()
    })
  }

  snapshot(message: string): Promise<string> {
    return this.enqueue(async () => {
      const repo = await this.ready()
      const { secrets, large, noCommit, linkedDirs } = await this.leftOut(repo)
      const links = await this.links(repo)
      const excluded = [...secrets, ...large, ...noCommit, ...linkedDirs, ...links].map(
        (path) => `:(exclude,literal)${path}`,
      )
      await this.git(repo, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        literal: false,
        input: ['.', ...excluded].join('\0'),
      })
      await this.updateLinks(repo, links, linkedDirs)
      // Kept by an older Gui, before the project stopped ignoring them, or behind a Windows
      // directory junction: drop them from the shadow index without touching the working tree.
      for (const batch of chunk([...secrets, ...linkedDirs])) {
        await this.git(repo, [
          'rm',
          '-f',
          '--cached',
          '-r',
          '--quiet',
          '--ignore-unmatch',
          '--',
          ...batch,
        ])
      }
      const tree = (await this.git(repo, ['write-tree'])).trim()
      const sha = (await this.git(repo, ['commit-tree', tree, '-m', message])).trim()
      assertSha(sha)
      await this.git(repo, ['update-ref', `${KEEP_REF}${sha}`, sha], { workTree: false })
      return sha
    })
  }

  /**
   * Waits for any other tab's turn on this folder to end, so each turn's checkpoints hold only
   * its own changes: two agents writing at once would each be credited (and undone) with the
   * other's. `ready` settles when this turn may go on; call `release` when it's over, whether
   * it went on or not.
   */
  turnSlot(): { ready: Promise<void>; release: () => void } {
    const previous = turnSlots.get(this.key) ?? Promise.resolve()
    let release = () => {}
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => mine)
    turnSlots.set(this.key, tail)
    void tail.then(() => {
      if (turnSlots.get(this.key) === tail) turnSlots.delete(this.key)
    })
    return { ready: previous, release }
  }

  diff(from: string, to: string): Promise<FileChange[]> {
    return this.enqueue(async () => {
      assertSha(from)
      assertSha(to)
      const repo = await this.ready()
      const base = ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '-z']
      const [nameStatus, numstat] = await Promise.all([
        this.git(repo, [...base, '--name-status', from, to, '--']),
        this.git(repo, [...base, '--numstat', from, to, '--']),
      ])
      const counts = parseNumstat(numstat)
      return parseNameStatus(nameStatus).map(({ path, status }) => ({
        path,
        status,
        ...(counts.get(path) ?? { additions: 0, deletions: 0 }),
      }))
    })
  }

  /** Of `paths`, the ones whose contents differ between checkpoints `from` and `to`. */
  changedAmong(from: string, to: string, paths: string[]): Promise<string[]> {
    return this.enqueue(async () => {
      assertSha(from)
      assertSha(to)
      const repo = await this.ready()
      const files = [...new Set(paths.map((path) => toRepoPath(repo.root, path)))]
      const changed: string[] = []
      for (const batch of chunk(files)) {
        const args = ['diff', '--no-renames', '--name-only', '-z', from, to, '--', ...batch]
        changed.push(...splitNul(await this.git(repo, args)))
      }
      return changed
    })
  }

  /**
   * Whether every sha is still a commit in the shadow repo; the user may have deleted
   * its folder. Callers check before acting on old checkpoints.
   */
  hasCommits(shas: string[]): Promise<boolean> {
    return this.enqueue(async () => {
      for (const sha of shas) assertSha(sha)
      try {
        const repo = await this.ready()
        for (const batch of chunk([...new Set(shas)])) {
          const revs = batch.map((sha) => `${sha}^{commit}`)
          await this.git(repo, ['rev-list', '--quiet', '--no-walk', ...revs, '--'], {
            workTree: false,
          })
        }
        return true
      } catch {
        return false
      }
    })
  }

  /** Each checkpoint's tree, so snapshots of identical files compare equal. */
  trees(shas: string[]): Promise<Map<string, string>> {
    return this.enqueue(async () => {
      for (const sha of shas) assertSha(sha)
      const repo = await this.ready()
      const trees = new Map<string, string>()
      for (const batch of chunk([...new Set(shas)])) {
        const revs = batch.map((sha) => `${sha}^{tree}`)
        const out = await this.git(repo, ['rev-parse', ...revs], { workTree: false })
        const lines = out.split('\n').filter(Boolean)
        batch.forEach((sha, index) => {
          const tree = lines[index]
          if (tree) trees.set(sha, tree)
        })
      }
      return trees
    })
  }

  /** A file's contents at checkpoint `sha`; null when it wasn't there. */
  read(sha: string, path: string): Promise<string | null> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const file = toRepoPath(repo.root, path)
      return this.git(repo, ['cat-file', 'blob', `${sha}:${file}`], { workTree: false }).catch(
        () => null,
      )
    })
  }

  /**
   * Puts `paths` back as checkpoint `sha` has them, all but those in a folder with a git
   * repository of its own (`nested`), which is left exactly as it is. Returns those folders,
   * for the caller to name.
   */
  restore(sha: string, paths: string[]): Promise<string[]> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const listed = [...new Set(paths.map((path) => toRepoPath(repo.root, path)))]
      if (listed.length === 0) return []
      const alone = await this.nested(repo, sha, listed)
      const files = listed.filter((file) => !alone.has(file))
      const keep = new Set((this.options.keepDirs ?? []).map((dir) => resolve(repo.root, dir)))

      const present = new Set<string>()
      for (const batch of chunk(files)) {
        const args = ['ls-tree', '-r', '--name-only', '-z', sha, '--', ...batch]
        const out = await this.git(repo, args)
        for (const name of splitNul(out)) present.add(name)
      }

      // Delete first so a path that flipped between file and directory can be checked out.
      // Remove shallowest paths first so a link that is itself being removed goes before its children.
      const removals = files
        .filter((file) => !present.has(file))
        .sort((a, b) => a.split('/').length - b.split('/').length)
      for (const file of removals) {
        await removeFile(repo.root, file, keep)
      }
      const restore = files.filter((file) => present.has(file))
      // Clear any symlink or Windows directory junction along each restored path before
      // `git checkout`, because Git for Windows follows NTFS junctions instead of unlinking them.
      for (const file of restore) {
        await clearLinksAlongPath(repo.root, file)
      }
      for (const batch of chunk(restore)) {
        await this.git(repo, ['checkout', sha, '--', ...batch])
      }
      return [...new Set(alone.values())].sort()
    })
  }

  /** Of `paths`, the ones `restore` to `sha` would leave alone. */
  leftAlone(sha: string, paths: string[]): Promise<string[]> {
    return this.enqueue(async () => {
      assertSha(sha)
      const repo = await this.ready()
      const files = [...new Set(paths.map((path) => toRepoPath(repo.root, path)))]
      return [...(await this.nested(repo, sha, files)).keys()]
    })
  }

  /**
   * The paths among `files` that are in a folder with a git repository of its own, each with
   * that folder (the outermost). Git records such a folder as a link to its commit, never as
   * its files, so Gui has nothing to put back there and no business removing it: checking a
   * link out can delete a file standing in its place, and checking a file out over a
   * repository deletes the repository. A folder counts when checkpoint `sha` records it as a
   * link, when the last snapshot did (the index, where it stays a link even after its `.git`
   * is deleted), or when it holds a `.git` now, however it was recorded.
   */
  private async nested(repo: Repo, sha: string, files: string[]): Promise<Map<string, string>> {
    // A path and each folder above it, outermost first: "a", "a/b", "a/b/c.ts".
    const upTo = (file: string) => {
      const chain = [file]
      while (posix.dirname(chain[0]) !== '.') chain.unshift(posix.dirname(chain[0]))
      return chain
    }
    const candidates = [...new Set(files.flatMap(upTo))]
    const repositories = new Set<string>()
    const index = (await this.git(repo, ['write-tree'])).trim()
    for (const batch of chunk(candidates)) {
      for (const tree of [sha, index]) {
        const out = await this.git(repo, ['ls-tree', '-z', tree, '--', ...batch])
        for (const entry of splitNul(out)) {
          if (entry.startsWith(LINK)) repositories.add(entry.slice(entry.indexOf('\t') + 1))
        }
      }
      const held = await Promise.all(
        batch.map((folder) =>
          lstat(join(repo.root, folder, '.git')).then(
            () => true,
            () => false,
          ),
        ),
      )
      batch.forEach((folder, i) => {
        if (held[i]) repositories.add(folder)
      })
    }
    const found = new Map<string, string>()
    for (const file of files) {
      const folder = upTo(file).find((each) => repositories.has(each))
      if (folder) found.set(file, folder)
    }
    return found
  }

  /**
   * What snapshots leave out of what git would add: files that may hold secrets (named
   * anywhere in the project, tracked or not), new or changed files over the size limit,
   * folders holding a repository of their own that has no commit yet, and (on Windows)
   * directory junctions/symlinks that Git for Windows would otherwise walk into.
   */
  private async leftOut(
    repo: Repo,
  ): Promise<{ secrets: string[]; large: string[]; noCommit: string[]; linkedDirs: string[] }> {
    const listed = (args: string[]) =>
      this.git(repo, ['ls-files', '-z', '--exclude-standard', ...args]).then(splitNul)
    const [all, changed] = await Promise.all([
      listed(['--cached', '--others']),
      listed(['--others', '--modified']),
    ])
    // On POSIX, git records directory symlinks as 120000 link entries and never walks into
    // them. On Windows, Git for Windows can traverse NTFS junctions as regular directories,
    // which would both record external files and cause `restore` to remove a pre-existing
    // junction. Detect linked directories via `lstat` on Windows and exclude them.
    const linkedDirs = IS_WINDOWS ? await findLinkedDirs(repo.root, all) : []
    const linkedSet = new Set(linkedDirs)
    const secrets = [
      ...new Set(all.filter((path) => mayHoldSecrets(path) && !isUnderAny(path, linkedSet))),
    ]
    const large: string[] = []
    const candidates = [...new Set(changed)].filter(
      (path) => !mayHoldSecrets(path) && !isUnderAny(path, linkedSet),
    )
    for (let i = 0; i < candidates.length; i += 64) {
      const batch = candidates.slice(i, i + 64)
      const sizes = await Promise.all(
        batch.map((path) =>
          lstat(join(repo.root, path)).then(
            (info) => (info.isFile() ? info.size : 0),
            () => 0,
          ),
        ),
      )
      batch.forEach((path, j) => {
        if (sizes[j] > MAX_FILE_BYTES) large.push(path)
      })
    }
    // Git lists a new folder with a repository of its own as one entry, "name/", and records
    // it as a pointer to that repository's commit. With no commit yet (a fresh `git init`)
    // there is nothing to point to, and adding it would fail the snapshot of the whole
    // project: git itself says which it can't add.
    const noCommit: string[] = []
    for (const path of candidates) {
      if (!path.endsWith('/')) continue
      const dir = path.slice(0, -1)
      const addable = await this.git(repo, ['add', '--dry-run', '--', dir]).then(
        () => true,
        () => false,
      )
      if (!addable) noCommit.push(dir)
    }
    return { secrets, large, noCommit, linkedDirs }
  }

  /**
   * The folders the last snapshot recorded as a link to a repository of their own. `add`
   * would run `git status` inside each one to see whether it changed, and that repository's
   * own config can name a program status runs (a filter for its files), so `updateLinks`
   * records them instead.
   */
  private async links(repo: Repo): Promise<string[]> {
    const entries = splitNul(await this.git(repo, ['ls-files', '-z', '--stage']))
    return entries
      .filter((entry) => entry.startsWith(LINK))
      .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  }

  /**
   * Records each of `links` as `add -A` would, without running git inside it: a link to the
   * commit its repository has checked out, read from its refs alone. A repository with no
   * commit yet keeps the link it had. A folder with no repository any more (deleted, or
   * replaced by files) has nothing in it for git to run, so `add` takes it as usual.
   */
  private async updateLinks(repo: Repo, links: string[], linkedDirs: string[] = []) {
    const linkedSet = new Set(linkedDirs)
    const gone: string[] = []
    for (const link of links) {
      if (isUnderAny(link, linkedSet)) continue
      const gitDir = join(repo.root, link, '.git')
      const held = await lstat(gitDir).then(
        () => true,
        () => false,
      )
      if (!held) {
        gone.push(link)
        continue
      }
      const head = await this.git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
        workTree: false,
        gitDir,
      }).then(
        (out) => out.trim(),
        () => '',
      )
      if (!SHA_RE.test(head)) continue
      await this.git(repo, ['update-index', '--add', '--cacheinfo', `160000,${head},${link}`])
    }
    for (const batch of chunk(gone)) await this.git(repo, ['add', '-A', '--', ...batch])
  }

  /**
   * Now and then (a week apart, when the project opens), drops checkpoints none of its saved
   * chats refer to and the git objects only they kept, which would otherwise grow without end.
   */
  private async pruneIfDue() {
    const referenced = this.options.referenced
    if (!referenced) return
    const marker = join(this.storeDir, `${shadowRepoName(this.key)}.pruned`)
    const last = await stat(marker).then(
      (info) => info.mtimeMs,
      () => 0,
    )
    if (Date.now() - last < PRUNE_EVERY_MS) return
    const keep = await referenced()
    if (!keep) return
    const pruned = await this.enqueue(async () => {
      const repo = await this.ready()
      const refs = await this.git(
        repo,
        ['for-each-ref', '--format=%(objectname) %(committerdate:unix) %(refname)', KEEP_REF],
        { workTree: false },
      )
      const now = Date.now() / 1000
      const kept = new Set<string>()
      const updates: string[] = []
      for (const line of refs.split('\n').filter(Boolean)) {
        const [sha, at, ref] = line.split(' ')
        if (keep.has(sha) || now - Number(at) < PRUNE_GRACE_S) kept.add(sha)
        else updates.push(`delete ${ref}`)
      }
      // Checkpoints from before each had a ref of its own sat on one branch, which kept every
      // one of them: give those still needed a ref, then let the branch go.
      for (const sha of keep) {
        if (kept.has(sha) || !SHA_RE.test(sha)) continue
        const exists = await this.git(repo, ['cat-file', '-e', `${sha}^{commit}`], {
          workTree: false,
        }).then(
          () => true,
          () => false,
        )
        if (exists) updates.push(`create ${KEEP_REF}${sha} ${sha}`)
      }
      const branches = await this.git(
        repo,
        ['for-each-ref', '--format=%(refname)', 'refs/heads/'],
        {
          workTree: false,
        },
      )
      for (const ref of branches.split('\n').filter(Boolean)) updates.push(`delete ${ref}`)
      if (updates.length === 0) return repo
      await this.git(repo, ['update-ref', '--no-deref', '--stdin'], {
        workTree: false,
        input: `${updates.join('\n')}\n`,
      })
      return repo
    })
    // Outside the queue: it can take a while, and git lets snapshots go on beside it. The
    // grace period spares objects a snapshot is writing right now.
    await this.git(pruned, ['gc', '--quiet', '--prune=1.hour.ago'], { workTree: false })
    await writeFile(marker, '')
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const key = this.key
    const result = (queues.get(key) ?? Promise.resolve()).then(task, task)
    queues.set(key, result)
    const forget = () => {
      if (queues.get(key) === result) queues.delete(key)
    }
    result.then(forget, forget)
    return result
  }

  private async ready(): Promise<Repo> {
    return this.repo ?? this.setup()
  }

  private async setup(): Promise<Repo> {
    const root = await realpath(this.projectRoot)
    const repo: Repo = { root, gitDir: join(this.storeDir, shadowRepoName(root)) }

    await developerTools.requireGit()
    await mkdir(this.storeDir, { recursive: true })
    // Every git call on a project's shadow repo goes through one queue, so a lock left at
    // setup is from a git process that was killed mid-commit; it would block every later
    // snapshot.
    await rm(join(repo.gitDir, 'index.lock'), { force: true })
    await this.git(repo, ['init', '--quiet'], { workTree: false })
    const config: Array<[string, string]> = [
      ['core.quotepath', 'false'],
      ['core.untrackedCache', 'true'],
      ['core.fsmonitor', 'false'],
      // Nonexistent dir: keeps global/template hooks from firing on shadow commits.
      ['core.hooksPath', join(repo.gitDir, 'no-hooks')],
      // Pruning is Gui's: git's own would pack and prune in the middle of a snapshot.
      ['gc.auto', '0'],
    ]
    for (const [key, value] of config) {
      await this.git(repo, ['config', key, value], { workTree: false })
    }
    await mkdir(join(repo.gitDir, 'info'), { recursive: true })
    await writeFile(join(repo.gitDir, 'info', 'exclude'), `${EXCLUDES.join('\n')}\n`)

    this.repo = repo
    // Queued behind whatever asked for the repo, so the turn that did isn't held up.
    void this.pruneIfDue().catch((error: unknown) => {
      console.error('[gui] failed to prune checkpoints', error)
    })
    return repo
  }

  private async git(
    repo: Repo,
    args: string[],
    { workTree = true, literal = true, input, gitDir = repo.gitDir }: GitOptions = {},
  ): Promise<string> {
    const argv = [`--git-dir=${gitDir}`]
    if (workTree) argv.push(`--work-tree=${repo.root}`)
    if (literal) argv.push('--literal-pathspecs')
    argv.push(
      '-c',
      'user.name=gui',
      '-c',
      'user.email=gui@localhost',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgsign=false',
      // Set here as well as in the shadow repo's config, because settings given here also
      // reach any git that git itself starts: none runs a program a repository's config names
      // to watch files, and no hooks run. (Nothing here runs git inside a nested repository;
      // see `links`.)
      '-c',
      'core.fsmonitor=false',
      '-c',
      `core.hooksPath=${join(repo.gitDir, 'no-hooks')}`,
      ...args,
    )
    const env = await this.env
    this.gitBin ??= await findGit(env)
    const git = this.gitBin
    if (!git) throw new Error(`git ${args[0] ?? ''} failed: git was not found on PATH`)
    const options = { cwd: repo.root, env, maxBuffer: MAX_BUFFER }
    return new Promise((ok, fail) => {
      const child = execFile(
        git,
        argv,
        { ...options, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) return ok(stdout)
          const detail = stderr.trim() || error.message
          fail(new Error(`git ${args[0] ?? ''} failed: ${detail}`, { cause: error }))
        },
      )
      endInput(child, input)
    })
  }
}

function realpathOr(path: string) {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // No optional locks: to see whether a nested repository changed, git runs `git status` in
  // it, which would otherwise rewrite that repository's own index.
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(out)) {
    const name = IS_WINDOWS ? key.toUpperCase() : key
    if (STRIPPED_ENV.includes(name)) delete out[key]
  }
  return out
}

function assertSha(sha: string): void {
  if (!SHA_RE.test(sha)) throw new Error(`Invalid version ID: ${sha}`)
}

// Normalizes a caller path to a POSIX repo path, rejecting anything outside the project or in .git.
function toRepoPath(root: string, path: string): string {
  if (!path || path.includes('\0') || isAbsolute(path)) throw new Error(`Invalid path: ${path}`)
  const rel = relative(root, resolve(root, path))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes project root: ${path}`)
  }
  const parts = rel.split(sep)
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new Error(`Refusing to touch .git path: ${path}`)
  }
  return parts.join('/')
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return IS_WINDOWS ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isUnderAny(path: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false
  let current = path.endsWith('/') ? path.slice(0, -1) : path
  while (current && current !== '.') {
    if (dirs.has(current)) return true
    current = posix.dirname(current)
  }
  return false
}

function ancestorDirs(paths: string[]): string[] {
  const dirs = new Set<string>()
  for (const path of paths) {
    let dir = path.endsWith('/') ? path.slice(0, -1) : posix.dirname(path)
    while (dir && dir !== '.') {
      if (dirs.has(dir)) break
      dirs.add(dir)
      dir = posix.dirname(dir)
    }
  }
  return [...dirs]
}

/**
 * Finds the outermost directory links (symlinks or Windows NTFS junctions) among the
 * directories containing `paths`. Checked shallowest-first so descendants of a discovered
 * link are skipped without extra `lstat` calls.
 */
async function findLinkedDirs(root: string, paths: string[]): Promise<string[]> {
  const byDepth = new Map<number, string[]>()
  for (const dir of ancestorDirs(paths)) {
    const depth = dir.split('/').length
    const bucket = byDepth.get(depth)
    if (bucket) bucket.push(dir)
    else byDepth.set(depth, [dir])
  }
  const linked: string[] = []
  const linkedSet = new Set<string>()
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    const candidates = (byDepth.get(depth) ?? []).filter((dir) => !isUnderAny(dir, linkedSet))
    for (let i = 0; i < candidates.length; i += 64) {
      const batch = candidates.slice(i, i + 64)
      const isLink = await Promise.all(
        batch.map((dir) =>
          lstatOrNull(join(root, dir)).then((info) => info?.isSymbolicLink() ?? false),
        ),
      )
      batch.forEach((dir, j) => {
        if (isLink[j]) {
          linked.push(dir)
          linkedSet.add(dir)
        }
      })
    }
  }
  return linked
}

async function assertExpectedRealPath(
  realRoot: string,
  target: string,
  parts: string[],
  file: string,
): Promise<void> {
  // This check catches Windows `\??\Volume{…}` mount points where `lstat().isSymbolicLink()` is
  // false. On POSIX, the `lstat` walk already catches every symlink, and case-only renames or NFD
  // Unicode names legitimately differ in spelling from what git recorded.
  if (!IS_WINDOWS) return
  const actual = await realpathOrNull(target)
  if (actual === null) return
  const expected = resolve(realRoot, ...parts)
  if (!samePath(actual, expected)) {
    throw new Error(`Path resolves outside expected directory: ${file}`)
  }
}

/**
 * Removes any symlink or Windows directory junction along `file` before `git checkout`, and
 * verifies the deepest existing ancestor resolves to its expected path under `root` (catching
 * Windows `\??\Volume{…}` mount points where `lstat().isSymbolicLink()` is false). Note: there
 * is an unavoidable TOCTOU gap between clearing links here and the subsequent `git checkout`.
 */
async function clearLinksAlongPath(root: string, file: string): Promise<void> {
  const realRoot = await realpath(root)
  const parts = file.split('/')
  let current = root
  let deepestExisting = root
  let deepestParts: string[] = []
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    if (!isInside(root, current)) throw new Error(`Path escapes project root: ${file}`)
    const info = await lstatOrNull(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      await assertExpectedRealPath(realRoot, deepestExisting, deepestParts, file)
      await removeLink(current)
      return
    }
    deepestExisting = current
    deepestParts = parts.slice(0, i + 1)
  }
  await assertExpectedRealPath(realRoot, deepestExisting, deepestParts, file)
}

/**
 * Removes a symlink or Windows directory junction without following or recursing into its target.
 * On Windows, `unlink` fails with EPERM/EISDIR on directory junctions; `rmdir` removes the
 * junction reparse point itself without touching the target directory.
 */
async function removeLink(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (hasCode(error, ['ENOENT'])) return
    if (IS_WINDOWS && hasCode(error, ['EPERM', 'EISDIR', 'EACCES'])) {
      try {
        await rmdir(path)
        return
      } catch (rmdirError) {
        if (hasCode(rmdirError, ['ENOENT'])) {
          // On Windows, `rmdir` fails with ENOENT on non-directory entries (such as a locked
          // file symlink); only treat it as gone if `lstat` confirms nothing remains.
          if ((await lstatOrNull(path)) === null) return
          throw error
        }
        throw rmdirError
      }
    }
    throw error
  }
}

async function removeFile(root: string, file: string, keep: ReadonlySet<string>): Promise<void> {
  const parts = file.split('/')
  const ancestors = parts.slice(0, -1)
  let current = root
  for (const part of ancestors) {
    current = join(current, part)
    if (!isInside(root, current)) throw new Error(`Path escapes project root: ${file}`)
    const info = await lstatOrNull(current)
    if (!info) return // an ancestor dir is gone, so the file is too
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove file through link: ${file}`)
    }
    if (!info.isDirectory()) return // ancestor is a file, so child path does not exist
  }
  const abs = join(root, file)
  const parentDir = dirname(abs)
  const realRoot = await realpath(root)
  const realParent = await realpathOrNull(parentDir)
  if (realParent === null) return // parent dir is gone, so the file is too
  if (IS_WINDOWS) {
    const expectedParent = resolve(realRoot, ...ancestors)
    if (!samePath(realParent, expectedParent)) {
      throw new Error(`Path resolves outside expected directory: ${file}`)
    }
  } else if (realParent !== realRoot && !isInside(realRoot, realParent)) {
    throw new Error(`Path escapes project root: ${file}`)
  }
  const info = await lstatOrNull(abs)
  if (!info) return
  if (info.isSymbolicLink()) await removeLink(abs)
  else await rm(abs, { force: true })
  await pruneEmptyDirs(root, parentDir, keep)
}

// Mirrors git: drop directories left empty by a deletion, stopping at the project root (and
// at the folders the project keeps, `keepDirs`).
async function pruneEmptyDirs(root: string, dir: string, keep: ReadonlySet<string>): Promise<void> {
  for (
    let current = dir;
    isInside(root, current) && !keep.has(current);
    current = dirname(current)
  ) {
    try {
      await rmdir(current)
    } catch (error) {
      if (hasCode(error, ['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'])) return
      throw error
    }
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (hasCode(error, ['ENOENT', 'ENOTDIR'])) return null
    throw error
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path)
  } catch (error) {
    if (hasCode(error, ['ENOENT', 'ENOTDIR'])) return null
    throw error
  }
}

function hasCode(error: unknown, codes: string[]): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return typeof error.code === 'string' && codes.includes(error.code)
}

function chunk<T>(items: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += PATH_CHUNK) out.push(items.slice(i, i + PATH_CHUNK))
  return out
}

function splitNul(out: string): string[] {
  return out.split('\0').filter(Boolean)
}

// `--name-status -z` emits alternating `<code>\0<path>\0` fields.
function parseNameStatus(out: string): Array<Pick<FileChange, 'path' | 'status'>> {
  const fields = out.split('\0')
  const changes: Array<Pick<FileChange, 'path' | 'status'>> = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i]
    const path = fields[i + 1]
    if (!code || !path) continue
    changes.push({ path, status: toStatus(code) })
  }
  return changes
}

function toStatus(code: string): FileChange['status'] {
  if (code === 'A') return 'added'
  if (code === 'D') return 'deleted'
  return 'modified' // M, or T (type change)
}

// `--numstat -z` emits `<add>\t<del>\t<path>\0`; binary files use `-` for both counts.
function parseNumstat(out: string): Map<string, LineCounts> {
  const counts = new Map<string, LineCounts>()
  for (const record of splitNul(out)) {
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) throw new Error(`Unexpected numstat record: ${record}`)
    const path = record.slice(second + 1)
    const prev = counts.get(path) ?? { additions: 0, deletions: 0 }
    counts.set(path, {
      additions: prev.additions + toCount(record.slice(0, first)),
      deletions: prev.deletions + toCount(record.slice(first + 1, second)),
    })
  }
  return counts
}

function toCount(value: string): number {
  if (value === '-') return 0
  const count = Number(value)
  if (!Number.isInteger(count)) throw new Error(`Unexpected numstat count: ${value}`)
  return count
}
