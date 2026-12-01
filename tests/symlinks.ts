import { mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * Whether creating a file symlink works in this environment. Always true on POSIX; on Windows,
 * only true with Developer Mode or elevation (otherwise `symlink` throws EPERM).
 */
function probeFileSymlinks(): boolean {
  if (process.platform !== 'win32') return true
  const dir = mkdtempSync(join(tmpdir(), 'gui-symlink-probe-'))
  try {
    const target = join(dir, 'target')
    writeFileSync(target, '')
    symlinkSync(target, join(dir, 'link'))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false
    throw error
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export const CAN_SYMLINK_FILES = probeFileSymlinks()

if (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false' && !CAN_SYMLINK_FILES) {
  throw new Error(
    'Expected file symlink support in CI so planted-link security tests are never skipped.',
  )
}

/**
 * Links directory `path` to `target`. On Windows, creates a directory junction (which works
 * without elevation and still exercises real reparse-point resolution) with an absolute target
 * resolved relative to `path`'s parent, matching POSIX relative symlink semantics.
 */
export function linkDirSync(target: string, path: string): void {
  if (process.platform === 'win32') {
    symlinkSync(resolve(dirname(path), target), path, 'junction')
  } else {
    symlinkSync(target, path)
  }
}

/** Async version of `linkDirSync`. */
export async function linkDir(target: string, path: string): Promise<void> {
  if (process.platform === 'win32') {
    await symlink(resolve(dirname(path), target), path, 'junction')
  } else {
    await symlink(target, path)
  }
}

/** Removes a directory link created by `linkDirSync` without touching its target. */
export function unlinkDirSync(path: string): void {
  if (process.platform === 'win32') rmdirSync(path)
  else unlinkSync(path)
}
