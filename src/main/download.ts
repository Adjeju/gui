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

/** The server wasn't reached, or went quiet. */
export class NoConnection extends Error {}

/** Whether an address may be asked: the one given (`from` is null), or one `from` redirects to */
export type MayFetch = (url: URL, from: URL | null) => boolean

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
    mayFetch?: MayFetch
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
  const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>)
  const out = createWriteStream(file, { mode: 0o600 })
  // One that fails ends the others, with errors of their own.
  let failed: unknown = null
  for (const stream of [body, meter, out])
    stream.once('error', () => {
      failed ??= stream
    })
  try {
    await pipeline(body, meter, out, { signal: AbortSignal.any([signal, stalled.signal]) })
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) {
      throw new NoConnection(
        'The download stopped responding. Check your connection and try again.',
      )
    }
    throw failed === body && !signal.aborted ? lost(error) : error
  } finally {
    clearTimeout(stall)
  }
  return hash.digest(encoding)
}

/** What's at `url`, which may not redirect: at most `maxBytes` of text. */
export async function downloadText(
  url: string,
  { what, signal, maxBytes }: { what: string; signal: AbortSignal; maxBytes: number },
): Promise<string> {
  const response = await follow(new URL(url), what, (_url, from) => from === null, signal)
  if (!response.ok || !response.body) {
    throw new Error(`Couldn't download ${what} (${response.status}).`)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  for (let received = 0; ; ) {
    const { done, value } = await reader.read().catch((error: unknown) => {
      throw signal.aborted ? error : lost(error)
    })
    if (done) return Buffer.concat(chunks).toString('utf8')
    received += value.length
    if (received > maxBytes) {
      await reader.cancel()
      throw new Error(`Couldn't download ${what}: it's larger than expected.`)
    }
    chunks.push(value)
  }
}

const lost = (cause: unknown) =>
  new NoConnection(cause instanceof Error ? cause.message : String(cause), { cause })

const MAX_REDIRECTS = 5

/** The answer at `url`, through redirects `mayFetch` allows. */
async function follow(
  url: URL,
  what: string,
  mayFetch: MayFetch,
  signal: AbortSignal,
): Promise<Response> {
  let at = url
  let from: URL | null = null
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    if (!mayFetch(at, from)) break
    const response: Response = await fetch(at, { signal, redirect: 'manual' }).catch(
      (error: unknown) => {
        throw signal.aborted ? error : lost(error)
      },
    )
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) return response
    await response.body?.cancel()
    from = at
    at = new URL(location, at)
  }
  throw new Error(`Couldn't download ${what}: it's somewhere else than expected.`)
}
