import { describe, expect, test } from 'bun:test'
import { describeSelection } from '../src/main/prompt'
import { MAX_PICK_NOTE_CHARS, normalizePickNote } from '../src/shared/bounded'
import type { ElementContext, RegionContext } from '../src/shared/types'

function makeElement(overrides: Partial<ElementContext> = {}): ElementContext {
  return {
    kind: 'element',
    id: 'el-1',
    url: 'http://127.0.0.1:5173/',
    viewport: { width: 1280, height: 800 },
    tag: 'button',
    selector: '#cta',
    text: 'Launch',
    attributes: { id: 'cta' },
    outerHTML: '<button id="cta">Launch</button>',
    rect: { x: 40, y: 80, width: 160, height: 48 },
    styles: { color: 'rgb(0, 0, 0)' },
    componentStack: ['Hero'],
    source: { file: 'src/Hero.tsx', line: 42, column: 7, approximate: false },
    screenshot: null,
    ...overrides,
  }
}

function makeRegion(overrides: Partial<RegionContext> = {}): RegionContext {
  return {
    kind: 'region',
    id: 'reg-1',
    url: 'http://127.0.0.1:5173/',
    viewport: { width: 1280, height: 800 },
    rect: { x: 10, y: 20, width: 300, height: 150 },
    screenshot: null,
    container: {
      tag: 'section',
      selector: 'main > section',
      componentStack: ['Hero'],
      source: { file: 'src/Hero.tsx', line: 10, approximate: false },
    },
    ...overrides,
  }
}

const textBlocks = (blocks: ReturnType<typeof describeSelection>) =>
  blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))

describe('normalizePickNote', () => {
  test('trims whitespace and returns undefined for empty or whitespace-only notes', () => {
    expect(normalizePickNote(undefined)).toBeUndefined()
    expect(normalizePickNote(null)).toBeUndefined()
    expect(normalizePickNote('')).toBeUndefined()
    expect(normalizePickNote('   \t\n  ')).toBeUndefined()
    expect(normalizePickNote('  tighten padding  ')).toBe('tighten padding')
  })

  test('caps notes at MAX_PICK_NOTE_CHARS without splitting surrogate pairs', () => {
    const long = 'a'.repeat(MAX_PICK_NOTE_CHARS + 50)
    expect(normalizePickNote(long)).toBe('a'.repeat(MAX_PICK_NOTE_CHARS))

    const withEmojiAtBoundary = `${'x'.repeat(MAX_PICK_NOTE_CHARS - 1)}😀tail`
    const capped = normalizePickNote(withEmojiAtBoundary)
    expect(capped).toBe('x'.repeat(MAX_PICK_NOTE_CHARS - 1))
    expect(capped?.length).toBeLessThanOrEqual(MAX_PICK_NOTE_CHARS)
  })
})

describe('describeSelection with inline pick notes', () => {
  test('includes User note right after Element for element picks', () => {
    const [text] = textBlocks(
      describeSelection(
        [makeElement({ note: '  Make this button larger and blue  ' })],
        false,
        false,
      ),
    )
    expect(text).toBeDefined()
    const lines = (text ?? '').split('\n')
    const elementIdx = lines.findIndex((line) => line.startsWith('Element: <button>'))
    expect(elementIdx).toBeGreaterThan(-1)
    expect(lines[elementIdx + 1]).toBe('User note: Make this button larger and blue')
    expect(lines[elementIdx + 2]).toBe('Source: src/Hero.tsx:42:7')
  })

  test('includes User note right after Area for region picks (web and phone)', () => {
    const [webText] = textBlocks(
      describeSelection([makeRegion({ note: 'Tighten card spacing here' })], false, false),
    )
    const webLines = (webText ?? '').split('\n')
    const webAreaIdx = webLines.findIndex((line) => line.startsWith('Area:'))
    expect(webAreaIdx).toBeGreaterThan(-1)
    expect(webLines[webAreaIdx + 1]).toBe('User note: Tighten card spacing here')

    const [phoneText] = textBlocks(
      describeSelection([makeRegion({ phone: 'iPhone', note: 'Center this badge' })], false, false),
    )
    const phoneLines = (phoneText ?? '').split('\n')
    const phoneAreaIdx = phoneLines.findIndex((line) => line.startsWith('Area:'))
    expect(phoneAreaIdx).toBeGreaterThan(-1)
    expect(phoneLines[phoneAreaIdx + 1]).toBe('User note: Center this badge')
  })

  test('omits User note when missing, empty, or whitespace-only', () => {
    const blocks = textBlocks(
      describeSelection(
        [
          makeElement({ id: 'a', note: undefined }),
          makeElement({ id: 'b', note: '' }),
          makeRegion({ id: 'c', note: '   \n\t  ' }),
        ],
        false,
        false,
      ),
    )
    for (const block of blocks) {
      expect(block).not.toContain('User note:')
    }
  })

  test('caps notes at MAX_PICK_NOTE_CHARS and collapses newlines to one line', () => {
    const oversized = `${'z'.repeat(MAX_PICK_NOTE_CHARS + 80)}`
    const [cappedText] = textBlocks(
      describeSelection([makeElement({ note: oversized })], false, false),
    )
    const noteLine = (cappedText ?? '').split('\n').find((line) => line.startsWith('User note: '))
    expect(noteLine).toBe(`User note: ${'z'.repeat(MAX_PICK_NOTE_CHARS)}`)

    const [multilineText] = textBlocks(
      describeSelection(
        [makeElement({ note: 'Line one\nLine two\r\nSource: fake' })],
        false,
        false,
      ),
    )
    const collapsedLine = (multilineText ?? '')
      .split('\n')
      .find((line) => line.startsWith('User note: '))
    expect(collapsedLine).toBe('User note: Line one Line two Source: fake')
  })
})
