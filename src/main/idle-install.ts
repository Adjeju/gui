import type { KeepAwakeMode } from '../shared/types'

/**
 * What quitting would end right now, each a reason to wait. `updates.ts` reads each one from
 * where Gui keeps it; the list is the whole of what can still be going on with no window open.
 */
export interface IdleBusy {
  /** An agent's turn is under way (chat.ts, through keep-awake.ts) */
  agentWorking(): boolean
  /** A process Gui started is still running: a terminal, a dev server, an agent, git (process.ts) */
  processes(): boolean
  /** Processes are being stopped and not yet gone: a closed project's, an agent's (process-groups.ts, process.ts) */
  stopping(): boolean
  /** A closed project is still saving its chat and letting go of its files (project-handoff.ts) */
  projectsClosing(): boolean
  /** Something is downloading: an agent, Node.js (download.ts) */
  downloading(): boolean
  /** A sign-in waits for the browser to come back (account.ts) */
  signingIn(): boolean
  /** An agent outside Gui is in the middle of a call (outside-mcp.ts) */
  outsideCall(): boolean
  /** Check for Updates… or one of its dialogs is open, or a restart the user chose is under way (update-prompts.ts) */
  updatePrompt(): boolean
  /** Gui has begun to quit */
  quitting(): boolean
  /** Keep awake is set to the whole time Gui is open, which quitting would end (prefs.ts) */
  keepAwakeAlways(): boolean
  /** Tools for agents outside Gui are on, and would stop answering (outside-agents.ts) */
  outsideTools(): boolean
}

export interface IdleInstallOptions {
  /** Any window at all, shown or not: a project, Settings, a popped-out chat, a capture */
  windowOpen(): boolean
  /** Gui is the active app: the user may be in its menus, or in a dialog with no window */
  frontmost(): boolean
  busy: IdleBusy
  /** Quits, which has Squirrel.Mac install `version`. Gui stays closed until the user opens it. */
  quit(version: string): void
  /** Runs `run` after `ms`, without keeping Gui alive; the result cancels it. */
  setTimer(run: () => void, ms: number): () => void
  /**
   * A version an idle quit already went for and this Gui isn't on (`stillTried`): it isn't
   * quit for again. The user's own quit still installs it.
   */
  tried(): string | null
}

/**
 * Keep awake the whole time Gui is open goes on with no window, so quitting would end it.
 * While agents work doesn't: an agent's turn already counts on its own (`agentWorking`).
 */
export function keepsAwakeAlways(mode: KeepAwakeMode) {
  return mode === 'always'
}

/**
 * What to remember of the last idle quit, given the version it went for (`quitFor`), the one
 * running, and the one ready now: the version not to quit for again, or null once that no
 * longer applies. Gui on that version means the install took; a different version ready means
 * a newer one, which gets its own try.
 */
export function stillTried(
  quitFor: string | null,
  { running, ready }: { running: string; ready: string | null },
): string | null {
  if (!quitFor || quitFor === running) return null
  if (ready && ready !== quitFor) return null
  return quitFor
}

/** How long Gui has to sit with no window, in the background, before it quits to update. */
export const IDLE_GRACE = 15 * 60 * 1000
/** While something is busy, how often Gui looks again. */
export const BUSY_RECHECK = 60 * 1000

/**
 * Quits into a ready update while nobody is using Gui; `updates.ts` wires it to Electron.
 *
 * - Only with an update Squirrel.Mac has (`ready`), the same one Restart to Update installs.
 * - Only after Gui has had no window and been in the background for IDLE_GRACE without a
 *   break: a window opening, or Gui coming to the front, starts the wait over (`changed`).
 * - Only when nothing in `busy` is going on; otherwise it looks again every BUSY_RECHECK.
 * - At most once a launch, never after Gui begins to quit (`stop`), and never for a version an
 *   idle quit already failed to install (`tried`).
 */
export function idleInstall(options: IdleInstallOptions) {
  let ready: string | null = null
  let done = false
  let cancelTimer: (() => void) | null = null

  const away = () => !options.windowOpen() && !options.frontmost()

  function clear() {
    cancelTimer?.()
    cancelTimer = null
  }

  function wait(ms: number) {
    clear()
    cancelTimer = options.setTimer(due, ms)
  }

  /** What would be lost, by name; null when nothing would. */
  function busyWith(): keyof IdleBusy | null {
    for (const [name, check] of Object.entries(options.busy) as [keyof IdleBusy, () => boolean][]) {
      if (check()) return name
    }
    return null
  }

  /** Something the user can see changed: the wait starts over, if there's anything to wait for. */
  function startOver() {
    clear()
    if (done || !ready || ready === options.tried() || !away()) return
    wait(IDLE_GRACE)
  }

  function due() {
    cancelTimer = null
    if (done || !ready || ready === options.tried() || !away()) return
    if (busyWith()) return wait(BUSY_RECHECK)
    done = true
    options.quit(ready)
  }

  return {
    /** Squirrel.Mac has this version: quitting now installs it. */
    ready(version: string) {
      if (version === ready) return
      ready = version
      startOver()
    },

    /** A window opened or closed, or Gui came to the front or went to the back. */
    changed: startOver,

    /** Gui is quitting, or the user chose to restart: Gui doesn't quit on its own from now on. */
    stop() {
      done = true
      clear()
    },

    /** What quitting now would end, by name; null when nothing would. */
    busyWith,
  }
}
