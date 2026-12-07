import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { MAX_PICK_NOTE_CHARS } from '../../../shared/bounded'
import type {
  GuideOverlay,
  PickOverlayState,
  Point,
  Rect,
  VariationsBar,
} from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { ChevronLeft, ChevronRight, Trash2, Undo2, X } from '../lib/icons'
import { trackDrag } from '../lib/pointer-drag'
import { Button, Counter, IconButton, Kbd } from '../lib/ui'
import {
  AreaLabel,
  ClickHint,
  DRAG_THRESHOLD,
  DraggedArea,
  DragHint,
  isArea,
  Outline,
  PickedOutline,
  PickHint,
  place,
  rectBetween,
} from './area'
import { measureSpacing, type SpacingMeasurement, sameBox } from './measure'

/** A double-click's second click, until main says the system's interval (picker.ts) */
const SECOND_CLICK_MS = 400

const IDLE: PickOverlayState = {
  mode: 'idle',
  hover: null,
  picked: [],
  busy: false,
  scale: 1,
  run: 0,
}

/**
 * Picking, drawn over the preview (main/picker.ts lays this view over the page): the element
 * under the pointer with its name and size, what's been picked (numbered as the message box
 * numbers its markers), and an area being dragged out. A click picks the element, or drops it
 * when it's picked already; a drag picks the area as a screenshot; picking goes on after
 * either. A double-click on text edits it in place, in the page. The wheel scrolls the page
 * underneath; Esc ends picking.
 */
export function PickOverlay() {
  const [state, setState] = useState<PickOverlayState>(IDLE)
  const [drag, setDrag] = useState<{ start: Point; end: Point } | null>(null)
  const [hintRun, setHintRun] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [altHeld, setAltHeld] = useState(false)
  const editingRef = useRef<{ id: string | null; draft: string }>({ id: null, draft: '' })
  editingRef.current = { id: editingId, draft }
  const seenPromptSeq = useRef(0)
  const sentNoteEditing = useRef(false)
  const press = useRef<{ start: Point; dragging: boolean; second: boolean } | null>(null)
  /**
   * Where a click last picked, and when: a second click there within the double-click
   * interval makes it a double-click, which edits the text there.
   */
  const clicked = useRef<{ at: Point; time: number } | null>(null)
  /** A press at `at` is a double-click's second: the click before it was there, just now. */
  const secondClick = (at: Point) => {
    const first = clicked.current
    clicked.current = null
    return (
      !!first &&
      performance.now() - first.time < (state.doubleClickMs ?? SECOND_CLICK_MS) &&
      Math.hypot(at.x - first.at.x, at.y - first.at.y) < DRAG_THRESHOLD
    )
  }
  const pending = useRef<{ at: Point | null; frame: number | null }>({ at: null, frame: null })

  useEffect(() => gui.onPickState(setState), [])

  // Keep the instructions until the user starts a pick, including time spent reading them.
  // A new run of picking has no click before it to make a double-click with, and leaving
  // picking clears the hint so it can never flash when the overlay returns for a guide.
  useEffect(() => {
    clicked.current = null
    if (state.mode !== 'pick') {
      press.current = null
      setDrag(null)
      setHintRun(0)
      setEditingId(null)
      setAltHeld(false)
      return
    }
    if (state.run === 0) return
    setHintRun(state.run)
  }, [state.mode, state.run])

  /** One hover a frame, the latest: main measures what's under it. */
  const hover = (at: Point | null) => {
    const queued = pending.current
    queued.at = at
    if (queued.frame !== null) return
    queued.frame = requestAnimationFrame(() => {
      queued.frame = null
      gui.pickHover(queued.at)
    })
  }

  // Auto-open the inline note popover when main signals a newly landed pick (remote tabs).
  // biome-ignore lint/correctness/useExhaustiveDependencies: hover only writes to a ref and schedules an IPC call.
  useEffect(() => {
    if (state.mode !== 'pick') return
    const prompt = state.notePrompt
    if (!prompt || prompt.seq === seenPromptSeq.current) return
    const target = state.picked.find((each) => each.id === prompt.id)
    if (!target) return
    seenPromptSeq.current = prompt.seq
    clicked.current = null
    hover(null)
    setHintRun(0)
    setEditingId(target.id)
    setDraft(target.note ?? '')
  }, [state.mode, state.notePrompt, state.picked])

  // Close the popover if the pick it's attached to was removed externally (e.g. Clear button).
  useEffect(() => {
    if (editingId && !state.picked.some((each) => each.id === editingId)) {
      setEditingId(null)
    }
  }, [editingId, state.picked])

  // Keep main aware of whether the note popover is open (focus + Escape ownership).
  useEffect(() => {
    const editing = state.mode === 'pick' && editingId !== null
    if (editing === sentNoteEditing.current) return
    sentNoteEditing.current = editing
    gui.setPickNoteEditing(editing)
  }, [state.mode, editingId])

  // What's typed and not saved yet goes to main for the toolbar's Send, apart from the saved
  // note: Esc still leaves that as it was.
  useEffect(() => {
    gui.setPickNoteDraft(
      state.mode === 'pick' && editingId !== null ? { id: editingId, text: draft } : null,
    )
  }, [state.mode, editingId, draft])

  const openNote = (id: string) => {
    if (id === 'pending') return
    const current = editingRef.current
    if (current.id && current.id !== id) {
      const prev = state.picked.find((each) => each.id === current.id)
      if (current.draft.trim() !== (prev?.note ?? '')) {
        gui.setPickNote(current.id, current.draft)
      }
    }
    const target = state.picked.find((each) => each.id === id)
    if (!target) return
    clicked.current = null
    hover(null)
    setHintRun(0)
    setEditingId(id)
    setDraft(target.note ?? '')
  }

  const saveNote = (id: string, value: string) => {
    gui.setPickNoteDraft(null)
    gui.setPickNote(id, value)
    setEditingId(null)
  }

  const submitNote = (id: string, value: string) => {
    gui.setPickNoteDraft(null)
    gui.setPickNote(id, value)
    gui.submitPickFeedback()
    setEditingId(null)
  }

  const dismissNote = (saveChanges: boolean) => {
    gui.setPickNoteDraft(null)
    const current = editingRef.current
    if (saveChanges && current.id) {
      const prev = state.picked.find((each) => each.id === current.id)
      if (current.draft.trim() !== (prev?.note ?? '')) {
        gui.setPickNote(current.id, current.draft)
      }
    }
    setEditingId(null)
  }

  const pointAt = (event: ReactPointerEvent): Point => ({
    x: Math.min(Math.max(event.clientX, 0), window.innerWidth),
    y: Math.min(Math.max(event.clientY, 0), window.innerHeight),
  })

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if (editingRef.current.id !== null) {
      clicked.current = null
      dismissNote(true)
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    const start = pointAt(event)
    press.current = { start, dragging: false, second: secondClick(start) }
    setHintRun(0)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (editingRef.current.id !== null) return
    if (event.altKey !== altHeld) setAltHeld(event.altKey)
    const at = pointAt(event)
    const pressed = press.current
    if (!pressed) return hover(at)
    const moved = Math.hypot(at.x - pressed.start.x, at.y - pressed.start.y)
    if (!pressed.dragging && moved < DRAG_THRESHOLD) return
    if (!pressed.dragging) {
      pressed.dragging = true
      // The element outline would only get in the way of the area.
      hover(null)
    }
    setDrag({ start: pressed.start, end: at })
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pressed = press.current
    press.current = null
    setDrag(null)
    if (!pressed || event.button !== 0) return
    const at = pointAt(event)
    const area = rectBetween(pressed.start, at)
    if (pressed.dragging && isArea(area)) {
      gui.pickArea(area)
    } else if (pressed.second) {
      gui.editPreviewText(pressed.start)
    } else {
      // Picks at once; a second click here soon after makes it a double-click.
      clicked.current = { at: pressed.start, time: performance.now() }
      gui.pickElement(pressed.start)
    }
    hover(at)
  }

  // Main gives this page the keyboard when picking starts; nothing in it has focus, so Esc is
  // heard on the window.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dismissNote reads editingRef.
  useEffect(() => {
    if (state.mode !== 'pick') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Alt') {
        if (editingRef.current.id === null) setAltHeld(true)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (editingRef.current.id !== null) {
        dismissNote(false)
        return
      }
      if (press.current?.dragging) {
        // Esc mid-drag lets go of the area, and picking goes on.
        press.current = null
        setDrag(null)
        return
      }
      gui.stopSelecting()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setAltHeld(false)
    }
    const onBlur = () => setAltHeld(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [state.mode])

  // Render strictly by explicit overlay mode so idle or pre-guide frames never fall through to
  // Design Mode's crosshair or hint banner.
  const variations = state.variations && <Variations bar={state.variations} />
  if (state.mode === 'idle') return null
  if (state.mode === 'variations') return variations
  if (state.mode === 'guide')
    return state.guide ? (
      <>
        <Guide guide={state.guide} />
        {variations}
      </>
    ) : (
      variations
    )
  const area = drag ? rectBetween(drag.start, drag.end) : null
  const view = { width: window.innerWidth, height: window.innerHeight }
  const editingIndex =
    editingId !== null ? state.picked.findIndex((each) => each.id === editingId) : -1
  const editingPick = editingIndex >= 0 ? state.picked[editingIndex] : null
  const hoveredRect = state.hover?.rect ?? null
  const pickedRef =
    hoveredRect && state.picked.length > 0
      ? [...state.picked].reverse().find((each) => !sameBox(each.rect, hoveredRect))
      : undefined
  const measureTarget = pickedRef?.rect ?? state.hover?.parentRect ?? null
  const spacing =
    altHeld && state.hover && measureTarget && !area && !editingPick
      ? measureSpacing(state.hover.rect, measureTarget, state.scale)
      : null
  const showTargetOutline = spacing !== null && !pickedRef

  return (
    <div
      role="application"
      aria-label="Design mode"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        press.current = null
        setDrag(null)
      }}
      onPointerLeave={() => {
        if (!press.current) hover(null)
      }}
      onWheel={(event) => {
        const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
        gui.pickWheel(
          { x: event.clientX, y: event.clientY },
          event.deltaX * lines,
          event.deltaY * lines,
        )
      }}
      onContextMenu={(event) => event.preventDefault()}
      className={cn(
        'fixed inset-0 overflow-hidden outline-none',
        state.busy ? 'cursor-progress' : 'cursor-crosshair',
      )}
    >
      {state.picked.map((picked, i) => (
        <PickedOutline
          key={picked.id}
          rect={picked.rect}
          number={i + 1}
          note={picked.note}
          editing={picked.id === editingId}
          onEditNote={picked.id === 'pending' ? undefined : () => openNote(picked.id)}
        />
      ))}
      {state.hover && !area && !editingPick && (
        <>
          <Outline rect={state.hover.rect} kind="hover" />
          <AreaLabel rect={state.hover.rect} room={view}>
            {state.hover.name && <span className="shrink-0 font-medium">{state.hover.name}</span>}
            {state.hover.component && (
              <span className="min-w-0 truncate opacity-75">{state.hover.component}</span>
            )}
            <span className="shrink-0 tabular-nums opacity-75">{state.hover.size}</span>
          </AreaLabel>
        </>
      )}
      {spacing && (
        <SpacingOverlay spacing={spacing} room={view} outlineTarget={showTargetOutline} />
      )}
      {area && <DraggedArea area={area} scale={state.scale} room={view} />}
      {editingPick && (
        <PickNotePopover
          key={editingPick.id}
          number={editingIndex + 1}
          rect={editingPick.rect}
          room={view}
          value={draft}
          autoNote={state.autoNote === true}
          feedbackListening={state.feedbackListening === true}
          onChange={(value) => {
            setDraft(value)
            gui.setPickNoteDraft({ id: editingPick.id, text: value })
          }}
          onSave={(note) => saveNote(editingPick.id, note)}
          onSubmit={(note) => submitNote(editingPick.id, note)}
          onCancel={() => dismissNote(false)}
          onRemove={() => {
            gui.setPickNoteDraft(null)
            setEditingId(null)
            gui.removePick(editingPick.id)
          }}
        />
      )}
      <PickHint shown={hintRun !== 0 && hintRun === state.run}>
        <ClickHint what="an element" />
        <DragHint />
        {state.autoNote ? (
          <span>
            <span className="font-medium text-fg">Add notes</span> for your agent
          </span>
        ) : (
          <span>
            <span className="font-medium text-fg">Double-click</span> text to edit it
          </span>
        )}
      </PickHint>
    </div>
  )
}

/** Width and estimated height of the inline note popover, for viewport clamping. */
const NOTE_POPOVER_WIDTH = 288
const NOTE_POPOVER_HEIGHT = 120
const NOTE_POPOVER_GAP = 10
const NOTE_POPOVER_EDGE = 8
/** Up to ~3 lines of text-small (16px line-height) plus vertical padding. */
const MAX_NOTE_INPUT_HEIGHT = 54

/**
 * Figma-style inline comment popover anchored beside a picked element or area: Enter saves (and
 * submits feedback on remote tabs or while an outside agent is waiting), Shift+Enter saves without
 * sending so picks can be batched, Esc closes without discarding the pick, and clicking the trash
 * icon removes the pick.
 */
function PickNotePopover({
  number,
  rect,
  room,
  value,
  autoNote,
  feedbackListening,
  onChange,
  onSave,
  onSubmit,
  onCancel,
  onRemove,
}: {
  number: number
  rect: Rect
  room: { width: number; height: number }
  value: string
  autoNote: boolean
  feedbackListening: boolean
  onChange: (value: string) => void
  onSave: (value: string) => void
  onSubmit: (value: string) => void
  onCancel: () => void
  onRemove: () => void
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const canSubmit = autoNote || feedbackListening

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure textarea height whenever the note text changes.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_NOTE_INPUT_HEIGHT)}px`
  }, [value])

  const stop = (event: ReactPointerEvent) => event.stopPropagation()

  return (
    <div
      role="dialog"
      aria-label={`Note for selection ${number}`}
      data-pick-note-popover=""
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onWheel={(event) => event.stopPropagation()}
      className="pointer-events-auto absolute z-10 flex w-72 cursor-default flex-col gap-1.5 rounded-lg border border-line bg-overlay p-2 text-small text-fg shadow-popover motion-safe:animate-place-in motion-reduce:animate-row-fade"
      style={notePopoverPlace(rect, room)}
    >
      <div className="flex items-start gap-2">
        <Counter className="mt-0.5">{number}</Counter>
        <textarea
          ref={inputRef}
          data-pick-note-input=""
          rows={1}
          maxLength={MAX_PICK_NOTE_CHARS}
          placeholder="Add a note…"
          aria-label={`Note for selection ${number}`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              event.stopPropagation()
              if (canSubmit) onSubmit(value)
              else onSave(value)
            } else if (event.key === 'Enter' && event.shiftKey && canSubmit) {
              event.preventDefault()
              event.stopPropagation()
              onSave(value)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onCancel()
            }
          }}
          className="min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-small leading-4 text-fg outline-none placeholder:text-subtle"
        />
      </div>
      <div className="flex items-center justify-between gap-1.5 border-t-hairline border-line pt-1.5">
        <span className="flex items-center gap-1.5 whitespace-nowrap text-caption text-subtle select-none">
          {canSubmit ? (
            <>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd> {feedbackListening ? 'Send' : 'Queue'}
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>⇧↵</Kbd> Add more
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd> Close
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd> Save
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd> Close
              </span>
            </>
          )}
        </span>
        <IconButton
          icon={Trash2}
          size="xs"
          label={`Remove selection ${number}`}
          title="Remove pick"
          onClick={onRemove}
        />
      </div>
    </div>
  )
}

/** Places the note popover beside `rect` (right → below → above → left), clamped to `room`. */
function notePopoverPlace(rect: Rect, room: { width: number; height: number }) {
  const maxLeft = Math.max(NOTE_POPOVER_EDGE, room.width - NOTE_POPOVER_WIDTH - NOTE_POPOVER_EDGE)
  const maxTop = Math.max(NOTE_POPOVER_EDGE, room.height - NOTE_POPOVER_HEIGHT - NOTE_POPOVER_EDGE)
  const clampX = (x: number) => Math.min(Math.max(NOTE_POPOVER_EDGE, x), maxLeft)
  const clampY = (y: number) => Math.min(Math.max(NOTE_POPOVER_EDGE, y), maxTop)

  const right = rect.x + rect.width + NOTE_POPOVER_GAP
  if (right + NOTE_POPOVER_WIDTH + NOTE_POPOVER_EDGE <= room.width) {
    return { left: right, top: clampY(rect.y), transformOrigin: '0 12px' }
  }
  const below = rect.y + rect.height + NOTE_POPOVER_GAP
  if (below + NOTE_POPOVER_HEIGHT + NOTE_POPOVER_EDGE <= room.height) {
    return { left: clampX(rect.x), top: below, transformOrigin: '16px 0' }
  }
  const above = rect.y - NOTE_POPOVER_HEIGHT - NOTE_POPOVER_GAP
  if (above >= NOTE_POPOVER_EDGE) {
    return { left: clampX(rect.x), top: above, transformOrigin: '16px 100%' }
  }
  const left = rect.x - NOTE_POPOVER_WIDTH - NOTE_POPOVER_GAP
  if (left >= NOTE_POPOVER_EDGE) {
    return { left, top: clampY(rect.y), transformOrigin: '100% 12px' }
  }
  return {
    left: clampX(rect.x + NOTE_POPOVER_GAP),
    top: clampY(rect.y + NOTE_POPOVER_GAP),
    transformOrigin: '0 0',
  }
}

/** Between the outline and the caption: 8px clear of the outline's 4px ring */
const CAPTION_GAP = 12
/** Between the caption and the view's edges */
const CAPTION_EDGE = 8
/** The caption's widest, and about its height for a line or two */
const CAPTION_WIDTH = 280
const CAPTION_HEIGHT = 64

/** How long the note on a held website stays after a click */
const HELD_NOTE_MS = 3000
/** Between the user's pointer and that note */
const HELD_NOTE_OFFSET = 16
/** How long the pointer shows a key the agent pressed */
const KEY_SHOWN_MS = 900
/** How long the click ring stays mounted: slightly past --motion-panel (220ms) */
const CLICK_RING_MS = 250
/** The agent's pointer fading in where it first shows: APPEAR_MS in src/main/input-pace.ts */
const POINTER_APPEAR_MS = 300

/**
 * The agent in the preview: its pointer gliding to each input's target, and in a walkthrough
 * (preview_point) what it points at, with its caption beside it. A click lets the page have the
 * pointer back, except on a website while the agent's turn uses it (`held`): there a click only
 * says so, and the page is left alone. The wheel still scrolls the page.
 */
function Guide({ guide }: { guide: GuideOverlay }) {
  const [announcementsReady, setAnnouncementsReady] = useState(false)
  useEffect(() => setAnnouncementsReady(true), [])
  // A caption on its own, with no input since, has no pointer.
  const target = guide.cursor ?? (guide.rect && center(guide.rect))
  const pressed = usePressedKey(guide.key)
  const clickRing = useClickRing(guide.clicks)
  const [heldNote, setHeldNote] = useState<Point | null>(null)
  useEffect(() => {
    if (!heldNote) return
    const timer = setTimeout(() => setHeldNote(null), HELD_NOTE_MS)
    return () => clearTimeout(timer)
  }, [heldNote])
  return (
    <div
      onPointerDown={(event) => {
        if (!guide.held) return gui.endGuide()
        setHeldNote({ x: event.clientX, y: event.clientY })
      }}
      data-guide={guide.held ? 'held' : ''}
      onWheel={(event) => {
        const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
        gui.pickWheel(
          { x: event.clientX, y: event.clientY },
          event.deltaX * lines,
          event.deltaY * lines,
        )
      }}
      className={cn(
        'fixed inset-0 overflow-hidden transition-opacity duration-(--motion-pop) ease-out motion-reduce:duration-(--motion-fade)',
        guide.leaving ? 'opacity-0' : 'opacity-100',
      )}
    >
      {/* Soft diffused gradient around the preview's four inner edges while the agent acts. */}
      <div
        aria-hidden="true"
        data-guide-edge=""
        className="pointer-events-none fixed inset-0 preview-agent-edge motion-safe:animate-fade-in motion-reduce:animate-row-fade"
      />
      {guide.rect && (
        <div
          // Its own key: one shared with the caption makes React lose the old outline on the
          // next step, and leave it on the page.
          key={`outline-${guide.step}`}
          data-guide-outline=""
          className="pointer-events-none absolute motion-safe:animate-fade-in motion-reduce:animate-row-fade rounded-sm border-2 border-accent ring-4 ring-accent-soft"
          style={place(guide.rect)}
        />
      )}
      <div role="status" aria-live="polite">
        {announcementsReady && guide.caption && (
          <div
            key={`caption-${guide.step}`}
            className="pointer-events-none absolute max-w-70 animate-row-in rounded-lg border border-line bg-overlay px-3 py-2 text-small text-fg shadow-popover motion-reduce:animate-row-fade"
            style={captionPlace(guide.rect)}
          >
            {guide.caption}
          </div>
        )}
      </div>
      {target && (
        <div
          aria-hidden="true"
          data-guide-pointer=""
          // Fades in where it first shows, over APPEAR_MS (main's input-pace.ts, which waits as
          // long), then glides as long as main waits for it (`glide`).
          className="pointer-events-none absolute top-0 left-0 transition-transform ease-in-out motion-safe:animate-fade-in motion-reduce:transition-none"
          style={{
            transform: `translate(${target.x}px, ${target.y}px)`,
            transitionDuration: `${guide.glide}ms`,
            animationDuration: `${POINTER_APPEAR_MS}ms`,
          }}
        >
          {clickRing !== null && (
            <span
              key={clickRing}
              className="absolute -top-4 -left-4 size-8 animate-click-ring rounded-full border-2 border-accent motion-reduce:hidden"
            />
          )}
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            // The tip (2, 2) on the point, not the box's corner.
            className="-mt-0.5 -ml-0.5 drop-shadow-pointer"
            aria-hidden="true"
          >
            <path
              d="M2 2l4.5 14 2.7-6.8L16 6.5z"
              className="fill-accent stroke-knob"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
          <span className="absolute top-3.5 left-3 inline-flex items-center gap-1 rounded-full bg-accent px-1.5 py-0.5 text-caption font-medium whitespace-nowrap text-knob drop-shadow-pointer select-none">
            Gui
            {pressed && (
              <Kbd
                key={pressed.presses}
                data-guide-key=""
                tone="inherit"
                className="h-3.5 motion-safe:animate-fade-in"
              >
                {pressed.label}
              </Kbd>
            )}
          </span>
        </div>
      )}
      {heldNote && guide.held && (
        <div
          role="status"
          data-guide-held=""
          className="pointer-events-none absolute max-w-70 motion-safe:animate-fade-in motion-reduce:animate-row-fade rounded-lg border border-line bg-overlay px-3 py-2 text-small text-fg shadow-popover"
          style={notePlace(heldNote)}
        >
          The agent is using this website. Stop it to use it yourself.
        </div>
      )}
    </div>
  )
}

/** The key the agent pressed last, for KEY_SHOWN_MS after each press; null otherwise. */
function usePressedKey(key: GuideOverlay['key']) {
  const presses = key?.presses ?? 0
  const label = key?.label ?? ''
  const [shown, setShown] = useState<{ label: string; presses: number } | null>(null)
  // A key pressed before this pointer showed isn't news.
  const seen = useRef(presses)
  useEffect(() => {
    if (presses === seen.current) return
    seen.current = presses
    setShown({ label, presses })
    const timer = setTimeout(() => setShown(null), KEY_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [presses, label])
  return shown
}

/** The click count to animate a ring for, for CLICK_RING_MS after each click; null otherwise. */
function useClickRing(clicks: number) {
  const [ring, setRing] = useState<number | null>(null)
  // A click that landed before this guide mounted isn't news, and never replays on remount.
  const seen = useRef(clicks)
  useEffect(() => {
    if (clicks === seen.current) return
    seen.current = clicks
    if (clicks <= 0) {
      setRing(null)
      return
    }
    setRing(clicks)
    const timer = setTimeout(() => setRing(null), CLICK_RING_MS)
    return () => clearTimeout(timer)
  }, [clicks])
  return ring
}

/**
 * The versions the agent wrote of an element (preview_variations), in a corner of the preview
 * that the user can drag or throw it to: ‹ › flip them, as do ← and → here or in the preview,
 * and the page shows each at once, never animated. Use this asks the agent to keep the one
 * showing; × or Esc discards them all, undoing the message that made them (asking first when
 * later messages would go too). Main places it and fits the overlay to it, so it reports its
 * size.
 */
function Variations({ bar }: { bar: VariationsBar }) {
  const ref = useRef<HTMLDivElement>(null)
  const asking = bar.confirm !== null
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const report = () => {
      const { width, height } = element.getBoundingClientRect()
      gui.variationsSize(width, height)
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        gui.variations(event.key === 'ArrowLeft' ? 'previous' : 'next')
      } else if (event.key === 'Escape') {
        event.preventDefault()
        gui.variations(asking ? 'cancel' : 'discard')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [asking])
  const later = bar.confirm === 1 ? '1 later message' : `${bar.confirm} later messages`
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Versions"
      data-variations=""
      // A walkthrough's overlay ends on a click; one here is the bar's.
      onPointerDown={(event) => {
        event.stopPropagation()
        if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
        gui.grabVariations()
        trackDrag(
          event,
          (dx, dy) => gui.dragVariations(dx, dy),
          (velocity) => gui.endDragVariations(velocity),
        )
      }}
      className="absolute flex w-max cursor-grab touch-none select-none flex-col rounded-lg border border-line bg-overlay p-1 text-small text-fg shadow-popover active:cursor-grabbing [&_button]:cursor-default"
      style={{ left: bar.at.x, top: bar.at.y, maxWidth: bar.room }}
    >
      {asking ? (
        <div className="flex items-center gap-1">
          <p role="status" className="px-2 text-muted">
            Undo this and {later}? You can redo.
          </p>
          <Button variant="ghost" className="shrink-0" onClick={() => gui.variations('cancel')}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={Undo2}
            className="shrink-0"
            onClick={() => gui.variations('confirm')}
          >
            Undo
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-1">
          <IconButton
            icon={ChevronLeft}
            label="Previous version"
            title="Previous version (←)"
            aria-disabled={bar.busy}
            onClick={() => gui.variations('previous')}
          />
          <IconButton
            icon={ChevronRight}
            label="Next version"
            title="Next version (→)"
            aria-disabled={bar.busy}
            onClick={() => gui.variations('next')}
          />
          {/* Every label in one cell, so the bar is as wide as the longest and never jumps. */}
          <span aria-live="polite" className="grid min-w-0 px-1.5 tabular-nums">
            {bar.labels.map((label, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: the versions don't change order
                key={i}
                aria-hidden={i !== bar.index}
                data-variation-label={i === bar.index ? '' : undefined}
                className={cn(
                  'col-start-1 row-start-1 max-w-56 truncate',
                  i !== bar.index && 'invisible',
                )}
              >
                {label}
              </span>
            ))}
          </span>
          <Button
            variant="primary"
            className="shrink-0"
            aria-disabled={bar.busy}
            onClick={() => gui.variations('use')}
          >
            Use this
          </Button>
          <IconButton
            icon={X}
            label="Discard versions"
            loading={bar.busy}
            onClick={() => gui.variations('discard')}
          />
        </div>
      )}
      {bar.error && (
        <p role="alert" className="max-w-72 px-2 pt-1 pb-1.5 text-pretty text-danger">
          {bar.error}
        </p>
      )}
    </div>
  )
}

/** Beside the user's pointer, kept inside the view. */
function notePlace(at: Point) {
  const left = Math.min(at.x + HELD_NOTE_OFFSET, Math.max(8, window.innerWidth - CAPTION_WIDTH - 8))
  const below = at.y + HELD_NOTE_OFFSET
  if (below + CAPTION_HEIGHT <= window.innerHeight) return { top: below, left: Math.max(8, left) }
  return { bottom: window.innerHeight - at.y + HELD_NOTE_OFFSET, left: Math.max(8, left) }
}

/**
 * Under what's pointed at, like a tooltip, so it never hides the controls beside it (often the
 * walkthrough's next step); over it when there's no room under. It keeps clear of the
 * outline's ring and inside the view.
 */
function captionPlace(rect: Rect | null) {
  if (!rect) return { top: 12, left: 12 }
  const { innerWidth: width, innerHeight: height } = window
  const x = Math.min(
    Math.max(CAPTION_EDGE, rect.x),
    Math.max(CAPTION_EDGE, width - CAPTION_WIDTH - CAPTION_EDGE),
  )
  const below = height - CAPTION_EDGE - (rect.y + rect.height + CAPTION_GAP)
  const above = rect.y - CAPTION_GAP - CAPTION_EDGE
  if (below >= CAPTION_HEIGHT || (below >= above && below > 0))
    return { top: rect.y + rect.height + CAPTION_GAP, left: x }
  if (above >= CAPTION_HEIGHT) return { bottom: height - rect.y + CAPTION_GAP, left: x }
  // Bigger than the view: inside its top edge.
  return { top: Math.max(CAPTION_EDGE, rect.y + CAPTION_GAP), left: x }
}

const center = (rect: Rect): Point => ({
  x: Math.min(Math.max(rect.x + rect.width / 2, 0), window.innerWidth),
  y: Math.min(Math.max(rect.y + rect.height / 2, 0), window.innerHeight),
})

const MEASURE_CAP = 5
const MEASURE_LABEL_PAD = 14

/**
 * Figma-style Option-hover spacing redlines between the hovered element and either the last
 * picked element or its parent container. Invisible unless Option/Alt is held in Design Mode.
 */
function SpacingOverlay({
  spacing,
  room,
  outlineTarget,
}: {
  spacing: SpacingMeasurement
  room: { width: number; height: number }
  outlineTarget: boolean
}) {
  return (
    <div data-measure-overlay="" className="pointer-events-none fixed inset-0 overflow-hidden">
      {outlineTarget && (
        <div
          data-measure-target=""
          className="absolute border border-dashed border-danger/70"
          style={place(spacing.target)}
        />
      )}
      {spacing.guides.map((guide) => (
        <div
          key={`g-${guide.orientation}-${guide.x1}-${guide.y1}-${guide.x2}-${guide.y2}`}
          data-measure-guide=""
          className={
            guide.orientation === 'h'
              ? 'absolute border-t border-dashed border-danger/60'
              : 'absolute border-l border-dashed border-danger/60'
          }
          style={
            guide.orientation === 'h'
              ? {
                  left: guide.x1,
                  top: guide.y1,
                  width: Math.max(1, guide.x2 - guide.x1),
                  height: 0,
                }
              : {
                  left: guide.x1,
                  top: guide.y1,
                  width: 0,
                  height: Math.max(1, guide.y2 - guide.y1),
                }
          }
        />
      ))}
      {spacing.lines.map((line) => {
        const horiz = line.orientation === 'h'
        const len = Math.max(1, horiz ? line.x2 - line.x1 : line.y2 - line.y1)
        const midX = horiz ? (line.x1 + line.x2) / 2 : line.x1
        const midY = horiz ? line.y1 : (line.y1 + line.y2) / 2
        const labelX = Math.min(Math.max(midX, MEASURE_LABEL_PAD), room.width - MEASURE_LABEL_PAD)
        const labelY = Math.min(Math.max(midY, MEASURE_LABEL_PAD), room.height - MEASURE_LABEL_PAD)
        return (
          <div key={`l-${line.orientation}-${line.x1}-${line.y1}-${line.x2}-${line.y2}`}>
            <div
              data-measure-line={line.orientation}
              className="absolute bg-danger"
              style={
                horiz
                  ? { left: line.x1, top: line.y1, width: len, height: 1 }
                  : { left: line.x1, top: line.y1, width: 1, height: len }
              }
            />
            <div
              className="absolute bg-danger"
              style={
                horiz
                  ? {
                      left: line.x1,
                      top: line.y1 - Math.floor(MEASURE_CAP / 2),
                      width: 1,
                      height: MEASURE_CAP,
                    }
                  : {
                      left: line.x1 - Math.floor(MEASURE_CAP / 2),
                      top: line.y1,
                      width: MEASURE_CAP,
                      height: 1,
                    }
              }
            />
            <div
              className="absolute bg-danger"
              style={
                horiz
                  ? {
                      left: line.x2,
                      top: line.y1 - Math.floor(MEASURE_CAP / 2),
                      width: 1,
                      height: MEASURE_CAP,
                    }
                  : {
                      left: line.x1 - Math.floor(MEASURE_CAP / 2),
                      top: line.y2,
                      width: MEASURE_CAP,
                      height: 1,
                    }
              }
            />
            <div
              data-measure-label=""
              className="absolute -translate-x-1/2 -translate-y-1/2 rounded-sm bg-danger px-1 text-caption font-medium text-accent-fg tabular-nums shadow-raised"
              style={{ left: labelX, top: labelY }}
            >
              {line.px}
            </div>
          </div>
        )
      })}
    </div>
  )
}
