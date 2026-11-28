import { describe, expect, test } from 'bun:test'
import {
  BUSY_RECHECK,
  IDLE_GRACE,
  type IdleBusy,
  idleInstall,
  keepsAwakeAlways,
  stillTried,
} from '../src/main/idle-install'

const MINUTE = 60 * 1000

const BUSY_KINDS: (keyof IdleBusy)[] = [
  'agentWorking',
  'processes',
  'stopping',
  'projectsClosing',
  'downloading',
  'signingIn',
  'outsideCall',
  'updatePrompt',
  'quitting',
  'keepAwakeAlways',
  'outsideTools',
]

/** Idle quit over fake timers, windows, focus and busy state. */
function setup({ tried = null as string | null } = {}) {
  const memory = { tried }
  let clock = 0
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = []
  const state = { windows: 0, frontmost: false, busy: new Set<keyof IdleBusy>() }
  const installed: string[] = []
  const busy = Object.fromEntries(
    BUSY_KINDS.map((kind) => [kind, () => state.busy.has(kind)]),
  ) as unknown as IdleBusy
  const idle = idleInstall({
    windowOpen: () => state.windows > 0,
    frontmost: () => state.frontmost,
    busy,
    quit: (version) => installed.push(version),
    setTimer(run, ms) {
      const timer = { at: clock + ms, run, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    tried: () => memory.tried,
  })

  /** Time passes: due timers run in order. */
  function pass(ms: number) {
    const until = clock + ms
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0]
      if (!due) break
      clock = due.at
      due.cancelled = true
      due.run()
    }
    clock = until
  }

  /** A window opens or closes, and Gui hears of it. */
  function windows(count: number) {
    state.windows = count
    idle.changed()
  }
  function front(on: boolean) {
    state.frontmost = on
    idle.changed()
  }
  const pending = () => timers.filter((timer) => !timer.cancelled).length

  return { idle, state, memory, installed, pass, windows, front, pending }
}

describe('a ready update, with no window open and Gui in the background', () => {
  test('quits once the grace period is over, and not before', () => {
    const { idle, installed, pass } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE - 1)
    expect(installed).toEqual([])
    pass(1)
    expect(installed).toEqual(['1.1.0'])
  })

  test('quits at most once', () => {
    const { idle, installed, pass, windows } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE)
    windows(1)
    windows(0)
    idle.ready('1.2.0')
    pass(IDLE_GRACE * 3)
    expect(installed).toEqual(['1.1.0'])
  })

  test('the same version said again doesn’t start the wait over', () => {
    const { idle, installed, pass } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE - MINUTE)
    idle.ready('1.1.0')
    pass(MINUTE)
    expect(installed).toEqual(['1.1.0'])
  })

  test('a newer version quits for the newer one', () => {
    const { idle, installed, pass } = setup()
    idle.ready('1.1.0')
    pass(MINUTE)
    idle.ready('1.2.0')
    pass(IDLE_GRACE)
    expect(installed).toEqual(['1.2.0'])
  })

  test('nothing ready: nothing happens', () => {
    const { idle, installed, pass, windows } = setup()
    windows(1)
    windows(0)
    idle.changed()
    pass(IDLE_GRACE * 2)
    expect(installed).toEqual([])
  })
})

describe('someone using Gui', () => {
  test('a window open: Gui doesn’t quit', () => {
    const { idle, installed, pass, windows, pending } = setup()
    windows(1)
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 4)
    expect(installed).toEqual([])
    expect(pending()).toBe(0)
  })

  test('a window opening during the grace period cancels it', () => {
    const { idle, installed, pass, windows } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE - MINUTE)
    windows(1)
    pass(IDLE_GRACE * 2)
    expect(installed).toEqual([])
  })

  test('the last window closing starts a full grace period', () => {
    const { idle, installed, pass, windows } = setup()
    windows(1)
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 2)
    windows(0)
    pass(IDLE_GRACE - 1)
    expect(installed).toEqual([])
    pass(1)
    expect(installed).toEqual(['1.1.0'])
  })

  test('closing a window and opening one again is never interrupted', () => {
    const { idle, installed, pass, windows } = setup()
    idle.ready('1.1.0')
    for (let i = 0; i < 10; i++) {
      windows(0)
      pass(IDLE_GRACE - MINUTE)
      windows(1)
      pass(MINUTE * 5)
    }
    expect(installed).toEqual([])
  })

  test('Gui at the front with no window (its menus, a dialog): Gui doesn’t quit', () => {
    const { idle, installed, pass, front } = setup()
    front(true)
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 3)
    expect(installed).toEqual([])
    front(false)
    pass(IDLE_GRACE)
    expect(installed).toEqual(['1.1.0'])
  })

  test('Gui coming to the front during the grace period starts it over', () => {
    const { idle, installed, pass, front } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE - MINUTE)
    front(true)
    front(false)
    pass(IDLE_GRACE - MINUTE)
    expect(installed).toEqual([])
    pass(MINUTE)
    expect(installed).toEqual(['1.1.0'])
  })
})

describe('something quitting would end', () => {
  for (const kind of BUSY_KINDS) {
    test(`${kind}: waits until it's over, looking again every minute`, () => {
      const { idle, state, installed, pass } = setup()
      state.busy.add(kind)
      idle.ready('1.1.0')
      pass(IDLE_GRACE)
      expect(idle.busyWith()).toBe(kind)
      pass(BUSY_RECHECK * 30)
      expect(installed).toEqual([])
      state.busy.delete(kind)
      pass(BUSY_RECHECK - 1)
      expect(installed).toEqual([])
      pass(1)
      expect(installed).toEqual(['1.1.0'])
    })
  }

  test('a window opening while it waits on something busy stops it', () => {
    const { idle, state, installed, pass, windows } = setup()
    state.busy.add('processes')
    idle.ready('1.1.0')
    pass(IDLE_GRACE + BUSY_RECHECK)
    windows(1)
    state.busy.clear()
    pass(IDLE_GRACE * 2)
    expect(installed).toEqual([])
  })
})

describe('never', () => {
  test('after Gui begins to quit', () => {
    const { idle, installed, pass, windows, pending } = setup()
    idle.ready('1.1.0')
    pass(MINUTE)
    idle.stop()
    expect(pending()).toBe(0)
    windows(1)
    windows(0)
    idle.ready('1.2.0')
    pass(IDLE_GRACE * 2)
    expect(installed).toEqual([])
  })

  test('for a version an idle quit already failed to install', () => {
    const { idle, installed, pass } = setup({ tried: '1.1.0' })
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 2)
    expect(installed).toEqual([])
    idle.ready('1.2.0')
    pass(IDLE_GRACE)
    expect(installed).toEqual(['1.2.0'])
  })
})

describe('settings that still do something with no window open', () => {
  test('keep awake the whole time Gui is open: never quits while it’s set', () => {
    const { idle, state, installed, pass } = setup()
    state.busy.add('keepAwakeAlways')
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 10)
    expect(idle.busyWith()).toBe('keepAwakeAlways')
    expect(installed).toEqual([])
  })

  test('tools for agents outside Gui turned on: never quits while they’re on', () => {
    const { idle, state, installed, pass } = setup()
    state.busy.add('outsideTools')
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 10)
    expect(idle.busyWith()).toBe('outsideTools')
    expect(installed).toEqual([])
  })

  test('only "the whole time Gui is open" counts; "while agents work" and off don’t', () => {
    expect(keepsAwakeAlways('always')).toBe(true)
    expect(keepsAwakeAlways('working')).toBe(false)
    expect(keepsAwakeAlways('off')).toBe(false)
  })
})

describe('an idle quit that didn’t install the update', () => {
  test('the same version isn’t quit for again', () => {
    const { idle, installed, pass, windows } = setup({ tried: '1.1.0' })
    idle.ready('1.1.0')
    pass(IDLE_GRACE * 4)
    windows(1)
    windows(0)
    pass(IDLE_GRACE * 4)
    expect(installed).toEqual([])
  })

  test('remembered while the grace period runs: no quit when it ends', () => {
    const { idle, memory, installed, pass } = setup()
    idle.ready('1.1.0')
    pass(IDLE_GRACE - MINUTE)
    memory.tried = '1.1.0'
    pass(MINUTE)
    expect(installed).toEqual([])
  })

  test('still the old version, the same one ready: remembered', () => {
    expect(stillTried('1.1.0', { running: '1.0.0', ready: '1.1.0' })).toBe('1.1.0')
    expect(stillTried('1.1.0', { running: '1.0.0', ready: null })).toBe('1.1.0')
  })

  test('on that version: it took, and is forgotten', () => {
    expect(stillTried('1.1.0', { running: '1.1.0', ready: null })).toBeNull()
  })

  test('a newer version ready: forgotten, and that one gets its own try', () => {
    expect(stillTried('1.1.0', { running: '1.0.0', ready: '1.2.0' })).toBeNull()
  })

  test('nothing remembered: nothing to forget', () => {
    expect(stillTried(null, { running: '1.0.0', ready: '1.1.0' })).toBeNull()
  })
})
