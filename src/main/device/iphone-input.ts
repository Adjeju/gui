import type { DeviceInput } from '../../shared/device'

type Touch = Extract<DeviceInput, { kind: 'touch' }>
export type TouchPhase = 'begin' | 'move' | 'end'

/** What to send the screen: where its one finger is, or its two, in device pixels. */
export interface TouchCall {
  phase: TouchPhase
  points: { x: number; y: number }[]
}

/**
 * Follows the fingers on the screen, at most two. Two are one gesture: it ends when either
 * lifts, and the other does nothing until it comes down again.
 */
export class Fingers {
  private down: { pointer: number; x: number; y: number }[] = []

  touch({ phase, pointer, at }: Touch): TouchCall | null {
    const finger = this.down.find((each) => each.pointer === pointer)
    if (phase !== 'down') {
      if (!finger) return null
      finger.x = at.x
      finger.y = at.y
      const call = this.call(phase === 'up' ? 'end' : 'move')
      if (phase === 'up') this.down = []
      return call
    }
    if (finger || this.down.length === 2) return null
    this.down.push({ pointer, x: at.x, y: at.y })
    return this.call('begin')
  }

  private call(phase: TouchPhase): TouchCall {
    return { phase, points: this.down.map(({ x, y }) => ({ x, y })) }
  }
}

/** USB keyboard usages (HID usage page 7), on a US keyboard, with or without Shift. */
export const SHIFT = 0xe1
const keys = new Map<string, { usage: number; shift: boolean }>()
for (let i = 0; i < 26; i++) {
  keys.set(String.fromCharCode(97 + i), { usage: 4 + i, shift: false })
  keys.set(String.fromCharCode(65 + i), { usage: 4 + i, shift: true })
}
/** The keys from `usage` on, as they are and with Shift */
function row(usage: number, plain: string, shifted: string) {
  for (const [i, char] of [...plain].entries()) keys.set(char, { usage: usage + i, shift: false })
  for (const [i, char] of [...shifted].entries()) keys.set(char, { usage: usage + i, shift: true })
}
row(0x1e, '1234567890', '!@#$%^&*()')
row(0x28, '\n', '')
row(0x2a, '\b\t -=[]\\', '')
row(0x2d, '', '_+{}|')
row(0x33, ";'`,./", ':"~<>?')

/** The key that types `char`; undefined when the keyboard has none, as for é or an emoji. */
export const keyFor = (char: string) => keys.get(char)

/** What in `text` has no key, as a reader sees it: é is one, however it's put together. */
export const untypeable = (text: string) => [
  ...new Set(
    [...new Intl.Segmenter().segment(text)]
      .map(({ segment }) => segment)
      .filter((shown) => [...shown].some((char) => !keyFor(char))),
  ),
]
