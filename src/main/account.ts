import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import {
  type AccountErrorCode,
  type AccountProfile,
  type AccountState,
  invalidatesAccountSession,
} from '../shared/account'
import { track } from './analytics'
import type { SignInResult } from './analytics-queue'
import { replaceFile } from './atomic-file'
import { openExternal } from './desktop-open'
import { officialBuild } from './official-build'
import { secureStorageProblem } from './secure-storage'

declare const __GUI_ACCOUNTS_URL__: string

/** `change`: signed in or out. Main opens what waited for an account, and tells the pages. */
export const accountEvents = new EventEmitter<{ change: [] }>()

/**
 * The Gui session, encrypted with the Keychain. Named for GitHub, Gui's first sign-in, and
 * kept so: those sessions became Gui accounts on the service and still work.
 */
const sessionFile = () => join(app.getPath('userData'), 'github-session')

export function serviceUrl() {
  const value = !app.isPackaged
    ? (process.env.GUI_ACCOUNTS_URL ?? __GUI_ACCOUNTS_URL__)
    : __GUI_ACCOUNTS_URL__
  if (!value) throw new Error('Gui accounts are not configured in this build yet.')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('Invalid account service address.')
  if (
    url.protocol !== 'https:' &&
    !(
      url.protocol === 'http:' &&
      !app.isPackaged &&
      ['localhost', '127.0.0.1'].includes(url.hostname)
    )
  )
    throw new Error('The account service requires HTTPS.')
  return url.origin
}

function configured() {
  try {
    serviceUrl()
    return true
  } catch {
    return false
  }
}

/**
 * Read from the file alone, so the start screen knows at once and without a Keychain prompt.
 * Only official releases require an account; a build from source can still sign in from
 * Settings. Unpackaged builds started with GUI_ACCOUNT_REQUIRED=1 (the account tests) ask too.
 */
export function accountState(): AccountState {
  const service = configured()
  return {
    configured: service,
    required:
      service && (officialBuild || (!app.isPackaged && process.env.GUI_ACCOUNT_REQUIRED === '1')),
    signedIn: existsSync(sessionFile()),
  }
}

/** Whether Gui waits for an account before opening projects. */
export function mustSignIn() {
  const state = accountState()
  return state.required && !state.signedIn
}

export async function savedSession(): Promise<string | null> {
  try {
    // Opening Projects should not ask for Keychain access before the user has signed in.
    const encrypted = await readFile(sessionFile())
    if (!safeStorage.isEncryptionAvailable()) return null
    return safeStorage.decryptString(encrypted)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error("Couldn't unlock your Gui account. Sign out and sign in again.")
  }
}

let sessionEpoch = 0

async function saveSession(token: string, shouldCommit?: () => boolean): Promise<boolean> {
  await mkdir(app.getPath('userData'), { recursive: true, mode: 0o700 })
  const temporary = `${sessionFile()}.${randomUUID()}`
  const epoch = ++sessionEpoch
  let committed = false
  try {
    await writeFile(temporary, safeStorage.encryptString(token), { mode: 0o600 })
    committed = await replaceFile(temporary, sessionFile(), {
      shouldCommit: () => epoch === sessionEpoch && (shouldCommit?.() ?? true),
    })
  } finally {
    await rm(temporary, { force: true })
  }
  if (!committed) return false
  if (epoch !== sessionEpoch || (shouldCommit && !shouldCommit())) {
    if (epoch === sessionEpoch) await forgetSession()
    return false
  }
  accountEvents.emit('change')
  return true
}

async function forgetSession() {
  const had = existsSync(sessionFile())
  await rm(sessionFile(), { force: true })
  if (had) accountEvents.emit('change')
}

export class AccountError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: AccountErrorCode,
  ) {
    super(message)
  }
}

/** A call to the account service. A session it no longer knows is forgotten here. */
export async function request<T>(
  path: string,
  token?: string | null,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${serviceUrl()}${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  // A proxy or Cloudflare error page isn't JSON; it still fails as the status says.
  const result = (
    response.ok ? await response.json() : await response.json().catch(() => ({}))
  ) as T & { error?: string; code?: AccountErrorCode }
  if (!response.ok) {
    // Sign-in calls carry the attempt's token, not the session.
    if (token && invalidatesAccountSession(response.status, result.code, path))
      await forgetSession()
    throw new AccountError(
      response.status,
      result.error ?? "Couldn't reach Gui accounts. Try again.",
      result.code,
    )
  }
  return result
}

export async function getAccount(): Promise<AccountProfile | null> {
  if (!configured()) return null
  const token = await savedSession()
  if (!token) return null
  try {
    return (await request<{ account: AccountProfile }>('/account', token)).account
  } catch (error) {
    if (error instanceof AccountError && error.status === 401) return null
    throw error
  }
}

export async function setAccountUpdates(updates: boolean) {
  await request('/account/updates', await savedSession(), 'POST', { updates })
}

export async function signOut() {
  await cancelSignIn()
  const token = await savedSession().catch(() => null)
  try {
    if (token) await request('/logout', token, 'POST')
  } finally {
    await forgetSession()
  }
}

// ── Signing in ──────────────────────────────────────────────────────────────────────────
//
// Gui listens on a loopback port and opens the browser on the service; WorkOS AuthKit (or
// GitHub, to connect it) sends the browser back to that port with a one-time code, which Gui
// trades, with the attempt's own token, for a session. A sign-in link opened by someone else
// can't sign this Gui in: their browser comes back to their own computer.

interface Attempt {
  token: string
  id: string
  /** Adding GitHub to the signed-in account, rather than signing in */
  link: boolean
  /** True once a `/callback` with a code has started exchanging/saving for this attempt */
  claimed: boolean
  server: Server
  done: Promise<void>
  settle: (error?: Error) => void
}
let current: Attempt | null = null
let starting: Promise<Attempt> | null = null

export const CANCELLED = 'Sign-in was cancelled.'
const EXPIRED = 'Sign-in expired. Try again.'

/** How a Gui sign-in ended, for usage data (analytics-queue.ts `SIGN_IN_RESULTS`). */
function signInResult(error?: Error): SignInResult {
  if (!error) return 'done'
  if (error.message === CANCELLED) return 'cancelled'
  return error.message === EXPIRED ? 'expired' : 'failed'
}

function listen(server: Server) {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address === 'object') resolve(address.port)
      else reject(new Error("Couldn't start signing in."))
    })
  })
}

/** The page the browser lands on, back from the service. */
function landing(res: ServerResponse, status: number, title: string, detail: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  })
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${title}</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1.5rem}h1{font-size:1.375rem;margin:0 0 .5rem}p{margin:0;color:color-mix(in srgb,currentColor 70%,transparent)}</style></head><body><h1>${title}</h1><p>${detail}</p></body></html>`,
  )
}

async function onLoopback(attempt: Attempt, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const code = url.searchParams.get('code')
  if (req.method !== 'GET' || url.pathname !== '/callback' || !code)
    return landing(res, 404, 'Not found', 'Go back to Gui.')
  if (current !== attempt || attempt.claimed)
    return landing(res, 410, 'This sign-in ended', 'Go back to Gui and try again.')
  attempt.claimed = true
  try {
    const { session } = await request<{ session: string | null }>(
      '/auth/token',
      attempt.token,
      'POST',
      { code },
    )
    if (current !== attempt) throw new Error('This sign-in ended.')
    if (session) {
      const saved = await saveSession(session, () => current === attempt)
      if (!saved || current !== attempt) throw new Error('This sign-in ended.')
    }
    landing(
      res,
      200,
      attempt.link ? 'GitHub is connected' : 'You’re signed in to Gui',
      'You can close this tab and go back to Gui.',
    )
    attempt.settle()
  } catch (error) {
    landing(res, 400, 'Sign-in didn’t finish', 'Go back to Gui and try again.')
    attempt.settle(error instanceof Error ? error : new Error(String(error)))
  }
}

/** Whether a sign-in is under way, waiting for the browser to come back. */
export function signingIn() {
  return current !== null || starting !== null
}

/** The sign-in under way, or a new one. Opening the browser again keeps the same one. */
async function begin(link: boolean): Promise<Attempt> {
  if (current?.link === link) return current
  if (starting) await starting.catch(() => undefined)
  if (current?.link === link) return current
  await cancelSignIn()
  const problem = secureStorageProblem(process.platform, safeStorage.isEncryptionAvailable(), () =>
    safeStorage.getSelectedStorageBackend(),
  )
  if (problem) {
    if (!link) track('signed_in', { result: 'no_keyring' })
    throw new Error(problem)
  }
  starting = (async () => {
    const server = createServer()
    try {
      const port = await listen(server)
      const session = link ? await savedSession() : null
      if (link && !session) throw new Error('Sign in to Gui first.')
      const result = await request<{ attempt: string; id: string; expiresAt: number }>(
        '/auth/start',
        session,
        'POST',
        { port },
      )
      let settle: (error?: Error) => void = () => undefined
      const done = new Promise<void>((resolve, reject) => {
        settle = (error) => (error ? reject(error) : resolve())
      })
      // Nothing may be waiting on it yet.
      done.catch(() => undefined)
      const attempt: Attempt = {
        token: result.attempt,
        id: result.id,
        link,
        claimed: false,
        server,
        done,
        settle,
      }
      const expiry = setTimeout(
        () => attempt.settle(new Error(EXPIRED)),
        Math.max(0, result.expiresAt - Date.now()),
      )
      // Only the first settle finds it current: a late callback or cancel isn't counted again.
      attempt.settle = (error) => {
        if (current === attempt) {
          current = null
          if (!link) track('signed_in', { result: signInResult(error) })
        }
        clearTimeout(expiry)
        server.close()
        settle(error)
      }
      server.on('request', (req, res) => void onLoopback(attempt, req, res))
      current = attempt
      return attempt
    } catch (error) {
      server.close()
      if (!link) track('signed_in', { result: 'failed' })
      throw error
    }
  })()
  try {
    return await starting
  } finally {
    starting = null
  }
}

/** Opens AuthKit in the browser; resolves once Gui is signed in. */
export async function signIn() {
  const attempt = await begin(false)
  await openExternal(`${serviceUrl()}/signin/workos?a=${attempt.id}`)
  return attempt.done
}

/** Adds GitHub to the signed-in account. */
export async function connectGitHub() {
  const attempt = await begin(true)
  await openExternal(`${serviceUrl()}/signin/github?a=${attempt.id}`)
  return attempt.done
}

export async function cancelSignIn() {
  const attempt = current
  if (!attempt) return
  attempt.settle(new Error(CANCELLED))
  await request('/auth/cancel', attempt.token, 'POST').catch(() => undefined)
}
