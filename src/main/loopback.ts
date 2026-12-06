const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

/** An http(s) URL on this machine: the only pages Gui treats as the user's own app. */
export function isLoopback(url: string | undefined) {
  if (!url) return false
  try {
    const { protocol, hostname } = new URL(url)
    return (
      /^https?:$/.test(protocol) &&
      (LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost'))
    )
  } catch {
    return false
  }
}

/** Loopback addresses Gui pins a preview to when `localhost` would reach another server. */
const PINNED_HOSTS = new Set(['127.0.0.1', '[::1]'])

/**
 * The Origin to send for a request from a preview pinned to 127.0.0.1 or [::1] (see
 * DevServer's `pinnedUrl`) to Next.js's dev-only resources (`/_next/…`, `/__nextjs…`): the same
 * page as `localhost`. Next.js 16 refuses those, its HMR socket included, to any origin but
 * localhost unless the project lists it in `allowedDevOrigins`, so the page never hydrates.
 * Only exact same-origin requests (matching normalized scheme, host, port, and initiator) are
 * rewritten; null leaves the Origin as it is.
 */
export function nextDevOrigin(
  url: string,
  origin: string | undefined,
  initiatorOrigin: string | undefined,
  expectedOrigin: string | undefined,
): string | null {
  if (!origin || !initiatorOrigin || !expectedOrigin) return null
  try {
    const target = new URL(url)
    const from = new URL(origin)
    if (!PINNED_HOSTS.has(target.hostname)) return null
    if (!/^(https?|wss?):$/.test(target.protocol) || !/^https?:$/.test(from.protocol)) return null
    const targetHttpProtocol =
      target.protocol === 'ws:' ? 'http:' : target.protocol === 'wss:' ? 'https:' : target.protocol
    const normalizedTargetOrigin = `${targetHttpProtocol}//${target.host}`
    if (from.origin !== normalizedTargetOrigin) return null
    if (initiatorOrigin !== from.origin) return null
    if (expectedOrigin !== from.origin) return null
    if (!target.pathname.includes('/_next/') && !target.pathname.includes('/__nextjs')) return null
    return `${from.protocol}//localhost${from.port ? `:${from.port}` : ''}`
  } catch {
    return null
  }
}
