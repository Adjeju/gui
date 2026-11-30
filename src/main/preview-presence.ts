import type { PreviewAgentState } from '../shared/types'
import type { Timers } from './agent-viewport'

/** Fast passive reads wait this long before showing, so quick checks never blink. */
export const PRESENCE_LEAD_IN_MS = 150

/**
 * How long the preview keeps showing the agent's presence after a call finishes, so
 * back-to-back calls merge into one steady session instead of flashing between calls.
 */
export const PRESENCE_HOLD_MS = 800

export interface PreviewActivityOptions {
  label: string
  /** Fast passive reads wait leadInMs (150ms) before showing, unless already shown. */
  silent?: boolean
  /** True when driven by an external MCP agent (outside-mcp.ts). */
  outside?: boolean
}

export interface PreviewPresenceOptions {
  leadInMs?: number
  holdMs?: number
  timers?: Timers
}

interface ActiveCall {
  id: number
  label: string
  silent: boolean
  outside: boolean
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
}

function sameState(a: PreviewAgentState | null, b: PreviewAgentState | null) {
  return a === b || (a !== null && b !== null && a.label === b.label && a.outside === b.outside)
}

/**
 * Tracks when an agent (Gui's own chat or an external MCP client) is actively using the
 * preview, with lead-in and cool-down hysteresis so quick passive reads never blink and
 * back-to-back tool calls read as one steady session.
 */
export class PreviewPresence {
  private shown: PreviewAgentState | null = null
  private hold: PreviewAgentState | null = null
  private active: ActiveCall[] = []
  private nextId = 0
  private leadInTimer: unknown = null
  private holdTimer: unknown = null
  private readonly leadInMs: number
  private readonly holdMs: number
  private readonly timers: Timers

  constructor(
    private readonly onChange: (state: PreviewAgentState | null) => void,
    options: PreviewPresenceOptions = {},
  ) {
    this.leadInMs = options.leadInMs ?? PRESENCE_LEAD_IN_MS
    this.holdMs = options.holdMs ?? PRESENCE_HOLD_MS
    this.timers = options.timers ?? realTimers
  }

  get current(): PreviewAgentState | null {
    return this.shown
  }

  get outsideActive(): boolean {
    return this.shown?.outside === true || this.active.some((call) => call.outside)
  }

  /**
   * Marks the start of a preview tool call and returns an idempotent `end()` callback.
   * The latest active call's label wins; if it finishes while an earlier call is still
   * running, the latest remaining call's label takes over.
   */
  begin(options: PreviewActivityOptions): () => void {
    const entry: ActiveCall = {
      id: ++this.nextId,
      label: options.label,
      silent: options.silent ?? false,
      outside: options.outside ?? false,
    }
    this.active.push(entry)
    this.cancelHoldTimer()

    if (this.shown !== null || !entry.silent) {
      this.cancelLeadInTimer()
      this.emit({ label: entry.label, outside: entry.outside })
    } else if (this.leadInTimer === null) {
      this.leadInTimer = this.timers.set(() => {
        this.leadInTimer = null
        const top = this.active.at(-1)
        if (top) this.emit({ label: top.label, outside: top.outside })
      }, this.leadInMs)
    }

    let ended = false
    return () => {
      if (ended) return
      ended = true
      const index = this.active.findIndex((call) => call.id === entry.id)
      if (index === -1) return
      this.active.splice(index, 1)

      const top = this.active.at(-1)
      if (top) {
        if (this.shown !== null || !top.silent) {
          this.cancelLeadInTimer()
          this.emit({ label: top.label, outside: top.outside })
        }
        return
      }

      this.cancelLeadInTimer()
      if (this.hold !== null) {
        this.cancelHoldTimer()
        this.emit(this.hold)
      } else if (this.shown !== null) {
        this.startCoolDown()
      }
    }
  }

  /**
   * Sets or clears a persistent hold (such as a held website or an active agent viewport
   * check). Active calls take precedence over the hold label while they run. Clearing a hold
   * defaults to `immediate: true` so releasing a website or restoring a viewport clears right
   * away when no calls are running.
   */
  setHold(hold: PreviewAgentState | null, { immediate = true } = {}) {
    const next = hold ? { label: hold.label, outside: hold.outside } : null
    if (sameState(this.hold, next)) return
    this.hold = next

    if (this.active.length > 0) {
      if (this.hold !== null && this.shown === null) {
        const top = this.active.at(-1)
        if (top) {
          this.cancelLeadInTimer()
          this.emit({ label: top.label, outside: top.outside })
        }
      }
      return
    }

    if (this.hold !== null) {
      this.cancelLeadInTimer()
      this.cancelHoldTimer()
      this.emit(this.hold)
      return
    }

    if (this.shown === null) return
    if (immediate) {
      this.cancelHoldTimer()
      this.emit(null)
    } else {
      this.startCoolDown()
    }
  }

  /** Cancels all timers, drops active calls and any hold, and clears the shown state. */
  clear() {
    this.cancelLeadInTimer()
    this.cancelHoldTimer()
    this.active = []
    this.hold = null
    this.emit(null)
  }

  dispose() {
    this.clear()
  }

  private startCoolDown() {
    this.cancelHoldTimer()
    this.holdTimer = this.timers.set(() => {
      this.holdTimer = null
      if (this.active.length === 0) this.emit(this.hold)
    }, this.holdMs)
  }

  private cancelLeadInTimer() {
    if (this.leadInTimer !== null) this.timers.clear(this.leadInTimer)
    this.leadInTimer = null
  }

  private cancelHoldTimer() {
    if (this.holdTimer !== null) this.timers.clear(this.holdTimer)
    this.holdTimer = null
  }

  private emit(next: PreviewAgentState | null) {
    if (sameState(this.shown, next)) return
    this.shown = next ? { label: next.label, outside: next.outside } : null
    this.onChange(this.shown)
  }
}
