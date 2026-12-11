import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { app } from 'electron'
import { MAX_TRUSTED_REMOTE_ORIGINS } from '../shared/bounded'
import { isPreviewTarget, type PreviewTarget } from '../shared/device'
import { DRAWER_HEIGHT } from '../shared/layout'
import { currentModelValue, parseRecents, withRecent } from '../shared/recent-models'
import {
  type AgentId,
  currentAgentId,
  DEFAULT_AGENT_ID,
  isAgentId,
  isKeepAwakeMode,
  type KeepAwakeMode,
  type PanelCorner,
  type RecentModel,
  type RulerGuide,
  type WhileWorking,
} from '../shared/types'
import { asidePath, replaceFileSync } from './atomic-file'
import { CoalescedFile, diskFile } from './coalesced-file'
import { parseRemotePreviewUrl } from './remote-url'

export interface ChatSize {
  width: number
  height: number
}

export interface Prefs {
  agentId: AgentId
  /** The chat is the window's sidebar rather than a floating panel. */
  chatSidebar: boolean
  chatSidebarSide: 'left' | 'right'
  /** The floating chat panel's size, without its shadow margin; windows clamp it to fit */
  chatSize: ChatSize
  /** The sidebar's width */
  chatSidebarWidth: number
  /** The drawer's terminal area, as tall as the user dragged it; windows clamp it to fit */
  drawerHeight: number
  /** The canvas corner the floating chat panel was last dropped in; new tabs start there */
  chatCorner: PanelCorner
  /** The page corner the variations bar was last dropped in; new tabs start there */
  variationsCorner: PanelCorner
  /** The app each monorepo previews: project root → app dir relative to it */
  apps: Record<string, string>
  /** Agents switched off in Settings; everything installed is on by default */
  disabledAgents: AgentId[]
  /** The model and effort the user chose per agent: agent → the agent's config id → value */
  agentSettings: Record<AgentId, Record<string, string>>
  /** The models the user picked or sent a message on, newest first (ChatMeta.recentModels) */
  recentModels: RecentModel[]
  /** Project roots the user switched Auto mode off for; every other project is in Auto (see ChatMeta.autoApprove) */
  askRoots: string[]
  /**
   * The user has had Auto mode explained in full, under the message box, as they sent their
   * first message with it on. From then on the Auto control's tooltip explains it.
   */
  autoNoteSeen: boolean
  /** Installed copies send a report when Gui itself fails (crash-reports.ts) */
  crashReports: boolean
  /** Installed copies send anonymous usage events (analytics.ts) */
  shareUsage: boolean
  /** What Enter does while the agent works (ChatMeta.whileWorking) */
  whileWorking: WhileWorking
  keepAwakeMode: KeepAwakeMode
  /** The rulers and guides over the preview are showing (⇧R) */
  rulers: boolean
  /** Each project's ruler guides, by project root; kept here, never in the project */
  guides: Record<string, RulerGuide[]>
  /** What each project's preview was last chosen to be, by project root */
  previewTargets: Record<string, PreviewTarget>
  /** Agents outside Gui may use its tools (outside-agents.ts); off until the user turns it on */
  outsideAgents: boolean
  /** Opt-in: allow this machine's Tailscale hostname in outside MCP Host header checks */
  outsideAgentsTailscale: boolean
  /** Opt-in: skip bearer token for Tailscale Serve requests signed in as this machine's Tailscale user */
  outsideAgentsTailscaleTrustSelf: boolean
  /** Remote preview origins approved for `gui_open_url` without asking again */
  trustedRemoteOrigins: string[]
  /** Where the last new canvas went, where New Canvas's sheet starts; null for Gui's own data */
  canvasFolder: string | null
  /** Canvases (their folders) committed to their git repo after each turn, without asking */
  commitAfterTurn: string[]
  /** A system notification when a card waits on the user away from its chat (waiting-notice.ts) */
  notifyWhenWaiting: boolean
  /**
   * The version Gui last quit to install while nobody was using it (updates.ts). A Gui that
   * isn't on it doesn't quit for it again; cleared once it no longer applies.
   */
  idleQuitFor: string | null
  /** The user said Not Now to moving Gui to the Applications folder (move-to-applications.ts) */
  moveDeclined: boolean
}

const DEFAULTS: Prefs = {
  agentId: DEFAULT_AGENT_ID,
  chatSidebar: false,
  chatSidebarSide: 'left',
  chatSize: { width: 360, height: 520 },
  chatSidebarWidth: 380,
  drawerHeight: DRAWER_HEIGHT.default,
  chatCorner: { x: 'left', y: 'bottom' },
  variationsCorner: { x: 'left', y: 'bottom' },
  apps: {},
  disabledAgents: [],
  agentSettings: {},
  recentModels: [],
  askRoots: [],
  autoNoteSeen: false,
  crashReports: true,
  shareUsage: true,
  whileWorking: 'queue',
  keepAwakeMode: 'off',
  rulers: false,
  guides: {},
  previewTargets: {},
  outsideAgents: false,
  outsideAgentsTailscale: false,
  outsideAgentsTailscaleTrustSelf: false,
  trustedRemoteOrigins: [],
  canvasFolder: null,
  commitAfterTurn: [],
  notifyWhenWaiting: true,
  idleQuitFor: null,
  moveDeclined: false,
}
/** More guides than anyone draws; keeps a damaged file from making thousands of views. */
export const MAX_GUIDES = 50
/** Anything outside this isn't a size a window could have set. */
const MAX_LENGTH = 10_000
const file = () => join(app.getPath('userData'), 'prefs.json')
let cached: Prefs | null = null

export const prefsEvents = new EventEmitter<{ change: [prefs: Prefs] }>()
// Every open chat listens.
prefsEvents.setMaxListeners(0)

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function agentSettings(value: unknown): Prefs['agentSettings'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .filter(([id]) => isAgentId(id))
      .map(([id, settings]) => [
        id,
        Object.fromEntries(
          Object.entries(stringRecord(settings)).map(([key, saved]) => [
            key,
            currentModelValue(id, saved),
          ]),
        ),
      ]),
  )
}

/** Absolute paths, each once. */
function roots(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const paths = value.filter((path): path is string => typeof path === 'string' && isAbsolute(path))
  return [...new Set(paths)]
}

/** Valid remote preview origins (`scheme://host[:port]`), each once. */
function isValidRemoteOrigin(value: string): boolean {
  try {
    return parseRemotePreviewUrl(value).origin === value
  } catch {
    return false
  }
}

function remoteOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const origins = value.filter(
    (origin): origin is string => typeof origin === 'string' && isValidRemoteOrigin(origin),
  )
  return [...new Set(origins)].slice(-MAX_TRUSTED_REMOTE_ORIGINS)
}

/** Each project's guides, the well-formed ones only. */
function guides(value: unknown): Prefs['guides'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const valid = (guide: unknown): guide is RulerGuide => {
    const { axis, at } = (guide ?? {}) as Record<string, unknown>
    return (
      (axis === 'x' || axis === 'y') && typeof at === 'number' && Math.abs(at) <= MAX_LENGTH * 10
    )
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([root, list]) => (isAbsolute(root) || isValidRemoteOrigin(root)) && Array.isArray(list),
      )
      .map(([root, list]) => [
        root,
        (list as unknown[])
          .filter(valid)
          .slice(0, MAX_GUIDES)
          .map(({ axis, at }) => ({ axis, at })),
      ]),
  )
}

function previewTargets(value: unknown): Prefs['previewTargets'] {
  return Object.fromEntries(
    Object.entries(stringRecord(value)).filter(
      (entry): entry is [string, PreviewTarget] =>
        isAbsolute(entry[0]) && isPreviewTarget(entry[1]),
    ),
  )
}

function length(value: unknown, fallback: number) {
  return typeof value === 'number' && value > 0 && value <= MAX_LENGTH
    ? Math.round(value)
    : fallback
}

/**
 * The floating panel's size before it shrank to today's default. Every saved prefs file has
 * a size, whether or not the user ever resized the panel, so this one reads as the default.
 */
const OLD_DEFAULT_CHAT_SIZE = { width: 400, height: 640 }

function chatSize(value: unknown): ChatSize {
  const size = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  if (size.width === OLD_DEFAULT_CHAT_SIZE.width && size.height === OLD_DEFAULT_CHAT_SIZE.height) {
    return { ...DEFAULTS.chatSize }
  }
  return {
    width: length(size.width, DEFAULTS.chatSize.width),
    height: length(size.height, DEFAULTS.chatSize.height),
  }
}

function panelCorner(value: unknown, fallback: PanelCorner): PanelCorner {
  const corner = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    x: corner.x === 'left' || corner.x === 'right' ? corner.x : fallback.x,
    y: corner.y === 'top' || corner.y === 'bottom' ? corner.y : fallback.y,
  }
}

export function getPrefs(): Prefs {
  if (cached) return cached
  try {
    const parsed = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Prefs>
    cached = {
      agentId: currentAgentId(parsed.agentId) ?? DEFAULT_AGENT_ID,
      chatSidebar:
        typeof parsed.chatSidebar === 'boolean' ? parsed.chatSidebar : DEFAULTS.chatSidebar,
      chatSidebarSide: parsed.chatSidebarSide === 'right' ? 'right' : 'left',
      chatSize: chatSize(parsed.chatSize),
      chatSidebarWidth: length(parsed.chatSidebarWidth, DEFAULTS.chatSidebarWidth),
      drawerHeight: length(parsed.drawerHeight, DEFAULTS.drawerHeight),
      chatCorner: panelCorner(parsed.chatCorner, DEFAULTS.chatCorner),
      variationsCorner: panelCorner(parsed.variationsCorner, DEFAULTS.variationsCorner),
      apps: stringRecord(parsed.apps),
      disabledAgents: Array.isArray(parsed.disabledAgents)
        ? parsed.disabledAgents.filter(isAgentId)
        : [],
      agentSettings: agentSettings(parsed.agentSettings),
      recentModels: parseRecents(parsed.recentModels),
      askRoots: roots(parsed.askRoots),
      autoNoteSeen: parsed.autoNoteSeen === true,
      crashReports:
        typeof parsed.crashReports === 'boolean' ? parsed.crashReports : DEFAULTS.crashReports,
      shareUsage: typeof parsed.shareUsage === 'boolean' ? parsed.shareUsage : DEFAULTS.shareUsage,
      whileWorking: parsed.whileWorking === 'steer' ? 'steer' : 'queue',
      keepAwakeMode: isKeepAwakeMode(parsed.keepAwakeMode)
        ? parsed.keepAwakeMode
        : DEFAULTS.keepAwakeMode,
      rulers: parsed.rulers === true,
      guides: guides(parsed.guides),
      previewTargets: previewTargets(parsed.previewTargets),
      outsideAgents: parsed.outsideAgents === true,
      outsideAgentsTailscale: parsed.outsideAgentsTailscale === true,
      outsideAgentsTailscaleTrustSelf: parsed.outsideAgentsTailscaleTrustSelf === true,
      trustedRemoteOrigins: remoteOrigins(parsed.trustedRemoteOrigins),
      canvasFolder:
        typeof parsed.canvasFolder === 'string' && isAbsolute(parsed.canvasFolder)
          ? parsed.canvasFolder
          : null,
      commitAfterTurn: roots(parsed.commitAfterTurn),
      notifyWhenWaiting:
        typeof parsed.notifyWhenWaiting === 'boolean'
          ? parsed.notifyWhenWaiting
          : DEFAULTS.notifyWhenWaiting,
      idleQuitFor: typeof parsed.idleQuitFor === 'string' ? parsed.idleQuitFor : null,
      moveDeclined: parsed.moveDeclined === true,
    }
  } catch (error) {
    // A damaged file would otherwise be replaced by defaults on the next save, losing (among
    // the rest) which projects are in Ask mode. Keep it aside instead.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const aside = asidePath(file())
      console.error(`[gui] unreadable preferences, moved to ${aside}`, error)
      try {
        replaceFileSync(file(), aside)
      } catch {
        // Unreadable and immovable; the next save replaces it.
      }
    }
    cached = {
      ...DEFAULTS,
      chatSize: { ...DEFAULTS.chatSize },
      chatCorner: { ...DEFAULTS.chatCorner },
      variationsCorner: { ...DEFAULTS.variationsCorner },
      apps: {},
      agentSettings: {},
      recentModels: [],
      guides: {},
      previewTargets: {},
      trustedRemoteOrigins: [],
    }
  }
  return cached
}

const writer = new CoalescedFile(
  () => JSON.stringify(getPrefs(), null, 2),
  diskFile(file),
  // Called from IPC handlers, so a failed write is logged rather than thrown into main.
  (error) => console.error('[gui] failed to save preferences', error),
)

/**
 * Readers see the change at once (`getPrefs`, `prefsEvents`). The file follows off the main
 * thread, so a busy disk can't hold up a dock or a drag. Its write starts as soon as the
 * caller returns, with no timer to wait for: Auto, crash reports or usage data switched off, which a
 * crash mustn't undo, is on disk as soon as any other change. A crash can lose only the
 * change being written; quitting writes it (`flushPrefsSync`).
 */
export function setPrefs(patch: Partial<Prefs>) {
  cached = { ...getPrefs(), ...patch }
  writer.changed()
  prefsEvents.emit('change', cached)
}

/** At quit: a change the file doesn't hold yet is written before the process goes. */
export function flushPrefsSync() {
  writer.flushSync()
}

export function setKeepAwakeMode(keepAwakeMode: KeepAwakeMode) {
  if (getPrefs().keepAwakeMode !== keepAwakeMode) setPrefs({ keepAwakeMode })
}

export function isAgentEnabled(id: AgentId) {
  return !getPrefs().disabledAgents.includes(id)
}

/** The user's choices for an agent's settings, by the agent's config id. */
export function savedAgentSettings(id: AgentId): Record<string, string> {
  const all = getPrefs().agentSettings
  return Object.hasOwn(all, id) ? all[id] : {}
}

export function saveAgentSetting(id: AgentId, configId: string, value: string) {
  const all = getPrefs().agentSettings
  setPrefs({ agentSettings: { ...all, [id]: { ...savedAgentSettings(id), [configId]: value } } })
}

/** The user picked `entry`, or sent a message on it: it goes first in Recent. */
export function recordRecentModel(entry: RecentModel) {
  const list = getPrefs().recentModels
  const first = list[0]
  if (
    first?.agentId === entry.agentId &&
    first.model === entry.model &&
    first.provider === entry.provider
  )
    return
  setPrefs({ recentModels: withRecent(list, entry) })
}

export function savePreviewTarget(root: string, target: PreviewTarget) {
  setPrefs({ previewTargets: { ...getPrefs().previewTargets, [root]: target } })
}

export function isTrustedRemoteOrigin(origin: string): boolean {
  return getPrefs().trustedRemoteOrigins.includes(origin)
}

export function trustRemoteOrigin(origin: string): string[] {
  if (!isValidRemoteOrigin(origin)) return []
  const current = getPrefs().trustedRemoteOrigins
  if (current.includes(origin)) return []
  const combined = [...current, origin]
  const evicted =
    combined.length > MAX_TRUSTED_REMOTE_ORIGINS
      ? combined.slice(0, combined.length - MAX_TRUSTED_REMOTE_ORIGINS)
      : []
  setPrefs({ trustedRemoteOrigins: combined.slice(-MAX_TRUSTED_REMOTE_ORIGINS) })
  return evicted
}

export function untrustRemoteOrigin(origin: string) {
  const current = getPrefs().trustedRemoteOrigins
  const next = current.filter((each) => each !== origin)
  if (next.length !== current.length) setPrefs({ trustedRemoteOrigins: next })
}
