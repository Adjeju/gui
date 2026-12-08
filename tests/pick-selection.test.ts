import { describe, expect, test } from 'bun:test'
import { cleanPickedHtml, elementCropRect, textFromHtml } from '../src/main/inspector'
import {
  dedupeElementPick,
  FEEDBACK_HISTORY_TTL_MS,
  FeedbackTracker,
  MAX_FEEDBACK_HISTORY,
  mergeSubmittedPicks,
} from '../src/main/pick-selection'
import type { ElementContext, Picked, RegionContext } from '../src/shared/types'

function makeElement(overrides: Partial<ElementContext> = {}): ElementContext {
  return {
    id: overrides.id ?? 'el-1',
    url: 'http://mbp-strive:4000/design-system',
    viewport: { width: 1280, height: 800 },
    tag: 'div',
    selector: '.sidebar-header',
    text: 'lvui Design system',
    attributes: {},
    outerHTML: '<div class="sidebar-header">lvui</div>',
    rect: { x: 20, y: 16, width: 180, height: 40 },
    styles: {},
    componentStack: [],
    source: null,
    screenshot: null,
    crop: null,
    ...overrides,
  }
}

function makeRegion(overrides: Partial<RegionContext> = {}): RegionContext {
  return {
    kind: 'region',
    id: overrides.id ?? 'reg-1',
    url: 'http://mbp-strive:4000/design-system',
    viewport: { width: 1280, height: 800 },
    rect: { x: 20, y: 16, width: 180, height: 40 },
    screenshot: 'data:image/png;base64,AA==',
    crop: null,
    container: null,
    ...overrides,
  }
}

describe('textFromHtml and cleanPickedHtml', () => {
  test('skips HTML comments including Phoenix debug annotations with angle brackets', () => {
    const html = `<header data-phx-loc="316">
      <!-- @caller lib/lvui_gallery_web/components/layouts.ex:42 -->
      <!-- <LvuiGalleryWeb.CoreComponents.brand> lib/lvui_gallery_web/components/core_components.ex:316 (lvui_gallery) -->
      <span>lvui</span>
      <!-- </LvuiGalleryWeb.CoreComponents.brand> -->
      <small>Design system</small>
    </header>`
    expect(textFromHtml(html)).toBe('lvui Design system')
  })

  test('strips data-phx-loc attributes from tags while preserving other attributes and text', () => {
    const html =
      '<div class="badge" data-phx-loc="316"><span data-phx-loc=\'42\' id="tag">data-phx-loc="keep-in-text"</span></div>'
    expect(cleanPickedHtml(html)).toBe(
      '<div class="badge"><span id="tag">data-phx-loc="keep-in-text"</span></div>',
    )
  })
})

describe('elementCropRect', () => {
  test('expands tiny element crops to a 240x160 context box centered on the element', () => {
    const crop = elementCropRect(
      { x: 500, y: 300, width: 30, height: 20 },
      { width: 1280, height: 800 },
    )
    expect(crop).toEqual({ x: 395, y: 230, width: 240, height: 160 })
  })

  test('shifts expanded crops inside viewport edges for corner badges', () => {
    const topLeft = elementCropRect(
      { x: 4, y: 6, width: 30, height: 20 },
      { width: 1280, height: 800 },
    )
    expect(topLeft).toEqual({ x: 0, y: 0, width: 240, height: 160 })

    const bottomRight = elementCropRect(
      { x: 1245, y: 775, width: 30, height: 20 },
      { width: 1280, height: 800 },
    )
    expect(bottomRight).toEqual({ x: 1040, y: 640, width: 240, height: 160 })
  })

  test('keeps large elements padded normally and keeps dragged area crops exact', () => {
    const large = elementCropRect(
      { x: 100, y: 100, width: 400, height: 200 },
      { width: 1280, height: 800 },
    )
    expect(large).toEqual({ x: 92, y: 92, width: 416, height: 216 })

    const dragged = elementCropRect(
      { x: 500, y: 300, width: 30, height: 20 },
      { width: 1280, height: 800 },
      0,
      false,
    )
    expect(dragged).toEqual({ x: 500, y: 300, width: 30, height: 20 })
  })
})

describe('dedupeElementPick and mergeSubmittedPicks', () => {
  test('replaces an unnoted duplicate of the same element in place and preserves existing notes', () => {
    const first = makeElement({ id: 'pick-1' })
    const secondWithNote = makeElement({ id: 'pick-2', note: 'Fix doubled border' })
    const merged1 = dedupeElementPick([first], secondWithNote)
    expect(merged1.replacedId).toBe('pick-1')
    expect(merged1.selection).toHaveLength(1)
    expect(merged1.selection[0].id).toBe('pick-2')
    expect(merged1.selection[0].note).toBe('Fix doubled border')

    // Re-picking the same element without a note keeps the existing note.
    const thirdNoNote = makeElement({
      id: 'pick-3',
      rect: { x: 21, y: 16, width: 180, height: 40 },
    })
    const merged2 = dedupeElementPick(merged1.selection, thirdNoNote)
    expect(merged2.replacedId).toBe('pick-2')
    expect(merged2.selection).toHaveLength(1)
    expect(merged2.selection[0].id).toBe('pick-3')
    expect(merged2.selection[0].note).toBe('Fix doubled border')
  })

  test('never merges regions or distinct elements', () => {
    const el = makeElement({ id: 'pick-1' })
    const reg = makeRegion({ id: 'reg-1' })
    const otherEl = makeElement({ id: 'pick-2', selector: '.badge' })
    const step1 = dedupeElementPick([el], reg)
    expect(step1.replacedId).toBeNull()
    expect(step1.selection).toHaveLength(2)

    const step2 = dedupeElementPick(step1.selection, otherEl)
    expect(step2.replacedId).toBeNull()
    expect(step2.selection).toHaveLength(3)
  })

  test('mergeSubmittedPicks collapses duplicate element submissions across a burst', () => {
    const batch1: Picked[] = [makeElement({ id: 'a' })]
    const batch2: Picked[] = [
      makeElement({ id: 'b', note: 'Tighten padding' }),
      makeElement({ id: 'c', selector: '.footer' }),
    ]
    const merged = mergeSubmittedPicks([batch1, batch2])
    expect(merged.map((p) => p.id)).toEqual(['b', 'c'])
    expect(merged[0].note).toBe('Tighten padding')
  })
})

describe('FeedbackTracker', () => {
  test('drains multiple submissions since a cursor in one batch and supports post-wait resolution', () => {
    const tracker = new FeedbackTracker()
    const t0 = 1_000_000

    const c1 = tracker.record([makeElement({ id: 'p1', note: 'One' })], t0)
    const c2 = tracker.record([makeElement({ id: 'p2', selector: '.b', note: 'Two' })], t0 + 1000)
    const c3 = tracker.record([makeElement({ id: 'p3', selector: '.c', note: 'Three' })], t0 + 2000)
    expect([c1, c2, c3]).toEqual([1, 2, 3])

    // Draining since cursor 1 returns p2 and p3 together with cursor 3.
    const batch = tracker.since(c1, t0 + 3000)
    expect(batch.cursor).toBe(3)
    expect(batch.picks.map((p) => p.id)).toEqual(['p2', 'p3'])

    // Resolving p1 and p2 succeeds once and is idempotent on repeat calls.
    expect(tracker.resolveSubmitted(['p1', 'p2'], t0 + 4000)).toEqual(['p1', 'p2'])
    expect(tracker.resolveSubmitted(['p1', 'p2'], t0 + 4500)).toEqual([])

    // Omitting ids resolves remaining unresolved submitted picks (p3).
    expect(tracker.resolveSubmitted(undefined, t0 + 5000)).toEqual(['p3'])
    expect(tracker.resolveSubmitted(undefined, t0 + 5500)).toEqual([])
  })

  test('enforces history cap and TTL expiration', () => {
    const tracker = new FeedbackTracker()
    const t0 = 1_000_000
    for (let i = 1; i <= MAX_FEEDBACK_HISTORY + 5; i++) {
      tracker.record([makeElement({ id: `p-${i}`, selector: `.el-${i}` })], t0 + i)
    }
    const drained = tracker.since(0, t0 + 100)
    expect(drained.picks).toHaveLength(MAX_FEEDBACK_HISTORY)
    expect(drained.picks[0].id).toBe('p-6')

    // After TTL, old entries expire cleanly.
    const expired = tracker.since(0, t0 + FEEDBACK_HISTORY_TTL_MS + 1000)
    expect(expired.picks).toEqual([])
    expect(tracker.resolveSubmitted(undefined, t0 + FEEDBACK_HISTORY_TTL_MS + 1000)).toEqual([])
  })
})
