const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
const UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
]

/** "12s", "2m 5s", "1h 3m", "2d 4h"; null under a second or when it isn't known. */
export function duration(ms: number | null) {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  const seconds = Math.round(ms / 1000)
  if (seconds < 1) return null
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/** "5 minutes ago", "yesterday", "in 2 hours": when a chat's last message was sent. */
export function timeAgo(at: number) {
  if (!Number.isFinite(at) || at <= 0) return ''
  const seconds = (Date.now() - at) / 1000
  const abs = Math.abs(seconds)
  const sign = seconds >= 0 ? -1 : 1
  for (const [unit, size] of UNITS) {
    if (abs >= size) return RELATIVE.format(sign * Math.floor(abs / size), unit)
  }
  return 'just now'
}
