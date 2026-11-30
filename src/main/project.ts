import type { Dirent } from 'node:fs'
import { access, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import type { PackageManager, ProjectInfo, WorkspaceApp } from '../shared/types'
import type { Framework } from './analytics-queue'

export const LOCKFILES: [string, PackageManager][] = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]

/**
 * Scripts that start a dev server, best first. `dev:web` and the like stand in for a plain
 * `dev` in a repo whose `dev` (absent here) would start everything. `start` and `serve` come
 * last and only count when they don't serve a production build (`next start`).
 */
const DEV_SCRIPTS = ['dev', 'develop']
const WEB_DEV_SCRIPTS = ['web', 'app', 'frontend', 'client', 'site', 'www', 'ui'].flatMap(
  (part) => [`dev:${part}`, `${part}:dev`],
)
const FALLBACK_SCRIPTS = ['start', 'serve']
/** Detection reads project files before the project is trusted, so it only reads small ones. */
const MAX_PROJECT_FILE = 256 * 1024

/** Dependencies that make a workspace package a web app rather than a library. */
const WEB_FRAMEWORKS = new Set([
  'next',
  'vite',
  'astro',
  'nuxt',
  'react-scripts',
  'gatsby',
  '@sveltejs/kit',
  '@react-router/dev',
  '@angular/core',
  '@solidjs/start',
  '@tanstack/react-start',
  '@docusaurus/core',
  'vitepress',
  'parcel',
  'webpack-dev-server',
])
/** Dev server commands a dev script can run directly, and the framework each is (for usage data). */
const FRAMEWORK_BINS = new Map<string, Exclude<Framework, 'other' | 'none' | 'unknown'>>([
  ['next', 'next'],
  ['vite', 'vite'],
  ['astro', 'astro'],
  ['nuxt', 'nuxt'],
  ['nuxi', 'nuxt'],
  ['remix', 'remix'],
  ['react-router', 'react-router'],
  ['react-scripts', 'react-scripts'],
  ['gatsby', 'gatsby'],
  ['ng', 'angular'],
  ['parcel', 'parcel'],
  ['webpack-dev-server', 'webpack'],
  ['vitepress', 'vitepress'],
  ['docusaurus', 'docusaurus'],
  ['vinxi', 'vinxi'],
])
/** Commands of an Expo app's own scripts, and the entry the app's templates give it */
const EXPO_BINS = new Set(['expo', 'react-native'])
const EXPO_ENTRY = /(?:^|\/)expo(?:-router\/entry|\/AppEntry)/
/** Build tools whose watch mode is a library's `dev` script, not a server. */
const BUILD_TOOLS = new Set([
  'tsc',
  'tsup',
  'tsdown',
  'rollup',
  'esbuild',
  'unbuild',
  'babel',
  'swc',
])
/** Tools that run scripts across workspace packages (`turbo dev`, `nx run-many`). */
const WORKSPACE_RUNNERS = new Set([
  'turbo',
  'nx',
  'lerna',
  'concurrently',
  'npm-run-all',
  'npm-run-all2',
  'run-p',
  'run-s',
  'ultra',
  'wireit',
])
/**
 * Commands that serve a production build rather than a dev server: `next start` needs a
 * `next build` first, and doesn't reload as the agent edits.
 */
const PRODUCTION_COMMANDS: Record<string, string[]> = {
  next: ['start'],
  nuxt: ['start', 'preview'],
  nuxi: ['start', 'preview'],
  astro: ['preview'],
  vite: ['preview'],
  vitepress: ['preview', 'serve'],
  'svelte-kit': ['preview'],
  gatsby: ['serve'],
  docusaurus: ['serve'],
  remix: ['serve'],
  'react-router': ['serve'],
  ng: ['serve:ssr'],
}
/** Binaries that only ever serve a build (`remix-serve build/index.js`, `serve -s dist`). */
const PRODUCTION_BINS = new Set(['remix-serve', 'react-router-serve', 'serve', 'http-server'])
/** Where frameworks put their production server, as `node .output/server/index.mjs` runs it. */
const BUILD_OUTPUT = /^(?:\.\/)?(?:\.output|\.next|build|dist|out)(?:\/|$)/
const PACKAGE_MANAGERS = new Set(['bun', 'pnpm', 'yarn', 'npm'])
/** Package manager flags that fan a script out to workspaces (`pnpm -r dev`, `bun --filter`). */
const WORKSPACE_FLAG = /^(?:--filter|-F|-r|--recursive|--workspaces?|-ws|-w)(?:=|$)/

export interface PackageJson {
  name?: string
  version?: unknown
  packageManager?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  workspaces?: unknown
  main?: unknown
  module?: unknown
  exports?: unknown
  types?: unknown
  typings?: unknown
}

export interface DevScript {
  name: string
  body: string
}

/** The script that starts a package's dev server, and a production one passed over. */
interface ScriptChoice {
  script: DevScript | null
  /** A `start`/`serve` script Gui didn't pick because it serves a production build */
  production: string | null
}

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/** A regular file of at most MAX_PROJECT_FILE; a FIFO or a huge file must not stall detection. */
async function readProjectFile(path: string) {
  const info = await stat(path)
  if (!info.isFile() || info.size > MAX_PROJECT_FILE) throw new Error(`${path} is not a small file`)
  return readFile(path, 'utf8')
}

/**
 * `path`'s real location relative to `root`'s, symlinks resolved on both: '' for the root
 * itself, null when it's missing or outside the root.
 */
export async function realRelative(root: string, path: string): Promise<string | null> {
  try {
    const rel = relative(await realpath(root), await realpath(path))
    const outside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    return outside ? null : rel
  } catch {
    return null
  }
}

export async function readPackageJson(dir: string): Promise<PackageJson | null> {
  try {
    const parsed: unknown = JSON.parse(await readProjectFile(join(dir, 'package.json')))
    return parsed && typeof parsed === 'object' ? (parsed as PackageJson) : null
  } catch {
    return null
  }
}

export async function detectPackageManager(root: string, pkg: PackageJson | null) {
  const declared = pkg?.packageManager?.split('@')[0]
  if (declared === 'bun' || declared === 'pnpm' || declared === 'yarn' || declared === 'npm') {
    return declared
  }
  for (const [file, pm] of LOCKFILES) {
    if (await exists(join(root, file))) return pm
  }
  return 'npm'
}

function scriptOf(pkg: PackageJson | null, name: string): DevScript | null {
  const body = pkg?.scripts?.[name]
  return typeof body === 'string' && body.trim() ? { name, body } : null
}

/**
 * The package's dev server script: `dev` (or `develop`), else a web app's own (`dev:web`),
 * else `start` or `serve` unless they serve a production build.
 */
export function chooseDevScript(pkg: PackageJson | null): ScriptChoice {
  for (const name of [...DEV_SCRIPTS, ...WEB_DEV_SCRIPTS]) {
    const script = scriptOf(pkg, name)
    if (script) return { script, production: null }
  }
  let production: string | null = null
  for (const name of FALLBACK_SCRIPTS) {
    const script = scriptOf(pkg, name)
    if (!script) continue
    if (!servesProduction(script.body, pkg)) return { script, production: null }
    production ??= name
  }
  return { script: null, production }
}

/**
 * An Expo app: `expo` is a dependency, and something of the package's runs it (a library that
 * only uses it doesn't), and its `dev` isn't a web framework's or a whole monorepo's.
 */
export function isExpoApp(pkg: PackageJson | null): boolean {
  if (!pkg || !dependencyNames(pkg.dependencies).includes('expo')) return false
  const { script } = chooseDevScript(pkg)
  if (script && isWorkspaceRunner(script.body)) return false
  const dev = DEV_SCRIPTS.some((name) => name === script?.name) ? script : null
  if (dev && commands(dev.body).some((words) => words.some((word) => FRAMEWORK_BINS.has(word))))
    return false
  const runs = (body: unknown) =>
    typeof body === 'string' &&
    commands(body).some((words) => words.some((word) => EXPO_BINS.has(word)))
  return Object.values(pkg.scripts ?? {}).some(runs) || EXPO_ENTRY.test(String(pkg.main ?? ''))
}

/** The script that starts a package; whatever an Expo app's own does, Gui runs `expo start`. */
function startScript(pkg: PackageJson | null): ScriptChoice & { expo: boolean } {
  if (!isExpoApp(pkg)) return { ...chooseDevScript(pkg), expo: false }
  return { script: { name: 'start', body: 'expo start' }, production: null, expo: true }
}

/**
 * True for a script that serves a production build: a framework's `start`/`preview`, a
 * static file server, or Node running a web framework's build output.
 */
export function servesProduction(script: string, pkg: PackageJson | null = null): boolean {
  const framework = pkg !== null && webFramework(pkg)
  return commands(script).some((raw) => {
    const words = withoutRunner(raw)
    const [bin = '', sub = ''] = words
    if (PRODUCTION_BINS.has(bin)) return true
    if (PRODUCTION_COMMANDS[bin]?.includes(sub)) return true
    if (bin === 'node' && framework) {
      const entry = words.slice(1).find((word) => !word.startsWith('-'))
      return entry !== undefined && BUILD_OUTPUT.test(entry)
    }
    return false
  })
}

/** `npx next start` → `next start`: the command a package runner runs. */
function withoutRunner(words: string[]): string[] {
  const [first, second] = words
  if (first === 'npx' || first === 'bunx' || first === 'pnpx') return words.slice(1)
  if ((first === 'pnpm' || first === 'yarn' || first === 'bun') && second === 'exec') {
    return words.slice(2)
  }
  return words
}

function webFramework(pkg: PackageJson): boolean {
  const deps = [...dependencyNames(pkg.dependencies), ...dependencyNames(pkg.devDependencies)]
  return deps.some((name) => WEB_FRAMEWORKS.has(name) || name.startsWith('@remix-run/'))
}

/** Keys of a package.json dependency map, tolerating malformed values. */
export function dependencyNames(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
}

/** A script's commands, split into words with quotes and leading `VAR=value`s dropped. */
function commands(script: string): string[][] {
  return script
    .split(/&&|\|\||[;&|\n]/)
    .map((command) => {
      const words = command
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/^['"]|['"]$/g, ''))
        .filter(Boolean)
      while (words[0] && /^\w+=/.test(words[0])) words.shift()
      return words
    })
    .filter((words) => words.length > 0)
}

/**
 * The framework the project's start command runs, for usage data: the first dev server
 * command its script (or the start command set in Gui) names, read from what detection
 * already has. `vite dev` is `vite`, whatever runs on it (SvelteKit). `unknown` while a
 * monorepo's app is still to be picked; `none` with nothing to start.
 */
export function startFramework(project: ProjectInfo, choosing: boolean): Framework {
  if (choosing) return 'unknown'
  if (!project.devScript) return 'none'
  for (const words of commands(project.devScript)) {
    for (const word of words) {
      // `./node_modules/.bin/next` is `next`.
      const framework = FRAMEWORK_BINS.get(word.slice(word.lastIndexOf('/') + 1))
      if (framework) return framework
    }
  }
  return 'other'
}

/** True for `turbo dev`, `pnpm -r dev`, `bun run --filter '*' dev` and the like. */
export function isWorkspaceRunner(script: string): boolean {
  return commands(script).some((words) => {
    if (words.some((word) => WORKSPACE_RUNNERS.has(word))) return true
    const [bin = ''] = words
    return (
      PACKAGE_MANAGERS.has(bin) &&
      words.some(
        (word) => WORKSPACE_FLAG.test(word) || word === 'workspace' || word === 'workspaces',
      )
    )
  })
}

/** Workspace globs from package.json (`[...]` or `{ packages: [...] }`) and pnpm-workspace.yaml. */
export async function workspacePatterns(root: string, pkg: PackageJson | null): Promise<string[]> {
  const declared = pkg?.workspaces
  const list =
    declared && typeof declared === 'object' && !Array.isArray(declared)
      ? (declared as { packages?: unknown }).packages
      : declared
  const fromPackage = Array.isArray(list)
    ? list.filter((p): p is string => typeof p === 'string')
    : []
  return [...fromPackage, ...(await pnpmWorkspacePatterns(root))]
}

const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, '$2')

/**
 * `packages:` of pnpm-workspace.yaml, read line by line (block or flow list). String methods
 * rather than regexes: the file is read before the project is trusted, and a regex like
 * `\s+#.*$` takes quadratic time on a crafted line, long enough to freeze the app.
 */
async function pnpmWorkspacePatterns(root: string): Promise<string[]> {
  let text: string
  try {
    text = await readProjectFile(join(root, 'pnpm-workspace.yaml'))
  } catch {
    return []
  }
  const patterns: string[] = []
  let inPackages = false
  for (const raw of text.split(/\r?\n/)) {
    const content = raw.trimStart()
    if (!content || content.startsWith('#')) continue
    const line = stripComment(raw)
    if (content === raw) {
      // A top-level key: the list starts at `packages:` and ends at the next key.
      const value = packagesValue(line)
      inPackages = value !== undefined && !value.startsWith('[')
      if (value?.startsWith('['))
        patterns.push(
          ...value
            .replace(/^\[|\]$/g, '')
            .split(',')
            .map(unquote),
        )
      continue
    }
    const item = line.trimStart()
    if (inPackages && item.startsWith('-')) patterns.push(unquote(item.slice(1)))
  }
  return patterns.filter(Boolean)
}

/** Drops a trailing ` # comment`. */
function stripComment(line: string) {
  const hashes = [line.indexOf(' #'), line.indexOf('\t#')].filter((i) => i >= 0)
  return hashes.length ? line.slice(0, Math.min(...hashes)).trimEnd() : line
}

/** What follows `packages:` on a top-level line, trimmed; undefined for any other key. */
function packagesValue(line: string) {
  if (!line.startsWith('packages')) return undefined
  const rest = line.slice('packages'.length).trimStart()
  return rest.startsWith(':') ? rest.slice(1).trim() : undefined
}

async function isRealDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Expands simple workspace globs (`apps/*`, `packages/ui`); `**` and negations are skipped.
 * A symlinked folder on the way (`up/*` with `up -> ..`) could reach outside the project, so
 * matches are resolved to where they really are, and must be inside it: the dev server runs
 * there and env files land there. That also lists a folder reached two ways only once.
 */
export async function expandPatterns(root: string, patterns: string[]): Promise<string[]> {
  const dirs = new Set<string>()
  for (const raw of patterns) {
    const pattern = trimTrailingSlashes(raw.trim().replace(/^\.\//, ''))
    const segments = pattern.split('/')
    if (!pattern || pattern.startsWith('!') || pattern.startsWith('/')) continue
    if (segments.some((segment) => segment === '**' || segment === '..' || segment === '.'))
      continue
    for (const dir of await matchSegments(root, '', segments)) dirs.add(dir)
  }
  const real = await Promise.all([...dirs].map((dir) => realRelative(root, join(root, dir))))
  // '' is the root itself, which isn't one of its apps.
  return [...new Set(real.flatMap((dir) => (dir ? [dir] : [])))].sort()
}

/** `apps/` → `apps`. A loop: `/\/+$/` is quadratic on a long run of slashes. */
function trimTrailingSlashes(path: string) {
  let end = path.length
  while (end > 0 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

/**
 * `*` and `?` wildcards against a name. Not a regex: workspace globs come from the project,
 * and `*a*a*a…` would backtrack exponentially. This only ever returns to the last `*`.
 */
function matchesGlob(pattern: string, name: string): boolean {
  let p = 0
  let n = 0
  let star = -1
  let resume = 0
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
      p++
      n++
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++
      resume = n
    } else if (star >= 0) {
      p = star + 1
      n = ++resume
    } else {
      return false
    }
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

async function matchSegments(root: string, base: string, segments: string[]): Promise<string[]> {
  const [segment, ...rest] = segments
  if (segment === undefined) return base && (await isRealDirectory(join(root, base))) ? [base] : []
  if (!/[*?]/.test(segment)) return matchSegments(root, posix.join(base, segment), rest)
  let entries: Dirent[]
  try {
    entries = await readdir(join(root, base), { withFileTypes: true })
  } catch {
    return []
  }
  const matches = entries.filter(
    (entry) =>
      entry.isDirectory() &&
      !entry.name.startsWith('.') &&
      entry.name !== 'node_modules' &&
      matchesGlob(segment, entry.name),
  )
  const nested = await Promise.all(
    matches.map((entry) => matchSegments(root, posix.join(base, entry.name), rest)),
  )
  return nested.flat()
}

/**
 * How likely a workspace package is to be something to preview: 2 for a web framework,
 * 1 for anything else that isn't clearly a library, 0 for a library whose `dev` script
 * rebuilds it on change (`tsup --watch`).
 */
function appScore(pkg: PackageJson, script: DevScript): number {
  if (isExpoApp(pkg)) return 2
  const words = commands(script.body).flat()
  const watches = words.some((word) => word === '--watch' || word === '-w' || word === 'watch')
  const builds = words.some((word) => word === 'build' || BUILD_TOOLS.has(word))
  if (watches && builds) return 0
  const framework = webFramework(pkg) || words.some((word) => FRAMEWORK_BINS.has(word))
  if (framework) return 2
  const library = ['main', 'module', 'exports', 'types', 'typings'].some(
    (field) => pkg[field as keyof PackageJson] !== undefined,
  )
  return library ? 0 : 1
}

interface Workspace extends WorkspaceApp {
  script: DevScript
  /** Its package.json name, for `turbo --filter` */
  packageName: string | null
  expo: boolean
}

/** The repo root's own app, when it's offered next to workspace apps. */
export const ROOT_APP_DIR = '.'

/** Workspace packages with a dev script, keeping only the most app-like ones. */
async function findApps(root: string, pkg: PackageJson | null): Promise<Workspace[]> {
  const dirs = await expandPatterns(root, await workspacePatterns(root, pkg))
  const found = await Promise.all(
    dirs.map(async (dir) => {
      const child = await readPackageJson(join(root, dir))
      const { script, expo } = startScript(child)
      if (!child || !script) return null
      const packageName = typeof child.name === 'string' && child.name ? child.name : null
      const app: Workspace = { dir, name: packageName || basename(dir), script, packageName, expo }
      return { app, score: appScore(child, script) }
    }),
  )
  const scored = found.filter((entry) => entry !== null)
  const best = Math.max(...scored.map((entry) => entry.score))
  return scored.filter((entry) => entry.score === best).map((entry) => entry.app)
}

export interface DetectedProject {
  project: ProjectInfo
  /**
   * The monorepo's apps Gui can preview (the root's own app as `ROOT_APP_DIR`); empty
   * when there's only one thing to run. Several with no choice yet means "ask the user".
   */
  apps: WorkspaceApp[]
  /** Several apps and none chosen: nothing runs until the user picks one */
  choosing: boolean
}

/**
 * Finds what to run. A monorepo can hold several apps: workspace packages with a dev
 * script, plus the root's own app when its dev script isn't one that starts every
 * package at once (turbo, `pnpm -r`). Gui runs the remembered `preferredApp`, the only
 * one there is, or (with several) the one the user picks.
 */
export async function detectProject(
  root: string,
  preferredApp: string | null = null,
): Promise<DetectedProject> {
  const pkg = await readPackageJson(root)
  const packageManager = await detectPackageManager(root, pkg)
  const base = { root, name: pkg?.name || basename(root), packageManager }
  const rootChoice = startScript(pkg)
  const run = (
    script: DevScript | null,
    appDir: string | null,
    expo = false,
    command: string | null = null,
  ): ProjectInfo => {
    const own = expo ? `${RUN_BIN[packageManager]} expo start --localhost` : command
    return {
      ...base,
      devCommand: own ?? (script ? `${packageManager} run ${script.name}` : null),
      devScript: expo ? own : (script?.body ?? null),
      appDir,
      custom: null,
      productionScript: script ? null : rootChoice.production,
      expo,
    }
  }

  const rootScript = rootChoice.script
  const rootApp: Workspace | null =
    rootScript && !isWorkspaceRunner(rootScript.body)
      ? {
          dir: ROOT_APP_DIR,
          name: base.name,
          script: rootScript,
          packageName: null,
          expo: rootChoice.expo,
        }
      : null
  const candidates = [...(rootApp ? [rootApp] : []), ...(await findApps(root, pkg))]
  // Nothing to choose between: the root's script, runner or not.
  if (candidates.length <= 1 && (rootApp || candidates.length === 0)) {
    return { project: run(rootScript, null, rootChoice.expo), apps: [], choosing: false }
  }

  const apps = candidates.map(({ dir, name }) => ({ dir, name }))
  const chosen =
    candidates.find((app) => app.dir === preferredApp) ??
    (candidates.length === 1 ? candidates[0] : undefined)
  if (!chosen) return { project: run(null, null), apps, choosing: true }
  if (chosen.dir === ROOT_APP_DIR)
    return { project: run(chosen.script, null, chosen.expo), apps, choosing: false }
  const turbo = await turboCommand(root, pkg, packageManager, chosen)
  return {
    project: run(chosen.script, chosen.dir, chosen.expo, turbo),
    apps,
    choosing: false,
  }
}

/** How a package manager runs a binary the project installed. */
const RUN_BIN: Record<PackageManager, string> = {
  bun: 'bunx',
  pnpm: 'pnpm exec',
  yarn: 'yarn',
  npm: 'npx',
}
/** A package name as `--filter` takes it, with nothing a shell would read. */
const FILTER_NAME = /^@?[\w.-]+(?:\/[\w.-]+)?$/

/**
 * In a Turborepo, a workspace app's dev task runs through turbo, so the builds it depends
 * on (`dependsOn: ["^build"]`) run first, as they do for the repo's own `turbo dev`. Only
 * when turbo.json defines the task, turbo is installed by the repo, and it declares its
 * package manager (turbo 2 refuses to run without one).
 */
async function turboCommand(
  root: string,
  pkg: PackageJson | null,
  packageManager: PackageManager,
  app: Workspace,
): Promise<string | null> {
  if (!pkg?.packageManager || !app.packageName || !FILTER_NAME.test(app.packageName)) return null
  const deps = [...dependencyNames(pkg.dependencies), ...dependencyNames(pkg.devDependencies)]
  if (!deps.includes('turbo')) return null
  const tasks = await turboTasks(root)
  const task = app.script.name
  if (!tasks.has(task) && !tasks.has(`${app.packageName}#${task}`)) return null
  return `${RUN_BIN[packageManager]} turbo run ${task} --filter=${app.packageName}`
}

/** The task names turbo.json defines (`tasks`, or turbo 1's `pipeline`); empty without one. */
async function turboTasks(root: string): Promise<Set<string>> {
  try {
    const parsed: unknown = JSON.parse(
      stripJsonComments(await readProjectFile(join(root, 'turbo.json'))),
    )
    if (!parsed || typeof parsed !== 'object') return new Set()
    const { tasks, pipeline } = parsed as { tasks?: unknown; pipeline?: unknown }
    const defined = tasks ?? pipeline
    return new Set(defined && typeof defined === 'object' ? Object.keys(defined) : [])
  } catch {
    return new Set()
  }
}

/**
 * JSON with comments and trailing commas (turbo.json allows both) as plain JSON. Passes over
 * the characters rather than regexes: the file is read before the project is trusted, and a
 * crafted one mustn't make a regex backtrack.
 */
export function stripJsonComments(text: string): string {
  return dropTrailingCommas(dropComments(text))
}

/** Index just past the string starting at `start` (a `"`). */
function stringEnd(text: string, start: number) {
  let end = start + 1
  while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
  return end + 1
}

function dropComments(text: string) {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '"') {
      const end = stringEnd(text, i)
      out += text.slice(i, end)
      i = end
    } else if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else out += text[i++]
  }
  return out
}

function dropTrailingCommas(text: string) {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '"') {
      const end = stringEnd(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (text[i] === ',') {
      let j = i + 1
      while (j < text.length && ' \t\r\n'.includes(text[j] ?? '')) j++
      if (text[j] === '}' || text[j] === ']') {
        i++
        continue
      }
    }
    out += text[i++]
  }
  return out
}

/** How many folders up `findWorkspaceRoot` looks; workspace apps sit a level or two down. */
const MAX_WORKSPACE_DEPTH = 8

export interface WorkspaceMember {
  /** Real path of the monorepo root */
  root: string
  /** The app's folder, relative to `root` */
  appDir: string
}

/**
 * The monorepo `dir` is an app of. Opened on its own, a workspace app would install in
 * its folder with the wrong package manager (the lockfile is at the root), and the agent
 * and checkpoints would only see the app. Looks at most MAX_WORKSPACE_DEPTH folders up,
 * never above the repo (a folder with `.git`) or into the home folder or the disk root.
 * Only an app `detectProject` would offer counts; a library package opens as itself.
 */
export async function findWorkspaceRoot(dir: string): Promise<WorkspaceMember | null> {
  try {
    const real = await realpath(dir)
    const home = await realpath(homedir()).catch(() => homedir())
    let current = real
    for (let level = 0; level < MAX_WORKSPACE_DEPTH; level++) {
      if (await exists(join(current, '.git'))) return null
      const parent = dirname(current)
      if (parent === current || parent === home || dirname(parent) === parent) return null
      current = parent
      const member = await workspaceMember(current, real)
      if (member) return member
    }
  } catch {
    // Unreadable folders on the way: open the folder as it is.
  }
  return null
}

/** `{ root, appDir }` when `root`'s workspaces list `dir` and it's one of root's apps. */
async function workspaceMember(root: string, dir: string): Promise<WorkspaceMember | null> {
  const patterns = await workspacePatterns(root, await readPackageJson(root))
  if (patterns.length === 0) return null
  const appDir = relative(root, dir).split(sep).join('/')
  if (!(await expandPatterns(root, patterns)).includes(appDir)) return null
  const { apps } = await detectProject(root)
  return apps.some((app) => app.dir === appDir) ? { root, appDir } : null
}

/** The folder the app runs in, inside its project. */
export function appRoot(project: ProjectInfo) {
  return project.appDir ? join(project.root, project.appDir) : project.root
}
