/** What a server bound to every address may say it's at. */
const EVERY_ADDRESS = new Set(['0.0.0.0', '[::]'])

/**
 * The address a phone opens for the app at `url`: the one the web preview shows. A simulator is
 * on this machine's network, and a dev server may refuse an origin that isn't its own.
 */
export function deviceUrl(url: string): string {
  const parsed = new URL(url)
  if (!EVERY_ADDRESS.has(parsed.hostname)) return url
  parsed.hostname = 'localhost'
  return parsed.toString()
}
