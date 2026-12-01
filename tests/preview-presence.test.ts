import { describe, expect, test } from 'bun:test'
import {
  PRESENCE_HOLD_MS,
  PRESENCE_LEAD_IN_MS,
  PreviewPresence,
} from '../src/main/preview-presence'
import type { PreviewAgentState } from '../src/shared/types'

/** Deterministic clock + timers for testing lead-in and cool-down hysteresis. */
function setup(options: { leadInMs?: number; holdMs?: number } = {}) {
  let now = 0
  let nextId = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const events: (PreviewAgentState | null)[] = []

  const presence = new PreviewPresence((state) => events.push(state), {
    leadInMs: options.leadInMs,
    holdMs: options.holdMs,
    timers: {
      set: (fn, ms) => {
        const id = ++nextId
        timers.set(id, { at: now + ms, fn })
        return id
      },
      clear: (id) => {
        timers.delete(id as number)
      },
    },
  })

  const advance = (ms: number) => {
    const target = now + ms
    for (;;) {
      let earliest: { id: number; at: number; fn: () => void } | null = null
      for (const [id, entry] of timers) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
          earliest = { id, ...entry }
        }
      }
      if (!earliest) break
      timers.delete(earliest.id)
      now = earliest.at
      earliest.fn()
    }
    now = target
  }

  return {
    presence,
    events,
    advance,
    pendingTimers: () => timers.size,
  }
}

describe('PreviewPresence', () => {
  test('non-silent call shows immediately and clears after holdMs cool-down', () => {
    const { presence, events, advance } = setup()
    expect(presence.current).toBeNull()

    const end = presence.begin({ label: 'Clicking' })
    expect(presence.current).toEqual({ label: 'Clicking', outside: false })
    expect(events).toEqual([{ label: 'Clicking', outside: false }])

    end()
    // Steady through cool-down.
    advance(PRESENCE_HOLD_MS - 1)
    expect(presence.current).toEqual({ label: 'Clicking', outside: false })
    expect(events).toHaveLength(1)

    advance(1)
    expect(presence.current).toBeNull()
    expect(events).toEqual([{ label: 'Clicking', outside: false }, null])
  })

  test('fast silent call finishing before leadInMs never emits', () => {
    const { presence, events, advance, pendingTimers } = setup()

    const end = presence.begin({ label: 'Reading page', silent: true })
    expect(presence.current).toBeNull()
    expect(pendingTimers()).toBe(1)

    advance(PRESENCE_LEAD_IN_MS - 1)
    expect(presence.current).toBeNull()

    end()
    expect(pendingTimers()).toBe(0)
    advance(5000)
    expect(presence.current).toBeNull()
    expect(events).toEqual([])
  })

  test('slow silent call shows after leadInMs and holds after ending', () => {
    const { presence, events, advance } = setup()

    const end = presence.begin({ label: 'Reading page', silent: true })
    advance(PRESENCE_LEAD_IN_MS)
    expect(presence.current).toEqual({ label: 'Reading page', outside: false })
    expect(events).toEqual([{ label: 'Reading page', outside: false }])

    end()
    advance(PRESENCE_HOLD_MS - 1)
    expect(presence.current).toEqual({ label: 'Reading page', outside: false })
    advance(1)
    expect(presence.current).toBeNull()
    expect(events).toEqual([{ label: 'Reading page', outside: false }, null])
  })

  test('back-to-back calls (including silent ones) merge into one steady session during cool-down', () => {
    const { presence, events, advance } = setup()

    const end1 = presence.begin({ label: 'Clicking' })
    end1()
    advance(PRESENCE_HOLD_MS - 100)

    // Silent call arrives while still shown: updates immediately and cancels cool-down.
    const end2 = presence.begin({ label: 'Inspecting', silent: true })
    expect(presence.current).toEqual({ label: 'Inspecting', outside: false })
    expect(events).toEqual([
      { label: 'Clicking', outside: false },
      { label: 'Inspecting', outside: false },
    ])

    // Does not clear while active.
    advance(PRESENCE_HOLD_MS * 2)
    expect(presence.current).toEqual({ label: 'Inspecting', outside: false })

    end2()
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Clicking', outside: false },
      { label: 'Inspecting', outside: false },
      null,
    ])
  })

  test('overlapping calls show the latest label and fall back to still-running earlier calls', () => {
    const { presence, events, advance } = setup()

    const endFirst = presence.begin({ label: 'Waiting' })
    const endSecond = presence.begin({ label: 'Inspecting' })
    expect(presence.current).toEqual({ label: 'Inspecting', outside: false })

    // Latest finishes first: falls back to the still-running earlier call.
    endSecond()
    expect(presence.current).toEqual({ label: 'Waiting', outside: false })

    // A third starts, then the first finishes: third stays on top.
    const endThird = presence.begin({ label: 'Scrolling' })
    expect(presence.current).toEqual({ label: 'Scrolling', outside: false })
    endFirst()
    expect(presence.current).toEqual({ label: 'Scrolling', outside: false })

    endThird()
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Waiting', outside: false },
      { label: 'Inspecting', outside: false },
      { label: 'Waiting', outside: false },
      { label: 'Scrolling', outside: false },
      null,
    ])
  })

  test('overlapping silent calls share the lead-in timer and show the latest label', () => {
    const { presence, events, advance } = setup()

    const end1 = presence.begin({ label: 'Reading', silent: true })
    advance(100)
    const end2 = presence.begin({ label: 'Checking', silent: true })
    end1()
    // 50ms later, original 150ms lead-in expires and shows the second call.
    advance(50)
    expect(presence.current).toEqual({ label: 'Checking', outside: false })
    expect(events).toEqual([{ label: 'Checking', outside: false }])

    end2()
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toBeNull()
  })

  test('a non-silent call during silent lead-in shows immediately and keeps the silent call visible after', () => {
    const { presence, events, advance } = setup()

    const endSilent = presence.begin({ label: 'Waiting', silent: true })
    advance(50)
    expect(presence.current).toBeNull()

    const endActive = presence.begin({ label: 'Clicking' })
    expect(presence.current).toEqual({ label: 'Clicking', outside: false })

    endActive()
    expect(presence.current).toEqual({ label: 'Waiting', outside: false })

    endSilent()
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Clicking', outside: false },
      { label: 'Waiting', outside: false },
      null,
    ])
  })

  test('end() is idempotent and safe after clear()', () => {
    const { presence, events, advance } = setup()

    const end = presence.begin({ label: 'Typing' })
    end()
    end()
    advance(PRESENCE_HOLD_MS)
    expect(events).toEqual([{ label: 'Typing', outside: false }, null])

    const end2 = presence.begin({ label: 'Scrolling' })
    presence.clear()
    end2()
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Typing', outside: false },
      null,
      { label: 'Scrolling', outside: false },
      null,
    ])
  })

  test('setHold shows persistent state, yields to active calls, and clears cleanly', () => {
    const { presence, events, advance } = setup()

    presence.setHold({ label: 'Using website', outside: false })
    expect(presence.current).toEqual({ label: 'Using website', outside: false })
    // Never cools down on its own.
    advance(10_000)
    expect(presence.current).toEqual({ label: 'Using website', outside: false })

    // Active call takes precedence and returns straight to the hold when done.
    const end = presence.begin({ label: 'Clicking' })
    expect(presence.current).toEqual({ label: 'Clicking', outside: false })
    end()
    expect(presence.current).toEqual({ label: 'Using website', outside: false })
    advance(10_000)
    expect(presence.current).toEqual({ label: 'Using website', outside: false })

    // Clearing the hold clears immediately by default.
    presence.setHold(null)
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Using website', outside: false },
      { label: 'Clicking', outside: false },
      { label: 'Using website', outside: false },
      null,
    ])
  })

  test('setHold(null, { immediate: false }) cools down, and clearing an absent hold keeps tool cool-down', () => {
    const { presence, events, advance } = setup()

    // Clearing an already-null hold during a tool call's cool-down is a no-op.
    const end = presence.begin({ label: 'Clicking' })
    end()
    presence.setHold(null)
    expect(presence.current).toEqual({ label: 'Clicking', outside: false })
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toBeNull()

    // With immediate: false, clearing an active hold transitions into cool-down.
    presence.setHold({ label: 'Checking Mobile', outside: false })
    presence.setHold(null, { immediate: false })
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: false })
    advance(PRESENCE_HOLD_MS - 1)
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: false })
    advance(1)
    expect(presence.current).toBeNull()
    expect(events).toEqual([
      { label: 'Clicking', outside: false },
      null,
      { label: 'Checking Mobile', outside: false },
      null,
    ])
  })

  test('setHold while a silent call is in lead-in reveals the active call immediately', () => {
    const { presence, advance } = setup()

    const end = presence.begin({ label: 'Inspecting', silent: true })
    expect(presence.current).toBeNull()

    presence.setHold({ label: 'Checking Mobile', outside: false })
    expect(presence.current).toEqual({ label: 'Inspecting', outside: false })

    end()
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: false })
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: false })
  })

  test('outsideActive tracks active outside calls and shown outside state through cool-down', () => {
    const { presence, advance } = setup()
    expect(presence.outsideActive).toBe(false)

    // True even during a silent outside call's lead-in.
    const endSilent = presence.begin({ label: 'Reading', silent: true, outside: true })
    expect(presence.current).toBeNull()
    expect(presence.outsideActive).toBe(true)
    endSilent()
    expect(presence.outsideActive).toBe(false)

    // True while another non-outside call sits on top of an active outside call.
    const endOut = presence.begin({ label: 'Clicking', outside: true })
    const endIn = presence.begin({ label: 'Inspecting', outside: false })
    expect(presence.current).toEqual({ label: 'Inspecting', outside: false })
    expect(presence.outsideActive).toBe(true)

    endIn()
    expect(presence.current).toEqual({ label: 'Clicking', outside: true })
    endOut()
    // Still true during cool-down because shown.outside is true.
    expect(presence.outsideActive).toBe(true)
    advance(PRESENCE_HOLD_MS)
    expect(presence.outsideActive).toBe(false)
  })

  test('external viewport check preserves outside attribution through the viewport hold', () => {
    const { presence, advance } = setup()

    const end = presence.begin({ label: 'Checking Mobile', silent: false, outside: true })
    presence.setHold({ label: 'Checking Mobile', outside: presence.outsideActive })
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: true })

    end()
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: true })
    expect(presence.outsideActive).toBe(true)
    advance(PRESENCE_HOLD_MS)
    expect(presence.current).toEqual({ label: 'Checking Mobile', outside: true })
    expect(presence.outsideActive).toBe(true)

    presence.setHold(null)
    expect(presence.current).toBeNull()
    expect(presence.outsideActive).toBe(false)
  })

  test('dispose cancels pending timers and clears state once', () => {
    const { presence, events, advance, pendingTimers } = setup()

    presence.begin({ label: 'Using preview' })
    presence.setHold({ label: 'Using website', outside: false })
    presence.dispose()
    expect(presence.current).toBeNull()
    expect(pendingTimers()).toBe(0)

    // Disposing again emits nothing extra.
    presence.dispose()
    advance(PRESENCE_HOLD_MS * 2)
    expect(events).toEqual([{ label: 'Using preview', outside: false }, null])
  })
})
