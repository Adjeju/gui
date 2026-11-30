import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

const DOWNLOAD_STALL_MS = 60_000

export interface DownloadProgress {
  received: number
  /** null when the server doesn't say */
  total: number | null
}

/** Downloads under way */
let downloads = 0

/** Whether anything is downloading. */
export function downloading() {
  return downloads > 0
}

/**
 * Downloads `url` to `file` (readable only by the user), reporting progress, and returns
 * the file's `algorithm` digest in `encoding` for the caller to check against its pin.
 * Gives up when no bytes arrive for a minute. `what` names it in errors ("Node.js").
 */
export async function download(...args: Parameters<typeof downloadFile>): Promise<string> {
  downloads++
  try {
    return await downloadFile(...args)
  } finally {
    downloads--
  }
}

async function downloadFile(
  url: string,
  file: string,
  {
    what,
    algorithm,
    encoding,
    onProgress,
    signal,
    maxBytes = Number.POSITIVE_INFINITY,
    mayFetch = () => true,
  }: {
    what: string
    algorithm: 'sha256' | 'sha512'
    encoding: 'hex' | 'base64'
    onProgress: (progress: DownloadProgress) => void
    signal: AbortSignal
    /** A longer file is refused. */
    maxBytes?: number
    /** Whether an address may be asked: the file's, and each it redirects to */
    mayFetch?: (url: URL) => boolean
  },
): Promise<string> {
  const response = await follow(new URL(url), what, mayFetch, signal)
  if (!response.ok || !response.body) {
    throw new Error(`Couldn't download ${what} (${response.status}).`)
  }
  const length = Number(response.headers.get('content-length'))
  const total = Number.isFinite(length) && length > 0 ? length : null
  const tooLarge = () => new Error(`Couldn't download ${what}: it's larger than expected.`)
  if (total !== null && total > maxBytes) {
    await response.body.cancel()
    throw tooLarge()
  }
  const hash = createHash(algorithm)
  let received = 0
  let stall: NodeJS.Timeout | undefined
  const stalled = new AbortController()
  const resetStall = () => {
    clearTimeout(stall)
    stall = setTimeout(() => stalled.abort(), DOWNLOAD_STALL_MS)
  }
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk)
      received += chunk.length
      if (received > maxBytes) return callback(tooLarge())
      resetStall()
      onProgress({ received, total })
      callback(null, chunk)
    },
  })
  resetStall()
  try {
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      meter,
      createWriteStream(file, { mode: 0o600 }),
      { signal: AbortSignal.any([signal, stalled.signal]) },
    )
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) {
      throw new Error('The download stopped responding. Check your connection and try again.')
    }
    throw error
  } finally {
    clearTimeout(stall)
  }
  return hash.digest(encoding)
}

const MAX_REDIRECTS = 5

/** The answer at `url`, through redirects `mayFetch` allows. */
async function follow(
  url: URL,
  what: string,
  mayFetch: (url: URL) => boolean,
  signal: AbortSignal,
): Promise<Response> {
  let at = url
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    if (!mayFetch(at)) break
    const response = await fetch(at, { signal, redirect: 'manual' })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) return response
    await response.body?.cancel()
    at = new URL(location, at)
  }
  throw new Error(`Couldn't download ${what}: it's somewhere else than expected.`)
}
