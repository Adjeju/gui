import { createRequire } from 'node:module'
import { annexB, type H264Setup, readAvcC } from './h264'
import { Fingers, keyFor, SHIFT, type TouchPhase } from './iphone-input'
import type { FromHelper, HelperInput, ToHelper } from './iphone-protocol'

// The process that reads a simulator's screen and touches it (iphone.ts), through
// @expo/serve-sim's native code: private parts of Xcode, kept out of Gui's main process. One
// for each time a phone boots: after a reboot its touches would go nowhere. serve-sim's own
// command and server are never run: the command opens Device Hub, the server a port.

/** The part of serve-sim's native code used here (its src/native.ts). */
interface Native {
  SimCapture: new (
    udid: string,
    mjpegFps: number,
    mjpegQuality: number,
    maxDimension: number,
    h264Fps: number,
    h264Bitrate: number,
    screen: number,
  ) => {
    start(): Promise<void>
    stop(): Promise<void>
    screenSize(): Promise<{ width: number; height: number; screenId?: number }>
    subscribe(
      codec: number,
      frame: (data: Uint8Array, width: number, height: number) => Promise<void>,
    ): Promise<unknown>
    updateStreamSettings(
      mjpegFps: number,
      mjpegQuality: number,
      maxDimension: number,
      h264Fps: number,
      h264Bitrate: number,
    ): Promise<void>
    screenshot(screen: number, maxWidth: number): Promise<Uint8Array>
  }
  SimHID: new (
    udid: string,
  ) => {
    setScreen(screen: number): Promise<boolean>
    touch(
      phase: TouchPhase,
      x: number,
      y: number,
      w: number,
      h: number,
      edge: number,
    ): Promise<void>
    multiTouch(
      phase: TouchPhase,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      w: number,
      h: number,
    ): Promise<void>
    key(phase: 'down' | 'up', usage: number): Promise<void>
  }
}

const AVCC = 1
/** A packet: its length in four bytes, what it is in one, and what it holds. */
const HEADER = 5
const SETUP = 1
const KEY = 2
const DELTA = 3
const MAIN_SCREEN = 1
const FPS = 60
const BITRATE = 6_000_000
/** The encoder's own key frames come every 5 to 6 seconds; a decoder in trouble waits for one. */
const KEY_EVERY_MS = 2000
/** Keys sent before the keyboard of a field just tapped is up may be lost. */
const KEYBOARD_UP_MS = 1000
const RETRY_MS = 250
/** Enough for a phone's first boot on a slow Mac. */
const READY_MS = 60_000

const port = process.parentPort
const send = (message: FromHelper) => port.postMessage(message)
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const said = (error: unknown) => (error instanceof Error ? error.message : String(error))

function load(): Native | null {
  try {
    const native = createRequire(import.meta.url)(process.argv[2] ?? '') as Native
    send({ is: 'loaded' })
    return native
  } catch (error) {
    send({ is: 'failed', stage: 'load', detail: said(error) })
    return null
  }
}

/** Until it works, or time is up and the last error is thrown. */
async function retry<T>(attempt: () => Promise<T>): Promise<T> {
  const until = Date.now() + READY_MS
  for (;;) {
    try {
      return await attempt()
    } catch (error) {
      if (Date.now() > until) throw error
      await wait(RETRY_MS)
    }
  }
}

class Phone {
  private readonly capture: InstanceType<Native['SimCapture']>
  private hid: InstanceType<Native['SimHID']> | null = null
  private screen: { width: number; height: number } | null = null
  private setup: H264Setup | null = null
  private bitrate = BITRATE
  private readonly fingers = new Fingers()
  /** Touches and keys are each sent in order; typing a long text doesn't hold up a tap. */
  private touching: Promise<unknown> = Promise.resolve()
  private typing: Promise<unknown> = Promise.resolve()
  private touched = 0

  constructor(
    private readonly native: Native,
    private readonly udid: string,
  ) {
    this.capture = new native.SimCapture(udid, FPS, 0.7, 0, FPS, BITRATE, 0)
  }

  async start() {
    try {
      // Right after it boots, a phone has no screen yet.
      await retry(() => this.capture.start())
      await this.capture.subscribe(AVCC, (...frame) => this.frame(...frame))
      setInterval(() => this.refresh(), KEY_EVERY_MS)
    } catch (error) {
      return send({ is: 'failed', stage: 'screen', detail: said(error) })
    }
    try {
      this.hid = await retry(async () => {
        // Its setup is kept per instance, failed or not.
        const hid = new this.native.SimHID(this.udid)
        if ((await hid.setScreen(MAIN_SCREEN)) === false) throw new Error('No keyboard')
        return hid
      })
    } catch (error) {
      send({ is: 'failed', stage: 'input', detail: said(error) })
    }
  }

  /** A key frame: the encoder has no call for one, but starts over for another bitrate. */
  refresh() {
    this.bitrate = this.bitrate === BITRATE ? BITRATE + 1 : BITRATE
    this.capture.updateStreamSettings(FPS, 0.7, 0, FPS, this.bitrate).catch(() => undefined)
  }

  async screenshot(id: number) {
    const png = await this.capture.screenshot(MAIN_SCREEN, 0).catch(() => null)
    send({ is: 'picture', id, png: png && new Uint8Array(png) })
  }

  input(input: HelperInput) {
    const { hid, screen } = this
    if (!hid || !screen) return
    if (input.kind === 'text') {
      for (const char of input.text) {
        this.typing = this.typing.then(() => this.type(char)).catch(() => undefined)
      }
      return
    }
    const call = this.fingers.touch(input)
    if (!call) return
    if (call.phase === 'end') this.touched = Date.now()
    const [a, b] = call.points.map(({ x, y }) => ({ x: x / screen.width, y: y / screen.height }))
    const { width, height } = screen
    this.touching = this.touching
      .then(() => {
        if (a && b) return hid.multiTouch(call.phase, a.x, a.y, b.x, b.y, width, height)
        if (a) return hid.touch(call.phase, a.x, a.y, width, height, 0)
      })
      .catch(() => undefined)
  }

  /** Characters with no key are left out: a simulator takes no paste from its keyboard. */
  private async type(char: string) {
    const key = keyFor(char)
    if (!key || !this.hid) return
    const early = this.touched + KEYBOARD_UP_MS - Date.now()
    if (early > 0) await wait(early)
    if (key.shift) await this.hid.key('down', SHIFT)
    await this.hid.key('down', key.usage)
    await this.hid.key('up', key.usage)
    if (key.shift) await this.hid.key('up', SHIFT)
  }

  private async frame(data: Uint8Array, width: number, height: number) {
    const kind = data[HEADER - 1]
    const held = data.subarray(HEADER)
    try {
      if (kind === SETUP) this.setup = readAvcC(held)
      else if (kind === KEY || kind === DELTA) this.packet(held, kind === KEY, width, height)
    } catch (error) {
      send({ is: 'failed', stage: 'screen', detail: said(error) })
    }
  }

  /** `annexB` copies: the native code reuses the packet's memory. */
  private packet(data: Uint8Array, key: boolean, width: number, height: number) {
    const { setup } = this
    if (!setup) return
    if (!this.screen) {
      this.screen = { width, height }
      send({ is: 'screen', width, height })
    }
    if (key) {
      const config = { codec: setup.codec, width, height }
      const whole = annexB(data, setup.parameterSets)
      send({ is: 'frame', frame: { kind: 'h264', key: true, data: whole, config } })
    } else {
      send({ is: 'frame', frame: { kind: 'h264', key: false, data: annexB(data) } })
    }
  }
}

const native = load()
let phone: Phone | null = null
port.on('message', ({ data }: { data: ToHelper }) => {
  if (data.do === 'start' && native) {
    phone = new Phone(native, data.udid)
    void phone.start()
  } else if (data.do === 'input') phone?.input(data.input)
  else if (data.do === 'refresh') phone?.refresh()
  else if (data.do === 'screenshot') void phone?.screenshot(data.id)
})
