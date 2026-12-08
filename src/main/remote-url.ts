import { isIP } from 'node:net'
import { isLoopback } from './loopback'
import { validateTailscaleHost } from './tailscale'

/**
 * Strict URL validation for remote preview tabs (`gui_open_url`).
 *
 * Only accepts `http:` and `https:` URLs without embedded credentials targeting:
 *  1. Loopback: `localhost`, `127.0.0.1`, `[::1]`
 *  2. Tailscale MagicDNS names: `*.ts.net`
 *  3. Tailscale CGNAT IPv4: `100.64.0.0/10` (strict 4-octet decimal, no shorthand/octal/hex)
 *  4. Tailscale ULA IPv6: `fd7a:115c:a1e0::/48`
 */

export interface RemotePreviewUrl {
  /** Normalized full URL (`URL.href`) */
  url: string
  /** Exact origin (`scheme://host[:port]`) */
  origin: string
  /** Display host (`host[:port]`) */
  host: string
  /** True for Tailscale destinations (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`) */
  isTailscale: boolean
}

const HTTP_SCHEME = /^https?:\/\//i
const STRICT_IPV4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
const HEX_GROUP = /^[0-9a-f]{1,4}$/i
const DIGITS = /^\d{1,5}$/
/** Single DNS label eligible for Tailscale MagicDNS short-name expansion (e.g. `mbp-strive`). */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const NUMERIC_OR_HEX_HOST = /^(?:\d+|0x[0-9a-f]+)$/i

const INVALID_REMOTE_URL =
  'Only http(s) URLs on localhost, 127.0.0.1, [::1], or a Tailscale address (*.ts.net, 100.64.0.0/10, fd7a:115c:a1e0::/48) are allowed.'

export interface ParseRemoteUrlOptions {
  /**
   * This machine's Tailscale MagicDNS host (e.g. `mac-studio.tail1234.ts.net`). When provided,
   * bare MagicDNS short names (e.g. `http://mbp-strive:4000/`) expand to `<host>.<tailnet>.ts.net`.
   */
  tailscaleHost?: string | null
}

function tailnetSuffixOf(tailscaleHost?: string | null): string | null {
  if (!tailscaleHost) return null
  const valid = validateTailscaleHost(tailscaleHost)
  if (!valid) return null
  const dot = valid.indexOf('.')
  return dot > 0 ? valid.slice(dot) : null
}

function parseIpv6Groups(address: string): number[] | null {
  if (!address || address.includes('%') || address.includes('.')) return null
  const parts = address.split('::')
  if (parts.length > 2) return null
  const left = parts[0] ? parts[0].split(':') : []
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  if (
    !left.every((group) => HEX_GROUP.test(group)) ||
    !right.every((group) => HEX_GROUP.test(group))
  ) {
    return null
  }
  const missing = 8 - left.length - right.length
  if (parts.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right].map((part) =>
    Number.parseInt(part, 16),
  )
  return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff)
    ? groups
    : null
}

function isTailscaleCgnatIpv4(rawHost: string): boolean {
  const match = STRICT_IPV4.exec(rawHost)
  if (!match) return false
  const octets = match.slice(1, 5).map(Number)
  if (octets.some((octet) => octet < 0 || octet > 255)) return false
  const [a, b] = octets
  return a === 100 && b >= 64 && b <= 127
}

function isTailscaleUlaIpv6(rawHost: string): boolean {
  if (!rawHost.startsWith('[') || !rawHost.endsWith(']')) return false
  const inner = rawHost.slice(1, -1)
  if (isIP(inner) !== 6) return false
  const groups = parseIpv6Groups(inner)
  if (!groups) return false
  return groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0
}

/**
 * Extracts the raw host from an `http://` or `https://` URL before `new URL()` can normalize
 * shorthand, octal, hex, or integer IP representations or strip backslashes.
 */
function extractRawAuthorityHost(input: string): string {
  if (!HTTP_SCHEME.test(input)) throw new Error(INVALID_REMOTE_URL)
  const afterScheme = input.slice(input.indexOf('://') + 3)
  // Reject backslashes before path delimiters so WHATWG URL normalization can't shift authority.
  const end = afterScheme.search(/[/?#\\]/)
  const authority = end === -1 ? afterScheme : afterScheme.slice(0, end)
  if (!authority) throw new Error(INVALID_REMOTE_URL)
  if (authority.includes('@'))
    throw new Error('Remote preview URLs must not include a username or password.')
  if (/[\s\p{Cc}]/u.test(authority)) throw new Error(INVALID_REMOTE_URL)

  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) throw new Error(INVALID_REMOTE_URL)
    const rawHost = authority.slice(0, close + 1)
    const rest = authority.slice(close + 1)
    if (rest) {
      if (!rest.startsWith(':')) throw new Error(INVALID_REMOTE_URL)
      const portText = rest.slice(1)
      if (!DIGITS.test(portText)) throw new Error(INVALID_REMOTE_URL)
    }
    return rawHost
  }

  const colon = authority.indexOf(':')
  if (colon === -1) return authority
  if (authority.indexOf(':', colon + 1) !== -1) throw new Error(INVALID_REMOTE_URL)
  const rawHost = authority.slice(0, colon)
  const portText = authority.slice(colon + 1)
  if (!rawHost || !DIGITS.test(portText)) throw new Error(INVALID_REMOTE_URL)
  return rawHost
}

/**
 * Parses and strictly validates a remote preview URL. Throws a descriptive error if rejected.
 */
export function parseRemotePreviewUrl(
  input: string,
  options?: ParseRemoteUrlOptions,
): RemotePreviewUrl {
  if (typeof input !== 'string') throw new Error(INVALID_REMOTE_URL)
  const trimmed = input.trim()
  if (!trimmed || /[\r\n\t]/.test(trimmed)) throw new Error(INVALID_REMOTE_URL)

  const rawHost = extractRawAuthorityHost(trimmed)
  const lowerHost = rawHost.toLowerCase()

  let isTailscale = false
  let normalizedTailscaleHost: string | null = null

  if (lowerHost === 'localhost' || lowerHost === '127.0.0.1' || lowerHost === '[::1]') {
    isTailscale = false
  } else if (isTailscaleCgnatIpv4(rawHost)) {
    isTailscale = true
  } else if (isTailscaleUlaIpv6(rawHost)) {
    isTailscale = true
  } else {
    let tsHost = validateTailscaleHost(rawHost)
    if (!tsHost && DNS_LABEL.test(rawHost) && !NUMERIC_OR_HEX_HOST.test(rawHost)) {
      const suffix = tailnetSuffixOf(options?.tailscaleHost)
      if (suffix) tsHost = validateTailscaleHost(`${lowerHost}${suffix}`)
    }
    if (!tsHost) throw new Error(INVALID_REMOTE_URL)
    isTailscale = true
    normalizedTailscaleHost = tsHost
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(INVALID_REMOTE_URL)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(INVALID_REMOTE_URL)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Remote preview URLs must not include a username or password.')
  }
  if (parsed.origin === 'null') throw new Error(INVALID_REMOTE_URL)

  // Normalize trailing dot on valid *.ts.net FQDNs so origin/host stay canonical.
  if (normalizedTailscaleHost && parsed.hostname !== normalizedTailscaleHost) {
    parsed.hostname = normalizedTailscaleHost
  }

  // Re-verify post-parse hostname to guard against any parser discrepancy.
  if (isTailscale) {
    if (normalizedTailscaleHost) {
      if (parsed.hostname !== normalizedTailscaleHost) throw new Error(INVALID_REMOTE_URL)
    } else if (isTailscaleCgnatIpv4(rawHost)) {
      if (parsed.hostname !== rawHost) throw new Error(INVALID_REMOTE_URL)
    } else if (!isTailscaleUlaIpv6(parsed.hostname)) {
      throw new Error(INVALID_REMOTE_URL)
    }
  } else if (
    parsed.hostname !== 'localhost' &&
    parsed.hostname !== '127.0.0.1' &&
    parsed.hostname !== '[::1]'
  ) {
    throw new Error(INVALID_REMOTE_URL)
  }

  return {
    url: parsed.href,
    origin: parsed.origin,
    host: parsed.host,
    isTailscale,
  }
}

/**
 * Whether `url` is allowed as the previewed app page:
 * - For a remote preview tab (`remoteOrigin` set): ONLY http(s) URLs with exact origin equality.
 * - For a local project/canvas (`remoteOrigin` unset): strictly loopback (`isLoopback`).
 */
export function isAllowedAppUrl(url: string | undefined, remoteOrigin?: string | null): boolean {
  if (!url) return false
  if (remoteOrigin) {
    try {
      const parsed = new URL(url)
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.origin === remoteOrigin
      )
    } catch {
      return false
    }
  }
  return isLoopback(url)
}
