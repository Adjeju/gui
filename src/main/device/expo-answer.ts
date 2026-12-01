/** What an Expo app says is at a point (expo-script.ts), checked: the app may say anything. */

const MAX_FIBERS = 60
const MAX_FRAMES = 20
const MAX_FILES = 60
const MAX_ROOTS = 8
const MAX_TEXT = 300
const MAX_PLACE = 10_000_000
const NAME = /^[A-Za-z_$][\w$.()]{0,99}$/

/** A place in the app's code: a file it loaded, a line and a column, both from 1 */
export interface Frame {
  url: string
  line: number
  column: number
}

const UNKNOWN: Frame = { url: '', line: 0, column: 0 }

export interface Frames {
  at: Frame[]
  /** They go all the way down to React's own. */
  whole: boolean
}

/** One of the components around a point, as React keeps it. */
export interface Fiber {
  name: string | null
  /** The component that wrote it */
  owner: string | null
  /** `frames` are of the element it was last rendered from, not of the first */
  current: boolean
  frames: Frames
  /** Of an element written right inside it, by the same component */
  child: Frames | null
  /** In points of the screen: x, y, width, height */
  box: [number, number, number, number] | null
  text: string
}

export interface Run {
  /** Another each time the app's code starts */
  id: number
  /** When it did (this machine's clock, which a simulator shares) */
  started: number
  /** Where its code is from */
  bundle: string
}

type Raw = Record<string, unknown>
const raw = (value: unknown): Raw => (value && typeof value === 'object' ? (value as Raw) : {})
const list = (value: unknown, max: number): unknown[] =>
  Array.isArray(value) ? value.slice(0, max) : []
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
/** Expo Router puts its file after a screen's name: `HomeScreen(./index.tsx)`. */
const name = (value: unknown) => {
  if (typeof value !== 'string') return null
  return [value, value.split('(')[0] ?? ''].find((each) => NAME.test(each)) ?? null
}

export function readRun(value: unknown): Run | null {
  const { run, started, bundle } = raw(value)
  if (!finite(run) || !finite(started) || typeof bundle !== 'string') return null
  return { id: run, started, bundle: bundle.slice(0, 2000) }
}

/** The components around the point, innermost first, in each of the app's React roots there. */
export function readView(value: unknown): { run: number; found: Fiber[][] } | null {
  const { run, files, found } = raw(value)
  if (!finite(run)) return null
  const urls = list(files, MAX_FILES)
  const frames = (value: unknown): Frames | null => {
    if (!value) return null
    const { at, whole } = raw(value)
    const places = list(at, MAX_FRAMES).map((place): Frame => {
      const [file, line, column] = list(place, 3)
      const url = urls[file as number]
      const fits = [line, column].every(
        (n) => Number.isInteger(n) && (n as number) > 0 && (n as number) < MAX_PLACE,
      )
      // What can't be told of is kept, so that what's after it isn't taken for it.
      if (typeof url !== 'string' || !fits) return UNKNOWN
      return { url, line: line as number, column: column as number }
    })
    return { at: places, whole: whole === true }
  }
  const fiber = (value: unknown): Fiber => {
    const each = raw(value)
    const box = list(each.box, 4)
    const placed =
      box.length === 4 && box.every(finite) && (box[2] as number) > 0 && (box[3] as number) > 0
    return {
      name: name(each.name),
      owner: name(each.owner),
      current: each.current === true,
      frames: frames(each.frames) ?? { at: [], whole: false },
      child: frames(each.child),
      box: placed ? (box as Fiber['box']) : null,
      text:
        typeof each.text === 'string'
          ? each.text
              .replace(/[\s\p{Cc}]+/gu, ' ')
              .trim()
              .slice(0, MAX_TEXT)
          : '',
    }
  }
  return {
    run,
    found: list(found, MAX_ROOTS).map((fibers) => list(fibers, MAX_FIBERS).map(fiber)),
  }
}
