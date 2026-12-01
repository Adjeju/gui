import type { Stats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve as resolvePath,
  sep,
  win32,
} from 'node:path'
import { IS_WINDOWS } from '../shared/platform'

/** Where a request's paths may be approved without asking; see `projectEditPath`. */
export interface EditScope {
  /** The project root as the agent was given it */
  root: string
  realRoot: string
  /** Real home folder: its dotfiles and dot-folders, ~/Library and ~/AppData always ask. */
  home: string
  /** Other real folders whose files always ask, like Gui's own data */
  protectedDirs: string[]
}

/**
 * A relative path that climbs out of the folder it's relative to (or isn't relative at all).
 * Windows takes `/` for a separator too; on a Mac and Linux `..\x` is a name like any other.
 */
export const isOutside = (rel: string) =>
  rel === '..' ||
  rel.startsWith(`..${sep}`) ||
  (sep === '\\' && rel.startsWith('../')) ||
  isAbsolute(rel)

/** `path` relative to `dir`, or null when it isn't inside `dir` (or `dir` itself). */
function within(dir: string, path: string) {
  const rel = relative(dir, path)
  return isOutside(rel) ? null : rel
}

/**
 * A path from `~`: `~`, `~/notes.md`, `~name/notes.md`. Agent CLIs take the `~` for a home
 * folder, so it is never a file in the project, though Node would resolve it to a folder
 * named `~` there.
 */
export const isFromHome = (path: string) => path.trimStart().startsWith('~')

/**
 * Names Windows rewrites behind the caller's back: NTFS alternate data streams (`foo:bar`,
 * `package.json::$DATA`), trailing dots or spaces that Win32 strips (`package.json.`,
 * `package.json `), and 8.3 short names (`PACKAG~1.JSO`, `SCRIPT~1`, `GITHUB~1`). Any of
 * these can alias a sensitive file or protected folder, so Ask mode asks before touching one.
 */
export function hasWindowsAlias(rel: string) {
  return rel
    .split(/[\\/]/)
    .some((segment) => segment.includes(':') || /[. ]$/.test(segment) || /~\d/.test(segment))
}

/**
 * `path` relative to `root`, using `/` separators, or null when it points outside `root` (or is
 * `root` itself). Only for labels and sensitivity marks: it doesn't follow symlinks (see
 * `projectEditPath`).
 */
export function projectRelativePath(
  root: string,
  path: string,
  windows = IS_WINDOWS,
): string | null {
  if (isFromHome(path)) return null
  const p = windows ? win32 : posix
  const rel = p.relative(root, p.resolve(root, path))
  const outside =
    rel === '..' ||
    rel.startsWith(`..${p.sep}`) ||
    (windows && rel.startsWith('../')) ||
    p.isAbsolute(rel)
  if (rel === '' || outside) return null
  return windows ? rel.replaceAll('\\', '/') : rel
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Tool titles often embed absolute paths; strip the project root prefix so they read relative to
 * the project. On Windows, matches both `\` and `/` separators and either drive-letter case.
 */
export function relativizeText(root: string, text: string, windows = IS_WINDOWS): string {
  if (!windows) {
    if (root === '/') return text
    const prefix = root.endsWith('/') ? root : `${root}/`
    return text.split(prefix).join('')
  }
  const trimmed = root.replace(/[\\/]+$/, '')
  if (!trimmed) return text
  const parts = trimmed.split(/[\\/]/)
  const head = parts[0]
  const first =
    head && /^[a-zA-Z]:$/.test(head)
      ? `[${head[0].toLowerCase()}${head[0].toUpperCase()}]:`
      : escapeRegExp(head ?? '')
  const pattern = `${[first, ...parts.slice(1).map(escapeRegExp)].join('[\\\\/]')}[\\\\/]`
  return text.replace(new RegExp(pattern, 'g'), '')
}

const isMissing = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'

/** The real path of `path`'s deepest existing folder (or itself), with the rest put back. */
async function realLocation(path: string) {
  const rest: string[] = []
  let current = path
  for (;;) {
    try {
      return join(await realpath(current), ...rest)
    } catch (error) {
      const parent = dirname(current)
      if (!isMissing(error) || parent === current) throw error
      rest.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * Where an edit to `path` lands, relative to the project root, when it may be approved
 * without asking; otherwise null. That's never outside the project, never from `~` (see
 * `isFromHome`), never through a symlink inside it (a link can point anywhere, Gui's own
 * data included), only to a plain file or one that doesn't exist yet, and never in the home
 * folder's dotfiles, ~/Library or `protectedDirs`, for projects that contain those. With
 * `folders` (for reads and searches), it may also be a folder, the project root ('')
 * included.
 */
export async function projectEditPath(
  path: string,
  scope: EditScope,
  folders = false,
): Promise<string | null> {
  // `..` after a symlink climbs out of where the link points, not where it sits.
  if (path.includes('\0') || path.split(/[\\/]/).includes('..')) return null
  if (isFromHome(path)) return null
  const target = resolvePath(scope.root, path)
  const rel = [scope.root, scope.realRoot]
    .map((root) => relative(root, target))
    .find((candidate) => (candidate !== '' || folders) && !isOutside(candidate))
  if (rel === undefined || hasWindowsAlias(rel)) return null

  // Walks down from the real root; what doesn't exist yet can't be a link.
  const parts = rel === '' ? [] : rel.split(sep)
  let current = scope.realRoot
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    let stats: Stats
    try {
      stats = await lstat(current)
    } catch (error) {
      if (isMissing(error)) break
      return null
    }
    if (stats.isSymbolicLink()) return null
    const last = index === parts.length - 1
    const allowed = stats.isDirectory() ? !last || folders : last && stats.isFile()
    if (!allowed) return null
    // A file with other hard links is also a file somewhere else.
    if (stats.isFile() && stats.nlink > 1) return null
  }

  // Where it really lands, as the OS resolves it (realpath settles letter case and Windows 8.3
  // short names). Check the resolved path rather than only the spelled one.
  const real = await realLocation(join(scope.realRoot, rel)).catch(() => null)
  const realRel = real === null ? null : within(scope.realRoot, real)
  if (real === null || realRel === null || (realRel === '' && !folders)) return null
  if (hasWindowsAlias(realRel)) return null
  if (scope.protectedDirs.some((dir) => within(dir, real) !== null)) return null
  // ~/Library, ~/AppData and home dotfiles only matter when the project is the home folder (or
  // one above it): projects in iCloud Drive or Dropbox live under ~/Library themselves.
  if (within(scope.realRoot, scope.home) !== null) {
    const fromHome = within(scope.home, real)
    if (fromHome !== null) {
      const top = fromHome.split(sep)[0]?.toLowerCase()
      if (top === 'library' || top === 'appdata' || fromHome.startsWith('.')) return null
    }
  }
  // Separated by `/` on Windows too: auto-approve.ts's SENSITIVE_PATH reads it that way, so
  // `scripts\deploy.sh` and `src\.env` still ask.
  return realRel.split(sep).join('/')
}
