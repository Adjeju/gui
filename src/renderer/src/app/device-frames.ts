import type { DeviceFrame, DeviceVideoConfig } from '../../../shared/device'

type VideoPacket = Extract<DeviceFrame, { kind: 'h264' }>

/** A decoder that holds a frame back until more come is answered for anyway, or none would. */
const HELD_MS = 100
/** Minimum gap between key-frame requests so a flaky delta can't loop refreshes at frame rate. */
const NEED_KEY_MS = 250

/**
 * Draws a phone's frames on a canvas, newest only. An H.264 stream that can't be decoded is
 * tried once more from its next key frame, requested right away; failing again before
 * anything is drawn, it's given up.
 */
export class FramePainter {
  private readonly context: CanvasRenderingContext2D | null
  /** The frames' numbers, in the order they came: an H.264 one's timestamp */
  private count = 0
  private painted = 0
  private queue: Promise<void> = Promise.resolve()
  private decoder: VideoDecoder | null = null
  /** What the decoder is set up for */
  private setUp = ''
  /** Frames being decoded, and how to say each is done with */
  private readonly decoding = new Map<number, () => void>()
  /** It couldn't be decoded, and nothing was since. */
  private failed = false
  /** When `needKey` was last called, to throttle repeated recovery requests. */
  private lastNeedKey = -Infinity
  private closed = false

  /** `gaveUp` is called once, and nothing is drawn after it. `needKey` asks for a key frame. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly gaveUp: () => void,
    private readonly needKey: () => void = () => {},
    private readonly now: () => number = Date.now,
  ) {
    this.context = canvas.getContext('2d', { alpha: false })
  }

  /** Settles once the frame is drawn, or won't be. Never rejects. */
  draw(frame: DeviceFrame): Promise<void> {
    const n = ++this.count
    if (frame.kind === 'jpeg') return this.drawImage(frame.data, n)
    return new Promise((done) => {
      this.queue = this.queue
        .then(() => this.decode(frame, n, done))
        .catch((error: unknown) => {
          this.fail(error)
          done()
        })
    })
  }

  close() {
    this.closed = true
    this.drop()
  }

  private async drawImage(data: Uint8Array, n: number) {
    try {
      const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
      const image = await createImageBitmap(blob)
      this.paint(image, image.width, image.height, n)
      image.close()
    } catch (error) {
      console.error('[gui] a phone’s picture couldn’t be drawn', error)
    }
  }

  private async decode(packet: VideoPacket, n: number, done: () => void) {
    if (packet.key && !this.closed) await this.prepare(packet.config)
    const { decoder } = this
    if (!decoder || this.closed) return done()
    const timer = setTimeout(done, HELD_MS)
    this.decoding.set(n, () => {
      clearTimeout(timer)
      done()
    })
    const type = packet.key ? 'key' : 'delta'
    const { data } = packet
    decoder.decode(
      new EncodedVideoChunk({ type, timestamp: n, data: data as Uint8Array<ArrayBuffer> }),
    )
  }

  /** A decoder for what a key frame says it is: the one there, if it's set up for that. */
  private async prepare({ codec, width, height }: DeviceVideoConfig) {
    const wanted = `${codec} ${width}x${height}`
    if (this.decoder && this.setUp === wanted) return
    // No `description`: the packets are Annex B.
    const config = { codec, codedWidth: width, codedHeight: height, optimizeForLatency: true }
    const { supported } = await VideoDecoder.isConfigSupported(config)
    if (this.closed) return
    if (!supported) throw new Error(`${wanted} isn’t supported`)
    this.drop()
    const decoder: VideoDecoder = new VideoDecoder({
      output: (frame) => {
        this.failed = false
        this.paint(frame, frame.displayWidth, frame.displayHeight, frame.timestamp)
        frame.close()
        this.settle(frame.timestamp)
      },
      error: (error) => {
        if (decoder === this.decoder) this.fail(error)
      },
    })
    decoder.configure(config)
    this.decoder = decoder
    this.setUp = wanted
  }

  private paint(image: CanvasImageSource, width: number, height: number, n: number) {
    const { canvas, context } = this
    if (this.closed || !context || n < this.painted) return
    this.painted = n
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    context.drawImage(image, 0, 0)
  }

  /** Every frame up to this one is done with. */
  private settle(upTo: number) {
    for (const [n, done] of this.decoding) {
      if (n > upTo) continue
      this.decoding.delete(n)
      done()
    }
  }

  private fail(error: unknown) {
    if (this.closed) return
    console.error('[gui] a phone’s video couldn’t be decoded', error)
    if (this.failed) {
      this.close()
      this.gaveUp()
    } else {
      this.failed = true
      this.drop()
      const now = this.now()
      if (now - this.lastNeedKey >= NEED_KEY_MS) {
        this.lastNeedKey = now
        this.needKey()
      }
    }
  }

  private drop() {
    const { decoder } = this
    this.decoder = null
    if (decoder && decoder.state !== 'closed') decoder.close()
    this.settle(this.count)
  }
}
