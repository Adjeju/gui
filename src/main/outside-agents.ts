import { randomBytes } from 'node:crypto'
import { chmod, readFile } from 'node:fs/promises'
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
  type OpenOutsideTab,
  OUTSIDE_MCP_PORT,
  type OutsideOpener,
  type OutsideTarget,
  type RunningOutsideServer,
  startOutsideMcpServer,
} from './outside-mcp'
import { getPrefs, setPrefs } from './prefs'
import { getShellEnv } from './shell-env'
import { detectTailscaleHost } from './tailscale'
import { allTabs, lastFocusedWindow } from './window'

// "Let other agents use Gui" (Settings → Agents): Gui's tools for agents the user runs outside
// Gui, on a fixed loopback port (outside-mcp.ts), only while the setting is on. The token is a
// file in Gui's data folder, owner-only, kept across launches so the setup the user pasted
// keeps working; a new one replaces it. Not the Keychain, which would ask the user for access.

const tokenFile = () => join(app.getPath('userData'), 'outside-agents-token')

/**
 * The port, fixed. An unpackaged build started with GUI_E2E_OUTSIDE_MCP_PORT uses that one
 * instead, so a test doesn't meet the user's own Gui on it.
 */
function port() {
  const override = Number(process.env.GUI_E2E_OUTSIDE_MCP_PORT)
  return !app.isPackaged && Number.isInteger(override) && override > 0 ? override : OUTSIDE_MCP_PORT
}

let token: string | null = null
let server: RunningOutsideServer | null = null
/** Why the server isn't listening while the setting is on (the port is taken) */
let error: string | null = null
/** Detected `*.ts.net` DNS name while Tailscale access is enabled; null otherwise */
let tailscaleHost: string | null = null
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
  token = fresh
  return fresh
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
    list.push({
      tabId: target.tabId,
      kind: target.kind,
      name: target.name,
      root: target.root,
      ...(target.url ? { url: target.url } : {}),
      focused: tab === focused,
    })
  }
  return list
}

function activeTailscaleHost(): string | null {
  const prefs = getPrefs()
  return prefs.outsideAgents && prefs.outsideAgentsTailscale ? tailscaleHost : null
}

async function probeTailscale() {
  const prefs = getPrefs()
  if (!prefs.outsideAgents || !prefs.outsideAgentsTailscale) {
    tailscaleHost = null
    return
  }
  const env = await getShellEnv().catch(() => undefined)
  const detected = await detectTailscaleHost({ env })
  const current = getPrefs()
  tailscaleHost = current.outsideAgents && current.outsideAgentsTailscale ? detected : null
}

/** Starts or stops the server and syncs Tailscale host detection to match preferences. */
function sync() {
  queue = queue.then(async () => {
    const on = getPrefs().outsideAgents
    if (!on) {
      server?.close()
      server = null
      error = null
      tailscaleHost = null
      return
    }
    if (!server) {
      try {
        token = (await readToken()) ?? (await makeToken())
        server = await startOutsideMcpServer({
          port: port(),
          token: () => token,
          signedIn: () => !mustSignIn(),
          target: focusedTarget,
          targetById,
          openTargets,
          extraHosts: () => {
            const host = activeTailscaleHost()
            return host ? [host, `${host}:${port()}`] : []
          },
          tailscaleHost: activeTailscaleHost,
          opener,
        })
        error = null
      } catch (failure) {
        const code = (failure as NodeJS.ErrnoException).code
        error =
          code === 'EADDRINUSE'
            ? `Another app is using port ${port()}, so other agents can’t reach Gui. Quit it, then turn this off and on again.`
            : `Gui couldn’t start listening: ${(failure as Error).message}`
        console.error('[gui] outside MCP server failed to start', failure)
      }
    }
    await probeTailscale()
  })
  return queue.finally(() => onChange())
}

/** At launch: listens if the setting is on. `changed` refreshes Settings as its state changes. */
export function startOutsideAgents(changed: () => void, outsideOpener: OutsideOpener) {
  onChange = changed
  opener = outsideOpener
  void sync()
}

export function setOutsideAgents(on: boolean) {
  setPrefs({ outsideAgents: on })
  return sync()
}

/** Opt-in: allow Host headers for this machine's detected Tailscale DNS name. */
export function setOutsideAgentsTailscale(on: boolean) {
  setPrefs({ outsideAgentsTailscale: on })
  if (!on) tailscaleHost = null
  return sync()
}

/** Re-probes Tailscale when Settings opens if Tailscale access is turned on. */
export function refreshOutsideTailscale() {
  const prefs = getPrefs()
  if (prefs.outsideAgents && prefs.outsideAgentsTailscale) void sync()
}

/** A new token: setups with the old one stop working at once. */
export async function newOutsideToken() {
  if (!getPrefs().outsideAgents) return
  await makeToken()
  onChange()
}

/** Puts `client`'s setup, with the token, on the clipboard. The token never goes to a page. */
export async function copyOutsideSetup(client: OutsideClient, remote = false) {
  if (!getPrefs().outsideAgents) return
  const host = remote ? activeTailscaleHost() : null
  if (remote && !host) return
  const current = token ?? (await readToken()) ?? (await makeToken())
  clipboard.writeText(outsideSetup(client, port(), current, host))
}

/** Puts only the outside-agents bearer token on the clipboard. The token never goes to a page. */
export async function copyOutsideToken() {
  if (!getPrefs().outsideAgents) return
  const current = token ?? (await readToken()) ?? (await makeToken())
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
  return {
    on: prefs.outsideAgents,
    port: port(),
    error,
    tailscale: prefs.outsideAgentsTailscale,
    tailscaleHost: activeTailscaleHost(),
  }
}

/** Whether an agent outside Gui is in the middle of a call. */
export function outsideAgentsBusy() {
  return server?.busy() ?? false
}

/** At quit. */
export function stopOutsideAgents() {
  server?.close()
  server = null
}
