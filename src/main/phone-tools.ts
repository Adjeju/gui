import { MAX_DEVICE_TEXT } from '../shared/bounded'
import {
  type DevicePoint,
  deviceFromShot,
  devicePoint,
  onScreen,
  type ShotPoint,
} from '../shared/coords'
import type { DeviceInput, RunningDevice } from '../shared/device'
import { type DecodedImage, encodeWithin, fitWithin } from './agent-image'
import type { DeviceSession } from './device/session'
import type { PreviewKey } from './preview-interactions'

/** The phone in the web page's place. */
export interface ShownPhone {
  /** What the user calls it: iPhone */
  name: string
  /** Null until there is one */
  session:
    | ({ id: string } & Pick<
        DeviceSession,
        | 'state'
        | 'identity'
        | 'input'
        | 'settled'
        | 'untypeable'
        | 'screenshot'
        | 'setUrl'
        | 'reopen'
      >)
    | null
  /** Its screen is drawn: the phone and the app are both up */
  shown: boolean
}

/** The keys preview_press has there: typed, or the phone's own Home. */
const PHONE_KEYS: Partial<Record<PreviewKey, DeviceInput>> = {
  Enter: { kind: 'text', text: '\n' },
  Space: { kind: 'text', text: ' ' },
  Backspace: { kind: 'text', text: '\b' },
  Home: { kind: 'key', key: 'home' },
}

/** The agent's one finger, as the user's mouse is. */
const POINTER = 0
/** How long a tap's finger is down: shorter is missed, longer is a long press. */
const TAP_MS = 60
/** A drag's way, and its rest before the finger lifts, so the page doesn't fly on. */
const DRAG_MS = 320
const DRAG_STEPS = 20
const REST_MS = 80

const RESTARTED = 'The phone was started again; take preview_screenshot.'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** What a tool that needs the web page says while a phone is in its place. */
export const phoneRefusal = (name: string) =>
  `The preview is on an ${name}, where this doesn't work: use preview_screenshot, preview_click or preview_scroll with x and y, preview_type and preview_press without a selector, preview_wait with ms, preview_navigate or preview_reload.`

/** What has no place in a sentence, such as a control character, by its number. */
const named = (shown: string) =>
  /[\p{C}\p{Z}]/u.test(shown) && !/\p{Extended_Pictographic}/u.test(shown)
    ? `U+${(shown.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
    : shown
/** Characters a refusal names */
const MAX_NAMED = 20

/**
 * What the agent can do with a phone in the preview: see its screen, touch it and type.
 * Places are in the pixels of the last screenshot the agent was shown.
 */
export class PhoneTools {
  /** The screenshot the agent was last shown: whose, and its pixels per device pixel */
  private shot: {
    session: string
    width: number
    height: number
    screen: RunningDevice['screen']
    scale: number
  } | null = null
  /** One gesture at a time: there's one finger. */
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly phone: () => ShownPhone | null,
    private readonly assertLive: () => void,
    private readonly decode: (png: Buffer) => DecodedImage | Promise<DecodedImage> = async (png) =>
      (await import('electron')).nativeImage.createFromBuffer(png),
  ) {}

  get name() {
    return this.phone()?.name ?? 'phone'
  }

  refuse(): never {
    throw new Error(phoneRefusal(this.name))
  }

  async screenshot() {
    const { session, state } = this.running()
    const image = await this.decode(Buffer.from(await session.screenshot()))
    if (image.isEmpty()) throw new Error("Couldn't read the phone's screen")
    this.running()
    const { data, mimeType, width, height } = encodeWithin(fitWithin(image))
    const { screen } = state
    this.shot = { session: session.id, width, height, screen, scale: width / screen.width }
    return { data: data.toString('base64'), mimeType, width, height }
  }

  tap(at: ShotPoint) {
    return this.gesture(async (touch) => {
      const point = this.devicePixel(at)
      touch('down', point)
      await sleep(TAP_MS)
      touch('up', point)
    })
  }

  /** Scrolls by `delta`: the finger goes the other way, from `from` or the screen's middle. */
  scroll(from: ShotPoint | null, delta: ShotPoint) {
    return this.gesture(async (touch) => {
      const { shot } = this.lastShot()
      const start = from
        ? this.devicePixel(from)
        : onScreen(devicePoint(shot.screen.width / 2, shot.screen.height / 2), shot.screen)
      const moved = deviceFromShot(delta, shot.scale)
      const end = onScreen(devicePoint(start.x - moved.x, start.y - moved.y), shot.screen)
      if (end.x === start.x && end.y === start.y)
        throw new Error('That moves the finger nowhere. Pass another start or distance.')
      let at = start
      touch('down', start)
      try {
        for (let step = 1; step <= DRAG_STEPS; step++) {
          await sleep(DRAG_MS / DRAG_STEPS)
          const t = step / DRAG_STEPS
          at = devicePoint(
            Math.round(start.x + (end.x - start.x) * t),
            Math.round(start.y + (end.y - start.y) * t),
          )
          touch('move', at)
        }
        await sleep(REST_MS)
      } finally {
        touch('up', at)
      }
    })
  }

  type(text: string) {
    if (!text)
      throw new Error(
        `Pass the text to type; on the ${this.name}, preview_press with Backspace deletes.`,
      )
    const typed = text.replaceAll(/\r\n?/g, '\n')
    if (typed.length > MAX_DEVICE_TEXT)
      throw new Error(
        `The ${this.name} is typed on key by key: pass ${MAX_DEVICE_TEXT} characters at most.`,
      )
    return this.queued(async () => {
      const { session } = this.running()
      const without = session.untypeable(typed)
      if (without.length)
        throw new Error(
          `Nothing was typed: the ${this.name}'s keyboard here has no key for ${without.slice(0, MAX_NAMED).map(named).join(' ')}.`,
        )
      await this.done(session, () => session.input({ kind: 'text', text: typed }))
    })
  }

  press(key: PreviewKey) {
    const input = PHONE_KEYS[key]
    if (!input)
      throw new Error(`The ${this.name} has only ${Object.keys(PHONE_KEYS).join(', ')} to press.`)
    return this.queued(async () => {
      const { session } = this.running()
      await this.done(session, () => session.input(input))
    })
  }

  async wait(ms = 1000) {
    this.running()
    await sleep(ms)
    this.running()
    return `Waited ${ms}ms.`
  }

  /** Opens a page of the app in the phone's browser, again if it's the one it's on. */
  open(url: string) {
    const { session } = this.running()
    session.setUrl(null)
    session.setUrl(url)
    return url
  }

  reload() {
    this.running().session.reopen()
  }

  /** Where `at` is on the screen, when it's in the screenshot the agent was shown. */
  private devicePixel(at: ShotPoint): DevicePoint {
    const { shot } = this.lastShot()
    if (at.x < 0 || at.y < 0 || at.x >= shot.width || at.y >= shot.height)
      throw new Error(`That's outside the ${shot.width}×${shot.height} screenshot.`)
    return onScreen(deviceFromShot(at, shot.scale), shot.screen)
  }

  /** The agent's screenshot, while the phone it's of is there. */
  private lastShot() {
    const { session } = this.running()
    const { shot } = this
    if (!shot || shot.session !== session.id)
      throw new Error('Take preview_screenshot first: x and y are in its pixels.')
    return { session, shot }
  }

  /** A finger on the phone it started on; what comes after that phone goes is dropped. */
  private gesture(
    act: (touch: (phase: 'down' | 'move' | 'up', at: DevicePoint) => void) => Promise<void>,
  ) {
    return this.queued(async () => {
      const { session } = this.lastShot()
      await this.done(session, () =>
        act((phase, at) => session.input({ kind: 'touch', phase, pointer: POINTER, at })),
      )
      if (this.running().session.id !== session.id) throw new Error(RESTARTED)
    })
  }

  /** Acts once the user's own input is through, and waits until the phone has taken it. */
  private async done(session: NonNullable<ShownPhone['session']>, act: () => void | Promise<void>) {
    await session.settled().catch(() => undefined)
    if (this.running().session.id !== session.id) throw new Error(RESTARTED)
    await act()
    await session.settled()
  }

  private queued<T>(act: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(act)
    this.tail = run.catch(() => undefined)
    return run
  }

  private running() {
    this.assertLive()
    const phone = this.phone()
    if (!phone) throw new Error('The preview went back to the web page; nothing more was done.')
    const state = phone.session?.state
    if (phone.session && phone.shown && state?.status === 'running')
      return { session: phone.session, state }
    const why = state && 'message' in state ? ` ${state.message}` : ''
    throw new Error(`The preview is on an ${phone.name}, which isn't on screen now.${why}`)
  }
}
