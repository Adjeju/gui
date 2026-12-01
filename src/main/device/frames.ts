import { MAX_DEVICE_FRAMES_IN_FLIGHT } from '../../shared/bounded'
import { DEVICE_NEED_KEY, DEVICE_UNDRAWN, type DeviceFrame } from '../../shared/device'

/** Main's end of the port a renderer draws frames from: Electron's MessagePortMain. */
export interface FramePort {
  postMessage(message: unknown): void
  on(event: 'message' | 'close', listener: (event?: { data?: unknown }) => void): unknown
  start(): void
  close(): void
}

/** Only these bytes: a view into a larger buffer would be sent with all of it. */
const own = (data: Uint8Array) =>
  data.byteLength === data.buffer.byteLength ? data : new Uint8Array(data)

/**
 * Frames to one renderer, no faster than it draws them (shared/device.ts): it answers each
 * one, and past MAX_DEVICE_FRAMES_IN_FLIGHT the newest JPEG waits and the rest are dropped.
 * A dropped H.264 packet breaks what follows it, so the stream goes on from a key frame.
 */
export class FramePipe {
  private inFlight = 0
  private waiting: DeviceFrame | null = null
  /** The next H.264 packet sent must be a key frame, and whether one was asked for. */
  private needsKey = true
  private asked = true
  private closed = false

  /**
   * `refresh` asks the phone for a whole picture; `undrawn` hears the renderer gave up;
   * `ended` is told once, when the port closes.
   */
  constructor(
    private readonly port: FramePort,
    private readonly refresh: () => void,
    private readonly undrawn: () => void,
    private readonly ended: () => void = () => {},
  ) {
    port.on('message', (event) => {
      if (event?.data === DEVICE_UNDRAWN) {
        if (!this.closed) this.undrawn()
      } else if (event?.data === DEVICE_NEED_KEY) {
        this.requestKey()
      } else {
        this.drawn()
      }
    })
    port.on('close', () => this.over())
    port.start()
    refresh()
  }

  send(frame: DeviceFrame) {
    if (this.closed) return
    const full = this.inFlight >= MAX_DEVICE_FRAMES_IN_FLIGHT
    if (frame.kind === 'jpeg') {
      if (full) this.waiting = frame
      else this.post(frame)
      return
    }
    if (full || (this.needsKey && !frame.key)) {
      // A drop after a key frame is a new gap, to be asked about once there's room.
      if (full && (!this.needsKey || frame.key)) this.asked = false
      this.needsKey = true
      return
    }
    this.needsKey = false
    this.post(frame)
  }

  close() {
    if (this.over()) this.port.close()
  }

  /** False when it already was. */
  private over() {
    if (this.closed) return false
    this.closed = true
    this.waiting = null
    this.ended()
    return true
  }

  private post(frame: DeviceFrame) {
    this.inFlight++
    this.port.postMessage({ ...frame, data: own(frame.data) })
  }

  private requestKey() {
    if (this.closed) return
    this.needsKey = true
    this.asked = true
    this.refresh()
  }

  private drawn() {
    if (this.closed) return
    this.inFlight = Math.max(0, this.inFlight - 1)
    const { waiting } = this
    this.waiting = null
    if (waiting) this.post(waiting)
    if (this.needsKey && !this.asked) {
      this.asked = true
      this.refresh()
    }
  }
}
