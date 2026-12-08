import { isRegion, type Picked, type Rect } from '../shared/types'

/** Max recent feedback submissions kept for cursor-based `gui_wait_for_feedback(since)`. */
export const MAX_FEEDBACK_HISTORY = 20
/** Max recently submitted pick IDs kept so `gui_resolve_picks` works after `gui_wait_for_feedback`. */
export const MAX_SUBMITTED_PICKS = 50
/** Retention window for submission history and post-wait resolution matching (30 minutes). */
export const FEEDBACK_HISTORY_TTL_MS = 30 * 60_000

const sameElementRect = (a: Rect, b: Rect) =>
  Math.abs(a.x - b.x) <= 2 &&
  Math.abs(a.y - b.y) <= 2 &&
  Math.abs(a.width - b.width) <= 2 &&
  Math.abs(a.height - b.height) <= 2

/** True when two non-phone element picks refer to the same rendered element on the same page. */
export function isSameElementPick(a: Picked, b: Picked): boolean {
  if (isRegion(a) || isRegion(b)) return false
  if (a.phone || b.phone) return false
  return (
    a.url === b.url &&
    a.tag === b.tag &&
    a.selector === b.selector &&
    sameElementRect(a.rect, b.rect)
  )
}

/**
 * Adds `incoming` to `selection`, merging in place if an equivalent element pick is already
 * present (for example after LiveView / HMR replaces a DOM node and gives it a new node ID).
 * Preserves an existing note when `incoming` has no note yet.
 */
export function dedupeElementPick(
  selection: readonly Picked[],
  incoming: Picked,
): { selection: Picked[]; replacedId: string | null } {
  const index = selection.findIndex((each) => isSameElementPick(each, incoming))
  if (index === -1) return { selection: [...selection, incoming], replacedId: null }
  const existing = selection[index]
  const merged: Picked =
    incoming.note === undefined && existing.note !== undefined
      ? { ...incoming, note: existing.note }
      : incoming
  const next = selection.slice()
  next[index] = merged
  return { selection: next, replacedId: existing.id }
}

/**
 * Deduplicates a batch of picks by pick ID and equivalent element identity, keeping the latest
 * version (and preferring a noted version over an unnoted duplicate of the same element).
 */
export function mergeSubmittedPicks(batches: readonly (readonly Picked[])[]): Picked[] {
  const result: Picked[] = []
  for (const batch of batches) {
    for (const pick of batch) {
      const byId = result.findIndex((each) => each.id === pick.id)
      if (byId !== -1) {
        const prev = result[byId]
        result[byId] =
          pick.note === undefined && prev.note !== undefined ? { ...pick, note: prev.note } : pick
        continue
      }
      const byEl = result.findIndex((each) => isSameElementPick(each, pick))
      if (byEl !== -1) {
        const prev = result[byEl]
        result[byEl] =
          pick.note === undefined && prev.note !== undefined ? { ...pick, note: prev.note } : pick
        continue
      }
      result.push(pick)
    }
  }
  return result
}

export interface FeedbackSubmission {
  seq: number
  picks: Picked[]
  submittedAt: number
}

interface SubmittedPickEntry {
  resolved: boolean
  submittedAt: number
}

/**
 * Tracks recent Design-mode feedback submissions for one tab opening so:
 * 1. `gui_wait_for_feedback({ since })` can drain bursts of submissions in one batch.
 * 2. `gui_resolve_picks({ ids, note })` still succeeds and flashes resolved checks after
 *    `gui_wait_for_feedback` (or `feedbackUrl`) has already cleared the live selection.
 */
export class FeedbackTracker {
  private seq = 0
  private history: FeedbackSubmission[] = []
  private readonly submitted = new Map<string, SubmittedPickEntry>()

  get latestSeq(): number {
    return this.seq
  }

  private prune(now: number) {
    const cutoff = now - FEEDBACK_HISTORY_TTL_MS
    if (this.history.length > 0) {
      this.history = this.history.filter((entry) => entry.submittedAt > cutoff)
    }
    for (const [id, entry] of this.submitted) {
      if (entry.submittedAt <= cutoff) this.submitted.delete(id)
    }
  }

  /** Records a delivered submission, returning its monotonic cursor sequence number. */
  record(picks: readonly Picked[], now = Date.now()): number {
    this.prune(now)
    const seq = ++this.seq
    const copy = picks.map((pick) => ({ ...pick }))
    this.history.push({ seq, picks: copy, submittedAt: now })
    if (this.history.length > MAX_FEEDBACK_HISTORY) {
      this.history = this.history.slice(-MAX_FEEDBACK_HISTORY)
    }
    for (const pick of copy) {
      this.submitted.delete(pick.id)
      this.submitted.set(pick.id, { resolved: false, submittedAt: now })
    }
    while (this.submitted.size > MAX_SUBMITTED_PICKS) {
      const oldest = this.submitted.keys().next().value
      if (oldest === undefined) break
      this.submitted.delete(oldest)
    }
    return seq
  }

  /** Returns all picks submitted strictly after `since`, merged in order, with the latest cursor. */
  since(cursor: number, now = Date.now()): { picks: Picked[]; cursor: number } {
    this.prune(now)
    const newer = this.history.filter((entry) => entry.seq > cursor)
    if (newer.length === 0) return { picks: [], cursor: this.seq }
    return {
      picks: mergeSubmittedPicks(newer.map((entry) => entry.picks)),
      cursor: newer[newer.length - 1].seq,
    }
  }

  /**
   * Marks matching recently-submitted (not yet resolved) pick IDs as resolved and returns them.
   * When `ids` is omitted, resolves all currently unresolved submitted picks.
   */
  resolveSubmitted(ids?: readonly string[], now = Date.now()): string[] {
    this.prune(now)
    const matched: string[] = []
    if (ids && ids.length > 0) {
      for (const id of ids) {
        const entry = this.submitted.get(id)
        if (entry && !entry.resolved) {
          entry.resolved = true
          matched.push(id)
        }
      }
      return matched
    }
    for (const [id, entry] of this.submitted) {
      if (!entry.resolved) {
        entry.resolved = true
        matched.push(id)
      }
    }
    return matched
  }

  clear() {
    this.seq = 0
    this.history = []
    this.submitted.clear()
  }
}
