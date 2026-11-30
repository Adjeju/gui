import { type RefObject, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { FRAME_LABEL_HEIGHT, TRAFFIC_LIGHTS_INSET } from '../../../shared/layout'
import { Spring } from '../../../shared/motion'
import {
  frameLabel,
  type MorphEvent,
  type SidebarSlide,
  type Viewport,
  type WindowState,
} from '../../../shared/types'
import { gui } from '../lib/api'
import { animateFade, animateSpring, motionMs, prefersReducedMotion } from '../lib/motion'

/*
 * The chrome's side of the preview's layout morphs (main/preview-morph.ts): main resizes the
 * live view into its new layout on a spring, like a window being resized, and tells the chrome
 * where it is on every frame. The chrome draws the device frame's edge and label around it
 * there, over the canvas and under the toolbar and the drawer, which slide with the same
 * spring from the same moment (`useLayoutSlide`), so their edges move as one.
 */

// What moves with the morph: the canvas leaves its own device frame out while the morph draws
// it, and the drawer and the toolbar wait for it to start moving.

interface Status {
  id: number
  moving: boolean
  /** The morph draws the device frame */
  drawsFrame: boolean
}

let status: Status | null = null
const listeners = new Set<() => void>()
const waiting = new Set<() => void>()

function setStatus(next: Status | null) {
  status = next
  for (const listener of [...listeners]) listener()
  if (next && !next.moving) return
  const starts = [...waiting]
  waiting.clear()
  for (const start of starts) start()
}

/**
 * Commits a `drawsFrame` status flip synchronously so `<DeviceFrame />` mounts before
 * `MorphFrame` is removed on `'end'` and unmounts alongside `MorphFrame` mounting on `'frame'`.
 * Only called from async IPC callbacks, never from React lifecycle cleanups.
 */
function flushStatus(next: Status | null) {
  let applied = false
  try {
    flushSync(() => {
      applied = true
      setStatus(next)
    })
  } catch {
    if (!applied) setStatus(next)
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Runs `start` once the preview's morph starts moving (or ends without moving), or now when
 * none is coming. Returns a function that drops it.
 */
export function whenMorphMoves(start: () => void): () => void {
  if (!status || status.moving) {
    start()
    return () => undefined
  }
  waiting.add(start)
  return () => {
    waiting.delete(start)
  }
}

/** True while a morph draws the device frame, which the canvas then leaves out. */
export function useMorphDrawsFrame() {
  return useSyncExternalStore(subscribe, () => status?.drawsFrame ?? false)
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

interface FrameStyle {
  agentActive: boolean
  agentViewport: boolean
}

/** The device frame's edge and label around the live view, for one morph. */
class MorphFrame {
  private readonly el = document.createElement('div')
  private readonly edge = document.createElement('div')
  private readonly label = document.createElement('p')
  private style: FrameStyle
  private labelled: { viewport: Viewport; scale: number; text: string; checking: boolean } | null =
    null

  constructor(
    readonly id: number,
    root: HTMLElement,
    style: FrameStyle,
  ) {
    this.style = { ...style }
    this.el.className = 'pointer-events-none absolute inset-0'
    this.el.dataset.morph = String(id)
    this.edge.dataset.morphFrame = ''
    this.applyBorder()
    this.label.className =
      'absolute top-0 left-0 flex items-center text-caption whitespace-nowrap text-subtle tabular-nums'
    this.label.style.height = `${FRAME_LABEL_HEIGHT}px`
    this.el.append(this.edge, this.label)
    root.append(this.el)
  }

  setStyle(style: FrameStyle) {
    const borderChanged = style.agentActive !== this.style.agentActive
    const labelChanged = style.agentViewport !== this.style.agentViewport
    if (!borderChanged && !labelChanged) return
    this.style = { ...style }
    if (borderChanged) this.applyBorder()
    if (labelChanged && this.labelled) this.setLabel(this.labelled.viewport, this.labelled.scale)
  }

  draw({ rect, scale, viewport, opacity }: Extract<MorphEvent, { type: 'frame' }>) {
    const { x, y, width, height } = rect
    const shown = viewport ? String(clamp01(opacity)) : '0'
    this.edge.style.opacity = shown
    this.edge.style.transform = `translate(${x - 1}px, ${y - 1}px)`
    this.edge.style.width = `${width + 2}px`
    this.edge.style.height = `${height + 2}px`
    this.label.style.opacity = shown
    this.label.style.transform = `translate(${x}px, ${y - FRAME_LABEL_HEIGHT}px)`
    if (viewport) this.setLabel(viewport, scale)
  }

  dispose() {
    this.el.remove()
  }

  private applyBorder() {
    this.edge.className = `absolute top-0 left-0 border ${
      this.style.agentActive ? 'preview-agent-aura' : 'border-line-strong shadow-raised'
    }`
  }

  /** The label above a device frame, as canvas.tsx draws it. */
  private setLabel(viewport: Viewport, scale: number) {
    const { name, detail } = frameLabel(viewport, scale)
    const text = name + detail
    const checking = this.style.agentViewport
    if (
      this.labelled?.viewport === viewport &&
      this.labelled.text === text &&
      this.labelled.checking === checking
    )
      return
    this.labelled = { viewport, scale, text, checking }
    const strong = document.createElement('span')
    strong.className = 'font-medium text-muted'
    strong.textContent = name
    const line = document.createElement('span')
    line.append(strong, detail)
    if (checking) {
      const badge = document.createElement('span')
      badge.className = 'text-accent-text'
      badge.textContent = ' · Checking'
      line.append(badge)
    }
    this.label.replaceChildren(line)
  }
}

/** The morphs the chrome draws, one at a time, from main's `MorphEvent`s. */
class MorphLayer {
  private frame: MorphFrame | null = null
  private style: FrameStyle

  constructor(
    private readonly root: HTMLElement,
    style: FrameStyle,
  ) {
    this.style = { ...style }
  }

  setStyle(style: FrameStyle) {
    this.style = { ...style }
    this.frame?.setStyle(this.style)
  }

  handle(event: MorphEvent) {
    switch (event.type) {
      case 'pending': {
        // The canvas keeps drawing the device frame where it is until the morph does.
        const hadFrame = status?.drawsFrame ?? false
        const next: Status = { id: event.id, moving: false, drawsFrame: false }
        if (hadFrame) flushStatus(next)
        else setStatus(next)
        this.replace(null)
        break
      }
      case 'frame':
        if (this.frame?.id !== event.id) {
          this.replace(new MorphFrame(event.id, this.root, this.style))
          this.frame?.draw(event)
          flushStatus({ id: event.id, moving: true, drawsFrame: true })
        } else {
          this.frame.draw(event)
        }
        break
      case 'end':
        // Mount `<DeviceFrame />` synchronously before removing `MorphFrame` so the border never
        // blinks away for a frame on handoff.
        if (status?.id === event.id) flushStatus(null)
        if (this.frame?.id === event.id) this.replace(null)
        break
    }
  }

  dispose() {
    this.replace(null)
    setStatus(null)
  }

  private replace(frame: MorphFrame | null) {
    this.frame?.dispose()
    this.frame = frame
  }
}

/**
 * Draws the morphs of the window's active `tab` in `ref`: over the canvas, under the toolbar
 * and the drawer. Another tab starts with none (main stops the old tab's morph when it goes).
 */
export function useLayoutMorphs(
  ref: RefObject<HTMLElement | null>,
  tab: string | null,
  options?: { agentActive?: boolean; agentViewport?: boolean },
) {
  const agentActive = options?.agentActive ?? false
  const agentViewport = options?.agentViewport ?? false
  const styleRef = useRef<FrameStyle>({ agentActive, agentViewport })
  styleRef.current = { agentActive, agentViewport }
  const layerRef = useRef<MorphLayer | null>(null)

  useLayoutEffect(() => {
    const root = ref.current
    if (!root || tab === null) return
    const layer = new MorphLayer(root, styleRef.current)
    layerRef.current = layer
    const off = gui.onMorph((event) => layer.handle(event))
    return () => {
      off()
      layer.dispose()
      if (layerRef.current === layer) layerRef.current = null
    }
  }, [ref, tab])

  useLayoutEffect(() => {
    layerRef.current?.setStyle({ agentActive, agentViewport })
  }, [agentActive, agentViewport])
}

interface Slide {
  /** 1 in its place, 0 out of the way */
  spring: Spring
  stop: (() => void) | null
  wait: (() => void) | null
}

interface SlideOptions {
  /** The edge of the window it goes out by: the drawer the bottom, the toolbar the top */
  edge: 'top' | 'bottom'
  /** Its height that stays in the window: focus mode's title bar, under the toolbar */
  keep?: number
  /** Fades as it goes, as well as moving */
  fade?: boolean
}

/**
 * Slides an element of the chrome in and out with the preview's morph: `shown`, it comes in
 * by its edge of the window into its place; hidden, it goes back out. On the default spring,
 * starting when the morph does (or at once, without one), so its edge and the preview's move as
 * one. With Reduce motion on, it fades instead. True while it's on its way out: it's drawn out
 * of the layout then, since the canvas already has its room.
 */
export function useLayoutSlide(
  shown: boolean,
  ref: RefObject<HTMLElement | null>,
  { edge, keep = 0, fade = false }: SlideOptions,
) {
  const [leaving, setLeaving] = useState(false)
  const [wasShown, setWasShown] = useState(shown)
  const slide = useRef<Slide | null>(null)
  const initial = useRef(shown)
  if (wasShown !== shown) {
    setWasShown(shown)
    setLeaving(!shown)
  }

  useLayoutEffect(() => {
    slide.current ??= { spring: new Spring(initial.current ? 1 : 0), stop: null, wait: null }
    const current = slide.current
    const target = shown ? 1 : 0
    const el = ref.current
    // Already there (the first render, or shown and hidden again before it moved): in place,
    // with nothing left of a pose it was held at.
    if (!el || (current.spring.value === target && current.spring.target === target)) {
      current.spring.retarget(target)
      current.spring.finish()
      if (el) {
        el.style.transform = ''
        el.style.opacity = ''
      }
      if (!shown) setLeaving(false)
      return
    }
    const reduced = prefersReducedMotion()
    const travel = (edge === 'bottom' ? 1 : -1) * Math.max(0, el.offsetHeight - keep)
    const draw = (value: number) => {
      const away = value < 1
      el.style.transform = away && !reduced ? `translateY(${(1 - value) * travel}px)` : ''
      el.style.opacity = away && (fade || reduced) ? String(clamp01(value)) : ''
    }
    const rest = () => {
      current.stop = null
      if (shown) return draw(1)
      el.style.transform = ''
      el.style.opacity = ''
      setLeaving(false)
    }
    // Where it is now, held there until the preview starts moving.
    draw(current.spring.value)
    current.wait = whenMorphMoves(() => {
      current.wait = null
      const { spring } = current
      const from = spring.value
      spring.retarget(target)
      current.stop = reduced
        ? animateFade(from, target, motionMs('--motion-fade'), {
            update: (value) => {
              spring.value = value
              spring.velocity = 0
              draw(value)
            },
            rest,
          })
        : animateSpring(spring, { precision: 0.001, update: draw, rest })
    })
    return () => {
      current.wait?.()
      current.wait = null
      current.stop?.()
      current.stop = null
    }
  }, [shown, ref, edge, keep, fade])

  return leaving
}

// The chat sidebar's slide. Its view is main's, placed on main's spring (tab-chat-panel.ts);
// main sends where it has put it on every frame (`SidebarSlide`), and the bars beside it take
// that as their padding, so they can't drift from it. When it snaps (no preview change to move
// with, Reduce motion, another tab) nothing is sent and the bars snap too.

/** How much of the sliding sidebar is in the window on each side; null at rest. */
let slide: SidebarSlide = null
const slideListeners = new Set<() => void>()

function setSlide(next: SidebarSlide) {
  slide = next
  for (const listener of [...slideListeners]) listener()
}

function subscribeSlide(listener: () => void) {
  slideListeners.add(listener)
  return () => {
    slideListeners.delete(listener)
  }
}

/** True while the chat sidebar slides in or out. */
export function useSidebarSliding() {
  return useSyncExternalStore(subscribeSlide, () => slide !== null)
}

/** Follows main's sidebar slides for the window's active `tab`; another tab starts at rest. */
export function useSidebarSlides(tab: string | null) {
  useLayoutEffect(() => {
    if (tab === null) return
    const off = gui.onSidebarSlide(setSlide)
    return () => {
      off()
      setSlide(null)
    }
  }, [tab])
}

export interface BarOptions {
  /** Where the sidebar rests: its width on its side, 0 on the other */
  left: number
  right: number
  /** The traffic lights are in this bar while the sidebar isn't on their side */
  lights: boolean
}

/**
 * A bar beside the chat sidebar: it runs under the sidebar (a view drawn over this page) to
 * the window's edges, its content kept clear of the sidebar as it slides. Only the bar's own
 * padding changes per frame, set here rather than through React or inherited variables, so a
 * frame restyles this one element.
 */
export function useSidebarBar(ref: RefObject<HTMLElement | null>, options: BarOptions) {
  const { left, right, lights } = options
  // After every render, as the bar may only just have mounted (the tab row, at a second tab).
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.marginLeft = `${-left}px`
    el.style.marginRight = `${-right}px`
    const draw = () => {
      const padding = barPadding(slide ?? { left, right }, lights)
      el.style.paddingLeft = `${padding.left}px`
      el.style.paddingRight = `${padding.right}px`
    }
    draw()
    return subscribeSlide(draw)
  })
}

/** The bars' inset from the window's edge, or from the sidebar's */
const BAR_INSET = 8

/**
 * A bar's padding with `sidebar` px of the chat sidebar in the window on each side: clear of
 * it, and of the traffic lights while they're in the bar (the sidebar covers them on its side).
 */
export function barPadding(sidebar: { left: number; right: number }, lights: boolean) {
  const { left, right } = sidebar
  return {
    left: left + (lights ? Math.max(BAR_INSET, TRAFFIC_LIGHTS_INSET - left) : BAR_INSET),
    right: right + BAR_INSET,
  }
}

/** Where the chat sidebar rests beside the bars in `state`, and whether `lights` are in them. */
export function sidebarRoom(
  state: Pick<WindowState, 'sidebarSide' | 'sidebarWidth'>,
  lights: boolean,
): BarOptions {
  return {
    left: state.sidebarSide === 'left' ? state.sidebarWidth : 0,
    right: state.sidebarSide === 'right' ? state.sidebarWidth : 0,
    lights,
  }
}
