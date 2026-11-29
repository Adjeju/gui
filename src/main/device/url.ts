import { portOf } from '../app-address'
import { portOpen } from '../ports'

const LOCAL_NAMES = new Set(['localhost', '0.0.0.0'])

/**
 * The address a phone opens for the app at `url`: by number, since `localhost` on a phone may
 * be looked up differently from here. 127.0.0.1, unless the server only answers on ::1 (Vite's
 * default on a Mac). A host the dev server already pinned stays.
 */
export async function deviceUrl(url: string): Promise<string> {
  const parsed = new URL(url)
  if (!LOCAL_NAMES.has(parsed.hostname)) return url
  const port = portOf(url)
  const only6 = !(await portOpen('127.0.0.1', port)) && (await portOpen('::1', port))
  parsed.hostname = only6 ? '[::1]' : '127.0.0.1'
  return parsed.toString()
}
