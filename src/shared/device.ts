import type { DevicePoint } from './coords'

/**
 * The phone preview: a simulator or emulator Gui runs with no window of its own, drawn where
 * the web preview sits (main/device/).
 *
 * Showing one, from the window's chrome: while `preview.deviceSession` is an id, call
 * `gui.watchDevice(id)`. Main answers with a MessagePort, which the preload hands to the page:
 *
 *     const onPort = (event: MessageEvent) => {
 *       if (event.source !== window || event.data?.type !== DEVICE_PORT) return
 *       if (event.data.session !== id) return
 *       const port = event.ports[0]
 *       port.onmessage = ({ data: frame }: MessageEvent<DeviceFrame>) => {
 *         draw(frame).finally(() => port.postMessage(null)) // ready for another
 *       }
 *     }
 *     window.addEventListener('message', onPort)
 *     gui.watchDevice(id)
 *     // Done (another tab, another session, unmounted): remove the listener, close the port.
 *
 * Answer every frame with one message once it's drawn (or failed to draw): main keeps only
 * MAX_DEVICE_FRAMES_IN_FLIGHT unanswered and drops what comes meanwhile. The first frame is
 * always whole, an H.264 stream resumes on a key frame after a drop, and the port closes when
 * its session ends. Watching again replaces the port before it. A page that can't draw the
 * stream posts DEVICE_UNDRAWN, which fails the session.
 */

export const DEVICE_KINDS = ['iphone', 'android'] as const
export type DeviceKind = (typeof DEVICE_KINDS)[number]
/** What a project's preview is: its page, or the page on a phone */
export type PreviewTarget = 'web' | DeviceKind

export const DEVICE_NAMES: Record<DeviceKind, string> = { iphone: 'iPhone', android: 'Android' }

export const isDeviceKind = (value: unknown): value is DeviceKind =>
  DEVICE_KINDS.some((kind) => kind === value)
export const isPreviewTarget = (value: unknown): value is PreviewTarget =>
  value === 'web' || isDeviceKind(value)

/**
 * Why a phone can't be shown. Usage data sends these, so they are names from this list
 * only: never a path, a command or an error's text.
 */
export const DEVICE_REASONS = [
  'no_xcode',
  'no_runtime',
  'licence',
  'helper_missing',
  'unsupported_os',
  'boot_failed',
  'stream_failed',
  'open_failed',
  'other',
] as const
export type DeviceReason = (typeof DEVICE_REASONS)[number]

export type DeviceOrientation = 'portrait' | 'landscape'

/** A phone that's up. */
export interface RunningDevice {
  status: 'running'
  name: string
  /**
   * The screen in device pixels, as it's turned now (wider than tall in landscape). A frame
   * may hold fewer pixels; touches are always in these.
   */
  screen: { width: number; height: number }
  /** Device pixels per point: 3 on most iPhones */
  scale: number
  orientation: DeviceOrientation
}

/** A phone that isn't up, and what to do about it: `message` is for the user, in plain words. */
export interface DeviceProblem {
  status: 'needs_setup' | 'failed'
  reason: DeviceReason
  message: string
}

/**
 * `off` and the problems are where a phone rests; nothing of it runs then. `name` is null
 * until the phone to start is known.
 */
export type DeviceState =
  | { status: 'off' }
  | { status: 'checking' }
  | { status: 'starting'; name: string | null }
  | RunningDevice
  | DeviceProblem

/** What a WebCodecs `VideoDecoder` needs: `codec` is its string, `avc1.42e01f` */
export interface DeviceVideoConfig {
  codec: string
  width: number
  height: number
}

/** The screen's picture, upright. An `h264` packet is Annex B; every key frame has its config. */
export type DeviceFrame =
  | { kind: 'jpeg'; data: Uint8Array; width: number; height: number }
  | { kind: 'h264'; data: Uint8Array; key: true; config: DeviceVideoConfig }
  | { kind: 'h264'; data: Uint8Array; key: false; config?: undefined }

export const DEVICE_KEYS = ['home', 'lock', 'back', 'volume_up', 'volume_down'] as const
export type DeviceKey = (typeof DEVICE_KEYS)[number]

/**
 * What the user (or an agent) does to the phone. A finger keeps its `pointer` from down to
 * up, so two make a pinch. `text` is typed as it is, with `\n` for Return and `\b` for Delete.
 */
export type DeviceInput =
  | { kind: 'touch'; phase: 'down' | 'move' | 'up'; pointer: number; at: DevicePoint }
  | { kind: 'text'; text: string }
  | { kind: 'key'; key: DeviceKey }
  | { kind: 'rotate'; to: DeviceOrientation }

const MAX_POINTER = 9
export const MAX_DEVICE_TEXT = 10_000

/** Input from a renderer, before a driver sees it. */
export function isDeviceInput(value: unknown): value is DeviceInput {
  if (typeof value !== 'object' || value === null) return false
  const input = value as Record<string, unknown>
  if (input.kind === 'text') {
    return (
      typeof input.text === 'string' && input.text !== '' && input.text.length <= MAX_DEVICE_TEXT
    )
  }
  if (input.kind === 'key') return DEVICE_KEYS.some((key) => key === input.key)
  if (input.kind === 'rotate') return input.to === 'portrait' || input.to === 'landscape'
  if (input.kind !== 'touch') return false
  const { phase, pointer } = input
  const at = (input.at ?? {}) as Record<string, unknown>
  return (
    (phase === 'down' || phase === 'move' || phase === 'up') &&
    Number.isInteger(pointer) &&
    (pointer as number) >= 0 &&
    (pointer as number) <= MAX_POINTER &&
    Number.isFinite(at.x) &&
    Number.isFinite(at.y)
  )
}

/** The message the preload hands a page its frames' port with. */
export const DEVICE_PORT = 'gui:device-port'
/** What a page posts on that port when the phone's stream can't be drawn on this computer. */
export const DEVICE_UNDRAWN = 'undrawn'
