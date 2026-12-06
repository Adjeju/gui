/**
 * Design-focused details extracted for `preview_inspect`: CSS custom-property tokens
 * (`var(--…)`), actual rendered platform fonts, and WCAG 2.1 text contrast against the
 * effective painted background. Pure functions so every edge case is unit-tested cleanly.
 */

export interface CssPropertyEntry {
  name?: string
  value?: string
  important?: boolean
  implicit?: boolean
  disabled?: boolean
  parsedOk?: boolean
}

export interface CssStyleBlock {
  cssProperties?: CssPropertyEntry[]
}

export interface MatchedStylesPayload {
  inlineStyle?: CssStyleBlock
  matchedCSSRules?: {
    rule?: {
      origin?: string
      style?: CssStyleBlock
    }
  }[]
}

export interface PlatformFontUsage {
  familyName: string
  isCustomFont?: boolean
  glyphCount: number
}

export interface BackgroundLayer {
  backgroundColor: string
  hasBackgroundImage: boolean
  opacity: number
}

export interface ContrastInfo {
  ratio: number
  foreground: string
  background: string
  aa: boolean
}

const MAX_TOKENS = 24
const MAX_TOKEN_VALUE = 120
const MAX_FONTS = 4

const TOKEN_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'border',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-width',
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'outline',
  'outline-color',
  'box-shadow',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'gap',
  'row-gap',
  'column-gap',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'opacity',
  'z-index',
  'transition',
  'fill',
  'stroke',
])

/**
 * Extracts winning `var(--…)` declarations from CDP `CSS.getMatchedStylesForNode`.
 * If a later winning rule overrides a property with a literal value, the earlier `var(--…)` is
 * dropped so we never report a stale token.
 */
export function extractTokens(
  matched: MatchedStylesPayload | null | undefined,
): Record<string, string> | undefined {
  if (!matched) return undefined
  const blocks: CssStyleBlock[] = []
  for (const entry of matched.matchedCSSRules ?? []) {
    const rule = entry.rule
    if (!rule?.style || rule.origin === 'user-agent') continue
    blocks.push(rule.style)
  }
  if (matched.inlineStyle) blocks.push(matched.inlineStyle)

  const winners = new Map<string, { value: string; important: boolean }>()
  for (const block of blocks) {
    for (const prop of block.cssProperties ?? []) {
      if (prop.disabled || prop.implicit || prop.parsedOk === false) continue
      const name = prop.name?.trim().toLowerCase()
      const value = prop.value?.trim()
      if (!name || !value || name.startsWith('--') || !TOKEN_PROPS.has(name)) continue
      const important = prop.important === true
      const prev = winners.get(name)
      if (prev?.important && !important) continue
      winners.set(name, { value, important })
    }
  }

  const tokens: Record<string, string> = {}
  let count = 0
  for (const [name, { value }] of winners) {
    if (!value.includes('var(--')) continue
    tokens[name] = value.length > MAX_TOKEN_VALUE ? `${value.slice(0, MAX_TOKEN_VALUE)}…` : value
    if (++count >= MAX_TOKENS) break
  }
  return count > 0 ? tokens : undefined
}

/**
 * Top rendered font family names from CDP `CSS.getPlatformFontsForNode`, ordered by glyph count.
 * Lets an agent spot silent font fallbacks when `font-family` names a webfont that failed to load.
 */
export function formatRenderedFonts(
  fonts: PlatformFontUsage[] | null | undefined,
): string[] | undefined {
  if (!fonts?.length) return undefined
  const totals = new Map<string, number>()
  for (const font of fonts) {
    const family = font.familyName?.trim()
    if (!family || !(font.glyphCount > 0)) continue
    totals.set(family, (totals.get(family) ?? 0) + font.glyphCount)
  }
  if (totals.size === 0) return undefined
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FONTS)
    .map(([family]) => family)
}

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

function parseAlpha(raw: string | undefined): number | null {
  if (raw === undefined) return 1
  const trimmed = raw.trim()
  if (trimmed.endsWith('%')) {
    const n = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(n) ? clamp01(n / 100) : null
  }
  const n = Number.parseFloat(trimmed)
  return Number.isFinite(n) ? clamp01(n) : null
}

function clamp01(n: number) {
  return Math.min(Math.max(n, 0), 1)
}

function clamp255(n: number) {
  return Math.min(Math.max(n, 0), 255)
}

/** Parses `rgb(...)`, `rgba(...)`, or `color(srgb ...)` computed color strings from Chromium. */
export function parseCssColor(raw: string | undefined): Rgba | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s)
  if (rgbMatch) {
    const body = rgbMatch[1].trim()
    const [rgbPart, alphaPart] = body.includes('/') ? body.split('/') : [body, undefined]
    const parts = rgbPart.includes(',')
      ? rgbPart.split(',').map((p) => p.trim())
      : rgbPart.split(/\s+/).filter(Boolean)
    if (parts.length !== 3 && parts.length !== 4) return null
    const channels = parts.slice(0, 3).map((p) => {
      if (p.endsWith('%')) {
        const pct = Number.parseFloat(p.slice(0, -1))
        return Number.isFinite(pct) ? clamp255((pct / 100) * 255) : Number.NaN
      }
      const n = Number.parseFloat(p)
      return Number.isFinite(n) ? clamp255(n) : Number.NaN
    })
    if (channels.some(Number.isNaN)) return null
    const alpha = parseAlpha(alphaPart ?? parts[3])
    if (alpha === null) return null
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha }
  }

  // color(srgb r g b) / color(srgb r g b / a)
  const srgbMatch = /^color\(srgb\s+([^)]+)\)$/.exec(s)
  if (srgbMatch) {
    const body = srgbMatch[1].trim()
    const [rgbPart, alphaPart] = body.includes('/') ? body.split('/') : [body, undefined]
    const parts = rgbPart.trim().split(/\s+/).filter(Boolean)
    if (parts.length !== 3) return null
    const channels = parts.map((p) => {
      const n = Number.parseFloat(p)
      return Number.isFinite(n) ? clamp255(n * 255) : Number.NaN
    })
    if (channels.some(Number.isNaN)) return null
    const alpha = parseAlpha(alphaPart)
    if (alpha === null) return null
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha }
  }

  return null
}

/** Alpha-composites `fg` over opaque `bg`. */
function compositeOverOpaque(fg: Rgba, bg: { r: number; g: number; b: number }) {
  const a = clamp01(fg.a)
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
  }
}

function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }) {
  const linear = (channel: number) => {
    const s = channel / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function formatRgb({ r, g, b }: { r: number; g: number; b: number }) {
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`
}

/**
 * Computes WCAG 2.1 text contrast ratio against the effective painted background.
 * `layers` is ordered from the inspected element up through its ancestors to `documentElement`.
 * Returns `null` when a background image/gradient sits behind the text or when the root canvas
 * color is ambiguous (e.g. transparent root with `color-scheme: dark`).
 */
export function computeContrast(
  fgRaw: string | undefined,
  layers: BackgroundLayer[],
  fontSizePx: number,
  fontWeight: number,
  rootColorScheme = '',
): ContrastInfo | null {
  const fg = parseCssColor(fgRaw)
  if (!fg) return null

  const parsedLayers: { color: Rgba; opacity: number }[] = []
  let opaqueBase: { r: number; g: number; b: number } | null = null

  for (const layer of layers) {
    const layerOpacity = Number.isFinite(layer.opacity) ? clamp01(layer.opacity) : 1
    if (layer.hasBackgroundImage) return null
    const bg = parseCssColor(layer.backgroundColor)
    if (!bg) return null
    if (bg.a >= 0.999 && layerOpacity >= 0.999) {
      opaqueBase = { r: bg.r, g: bg.g, b: bg.b }
      break
    }
    parsedLayers.push({ color: bg, opacity: layerOpacity })
  }

  if (!opaqueBase) {
    if (/\bdark\b/i.test(rootColorScheme)) return null
    opaqueBase = { r: 255, g: 255, b: 255 }
  }

  // Compute the backdrop immediately behind each layer (from outermost to innermost),
  // then paint foreground on layer 0 and propagate group opacity back outward.
  const behind: { r: number; g: number; b: number }[] = new Array(parsedLayers.length)
  let backdrop = opaqueBase
  for (let i = parsedLayers.length - 1; i >= 0; i--) {
    behind[i] = backdrop
    backdrop = compositeOverOpaque(parsedLayers[i].color, backdrop)
  }

  let effectiveBg = backdrop
  let effectiveFg = compositeOverOpaque(fg, effectiveBg)
  for (let i = 0; i < parsedLayers.length; i++) {
    const { opacity } = parsedLayers[i]
    if (opacity < 0.999) {
      effectiveBg = compositeOverOpaque({ ...effectiveBg, a: opacity }, behind[i])
      effectiveFg = compositeOverOpaque({ ...effectiveFg, a: opacity }, behind[i])
    }
  }
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(effectiveBg)
  const ratio = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100
  const large = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700)
  return {
    ratio,
    foreground: formatRgb(effectiveFg),
    background: formatRgb(effectiveBg),
    aa: ratio >= (large ? 3 : 4.5),
  }
}
