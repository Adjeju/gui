import { describe, expect, test } from 'bun:test'
import { DOWNLOAD_LABEL, RESTART_LABEL, updateButton, WORDS_AFTER } from '../src/main/update-button'
import type { UpdateOffer } from '../src/shared/types'

const HOUR = 60 * 60 * 1000

function setup() {
  let clock = 5_000_000
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = []
  const shown: UpdateOffer[] = []
  const button = updateButton({
    now: () => clock,
    setTimer(run, ms) {
      const timer = { at: clock + ms, run, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    change: (offer) => shown.push(offer),
  })
  function awake(ms: number) {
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
  function asleep(ms: number) {
    clock += ms
    for (const timer of timers) timer.at += ms
  }
  return { button, shown, awake, asleep }
}

describe('a downloaded update', () => {
  test('shows as the icon alone at first', () => {
    const { button, shown } = setup()
    button.restart('1.1.0')
    expect(shown).toEqual([{ version: '1.1.0', action: 'restart', label: null }])
  })

  test('says “Restart to update” once it has been ready for a day, and not before', () => {
    const { button, shown, awake } = setup()
    button.restart('1.1.0')
    awake(WORDS_AFTER - 1)
    expect(button.current()?.label).toBeNull()
    awake(1)
    expect(button.current()).toEqual({ version: '1.1.0', action: 'restart', label: RESTART_LABEL })
    expect(shown).toHaveLength(2)
  })

  test('the same version said again keeps its day', () => {
    const { button, awake } = setup()
    button.restart('1.1.0')
    awake(20 * HOUR)
    button.restart('1.1.0')
    awake(4 * HOUR)
    expect(button.current()?.label).toBe(RESTART_LABEL)
  })

  test('a newer version starts the day over', () => {
    const { button, awake } = setup()
    button.restart('1.1.0')
    awake(WORDS_AFTER)
    button.restart('1.2.0')
    expect(button.current()).toEqual({ version: '1.2.0', action: 'restart', label: null })
    awake(WORDS_AFTER)
    expect(button.current()?.label).toBe(RESTART_LABEL)
  })

  test('a day that passed while the computer slept counts once it wakes', () => {
    const { button, asleep } = setup()
    button.restart('1.1.0')
    asleep(WORDS_AFTER)
    expect(button.current()?.label).toBeNull()
    button.resumed()
    expect(button.current()?.label).toBe(RESTART_LABEL)
  })
})

describe('a .deb install', () => {
  test('a newer version always says “New version: download”', () => {
    const { button, shown, awake } = setup()
    button.download('1.1.0')
    expect(shown).toEqual([{ version: '1.1.0', action: 'download', label: DOWNLOAD_LABEL }])
    button.download('1.1.0')
    awake(WORDS_AFTER * 2)
    expect(shown).toHaveLength(1)
    button.download('1.2.0')
    expect(button.current()).toEqual({
      version: '1.2.0',
      action: 'download',
      label: DOWNLOAD_LABEL,
    })
  })
})
