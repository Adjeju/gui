import { systemPreferences, type WebContents, WebContentsView } from 'electron'
import {
  pagePoint,
  pageRectFrom,
  viewFromViewport,
  viewPointFrom,
  viewportFromView,
  viewportPointFrom,
  viewportRectFrom,
  viewportRectFromPage,
  viewportRectFromView,
  viewRectFrom,
  viewRectFromViewport,
} from '../shared/coords'
import { Events } from '../shared/ipc'
import { SPRINGS, type SpringConfig } from '../shared/motion'
import { IS_MAC } from '../shared/platform'
import type {
  GuideOverlay,
  PanelCorner,
  PickOverlayState,
  Point,
  Rect,
  VariationsBar,
} from '../shared/types'
import { PANEL_MARGIN } from './chat-presentation'
import { glideMs } from './input-pace'
import type { HoverLabel, Inspector } from './inspector'
import { Flight, prefersReducedMotion } from './panel-flight'
import { getPrefs, setPrefs } from './prefs'
import { guardAppContents, loadRenderer, PRELOAD } from './renderer'
import { barCornerFor, barRest, clampBar, type FloatingChat } from './variations-bar'

/** How often what's outlined is measured again while nothing moves (animations, late layout). */
const IDLE_REFRESH_MS = 250
/** After the wheel, it's measured every frame for this long, so outlines follow the scroll. */
const SCROLL_FOLLOW_MS = 500
const FRAME_MS = 16
/** Labels kept for elements hovered recently; they're page data and cheap to ask again. */
const MAX_LABELS = 300
/** Room around the variations bar in its own overlay, for its shadow (shadow-popover) */
const BAR_MARGIN = { x: 24, top: 16, bottom: 32 }
/**
 * The walkthrough's pointer gliding to each step's element: slow enough for the eye to follow.
 * A step lasts at least preview-tools.ts `readingTime` (900 ms), so it lands before the next.
 */
const STEP_GLIDE_MS = 650
/** The variations bar floats this far in from the page's edges, as the floating chat does. */
const BAR_INSET = PANEL_MARGIN
/** The least room the bar keeps beside the chat (its name shortened) before it goes over it */
const BAR_MIN_WIDTH = 240
const BAR_THROW_SPEED = 500
const BAR_MAX_THROW_SPEED = 8000

/**
 * How soon a second click on the spot a click picked makes it a double-click (an edit of the
 * text there, which drops the pick): the Mac's own double-click interval, kept to a sensible
 * range.
 */
function doubleClickMs() {
  if (!IS_MAC) return 400
  const seconds = systemPreferences.getUserDefault('com.apple.mouse.doubleClickThreshold', 'double')
  return seconds > 0 ? Math.min(Math.max(seconds * 1000, 200), 800) : 400
}

/** The variations bar (docs/variations.md): what it says. */
export type Bar = Omit<VariationsBar, 'at' | 'room'>

/**
 * Something picked that the overlay outlines: an element by its node, or an area of the page
 * (`fixed`: of the viewport, for one still being read).
 */
export type Outlined =
  | { id: string; kind: 'element'; node: number; note?: string }
  | { id: string; kind: 'region'; area: Rect; fixed?: boolean; note?: string }

/**
 * Picking in the preview. A transparent view of Gui's own lies over the page while the user
 * picks and draws there (src/renderer/src/pick): the element under the pointer, what's been
 * picked, and a dragged-out area. Its pointer and wheel come here; the elements come from the
 * protocol (the inspector), never from the page. Coordinates from and to the overlay are its
 * own, the preview view's: the page's CSS pixels times `scale`.
 */
export class Picker {
  readonly view: WebContentsView
  private active = false
  private pointer: Point | null = null
  private outlined: Outlined[] = []
  /** Last measured view rects for active picks, so resolved picks can flash in place after removal. */
  private lastMeasuredPicked: PickOverlayState['picked'] = []
  /** Recently measured picks kept briefly so post-wait `gui_resolve_picks` can still flash in place. */
  private readonly recentMeasuredPicked = new Map<string, PickOverlayState['picked'][number]>()
  /** Picks just resolved or delivered by an agent: shown briefly with a green check before clearing. */
  private resolvedPicks: NonNullable<PickOverlayState['resolved']> = []
  private resolvedTimer: NodeJS.Timeout | null = null
  private autoNote = false
  private feedbackListening = false
  private notePrompt: { id: string; seq: number } | null = null
  private noteSeq = 0
  private editingNote = false
  private busy = false
  private refreshing = false
  /** Something changed while a refresh ran; it runs again when that one ends. */
  private dirty = false
  private timer: NodeJS.Timeout | null = null
  private followUntil = 0
  /** The element under the pointer, its label, and its parent node, kept while the pointer stays on it. */
  private hovered: { node: number; label: HoverLabel | null; parent?: number | null } | null = null
  private readonly labels = new Map<number, HoverLabel>()
  private readonly parents = new Map<number, number | null>()
  /** What the overlay was last sent, to skip sending the same again. */
  private lastSent: string | null = null
  private visible = false
  private shownMode: PickOverlayState['mode'] = 'idle'
  private viewBounds: Rect | null = null
  private fadeTimer: NodeJS.Timeout | null = null
  private run = 0
  /**
   * The agent's walkthrough (preview_point): an element and a caption, and its pointer in the
   * page's CSS pixels. Drawn over the page without the keyboard, and only while not picking.
   */
  private guided: {
    node: number | null
    caption: string | null
    cursor: Point | null
    /** Where the pointer is drawn: `cursor`, or the step's element; null while it isn't */
    shownAt: Point | null
    /** How long its last move takes */
    glide: number
    clicks: number
    key: GuideOverlay['key']
    step: number
    /** Fading out smoothly before hiding */
    leaving: boolean
  } | null = null
  /**
   * The agent's turn is using this page (a website): the walkthrough's overlay stays over it,
   * so the user's clicks don't reach the page, and a click there says why.
   */
  private held = false
  /**
   * The variations bar, in a corner of the page. On its own, the overlay is only as big as
   * the bar, so the page around it takes the pointer as usual.
   */
  private bar: Bar | null = null
  private barCorner: PanelCorner = { ...getPrefs().variationsCorner }
  private barHeld: { at: Point; room: number } | null = null
  private barFlight: Flight | null = null
  /** The bar's size, as the overlay last measured it */
  private barSize = { width: 360, height: 36 }
  /** The page's bounds in the window, for the bar; null while it's out of sight */
  private area: Rect | null = null
  /** The floating chat, in the window: the bar sits beside it when they share a corner */
  private chat: FloatingChat | null = null

  constructor(
    private readonly preview: WebContents,
    private readonly inspector: Inspector,
    private readonly scale: () => number,
  ) {
    this.view = new WebContentsView({
      webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true },
    })
    this.view.setBackgroundColor('#00000000')
    this.view.setVisible(false)
    guardAppContents(this.view.webContents)
    loadRenderer(this.view.webContents, 'pick').catch((error) =>
      console.error('[gui] failed to load the pick overlay', error),
    )
    // A reloaded overlay starts with fresh local UI state; reset main's editing/prompt flags too.
    this.view.webContents.on('did-finish-load', () => {
      this.editingNote = false
      this.notePrompt = null
      this.lastSent = null
      this.redraw()
    })
  }

  owns(wc: WebContents) {
    return wc === this.view.webContents
  }

  get picking() {
    return this.active
  }

  get noteEditing() {
    return this.editingNote
  }

  focus() {
    if (!this.view.webContents.isDestroyed()) this.view.webContents.focus()
  }

  setAutoNote(on: boolean) {
    if (this.autoNote === on) return
    this.autoNote = on
    this.schedule()
  }

  setFeedbackListening(on: boolean) {
    if (this.feedbackListening === on) return
    this.feedbackListening = on
    this.schedule()
  }

  /**
   * Briefly displays a green check + fade-out animation over picks that were just resolved or
   * delivered while Design mode is active, using their last-measured overlay rectangles.
   */
  flashResolved(ids: readonly string[], note?: string) {
    if (!this.active || ids.length === 0) return
    const wanted = new Set(ids)
    const label = note?.trim().slice(0, 80) || undefined
    const byId = new Map<string, PickOverlayState['picked'][number]>()
    for (const item of this.lastMeasuredPicked) byId.set(item.id, item)
    const matched: NonNullable<PickOverlayState['resolved']> = []
    for (const id of wanted) {
      const item = byId.get(id) ?? this.recentMeasuredPicked.get(id)
      if (!item) continue
      matched.push({
        id: item.id,
        rect: item.rect,
        ...(label ? { note: label } : item.note ? { note: item.note } : {}),
      })
    }
    if (!matched.length) return
    if (this.resolvedTimer) clearTimeout(this.resolvedTimer)
    this.resolvedPicks = [
      ...this.resolvedPicks.filter((existing) => !wanted.has(existing.id)),
      ...matched,
    ]
    this.resolvedTimer = setTimeout(() => {
      this.resolvedTimer = null
      this.resolvedPicks = []
      if (this.active) this.schedule()
    }, 900)
    this.schedule()
  }

  requestNote(id: string) {
    if (!this.active) return
    this.notePrompt = { id, seq: ++this.noteSeq }
    this.editingNote = true
    this.focus()
    this.schedule()
  }

  setNoteEditing(editing: boolean) {
    this.editingNote = editing && this.active
    if (this.editingNote) this.focus()
  }

  get guiding() {
    return this.guided !== null
  }

  get holding() {
    return this.held
  }

  get hasCaption(): boolean {
    return Boolean(this.guided?.caption)
  }

  get hasGuideNode(): boolean {
    return this.guided?.node != null
  }

  /** Measured and drawn while picking or guiding (the bar on its own needs no measuring). */
  private get shown() {
    return this.active || this.guided !== null
  }

  /**
   * Lays the overlay over the page and gives it the keyboard (Esc ends picking). `pointer` is
   * where the pointer already is over it, if it is.
   */
  start(bounds: Rect, pointer: Point | null) {
    // Picking is the user's: the walkthrough steps aside, and the variations bar until it ends.
    this.clearFade()
    this.guided = null
    this.active = true
    this.notePrompt = null
    this.editingNote = false
    this.area = bounds
    this.run++
    this.pointer = pointer
    const wasVisible = this.visible
    this.send(
      {
        mode: 'pick',
        hover: null,
        picked: [],
        autoNote: this.autoNote,
        feedbackListening: this.feedbackListening,
        notePrompt: null,
        busy: this.busy,
        scale: this.scale(),
        run: this.run,
        doubleClickMs: doubleClickMs(),
      },
      !wasVisible,
    )
    this.applyBounds(bounds)
    this.setVisible(true)
    this.view.webContents.focus()
    this.schedule()
  }

  /** Ends picking. */
  stop() {
    this.active = false
    this.pointer = null
    this.hovered = null
    this.notePrompt = null
    this.editingNote = false
    this.busy = false
    this.lastMeasuredPicked = []
    this.recentMeasuredPicked.clear()
    this.resolvedPicks = []
    if (this.resolvedTimer) clearTimeout(this.resolvedTimer)
    this.resolvedTimer = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.labels.clear()
    if (this.bar) return this.drawBar()
    this.setVisible(false)
    this.send({
      mode: 'idle',
      hover: null,
      picked: [],
      busy: false,
      scale: this.scale(),
      run: this.run,
    })
  }

  /**
   * A step of the agent's walkthrough: points at `node` (null: none) with `caption`, over the
   * page at `bounds`. Leaves the keyboard where it is. Not while the user is picking.
   */
  guide(bounds: Rect, node: number | null, caption: string | null) {
    if (this.active) return false
    this.clearFade()
    const previous = this.guided
    this.guided = {
      node,
      caption,
      // Each step's pointer goes to its element, until an input takes it elsewhere.
      cursor: null,
      shownAt: previous?.shownAt ?? null,
      glide: STEP_GLIDE_MS,
      clicks: previous?.clicks ?? 0,
      key: previous?.key ?? null,
      step: (previous?.step ?? 0) + 1,
      leaving: false,
    }
    // Defer bounds and visibility until `refresh()` sends `mode: 'guide'` so the overlay
    // never flashes idle/design-mode UI or expands a variations bar at its local (24, 16).
    this.area = bounds
    this.schedule()
    return true
  }

  /**
   * The agent's pointer glides to `at` (the page's CSS pixels) from where it is, over `ms` or
   * as long as the way takes (input-pace.ts); how long that is. It fades in there when it
   * wasn't showing.
   */
  guideCursor(at: Point, ms?: number) {
    const guided = this.guided
    if (!guided) return 0
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.glide = ms ?? glideMs(guided.shownAt, at)
    guided.cursor = at
    guided.shownAt = at
    this.schedule()
    return guided.glide
  }

  /**
   * Places the agent's pointer at `at` (page CSS pixels) immediately if it isn't shown yet,
   * or keeps it where it is if already shown (canceling any fade-out in progress).
   */
  guideShowAt(at: Point) {
    const guided = this.guided
    if (!guided) return
    const wasLeaving = guided.leaving
    if (wasLeaving) {
      guided.leaving = false
      this.clearFade()
    }
    if (guided.shownAt) {
      if (wasLeaving) this.schedule()
      return
    }
    guided.cursor = at
    guided.shownAt = at
    guided.glide = 0
    this.schedule()
  }

  /** The agent's pointer shows a key it pressed, where it is (if it's showing). */
  guideKey(label: string) {
    const guided = this.guided
    if (!guided) return
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.key = { label, presses: (guided.key?.presses ?? 0) + 1 }
    this.schedule()
  }

  /** The agent's pointer clicks where it is: its ring spreads as the real click lands. */
  guideClick() {
    const guided = this.guided
    if (!guided) return
    if (guided.leaving) {
      guided.leaving = false
      this.clearFade()
    }
    guided.clicks++
    this.schedule()
  }

  /** Measures outlines every frame for `ms` so any active guide outline follows agent scrolling. */
  followScroll(ms = SCROLL_FOLLOW_MS) {
    this.followUntil = Math.max(this.followUntil, Date.now() + ms)
    if (this.shown) this.schedule()
  }

  /** Whether the agent's turn holds the page (`held`); the caller keeps a guide shown meanwhile. */
  hold(held: boolean) {
    if (this.held === held) return
    this.held = held
    this.schedule()
  }

  /** Fades the guide out smoothly over `ms` before hiding it; ends at once with reduced motion. */
  fadeOutGuide(ms = 160) {
    if (!this.guided) return
    if (prefersReducedMotion() || this.active || ms <= 0) {
      this.endGuide()
      return
    }
    this.guided.leaving = true
    this.clearFade()
    this.schedule()
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null
      this.endGuide()
    }, ms)
  }

  endGuide() {
    this.clearFade()
    if (!this.guided) return
    this.guided = null
    if (this.active) return this.schedule()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.bar) return this.drawBar()
    this.setVisible(false)
    this.send({
      mode: 'idle',
      hover: null,
      picked: [],
      busy: false,
      scale: this.scale(),
      run: this.run,
    })
  }

  /** The page moved or resized under the overlay. */
  setBounds(bounds: Rect) {
    if (!this.shown) return
    this.area = bounds
    // Wait for the first `mode: 'guide'` send before expanding the view over the preview.
    if (this.active || (this.visible && this.shownMode === 'guide')) this.applyBounds(bounds)
    this.schedule()
  }

  /**
   * Shows the variations bar, or with null takes it away. Under the walkthrough it's drawn in
   * the walkthrough's overlay; while picking, not at all.
   */
  setBar(bar: Bar | null) {
    this.bar = bar
    if (!bar) {
      this.barHeld = null
      this.stopBarFlight()
    }
    if (this.shown) return this.schedule()
    this.drawBar()
  }

  grabBar() {
    const shown = this.barAt()
    if (!shown) return
    this.stopBarFlight()
    this.barHeld = { at: shown.at, room: shown.room }
  }

  dragBar(dx: number, dy: number) {
    const held = this.barHeld
    if (!held) return
    held.at = { x: held.at.x + dx, y: held.at.y + dy }
    this.redraw()
  }

  endDragBar(release: Point) {
    const { barHeld: held, area } = this
    this.barHeld = null
    if (!held || !area || !this.bar) return this.redraw()
    const from = clampBar(area, this.barSize, held.at)
    const speed = Math.hypot(release.x, release.y)
    const cap = speed > BAR_MAX_THROW_SPEED ? BAR_MAX_THROW_SPEED / speed : 1
    const velocity = { x: release.x * cap, y: release.y * cap }
    this.barCorner = barCornerFor(area, this.barSize, from, velocity)
    setPrefs({ variationsCorner: { ...this.barCorner } })
    this.flyBar(from, velocity, speed > BAR_THROW_SPEED ? SPRINGS.thrown : SPRINGS.default)
  }

  private flyBar(from: Point, velocity: Point, config: SpringConfig) {
    this.stopBarFlight()
    if (prefersReducedMotion() || this.view.webContents.isDestroyed()) return this.redraw()
    const flight: Flight = new Flight({
      frames: this.view.webContents,
      from,
      velocity,
      config,
      target: () => (this.area ? this.restingBar(this.area).at : from),
      frame: () => this.redraw(),
      rest: () => {
        if (this.barFlight === flight) this.barFlight = null
        this.redraw()
      },
    })
    this.barFlight = flight
    this.redraw()
  }

  private stopBarFlight() {
    this.barFlight?.stop()
    this.barFlight = null
  }

  /**
   * Where the bar goes: its corner of the page at `area` (null: the page is out of sight, and
   * so is the bar), beside `chat` when the floating chat is in the same corner.
   */
  placeBar(area: Rect | null, chat: FloatingChat | null) {
    this.area = area
    this.chat = chat
    if (this.bar) this.redraw()
  }

  /** The overlay measured the bar. */
  setBarSize(width: number, height: number) {
    const size = { width: Math.ceil(width), height: Math.ceil(height) }
    if (size.width === this.barSize.width && size.height === this.barSize.height) return
    this.barSize = size
    if (this.bar) this.redraw()
  }

  /** What's picked so far, outlined while picking. */
  setOutlined(outlined: Outlined[]) {
    this.outlined = outlined
    if (this.notePrompt && !outlined.some((each) => each.id === this.notePrompt?.id)) {
      this.notePrompt = null
      this.editingNote = false
    }
    this.schedule()
  }

  /** A pick is being read: clicks wait for it, and the overlay says so. */
  setBusy(busy: boolean) {
    this.busy = busy
    this.schedule()
  }

  hover(at: Point | null) {
    this.pointer = at
    if (!at) this.hovered = null
    this.schedule()
  }

  /** The element at `at`, in the overlay's coordinates, to pick. */
  nodeAt(at: Point) {
    return this.inspector.nodeAt(this.toPage(at))
  }

  /** The overlay's point `at` as the viewport's, in CSS pixels. */
  toPagePoint(at: Point): Point {
    return this.toPage(at)
  }

  /** The overlay's `rect` as the viewport's, in CSS pixels. */
  toPageRect(rect: Rect): Rect {
    const page = viewportRectFromView(viewRectFrom(rect), this.scale())
    return { x: page.x, y: page.y, width: page.width, height: page.height }
  }

  /**
   * Scrolls the page under the overlay as the wheel would have. Trackpads send precise,
   * pixel deltas; the page gets them as such, so it scrolls as smoothly as it would directly.
   */
  wheel(at: Point, deltaX: number, deltaY: number) {
    // Chromium's wheel deltas point the way the content moves, the DOM's the way it scrolls.
    this.preview.sendInputEvent({
      type: 'mouseWheel',
      x: Math.round(at.x),
      y: Math.round(at.y),
      deltaX: -deltaX,
      deltaY: -deltaY,
      hasPreciseScrollingDeltas: true,
      canScroll: true,
    })
    this.pointer = at
    this.followUntil = Math.max(this.followUntil, Date.now() + SCROLL_FOLLOW_MS)
    this.schedule()
  }

  dispose() {
    // A walkthrough click timed before the page went away finds nothing to show.
    this.clearFade()
    this.guided = null
    this.bar = null
    this.barHeld = null
    this.stopBarFlight()
    this.stop()
    if (!this.view.webContents.isDestroyed()) this.view.webContents.close()
  }

  private toPage(at: Point): Point {
    const point = viewportFromView(viewPointFrom(at), this.scale())
    return { x: point.x, y: point.y }
  }

  private toView(rect: Rect): Rect {
    const view = viewRectFromViewport(viewportRectFrom(rect), this.scale())
    return { x: view.x, y: view.y, width: view.width, height: view.height }
  }

  /** Measures again soon: now, unless a measure is running (then right after it). */
  private schedule() {
    if (!this.shown) return
    if (this.refreshing) {
      this.dirty = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.refresh(), 0)
  }

  private async refresh() {
    this.timer = null
    if (!this.shown) return
    this.refreshing = true
    this.dirty = false
    try {
      if (this.active) {
        const [hover, picked] = await Promise.all([this.measureHover(), this.measureOutlined()])
        this.lastMeasuredPicked = picked
        for (const item of picked) {
          this.recentMeasuredPicked.delete(item.id)
          this.recentMeasuredPicked.set(item.id, item)
        }
        while (this.recentMeasuredPicked.size > 50) {
          const oldest = this.recentMeasuredPicked.keys().next().value
          if (oldest === undefined) break
          this.recentMeasuredPicked.delete(oldest)
        }
        if (this.active) {
          const wasVisible = this.visible
          this.send(
            {
              mode: 'pick',
              hover,
              picked,
              ...(this.resolvedPicks.length ? { resolved: this.resolvedPicks } : {}),
              autoNote: this.autoNote,
              feedbackListening: this.feedbackListening,
              notePrompt: this.notePrompt,
              busy: this.busy,
              scale: this.scale(),
              run: this.run,
              doubleClickMs: doubleClickMs(),
            },
            !wasVisible,
          )
          if (this.area && (!wasVisible || !sameRect(this.viewBounds, this.area)))
            this.applyBounds(this.area)
          if (!wasVisible) this.setVisible(true)
        }
      } else {
        const guide = await this.measureGuide()
        if (guide && this.guided) {
          const wasVisible = this.visible
          const wasMode = this.shownMode
          this.send(
            {
              mode: 'guide',
              hover: null,
              picked: [],
              busy: false,
              scale: this.scale(),
              run: this.run,
              guide,
              variations: this.barAt(),
            },
            !wasVisible,
          )
          if (
            this.area &&
            (!wasVisible || wasMode !== 'guide' || !sameRect(this.viewBounds, this.area))
          )
            this.applyBounds(this.area)
          if (!wasVisible) this.setVisible(true)
        }
      }
    } catch {
      // The page is navigating or gone; the next refresh tries again.
    } finally {
      this.refreshing = false
    }
    if (!this.shown) return
    const following = Date.now() < this.followUntil
    const delay = this.dirty ? 0 : following ? FRAME_MS : IDLE_REFRESH_MS
    this.timer = setTimeout(() => void this.refresh(), delay)
  }

  private async measureHover(): Promise<PickOverlayState['hover']> {
    const pointer = this.pointer
    if (!pointer) return null
    const node = await this.inspector.nodeAt(this.toPage(pointer))
    if (node === null) {
      this.hovered = null
      return null
    }
    const cachedParent = this.hovered?.node === node ? this.hovered.parent : this.parents.get(node)
    const [box, parentBox] = await Promise.all([
      this.inspector.box(node),
      typeof cachedParent === 'number' ? this.inspector.box(cachedParent) : Promise.resolve(null),
    ])
    if (!box) return null
    if (this.hovered?.node !== node) {
      const label = this.labels.get(node) ?? null
      const parent = this.parents.has(node) ? (this.parents.get(node) ?? null) : undefined
      this.hovered = { node, label, parent }
      if (label === null || parent === undefined) void this.fetchHoverMeta(node)
    }
    return {
      rect: this.toView(box),
      parentRect: parentBox ? this.toView(parentBox) : null,
      name: this.hovered.label?.tag ?? '',
      component: this.hovered.label?.component ?? null,
      size: `${Math.round(box.width)} × ${Math.round(box.height)}`,
    }
  }

  /** Labels and parent nodes arrive after the outline, so the outline never waits on page JavaScript. */
  private async fetchHoverMeta(node: number) {
    const [label, parent] = await Promise.all([
      this.labels.has(node)
        ? Promise.resolve(this.labels.get(node) ?? null)
        : this.inspector.label(node).catch(() => null),
      this.parents.has(node)
        ? Promise.resolve(this.parents.get(node) ?? null)
        : this.inspector.parentOf(node).catch(() => null),
    ])
    if (label !== null) {
      if (this.labels.size >= MAX_LABELS) this.labels.clear()
      this.labels.set(node, label)
    }
    if (this.parents.size >= MAX_LABELS) this.parents.clear()
    this.parents.set(node, parent)
    if (this.hovered?.node === node) {
      if (label !== null) this.hovered.label = label
      this.hovered.parent = parent
      this.schedule()
    }
  }

  private async measureGuide(): Promise<GuideOverlay | null> {
    const guided = this.guided
    if (!guided) return null
    const box = guided.node === null ? null : await this.inspector.box(guided.node)
    const scale = this.scale()
    const cursor = guided.cursor && viewFromViewport(viewportPointFrom(guided.cursor), scale)
    // The next move glides from here (the overlay draws a step's pointer at its element's centre).
    if (this.guided === guided)
      guided.shownAt =
        guided.cursor ?? (box && { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    return {
      rect: box && this.toView(box),
      // Once its element is gone (navigation, hot reload), the caption no longer points at it.
      caption: guided.node !== null && !box ? null : guided.caption,
      cursor,
      glide: guided.glide,
      clicks: guided.clicks,
      key: guided.key,
      step: guided.step,
      held: this.held,
      leaving: guided.leaving,
    }
  }

  /**
   * The bar as an overlay over the whole page draws it: under the pointer while held, on its
   * way to its corner after a throw, or resting in that corner.
   */
  private barAt(): VariationsBar | null {
    const { bar, area, barSize } = this
    if (!bar || !area) return null
    if (this.barHeld)
      return { ...bar, at: clampBar(area, barSize, this.barHeld.at), room: this.barHeld.room }
    const rest = this.restingBar(area)
    if (this.barFlight)
      return { ...bar, at: clampBar(area, barSize, this.barFlight.point), room: rest.room }
    return { ...bar, ...rest }
  }

  private restingBar(area: Rect) {
    return barRest({
      area,
      size: this.barSize,
      corner: this.barCorner,
      chat: this.chat,
      inset: BAR_INSET,
      minWidth: BAR_MIN_WIDTH,
    })
  }

  private async measureOutlined(): Promise<PickOverlayState['picked']> {
    if (this.outlined.length === 0) return []
    const regions = this.outlined.some((picked) => picked.kind === 'region' && !picked.fixed)
    const scroll = regions ? await this.inspector.scroll() : { x: 0, y: 0 }
    const boxes = await Promise.all(
      this.outlined.map(async (picked) => {
        if (picked.kind === 'region') {
          const { area } = picked
          if (picked.fixed) return area
          const viewport = viewportRectFromPage(pageRectFrom(area), pagePoint(scroll.x, scroll.y))
          return { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height }
        }
        return this.inspector.box(picked.node)
      }),
    )
    return this.outlined.flatMap((picked, i) => {
      const box = boxes[i]
      if (!box) return []
      return [
        {
          id: picked.id,
          kind: picked.kind,
          rect: this.toView(box),
          ...(picked.note ? { note: picked.note } : {}),
        },
      ]
    })
  }

  /** Draws again: measured while picking or guiding, the bar on its own at once. */
  private redraw() {
    if (this.shown) this.schedule()
    else this.drawBar()
  }

  /**
   * The bar on its own (or nothing): the overlay is the bar, with room for its shadow, kept
   * over the page (never the chrome around it, whose clicks it would take).
   */
  private drawBar() {
    const bar = this.barAt()
    const { area } = this
    if (!bar || !area) {
      this.setVisible(false)
      return this.send({
        mode: 'idle',
        hover: null,
        picked: [],
        busy: false,
        scale: this.scale(),
        run: this.run,
      })
    }
    const left = area.x + bar.at.x
    const top = area.y + bar.at.y
    const x = Math.max(area.x, left - BAR_MARGIN.x)
    const y = Math.max(area.y, top - BAR_MARGIN.top)
    const right = Math.min(area.x + area.width, left + this.barSize.width + BAR_MARGIN.x)
    const bottom = Math.min(area.y + area.height, top + this.barSize.height + BAR_MARGIN.bottom)
    const bounds = { x, y, width: right - x, height: bottom - y }
    const wasVisible = this.visible
    this.send(
      {
        mode: 'variations',
        hover: null,
        picked: [],
        busy: false,
        scale: this.scale(),
        run: this.run,
        variations: { ...bar, at: { x: left - x, y: top - y } },
      },
      !wasVisible,
    )
    this.applyBounds(bounds)
    if (!wasVisible) this.setVisible(true)
  }

  private setVisible(visible: boolean) {
    this.visible = visible
    this.view.setVisible(visible)
  }

  private applyBounds(bounds: Rect) {
    this.viewBounds = bounds
    this.view.setBounds(bounds)
  }

  private clearFade() {
    if (this.fadeTimer) clearTimeout(this.fadeTimer)
    this.fadeTimer = null
  }

  private send(state: PickOverlayState, force = false) {
    if (this.view.webContents.isDestroyed()) return
    // The same picture again draws nothing new; most idle refreshes are that.
    const json = JSON.stringify(state)
    if (!force && json === this.lastSent) return
    this.lastSent = json
    this.shownMode = state.mode
    this.view.webContents.send(Events.pickState, state)
  }
}

function sameRect(a: Rect | null, b: Rect) {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}
