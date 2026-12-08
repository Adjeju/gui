import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { chmod, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { app, clipboard } from 'electron'
import {
  outsideSetup,
  tailscaleServeCommand,
  tailscaleServeOffCommand,
} from '../shared/outside-setup'
import type { OutsideAgentsState, OutsideClient } from '../shared/types'
import { mustSignIn } from './account'
import { writeFileAtomic } from './atomic-file'
import {
  noOpenTab,
  type OpenOutsideTab,
  OUTSIDE_MCP_PORT,
  type OutsideOpener,
  type OutsideTarget,
  type RunningOutsideServer,
  startOutsideMcpServer,
} from './outside-mcp'
import { getPrefs, setPrefs } from './prefs'
import { getShellEnv } from './shell-env'
import {
  checkTailscaleServe,
  detectTailscaleInfo,
  startTailscaleServe,
  stopTailscaleServe,
  stopTailscaleServeSync,
} from './tailscale'
import { allTabs, allWindows, lastFocusedWindow } from './window'

// "Let other agents use Gui" (Settings → Agents): Gui's tools for agents the user runs outside
// Gui, on a fixed loopback port (outside-mcp.ts), only while the setting is on. The token is a
// file in Gui's data folder, owner-only, kept across launches so the setup the user pasted
// keeps working; a new one replaces it. Not the Keychain, which would ask the user for access.

const tokenFile = () => join(app.getPath('userData'), 'outside-agents-token')
/** Persisted per-userData Serve secret so dev and release builds never tear down each other's route. */
const serveSecretFile = () => join(app.getPath('userData'), 'outside-agents-serve-secret')

/**
 * The port, fixed. An unpackaged build started with GUI_E2E_OUTSIDE_MCP_PORT uses that one
 * instead, so a test doesn't meet the user's own Gui on it.
 */
function port() {
  const override = Number(process.env.GUI_E2E_OUTSIDE_MCP_PORT)
  return !app.isPackaged && Number.isInteger(override) && override > 0 ? override : OUTSIDE_MCP_PORT
}

let token: string | null = null
let tokenUpdate: Promise<string> | null = null
let server: RunningOutsideServer | null = null
let listenerStart: AbortController | null = null
let stopping = false
/** Why the server isn't listening while the setting is on (the port is taken) */
let error: string | null = null
/** Detected `*.ts.net` DNS name while Tailscale access is enabled; null otherwise */
let tailscaleHost: string | null = null
/** Detected Tailscale IPs for this machine (`Self.TailscaleIPs`) while Tailscale access is enabled */
let tailscaleIps: string[] = []
/** Detected Tailscale user login for this machine while Tailscale access is enabled; null otherwise */
let tailscaleUserLogin: string | null = null
/** Whether `tailscale serve` is currently proxying `port()` on this machine */
let tailscaleServeActive = false
/** Ownership survives a failed status probe or cleanup attempt. */
let serveOwnedByGui = false
let serveSecret: string | null = null
/** Secret persisted on disk for this userData instance; undefined until read once. */
let persistedServeSecret: string | null | undefined
let serveStart: AbortController | null = null
/** Error from auto-starting or auto-stopping `tailscale serve`, if any */
let tailscaleServeError: string | null = null
/** Last resolved login-shell env, kept for synchronous Serve teardown on app quit. */
let lastShellEnv: NodeJS.ProcessEnv | undefined
/** Starting and stopping happen one at a time, in the order asked. */
let queue: Promise<void> = Promise.resolve()
let onChange: () => void = () => {}
/** gui_open and gui_list (index.ts) */
let opener: OutsideOpener = {
  list: async () => [],
  open: () => Promise.reject(new Error('Gui is still starting. Try again in a moment.')),
}

async function readToken(): Promise<string | null> {
  try {
    const saved = (await readFile(tokenFile(), 'utf8')).trim()
    return /^[0-9a-f]{64}$/.test(saved) ? saved : null
  } catch {
    return null
  }
}

async function makeToken(): Promise<string> {
  const fresh = randomBytes(32).toString('hex')
  await writeFileAtomic(tokenFile(), fresh)
  // writeFileAtomic makes it owner-only; this keeps it so if the file was there before.
  await chmod(tokenFile(), 0o600)
  return fresh
}

function updateToken(update: () => Promise<string>): Promise<string> {
  const next = tokenUpdate ? tokenUpdate.then(update, update) : update()
  const pending = next
    .then((saved) => (token = saved))
    .finally(() => {
      if (tokenUpdate === pending) tokenUpdate = null
    })
  tokenUpdate = pending
  return pending
}

function currentToken(): Promise<string> {
  if (tokenUpdate) return tokenUpdate
  if (token) return Promise.resolve(token)
  return updateToken(async () => (await readToken()) ?? (await makeToken()))
}

/** The opening in the focused Gui window (or the one focused last), as a call comes in. */
function focusedTarget(): OutsideTarget | null {
  return lastFocusedWindow()?.activeTab.outsideTarget() ?? null
}

/** Look up any open tab across Gui's windows by its stable tab id without changing focus. */
function targetById(tabId: string): OutsideTarget | null {
  const tab = allTabs().find((each) => each.id === tabId)
  return tab?.outsideTarget() ?? null
}

/** Every open project or canvas tab across Gui's windows, marking the focused one. */
function openTargets(): OpenOutsideTab[] {
  const focused = lastFocusedWindow()?.activeTab
  const list: OpenOutsideTab[] = []
  for (const tab of allTabs()) {
    const target = tab.outsideTarget()
    if (!target) continue
    const unsentPicks = target.selectionCount ? target.selectionCount() : target.selection().length
    list.push({
      tabId: target.tabId,
      kind: target.kind,
      name: target.name,
      root: target.root,
      ...(target.url ? { url: target.url } : {}),
      focused: tab === focused,
      ...(unsentPicks > 0 ? { unsentPicks } : {}),
    })
  }
  return list
}

/**
 * Safely closes a tab opened by an outside agent (`gui_open` / `gui_open_url`). Refuses to close
 * user-opened tabs or tabs with an active local chat turn, and keeps the window open on the start
 * screen if it was the only tab.
 */
function closeAgentTab(tabId: string): { ok: true; name: string } | { ok: false; error: string } {
  for (const win of allWindows()) {
    const tab = win.tabs.find((each) => each.id === tabId)
    if (!tab) continue
    const target = tab.outsideTarget()
    const name = target?.name ?? tab.getState().project?.name ?? tabId
    if (!tab.openedByOutsideAgent && !tab.remoteOrigin) {
      return {
        ok: false,
        error: `Refused to close tab ${tabId} (“${name}”): it was opened by the user, not an outside agent.`,
      }
    }
    if (tab.hasActiveChatTurn) {
      return {
        ok: false,
        error: `Refused to close tab ${tabId} (“${name}”): a local chat turn is currently running in it.`,
      }
    }
    if (win.tabs.length === 1) {
      win.newTab()
    }
    win.closeTab(tab.id)
    return { ok: true, name }
  }
  return { ok: false, error: noOpenTab(tabId) }
}

function outsideEnabled(): boolean {
  return !stopping && getPrefs().outsideAgents
}

function tailscaleEnabled(): boolean {
  return outsideEnabled() && getPrefs().outsideAgentsTailscale
}

function activeTailscaleHost(): string | null {
  return tailscaleEnabled() ? tailscaleHost : null
}

function tailscaleTrustSelfAvailable(): boolean {
  return (
    tailscaleEnabled() &&
    tailscaleServeActive &&
    serveOwnedByGui &&
    serveSecret !== null &&
    tailscaleUserLogin !== null
  )
}

function activeTrustedTailscaleUser(): string | null {
  return tailscaleTrustSelfAvailable() && getPrefs().outsideAgentsTailscaleTrustSelf
    ? tailscaleUserLogin
    : null
}

async function readSavedServeSecret(): Promise<string | null> {
  if (persistedServeSecret !== undefined) return persistedServeSecret
  try {
    const saved = (await readFile(serveSecretFile(), 'utf8')).trim()
    persistedServeSecret = /^[0-9a-f]{32}$/.test(saved) ? saved : null
  } catch {
    persistedServeSecret = null
  }
  return persistedServeSecret
}

async function saveServeSecret(secret: string) {
  persistedServeSecret = secret
  await writeFileAtomic(serveSecretFile(), secret)
  await chmod(serveSecretFile(), 0o600)
}

async function clearSavedServeSecret() {
  persistedServeSecret = null
  await rm(serveSecretFile(), { force: true }).catch(() => undefined)
}

function clearSavedServeSecretSync() {
  persistedServeSecret = null
  try {
    rmSync(serveSecretFile(), { force: true })
  } catch {}
}

function clearTailscaleAccess() {
  tailscaleHost = null
  tailscaleIps = []
  tailscaleUserLogin = null
  tailscaleServeActive = false
  serveSecret = null
}

async function stopServeIfOwned(env: NodeJS.ProcessEnv | undefined) {
  if (!serveOwnedByGui) return
  const stopped = await stopTailscaleServe(port(), { env })
  if (stopping) return
  if (stopped.ok) {
    serveOwnedByGui = false
    await clearSavedServeSecret()
  }
  tailscaleServeError = stopped.error
}

async function syncTailscale() {
  const savedSecret = await readSavedServeSecret()
  if (stopping) return
  // Skip touching the login shell or `tailscale` CLI when Tailscale is off and this instance has no
  // Serve route of its own to clean up.
  if ((!server || !tailscaleEnabled()) && !serveOwnedByGui && !savedSecret) {
    clearTailscaleAccess()
    tailscaleServeError = null
    return
  }
  const env = await getShellEnv().catch(() => undefined)
  if (stopping) return
  lastShellEnv = env
  const route = await checkTailscaleServe(port(), { env })
  if (stopping) return
  const ownedSecret = serveSecret ?? savedSecret
  const matchesOurs = route?.kind === 'gui' && ownedSecret !== null && route.secret === ownedSecret
  if (route) {
    if (matchesOurs) {
      serveOwnedByGui = true
    } else if (!serveOwnedByGui && savedSecret) {
      // Our previously saved route is already gone (or replaced); clear the stale marker.
      await clearSavedServeSecret()
    }
  }
  tailscaleServeError = null
  if (!server || !tailscaleEnabled()) {
    clearTailscaleAccess()
    await stopServeIfOwned(env)
    return
  }
  const detected = await detectTailscaleInfo({ env })
  if (!server || !tailscaleEnabled()) return
  tailscaleHost = detected.host
  tailscaleIps = detected.host ? detected.ips : []
  tailscaleUserLogin = detected.host ? detected.userLogin : null
  if (!tailscaleHost) {
    clearTailscaleAccess()
    await stopServeIfOwned(env)
    return
  }
  if (!route) {
    tailscaleServeActive = false
    tailscaleServeError = 'Could not check Tailscale Serve status.'
    return
  }
  if (route.kind === 'manual' || (route.kind === 'gui' && !matchesOurs)) {
    serveSecret = null
    tailscaleServeActive = route.kind === 'manual'
    if (route.kind === 'gui') {
      tailscaleServeError =
        'Another Gui instance already owns the Tailscale Serve route on this port.'
    }
    return
  }
  if (matchesOurs && serveSecret === route.secret) {
    tailscaleServeActive = true
    return
  }
  tailscaleServeActive = false
  const secret = randomBytes(16).toString('hex')
  serveSecret = secret
  // Persist ownership before invoking `tailscale serve` so quit or crash can always clean it up.
  await saveServeSecret(secret)
  if (stopping || !server || !tailscaleEnabled() || serveSecret !== secret) return
  serveOwnedByGui = true
  const start = new AbortController()
  serveStart = start
  const started = await startTailscaleServe(port(), secret, { env, signal: start.signal })
  if (stopping) return
  serveStart = null
  if (!server || !tailscaleEnabled() || serveSecret !== secret) return
  tailscaleServeActive = started.ok
  tailscaleServeError = started.error
}

function closeListener() {
  listenerStart?.abort()
  server?.close()
  server = null
}

async function startListener() {
  const start = new AbortController()
  listenerStart = start
  try {
    await currentToken()
    if (start.signal.aborted || !outsideEnabled()) return
    const listening = await startOutsideMcpServer({
      port: port(),
      signal: start.signal,
      enabled: outsideEnabled,
      token: () => (tokenUpdate ? null : token),
      signedIn: () => !mustSignIn(),
      target: focusedTarget,
      targetById,
      openTargets,
      closeTab: closeAgentTab,
      extraHosts: () => {
        const host = activeTailscaleHost()
        return host ? [host, `${host}:${port()}`] : []
      },
      tailscaleHost: activeTailscaleHost,
      tailscaleIps: () => (tailscaleEnabled() ? tailscaleIps : []),
      serveSecret: () => serveSecret,
      trustedTailscaleUser: activeTrustedTailscaleUser,
      opener,
    })
    if (start.signal.aborted || !outsideEnabled()) {
      listening.close()
      return
    }
    server = listening
    error = null
  } catch (failure) {
    if (start.signal.aborted || !outsideEnabled()) return
    const code = (failure as NodeJS.ErrnoException).code
    error =
      code === 'EADDRINUSE'
        ? `Another app is using port ${port()}, so other agents can’t reach Gui. Quit it, then turn this off and on again.`
        : `Gui couldn’t start listening: ${(failure as Error).message}`
    console.error('[gui] outside MCP server failed to start', failure)
  } finally {
    listenerStart = null
  }
}

/** Starts or stops the server and syncs Tailscale detection & Serve to match preferences. */
function sync() {
  if (stopping) return Promise.resolve()
  queue = queue.then(async () => {
    if (stopping) return
    if (outsideEnabled() && !server) await startListener()
    if (!stopping) await syncTailscale()
  })
  return queue.finally(() => {
    if (!stopping) onChange()
  })
}

/** At launch: listens if the setting is on. `changed` refreshes Settings as its state changes. */
export function startOutsideAgents(changed: () => void, outsideOpener: OutsideOpener) {
  if (stopping) return
  onChange = changed
  opener = outsideOpener
  void sync()
}

export function setOutsideAgents(on: boolean) {
  if (stopping) return Promise.resolve()
  if (!on) {
    closeListener()
    clearTailscaleAccess()
    error = null
    setPrefs({ outsideAgents: false, outsideAgentsTailscaleTrustSelf: false })
  } else {
    tailscaleServeError = null
    setPrefs({ outsideAgents: true })
  }
  return sync()
}

/** Opt-in: allow Host headers for this machine's detected Tailscale DNS name and manage Serve. */
export function setOutsideAgentsTailscale(on: boolean) {
  if (stopping) return Promise.resolve()
  if (!on) {
    clearTailscaleAccess()
    setPrefs({ outsideAgentsTailscale: false, outsideAgentsTailscaleTrustSelf: false })
    server?.closeConnections()
  } else {
    tailscaleServeError = null
    setPrefs({ outsideAgentsTailscale: true })
  }
  return sync()
}

/** Opt-in: skip bearer token for Tailscale Serve requests signed in as this machine's user. */
export async function setOutsideAgentsTailscaleTrustSelf(on: boolean) {
  if (stopping || (on && !tailscaleTrustSelfAvailable())) return
  setPrefs({ outsideAgentsTailscaleTrustSelf: on })
  if (!on) server?.closeConnections()
  onChange()
}

/** Re-probes Tailscale when Settings opens if Tailscale access is turned on. */
export function refreshOutsideTailscale() {
  const prefs = getPrefs()
  if (prefs.outsideAgents && prefs.outsideAgentsTailscale) void sync()
}

/** A new token: setups with the old one stop working at once. */
export async function newOutsideToken() {
  if (!outsideEnabled()) return
  const pending = updateToken(makeToken)
  server?.closeConnections()
  await pending
  if (!stopping) onChange()
}

/** Puts `client`'s setup on the clipboard. The token never goes to a page. */
export async function copyOutsideSetup(client: OutsideClient, remote = false) {
  if (!getPrefs().outsideAgents) return
  const host = remote ? activeTailscaleHost() : null
  if (remote && !host) return
  const tokenless = remote && activeTrustedTailscaleUser() !== null
  const current = tokenless ? null : await currentToken()
  clipboard.writeText(outsideSetup(client, port(), current, host))
}

/** Puts only the outside-agents bearer token on the clipboard. The token never goes to a page. */
export async function copyOutsideToken() {
  if (!getPrefs().outsideAgents) return
  const current = await currentToken()
  clipboard.writeText(current)
}

/** Puts the `tailscale serve` start or teardown command on the clipboard. */
export function copyOutsideTailscaleCommand(kind: 'serve' | 'off') {
  clipboard.writeText(
    kind === 'serve' ? tailscaleServeCommand(port()) : tailscaleServeOffCommand(port()),
  )
}

export function outsideAgentsState(): OutsideAgentsState {
  const prefs = getPrefs()
  const host = activeTailscaleHost()
  return {
    on: prefs.outsideAgents,
    port: port(),
    error,
    tailscale: prefs.outsideAgentsTailscale,
    tailscaleHost: host,
    tailscaleUserLogin: host ? tailscaleUserLogin : null,
    tailscaleTrustSelf: prefs.outsideAgentsTailscaleTrustSelf,
    tailscaleTrustSelfAvailable: tailscaleTrustSelfAvailable(),
    tailscaleServeActive: server !== null && host !== null && tailscaleServeActive,
    tailscaleServeError,
  }
}

/** Whether an agent outside Gui is in the middle of a call. */
export function outsideAgentsBusy() {
  return server?.busy() ?? false
}

/** At quit: stop the local MCP listener and tear down any Serve route Gui started. */
export function stopOutsideAgents() {
  if (stopping) return
  stopping = true
  closeListener()
  clearTailscaleAccess()
  serveStart?.abort()
  if (serveOwnedByGui) {
    if (stopTailscaleServeSync(port(), { env: lastShellEnv, timeoutMs: 1500 })) {
      serveOwnedByGui = false
      clearSavedServeSecretSync()
    }
  }
}
