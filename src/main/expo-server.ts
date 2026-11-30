import { realpath } from 'node:fs/promises'
import { request } from 'node:http'
import { portOpen } from './ports'

/**
 * What an Expo project's server is started with: it opens nothing, asks nothing and hears hot
 * reload (which `CI` turns off), and `localhost` is 127.0.0.1, the one Expo Go can reach.
 */
export const EXPO_ENV: Record<string, string | undefined> = {
  CI: undefined,
  EXPO_UNSTABLE_HEADLESS: '1',
  EXPO_NO_TELEMETRY: '1',
  NODE_OPTIONS: '--dns-result-order=ipv4first',
}

/** The port Expo takes by default, and how far to look for a free one after it */
const FIRST_PORT = 8081
const PORTS = 200
const ASK_MS = 3000

/** Handed out to servers that run, or may not have bound theirs yet */
const taken = new Set<number>()

/**
 * A free port for an Expo server, until `release`: on a taken one the CLI stops at a question.
 */
export async function takeExpoPort(
  open: typeof portOpen = portOpen,
): Promise<{ port: number; release: () => void }> {
  for (let port = FIRST_PORT; port < FIRST_PORT + PORTS; port++) {
    if (taken.has(port)) continue
    taken.add(port)
    const busy = (await open('127.0.0.1', port)) || (await open('::1', port))
    if (!busy) return { port, release: () => void taken.delete(port) }
    taken.delete(port)
  }
  throw new Error('no free port')
}

/** The project's folder as the Expo server at `port` names it; null when none answers there. */
function packagerAt(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/status', timeout: ASK_MS },
      (response) => {
        let body = ''
        response.on('data', (chunk) => {
          if (body.length < 100) body += chunk
        })
        response.on('error', () => resolve(null))
        response.on('end', () => {
          const root = response.headers['x-react-native-project-root']
          const running = body.trim() === 'packager-status:running'
          resolve(running ? String(root ?? '') : null)
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
    req.end()
  })
}

const real = (path: string) => realpath(path).catch(() => path)

/** Whether an Expo server answers at `port`: with `root`, that project's. */
export async function expoServerAt(port: number, root?: string): Promise<boolean> {
  const named = await packagerAt(port)
  if (named === null || root === undefined) return named !== null
  const wanted = await real(root)
  if ((await real(named)) === wanted) return true
  // A header holds no other letters than ASCII's: a server may escape them.
  try {
    return (await real(decodeURI(named))) === wanted
  } catch {
    return false
  }
}
