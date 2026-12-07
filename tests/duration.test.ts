import { expect, test } from 'bun:test'
import { duration, timeAgo } from '../src/renderer/src/lib/time'

test('durations read in the largest units that fit', () => {
  expect(duration(null)).toBeNull()
  expect(duration(Number.NaN)).toBeNull()
  expect(duration(-5000)).toBeNull()
  expect(duration(400)).toBeNull()
  expect(duration(12_000)).toBe('12s')
  expect(duration(59_000)).toBe('59s')
  expect(duration(60_000)).toBe('1m 0s')
  expect(duration(1_254_000)).toBe('20m 54s')
  expect(duration(3_599_000)).toBe('59m 59s')
  expect(duration(3_600_000)).toBe('1h 0m')
  expect(duration(5_025_000)).toBe('1h 23m')
  expect(duration(24 * 3_600_000)).toBe('1d 0h')
  expect(duration((53 * 24 + 12) * 3_600_000)).toBe('53d 12h')
})

test('timeAgo handles invalid, zero, past, and future timestamps', () => {
  expect(timeAgo(0)).toBe('')
  expect(timeAgo(Number.NaN)).toBe('')
  expect(timeAgo(Date.now() - 10_000)).toBe('just now')
  expect(timeAgo(Date.now() - 5 * 60_000)).toMatch(/5/)
  expect(timeAgo(Date.now() + 3 * 3_600_000)).toMatch(/in 3|3/)
})
