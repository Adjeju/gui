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

function isWindowsSharingError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && RETRY_CODES.has(code)
}

/**
 * Replaces `to` with `from`. On Windows, `MoveFileExW` transiently throws EPERM/EACCES/EBUSY
 * when a concurrent reader or antivirus scanner briefly holds either path.
 */
export async function replaceFile(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isWindowsSharingError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** Synchronous version of `replaceFile`, for shutdown and atomic commits with no async gap. */
export function replaceFileSync(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isWindowsSharingError(error)) throw error
      waitBuffer ??= new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(waitBuffer, 0, 0, delay)
    }
  }
}

export async function writeFileAtomic(file: string, text: string) {
  const tmp = await writeTemp(file, text)
  try {
    await replaceFile(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

export function writeFileAtomicSync(file: string, text: string) {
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
    replaceFileSync(tmp, file)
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
