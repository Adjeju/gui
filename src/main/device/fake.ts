import { nativeImage } from 'electron'
import type { DeviceInput, DeviceOrientation } from '../../shared/device'
import { type DeviceDriver, DeviceError, type DeviceEvents } from './driver'

/** Where a fake phone can be told to fail; `stream` is once it's running. */
export type FakeStage = 'check' | 'start' | 'stream' | 'open' | 'screenshot'

export const FAKE_FPS = 10
/** Its frames hold half the screen's pixels each way, as a real stream may. */
const SCREEN = { width: 780, height: 1688 }
const FRAME_SCALE = 0.5
const SQUARE = 80
const STEP = 8

interface FakeOptions {
  fail?: FakeStage
  fps?: number
  /** The tests without Electron give their own. */
  draw?: (width: number, height: number, step: number) => { jpeg(): Uint8Array; png(): Uint8Array }
}

/** A phone for tests: a square moving down a gray screen. It keeps what it was asked to do. */
export class FakeDevice implements DeviceDriver {
  readonly inputs: DeviceInput[] = []
  readonly opened: string[] = []
  disposed = false
  private on: DeviceEvents | null = null
  private timer: NodeJS.Timeout | null = null
  private step = 0
  private orientation: DeviceOrientation = 'portrait'

  constructor(private readonly options: FakeOptions = {}) {}

  async check() {
    if (this.options.fail === 'check') {
      return {
        status: 'needs_setup',
        reason: 'no_runtime',
        message: 'The fake phone needs setting up.',
      } as const
    }
    return { status: 'off' } as const
  }

  async start(on: DeviceEvents) {
    on.state({ status: 'starting', name: 'Fake phone' })
    this.fails('start', 'boot_failed')
    this.on = on
    this.running()
    this.timer = setInterval(() => this.frame(), 1000 / (this.options.fps ?? FAKE_FPS))
  }

  async open(url: string) {
    this.fails('open', 'open_failed')
    this.opened.push(url)
  }

  input(event: DeviceInput) {
    this.inputs.push(event)
    if (event.kind !== 'rotate' || event.to === this.orientation) return
    this.orientation = event.to
    this.running()
  }

  async screenshot() {
    this.fails('screenshot', 'other')
    const { width, height } = this.screen
    return this.draw(width, height).png()
  }

  refresh() {
    this.frame()
  }

  async dispose() {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private get screen() {
    const { width, height } = SCREEN
    return this.orientation === 'portrait' ? { width, height } : { width: height, height: width }
  }

  private running() {
    const { screen, orientation } = this
    this.on?.state({ status: 'running', name: 'Fake phone', screen, scale: 2, orientation })
  }

  private frame() {
    if (this.options.fail === 'stream') {
      return this.on?.state({
        status: 'failed',
        reason: 'stream_failed',
        message: 'The fake phone stopped.',
      })
    }
    const width = this.screen.width * FRAME_SCALE
    const height = this.screen.height * FRAME_SCALE
    const data = this.draw(width, height).jpeg()
    this.step++
    this.on?.frame({ kind: 'jpeg', data, width, height })
  }

  private draw(width: number, height: number) {
    return (this.options.draw ?? square)(width, height, this.step)
  }

  private fails(stage: FakeStage, reason: 'boot_failed' | 'open_failed' | 'other') {
    if (this.options.fail === stage)
      throw new DeviceError(reason, `The fake phone failed (${stage}).`)
  }
}

function square(width: number, height: number, step: number) {
  const pixels = Buffer.alloc(width * height * 4, 0xcc)
  const top = (step * STEP) % (height - SQUARE)
  const left = Math.round((width - SQUARE) / 2)
  for (let y = top; y < top + SQUARE; y++) {
    const row = (y * width + left) * 4
    pixels.fill(0x20, row, row + SQUARE * 4)
  }
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0xff
  const image = nativeImage.createFromBitmap(pixels, { width, height })
  return { jpeg: () => image.toJPEG(80), png: () => image.toPNG() }
}
