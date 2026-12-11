import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

// Gui's own files are written whole to a temp file beside them, flushed to disk, and renamed
// over the old one: a crash or power loss leaves the old file or the new one, never a
// truncated mix. Owner-only, like everything else in Gui's data folder.

/** A fresh name beside `file`; the rename is what replaces it. */
const tempFile = (file: string) => `${file}.${randomBytes(6).toString('hex')}.tmp`

/**
 * Writes `text` to a new, flushed temp file beside `file` and returns its path. With `reuse`,
 * for a caller that writes one at a time, the temp file has the same name every time: one
 * that quitting mid-write left behind is replaced by the next write instead of staying.
 */
export async function writeTemp(file: string, text: string, reuse = false): Promise<string> {
  const tmp = reuse ? `${file}.tmp` : tempFile(file)
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const handle = await open(tmp, reuse ? 'w' : 'wx', 0o600)
    try {
      await handle.writeFile(text)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return tmp
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RETRY_DELAYS_MS = [10, 20, 40, 80, 160]
let waitBuffer: Int32Array | null = null

export interface ReplaceFileOptions {
  /**
   * Checked immediately before each rename attempt (including retries). Returning `false`
   * stops without renaming and resolves to `false` so a stale retry never overwrites newer state.
   */
  shouldCommit?: () => boolean | Promise<boolean>
  /** Override rename (a stub in tests). */
  rename?: (from: string, to: string) => Promise<void> | void
  /**
   * Rename synchronously, so nothing runs between `shouldCommit` and the rename. Retries still
   * wait without blocking. Quit and other fully synchronous callers use `replaceFileSync`.
   */
  sync?: boolean
  /** Override `process.platform` (for tests). */
  platform?: NodeJS.Platform
  /** Override retry delays in ms (for tests). */
  delays?: readonly number[]
}

export interface ReplaceFileSyncOptions {
  /** Override `renameSync` (for tests). */
  rename?: (from: string, to: string) => void
  /** Override `process.platform` (for tests). */
  platform?: NodeJS.Platform
  /** Override retry delays in ms (for tests). */
  delays?: readonly number[]
}

function isWindowsSharingError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && RETRY_CODES.has(code)
}

/**
 * Replaces `to` with `from`. On Windows, `MoveFileExW` transiently throws EPERM/EACCES/EBUSY
 * when a concurrent reader or antivirus scanner briefly holds either path.
 * Returns `true` when renamed, or `false` if `shouldCommit` returned `false`.
 */
export async function replaceFile(
  from: string,
  to: string,
  options: ReplaceFileOptions = {},
): Promise<boolean> {
  const doRename = options.rename ?? (options.sync ? renameSync : rename)
  const platform = options.platform ?? process.platform
  const delays = options.delays ?? RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    if (options.shouldCommit) {
      const allowed = options.shouldCommit()
      if (!(allowed instanceof Promise ? await allowed : allowed)) return false
    }
    try {
      const result = doRename(from, to)
      if (result instanceof Promise) await result
      return true
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isWindowsSharingError(error, platform)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** Synchronous version of `replaceFile`, strictly for quit/shutdown paths. */
export function replaceFileSync(from: string, to: string, options: ReplaceFileSyncOptions = {}) {
  const doRename = options.rename ?? renameSync
  const platform = options.platform ?? process.platform
  const delays = options.delays ?? RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      doRename(from, to)
      return
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isWindowsSharingError(error, platform)) throw error
      waitBuffer ??= new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(waitBuffer, 0, 0, delay)
    }
  }
}

export async function writeFileAtomic(file: string, text: string, options?: ReplaceFileOptions) {
  const tmp = await writeTemp(file, text)
  try {
    const committed = await replaceFile(tmp, file, options)
    if (!committed) await rm(tmp, { force: true }).catch(() => undefined)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

export function writeFileAtomicSync(file: string, text: string, options?: ReplaceFileSyncOptions) {
  const tmp = tempFile(file)
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      writeSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    replaceFileSync(tmp, file, options)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Where an unreadable file goes, so the next write can't replace what might still be
 * recovered from it.
 */
export const asidePath = (file: string) =>
  `${file.replace(/\.json$/, '')}.corrupt-${Date.now()}.json`
