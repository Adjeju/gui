import { randomUUID } from 'node:crypto'
import type { DevicePoint } from '../../shared/coords'
import {
  DEVICE_NAMES,
  type DeviceInput,
  type DeviceKind,
  type DeviceProblem,
  type DeviceState,
} from '../../shared/device'
import type { track } from '../analytics'
import type { ProjectResources } from '../project-resources'
import { type DeviceDriver, DeviceError, type DeviceEvents } from './driver'
import { FramePipe, type FramePort } from './frames'
import { deviceUrl } from './url'

/** Counts a usage event (analytics.ts, which needs Electron). */
type Track = typeof track

/**
 * One phone in one project's opening: started once, over when it's disposed or it fails.
 * Choosing the phone again makes a new one (`showDevice`).
 */
export class DeviceSession {
  readonly id = randomUUID()
  private current: DeviceState = { status: 'off' }
  private ended: Promise<void> | null = null
  private pipe: FramePipe | null = null
  /** The fingers on the screen, and where */
  private readonly fingers = new Map<number, DevicePoint>()
  /** The app's address while its server runs, and the one last opened */
  private url: string | null = null
  private opened: string | null = null
  private opening = false

  /** `live`: the opening it belongs to still has it. `changed` is told of every state, `track` of usage. */
  constructor(
    readonly kind: DeviceKind,
    private readonly driver: DeviceDriver,
    private readonly live: () => boolean,
    private readonly changed: (state: DeviceState) => void,
    private readonly track: Track,
  ) {}

  get state() {
    return this.current
  }

  /** It failed, needs setting up or was disposed: nothing of it runs. */
  get over() {
    return this.ended !== null
  }

  /** `after`: the phone before it, which lets go of what it held first. */
  async start(after: Promise<void>) {
    this.set({ status: 'checking' })
    try {
      await after
      if (!this.going) return
      const check = await this.driver.check()
      if (!this.going) return
      if (check.status !== 'off') return this.fail(check)
      this.set({ status: 'starting', name: null })
      await this.driver.start(this.events)
      // Reading it through the getter: the driver changed it meanwhile.
      if (this.going && this.state.status !== 'running') {
        throw new Error('The phone started without its screen')
      }
    } catch (error) {
      if (this.going) this.fail(problem(error))
    }
  }

  /** The app's address; null while its server isn't running, so a restarted one opens again. */
  setUrl(url: string | null) {
    this.url = url
    if (!url) this.opened = null
    void this.openPage()
  }

  /** The app's page again, where it starts (Reload). */
  reopen() {
    this.opened = null
    void this.openPage()
  }

  input(event: DeviceInput) {
    if (!this.going || this.current.status !== 'running') return
    if (event.kind === 'touch') {
      const { phase, pointer, at } = event
      if (phase === 'up') this.fingers.delete(pointer)
      else if (phase === 'down' || this.fingers.has(pointer)) this.fingers.set(pointer, at)
    }
    this.driver.input(event)
  }

  /** Once the input so far has reached the phone. */
  async settled() {
    this.assertRunning()
    await this.driver.settled()
  }

  /** What in `text` the phone can't type. */
  untypeable(text: string) {
    return this.driver.untypeable(text)
  }

  async screenshot(): Promise<Uint8Array> {
    this.assertRunning()
    return this.driver.screenshot()
  }

  /**
   * Sends the screen's frames to `port` (shared/device.ts), instead of the one before it. Once
   * the port closes, whoever touched the screen there can't lift their fingers: they lift.
   */
  watch(port: FramePort) {
    this.pipe?.close()
    if (!this.going) return port.close()
    this.pipe = new FramePipe(
      port,
      () => {
        if (this.going && this.current.status === 'running') this.driver.refresh()
      },
      () =>
        this.fail({
          status: 'failed',
          reason: 'stream_failed',
          message: `Gui couldn’t draw the ${DEVICE_NAMES[this.kind]}’s screen. Try again.`,
        }),
      () => this.lift(),
    )
  }

  /** Ends the phone and closes the port; settles once nothing of it runs. */
  dispose(): Promise<void> {
    if (this.ended) return this.ended
    this.pipe?.close()
    this.pipe = null
    this.ended = this.driver
      .dispose()
      .catch((error: unknown) => console.error('[gui] device teardown failed', error))
    return this.ended
  }

  private assertRunning() {
    if (this.going && this.current.status === 'running') return
    throw new DeviceError('other', 'The phone isn’t running.')
  }

  private lift() {
    for (const [pointer, at] of this.fingers)
      this.input({ kind: 'touch', phase: 'up', pointer, at })
  }

  private get going() {
    return !this.ended && this.live()
  }

  private readonly events: DeviceEvents = {
    frame: (frame) => {
      if (this.going) this.pipe?.send(frame)
    },
    state: (state) => {
      if (!this.going) return
      if (state.status === 'failed' || state.status === 'needs_setup') return this.fail(state)
      this.set(state)
      if (state.status !== 'running') return
      // Whoever was watching it start has drawn nothing yet.
      if (this.pipe) this.driver.refresh()
      void this.openPage()
    },
  }

  /** Opens the app's page if the phone isn't on it; the newest address wins. */
  private async openPage() {
    if (this.opening) return
    this.opening = true
    try {
      while (this.going && this.current.status === 'running') {
        const { url } = this
        if (!url || url === this.opened) break
        this.opened = url
        const address = await deviceUrl(url)
        if (!this.going) break
        if (url === this.url) await this.driver.open(address)
      }
    } catch (error) {
      if (this.going) {
        this.fail(problem(error, 'open_failed', 'The phone couldn’t open the app.'))
      }
    } finally {
      this.opening = false
    }
  }

  private fail(state: DeviceProblem) {
    if (!this.going) return
    this.set(state)
    void this.dispose()
  }

  private set(state: DeviceState) {
    if (!this.going) return
    this.count(state)
    this.current = state
    this.changed(state)
  }

  /** Counts it coming up, and how it failed. */
  private count(state: DeviceState) {
    const { kind } = this
    if (state.status === 'running') this.track('phone_preview_started', { kind })
    else if (state.status === 'failed' || state.status === 'needs_setup') {
      this.track('phone_preview_failed', { kind, reason: state.reason })
    }
  }
}

function problem(
  error: unknown,
  reason: DeviceProblem['reason'] = 'other',
  message = 'The phone couldn’t start.',
): DeviceProblem {
  if (error instanceof DeviceError) {
    return { status: 'failed', reason: error.reason, message: error.message }
  }
  // A driver's own errors aren't for the user, nor for usage data.
  console.error('[gui] device failed', error)
  return { status: 'failed', reason, message }
}

/**
 * Puts a phone in an opening, once the one before it has let go of what it held. `changed`
 * hears only while it's still this opening's phone.
 */
export function showDevice(
  resources: ProjectResources,
  kind: DeviceKind,
  driver: DeviceDriver,
  changed: (state: DeviceState, session: DeviceSession) => void,
  track: Track,
): DeviceSession {
  const closed = resources.closeDevice()
  const { generation } = resources
  const session: DeviceSession = new DeviceSession(
    kind,
    driver,
    () => resources.stillCurrent(generation) && resources.device === session,
    (state) => changed(state, session),
    track,
  )
  resources.device = session
  void session.start(closed)
  return session
}
