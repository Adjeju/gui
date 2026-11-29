import { useEffect, useRef, useState } from 'react'
import {
  MAX_NARRATED_RECORDING_MS,
  MAX_RECORDING_MS,
  MAX_RECORDING_VIDEO_BYTES,
  NARRATED_RECORDING_FPS,
  RECORDING_FPS,
} from '../../../shared/bounded'
import type { WindowState } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { CircleDot, Mic, Square, X } from '../lib/icons'
import { Button, HIT_AREA, IconButton, TIGHT_HIT_AREA } from '../lib/ui'
import { PointerOverlay } from './recording-pointer'
import { captureVoice, type Voice } from './recording-voice'

/** Frames for the agent are at most this many pixels on their longer side. */
const FRAME_SIZE = 1568
/** The clip itself, as played back. */
const VIDEO_SIZE = 1920
/** Whether the last recording was started with your voice: ⌥⌘R starts that kind again. */
const NARRATE_KEY = 'gui:narrate-recordings'
/** Between Record and the menu under it, as the toolbar's other menus */
const MENU_GAP = 4

function savedNarrate() {
  try {
    return localStorage.getItem(NARRATE_KEY) === 'true'
  } catch {
    return false
  }
}

/** A recording in progress, for its timer and mic level */
interface Live {
  /** performance.now() when it started */
  started: number
  voice: Voice | null
}

/** `unavailable`: why there's nothing to record (the toolbar's `captureBlocked`), or null. */
export function RecordButton({
  state,
  unavailable,
}: {
  state: WindowState
  unavailable: string | null
}) {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'saving'>('idle')
  // Set once as it starts: the timer and the level redraw themselves, not the whole button.
  const [live, setLive] = useState<Live | null>(null)
  const [narrate, setNarrate] = useState(savedNarrate)
  const [error, setError] = useState<string | null>(null)
  /** Recording goes on, but without the user's voice: why */
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null)
  const stop = useRef<(() => void) | null>(null)
  const busy = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => () => stop.current?.(), [])
  // A phone in the page's place: there's nothing more to record.
  const { target } = state.preview
  useEffect(() => {
    if (target !== 'web') stop.current?.()
  }, [target])
  const shown = error ?? voiceNotice
  const dismiss = () => {
    setError(null)
    setVoiceNotice(null)
  }
  useEffect(() => {
    if (!shown) return
    const clear = () => {
      setError(null)
      setVoiceNotice(null)
    }
    const timer = setTimeout(clear, 8000)
    // Like a notice, it goes with Esc or a click anywhere else.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clear()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) clear()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [shown])

  /** Record's menu chose with your voice or without: remembered for ⌥⌘R. */
  const choose = (next: boolean) => {
    if (next === narrate) return
    setNarrate(next)
    try {
      localStorage.setItem(NARRATE_KEY, String(next))
    } catch {}
    // This Mac's speech model downloads now, if it hasn't yet, while the clip records.
    if (next) void gui.prepareNarration().catch(() => undefined)
  }

  /** Record's menu, under it: Record, or Record with Voice. Main starts the one chosen. */
  const openMenu = () => {
    const box = button.current?.getBoundingClientRect()
    if (!box) return
    void gui.showRecordMenu({ x: box.left, y: box.bottom + MENU_GAP }, narrate)
  }

  const start = async (narrate: boolean) => {
    if (busy.current) return
    busy.current = true
    setPhase('starting')
    setError(null)
    setVoiceNotice(null)
    let id: string | null = null
    let stream: MediaStream | null = null
    let voice: Voice | null = null
    let interval: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let offs: (() => void)[] = []
    let failure: string | null = null
    try {
      const armed = await gui.startRecording(narrate)
      id = armed.id
      if (armed.notice) setVoiceNotice(armed.notice)
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { max: 30 }, width: { max: 1920 }, height: { max: 1920 } },
        audio: false,
      })
      if (armed.narrated) {
        voice = await captureVoice().catch((cause: unknown) => {
          setVoiceNotice(
            cause instanceof Error && cause.name === 'NotAllowedError'
              ? 'Gui can’t use the microphone. Recording without your voice.'
              : `Recording without your voice: ${cause instanceof Error ? cause.message : 'the microphone is unavailable.'}`,
          )
          return null
        })
      }
      const narrated = voice !== null
      const maxDuration = narrated ? MAX_NARRATED_RECORDING_MS : MAX_RECORDING_MS
      const fps = narrated ? NARRATED_RECORDING_FPS : RECORDING_FPS
      const video = document.createElement('video')
      video.muted = true
      video.srcObject = stream
      await video.play()
      const current = await gui.getState()
      if (
        current.activeTab !== state.activeTab ||
        current.project?.root !== state.project?.root ||
        current.preview.target !== 'web' ||
        !current.preview.selectable
      )
        throw new Error('Preview changed while recording was starting.')
      const mimeType = (
        narrated
          ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      ).find((type) => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('Video recording is unavailable.')

      // The page's frames with the pointer drawn on top: the clip records this canvas.
      const fit = Math.min(1, VIDEO_SIZE / Math.max(video.videoWidth, video.videoHeight, 1))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(2, Math.round((video.videoWidth * fit) / 2) * 2)
      canvas.height = Math.max(2, Math.round((video.videoHeight * fit) / 2) * 2)
      const context = canvas.getContext('2d')
      const shrink = Math.min(1, FRAME_SIZE / Math.max(canvas.width, canvas.height))
      const still = document.createElement('canvas')
      still.width = Math.max(1, Math.round(canvas.width * shrink))
      still.height = Math.max(1, Math.round(canvas.height * shrink))
      const stillContext = still.getContext('2d')
      if (!context || !stillContext) throw new Error('Couldn’t capture preview frames.')
      // Canvas pixels per CSS pixel of the page: the capture is in device pixels.
      const unit = (canvas.width / Math.max(1, video.videoWidth)) * window.devicePixelRatio
      const pointer = new PointerOverlay()
      const recordingId = id
      offs.push(
        gui.onRecordingCursor((cursor) => {
          if (cursor.id === recordingId) pointer.set(cursor)
        }),
      )
      const composed = canvas.captureStream(30)
      const tracks = [...composed.getVideoTracks(), ...(voice ? [voice.track] : [])]
      const recorder = new MediaRecorder(new MediaStream(tracks), {
        mimeType,
        videoBitsPerSecond: narrated ? 2_000_000 : 3_000_000,
      })
      let bytes = 0
      /** Video chunks on their way to main, in order */
      let saving: Promise<void> = Promise.resolve()
      let stopping = false
      let pending: Promise<void> = Promise.resolve()
      let capturing = false
      let last = -Infinity
      let fresh = true
      const started = performance.now()
      let durationMs = 0
      const finish = () => {
        if (stopping) return
        stopping = true
        durationMs = Math.min(maxDuration + 1000, Math.max(performance.now() - started, last))
        setLive(null)
        setPhase('saving')
        clearInterval(interval)
        clearTimeout(deadline)
        for (const off of offs) off()
        offs = []
        if (recorder.state !== 'inactive') recorder.stop()
        for (const track of stream?.getTracks() ?? []) track.stop()
        for (const track of composed.getTracks()) track.stop()
      }
      stop.current = finish
      recorder.ondataavailable = (event) => {
        if (!event.data.size || failure) return
        bytes += event.data.size
        if (bytes > MAX_RECORDING_VIDEO_BYTES) {
          failure = 'Recording reached its size limit. Record a shorter clip.'
          finish()
          return
        }
        // Each second goes to main as it's made, so stopping a long clip doesn't gather all
        // of it here and copy it again.
        const data = event.data
        saving = saving
          .then(async () => {
            if (failure) return
            const accepted = await gui.saveRecordingVideo(
              recordingId,
              new Uint8Array(await data.arrayBuffer()),
            )
            if (!accepted && !failure) {
              failure = 'Recording stopped because the preview closed. Record again.'
              finish()
            }
          })
          .catch((cause: unknown) => {
            failure ??= readableError(cause) || 'Couldn’t save the recording.'
            finish()
          })
      }
      recorder.onerror = () => {
        failure = 'Couldn’t encode the recording.'
        finish()
      }
      recorder.onstop = async () => {
        try {
          await pending
          await saving
          const audio = voice ? await voice.finish().catch(() => null) : null
          if (failure) throw new Error(failure)
          // Release the capture before main gives the keyboard to the chat.
          video.srcObject = null
          await gui.finishRecording(
            recordingId,
            durationMs,
            performance.timeOrigin + started,
            audio,
          )
        } catch (cause) {
          await gui.discardRecording(recordingId).catch(() => undefined)
          setError(readableError(cause) || 'Couldn’t save the recording.')
        } finally {
          voice?.dispose()
          video.srcObject = null
          stop.current = null
          busy.current = false
          setLive(null)
          setPhase('idle')
        }
      }
      // A new frame from the page, or the pointer moved: draw it, and keep a still of it
      // for the agent at most `fps` times a second.
      const draw = () => {
        if (stopping) return
        const moved = pointer.takeChanged()
        if (!fresh && !moved) return
        fresh = false
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        pointer.draw(context, canvas.width, canvas.height, unit)
        const at = Math.round((performance.now() - started) * 100) / 100
        if (capturing || at > maxDuration || at - last < 1000 / fps - 1) return
        capturing = true
        last = at
        stillContext.drawImage(canvas, 0, 0, still.width, still.height)
        pending = new Promise<Blob>((resolve, reject) =>
          still.toBlob(
            (blob) => (blob ? resolve(blob) : reject(new Error('Couldn’t encode a frame.'))),
            'image/jpeg',
            0.88,
          ),
        )
          .then(async (blob) => {
            const accepted = await gui.saveRecordingFrame(
              recordingId,
              at,
              new Uint8Array(await blob.arrayBuffer()),
            )
            if (!accepted && !stopping) {
              failure = 'Recording stopped because the preview closed. Record again.'
              finish()
            }
          })
          .catch((cause: unknown) => {
            failure ??= readableError(cause) || 'Couldn’t save frames.'
            finish()
          })
          .finally(() => {
            capturing = false
          })
      }
      const onFrame = () => {
        if (stopping) return
        fresh = true
        video.requestVideoFrameCallback(onFrame)
      }
      video.requestVideoFrameCallback(onFrame)
      draw()
      recorder.start(1000)
      voice?.start()
      for (const track of stream.getTracks()) track.onended = finish
      offs.push(
        gui.onState((next) => {
          if (
            next.activeTab !== state.activeTab ||
            next.project?.root !== state.project?.root ||
            !next.preview.selectable ||
            !next.preview.visible ||
            // It records the user's app: a website the agent opens over it ends the clip there.
            next.preview.website !== null
          )
            finish()
        }),
      )
      interval = setInterval(draw, 1000 / 30)
      deadline = setTimeout(finish, maxDuration)
      setLive({ started, voice })
      setPhase('recording')
    } catch (cause) {
      clearInterval(interval)
      clearTimeout(deadline)
      for (const off of offs) off()
      for (const track of stream?.getTracks() ?? []) track.stop()
      voice?.dispose()
      if (id) await gui.discardRecording(id).catch(() => undefined)
      busy.current = false
      setLive(null)
      setPhase('idle')
      setError(readableError(cause) || 'Couldn’t start recording.')
    }
  }

  // ⌥⌘R, or a choice in Record's menu, from main as a user gesture (window.ts
  // `recordPreview`): the menu says whether with your voice; ⌥⌘R does as last time.
  const toggle = useRef((_narrate: boolean | null) => {})
  toggle.current = (chosen) => {
    if (phase === 'recording') return stop.current?.()
    if (phase !== 'idle' || unavailable !== null) return
    if (chosen !== null) choose(chosen)
    void start(chosen ?? narrate)
  }
  useEffect(() => {
    const onRecord = (event: Event) => {
      const detail = (event as CustomEvent<{ narrate?: unknown } | null>).detail
      toggle.current(typeof detail?.narrate === 'boolean' ? detail.narrate : null)
    }
    window.addEventListener('gui:record', onRecord)
    return () => window.removeEventListener('gui:record', onRecord)
  }, [])

  const recording = phase === 'recording'
  const label = recording ? 'Stop preview recording' : 'Record preview'
  const idle = phase === 'idle'
  const blocked = unavailable !== null
  return (
    <div ref={root} className="relative no-drag flex min-w-0 items-center">
      {/* Record opens its menu: Record, or Record with Voice. While recording it's the danger
          button that stops it, with the mic's level beside it when your voice is in the clip. */}
      <div className="flex h-7 shrink-0 items-center">
        <Button
          ref={button}
          variant={recording ? 'danger' : 'ghost'}
          icon={recording ? Square : CircleDot}
          disabled={phase === 'starting' || phase === 'saving'}
          // With nothing to record it stays reachable, saying why (as the toolbar's other tools).
          aria-disabled={(blocked && !recording) || undefined}
          onClick={() => (recording ? stop.current?.() : !blocked && openMenu())}
          aria-haspopup={recording ? undefined : 'menu'}
          title={(!recording && unavailable) || label}
          aria-label={label}
          // Its keys in the tooltip, like the toolbar's other tools.
          shortcut="recordPreview"
          // The time counts up in place (m:ss, tabular) rather than shifting the button's width.
          className={cn(
            HIT_AREA,
            // Square while it's just the mark, as the toolbar's other tools.
            idle ? 'w-7 justify-center px-0' : 'pr-1.5 pl-2',
            recording ? 'tabular-nums' : 'text-subtle enabled:hover:text-fg',
          )}
        >
          {recording && live ? (
            <Elapsed started={live.started} />
          ) : phase === 'saving' ? (
            'Saving…'
          ) : phase === 'starting' ? (
            'Starting…'
          ) : null}
        </Button>
        {recording && live?.voice && <Level voice={live.voice} />}
      </div>
      {/* In the toolbar itself: anything hanging below it would sit under the preview, a
          native view drawn over this page. A long reason is cut short; its tooltip has it all. */}
      {shown && (
        <div className="ml-1.5 flex min-w-0 max-w-80 items-center gap-0.5">
          {error ? (
            <InlineError className="truncate">
              <span title={error}>Couldn’t record: {error}</span>
            </InlineError>
          ) : (
            <p role="status" title={shown} className="select-text truncate text-small text-warning">
              {shown}
            </p>
          )}
          <IconButton
            className={TIGHT_HIT_AREA}
            size="sm"
            icon={X}
            label="Dismiss"
            onClick={dismiss}
          />
        </div>
      )}
    </div>
  )
}

/**
 * Time since `started`, as m:ss, counting up: one width the whole recording (with tabular
 * digits), where "9s" to "10s" would widen the button. Only this redraws as they pass.
 */
function Elapsed({ started }: { started: number }) {
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - started) / 1000))
  useEffect(() => {
    const tick = () => setSeconds(Math.floor((performance.now() - started) / 1000))
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [started])
  return <>{`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}</>
}

/** The mic is hearing them: a level that moves as they talk, set on the bar without a render. */
function Level({ voice }: { voice: Voice }) {
  const bar = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const timer = setInterval(() => {
      if (bar.current) bar.current.style.transform = `scaleX(${Math.max(0.08, voice.level())})`
    }, 1000 / 8)
    return () => clearInterval(timer)
  }, [voice])
  return (
    <span
      role="img"
      aria-label="Microphone on"
      title="Recording your voice"
      className="mr-1 flex h-7 items-center gap-1 text-danger"
    >
      <Mic className="size-3.5" aria-hidden="true" />
      <span className="h-1 w-6 overflow-hidden rounded-full bg-hover">
        <span
          ref={bar}
          style={{ transform: 'scaleX(0.08)' }}
          className="block h-full w-full origin-left rounded-full bg-current transition-transform"
        />
      </span>
    </span>
  )
}
