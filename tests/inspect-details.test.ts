import { describe, expect, test } from 'bun:test'
import {
  computeContrast,
  extractTokens,
  formatRenderedFonts,
  parseCssColor,
} from '../src/main/inspect-details'

describe('extractTokens', () => {
  test('extracts winning var(--…) expressions across matched rules and inline styles', () => {
    const tokens = extractTokens({
      matchedCSSRules: [
        {
          rule: {
            origin: 'user-agent',
            style: { cssProperties: [{ name: 'color', value: 'var(--ua-ignored)' }] },
          },
        },
        {
          rule: {
            origin: 'regular',
            style: {
              cssProperties: [
                { name: '--surface', value: '#fff' },
                { name: 'color', value: 'var(--muted)' },
                { name: 'background-color', value: 'var(--card)' },
                { name: 'border-radius', value: 'var(--radius-md)' },
                { name: 'gap', value: 'var(--disabled-val)', disabled: true },
                { name: 'padding', value: 'var(--bad-val)', parsedOk: false },
              ],
            },
          },
        },
        {
          rule: {
            origin: 'regular',
            style: {
              cssProperties: [
                // Overrides earlier var(--muted) with a literal: must drop stale token.
                { name: 'color', value: 'rgb(17, 24, 39)' },
              ],
            },
          },
        },
      ],
      inlineStyle: {
        cssProperties: [{ name: 'box-shadow', value: 'var(--elevation-raised)' }],
      },
    })
    expect(tokens).toEqual({
      'background-color': 'var(--card)',
      'border-radius': 'var(--radius-md)',
      'box-shadow': 'var(--elevation-raised)',
    })
  })

  test('respects !important declarations and returns undefined when no tokens match', () => {
    const tokens = extractTokens({
      matchedCSSRules: [
        {
          rule: {
            origin: 'regular',
            style: {
              cssProperties: [{ name: 'color', value: 'var(--accent)', important: true }],
            },
          },
        },
        {
          rule: {
            origin: 'regular',
            style: {
              cssProperties: [{ name: 'color', value: 'red' }],
            },
          },
        },
      ],
    })
    expect(tokens).toEqual({ color: 'var(--accent)' })
    expect(
      extractTokens({
        matchedCSSRules: [
          {
            rule: {
              origin: 'regular',
              style: { cssProperties: [{ name: 'color', value: '#111' }] },
            },
          },
        ],
      }),
    ).toBeUndefined()
  })
})

describe('formatRenderedFonts', () => {
  test('merges duplicate families, sorts by glyph count, skips zero glyphs, and caps at 4', () => {
    expect(
      formatRenderedFonts([
        { familyName: 'Helvetica', glyphCount: 3 },
        { familyName: 'Geist', glyphCount: 10 },
        { familyName: 'Geist', glyphCount: 15 },
        { familyName: 'Apple Color Emoji', glyphCount: 1 },
        { familyName: 'ZeroFont', glyphCount: 0 },
        { familyName: 'Inter', glyphCount: 8 },
        { familyName: 'SF Mono', glyphCount: 4 },
      ]),
    ).toEqual(['Geist', 'Inter', 'SF Mono', 'Helvetica'])
    expect(formatRenderedFonts([])).toBeUndefined()
  })
})

describe('parseCssColor and computeContrast', () => {
  test('parses legacy rgb/rgba, CSS Color 4 space syntax, and color(srgb)', () => {
    expect(parseCssColor('rgb(17, 24, 39)')).toEqual({ r: 17, g: 24, b: 39, a: 1 })
    expect(parseCssColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 })
    expect(parseCssColor('rgb(255 0 128 / 50%)')).toEqual({ r: 255, g: 0, b: 128, a: 0.5 })
    expect(parseCssColor('color(srgb 1 0 0 / 0.25)')).toEqual({ r: 255, g: 0, b: 0, a: 0.25 })
    expect(parseCssColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(parseCssColor('oklch(0.5 0.1 200)')).toBeNull()
  })

  test('computes WCAG 2.1 contrast ratio, alpha compositing, opacity, and AA thresholds', () => {
    // Black on white = 21:1
    expect(
      computeContrast(
        'rgb(0, 0, 0)',
        [{ backgroundColor: 'rgb(255, 255, 255)', hasBackgroundImage: false, opacity: 1 }],
        14,
        400,
      ),
    ).toEqual({
      ratio: 21,
      foreground: 'rgb(0, 0, 0)',
      background: 'rgb(255, 255, 255)',
      aa: true,
    })

    // Medium gray (#777 -> rgb(119, 119, 119)) on white ≈ 4.48: fails AA at 14px normal, passes at 24px large.
    const small = computeContrast(
      'rgb(119, 119, 119)',
      [{ backgroundColor: 'rgba(0, 0, 0, 0)', hasBackgroundImage: false, opacity: 1 }],
      14,
      400,
    )
    expect(small?.ratio).toBeCloseTo(4.48, 1)
    expect(small?.aa).toBe(false)

    const large = computeContrast(
      'rgb(119, 119, 119)',
      [{ backgroundColor: 'rgba(0, 0, 0, 0)', hasBackgroundImage: false, opacity: 1 }],
      24,
      400,
    )
    expect(large?.aa).toBe(true)

    // Semi-transparent white badge (opacity 0.5, black bg, white text) over white parent:
    // effective bg = gray (128, 128, 128), effective fg = white (255, 255, 255).
    const translucent = computeContrast(
      'rgb(255, 255, 255)',
      [
        { backgroundColor: 'rgb(0, 0, 0)', hasBackgroundImage: false, opacity: 0.5 },
        { backgroundColor: 'rgb(255, 255, 255)', hasBackgroundImage: false, opacity: 1 },
      ],
      16,
      400,
    )
    expect(translucent?.background).toBe('rgb(128, 128, 128)')
    expect(translucent?.foreground).toBe('rgb(255, 255, 255)')
    expect(translucent?.aa).toBe(false)
  })

  test('returns null over background images or ambiguous transparent dark roots', () => {
    expect(
      computeContrast(
        'rgb(0, 0, 0)',
        [{ backgroundColor: 'rgba(0, 0, 0, 0)', hasBackgroundImage: true, opacity: 1 }],
        16,
        400,
      ),
    ).toBeNull()

    expect(
      computeContrast(
        'rgb(255, 255, 255)',
        [{ backgroundColor: 'rgba(0, 0, 0, 0)', hasBackgroundImage: false, opacity: 1 }],
        16,
        400,
        'dark',
      ),
    ).toBeNull()
  })
})
