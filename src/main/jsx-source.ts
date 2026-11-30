/** Reading JSX as text: just enough to check that a tag is where a source map says it is. */

const COMMENT = /\/\*[\s\S]*?\*\/|(?<=^|[\s;{}(),])\/\/.*$/gm
const TAG = /^<([A-Za-z_$][\w$]*(?:\.[\w$]+)*)/
/**
 * React Native's own: one of these never goes by another's name. (SafeAreaView is most often a
 * library's, which has none.)
 */
const CORE = new Set(
  'ActivityIndicator Button FlatList Image ImageBackground KeyboardAvoidingView Modal Pressable RefreshControl ScrollView SectionList StatusBar Switch Text TextInput TouchableHighlight TouchableOpacity TouchableWithoutFeedback View VirtualizedList'.split(
    ' ',
  ),
)

/** The place in `source` of a line and column, both from 1; -1 when there's no such place. */
export function offsetOf(source: string, line: number, column: number): number {
  let start = 0
  for (let n = 1; n < line; n++) {
    start = source.indexOf('\n', start) + 1
    if (!start) return -1
  }
  const at = start + column - 1
  return at < source.length ? at : -1
}

export function placeOf(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, offset).split('\n')
  return { line: before.length, column: (before.at(-1) ?? '').length + 1 }
}

/** The name of the tag that opens at `offset`: "Text", "Animated.View". */
export const tagAt = (source: string, offset: number): string | null =>
  offset < 0 ? null : (TAG.exec(source.slice(offset, offset + 200))?.[1] ?? null)

const last = (name: string) => name.slice(name.lastIndexOf('.') + 1)

/** Whether what `source` writes as `<tag` is the component that calls itself `name`. */
export function sameComponent(tag: string, name: string | null, source: string): boolean {
  if (!name) return false
  const short = last(tag)
  // "Animated(View)" and "withTheme(Card)" are the one inside.
  const inner = last(/\(([\w$.]+)\)+$/.exec(name)?.[1] ?? name)
  if (short === inner || short === last(name)) return true
  const renamed = /^[\w$]+$/.test(inner) && tag === short
  return (
    renamed && new RegExp(`\\b${forPattern(inner)}\\s+as\\s+${forPattern(tag)}\\b`).test(source)
  )
}

/** Whether they can be one component all the same: many libraries' have a name of their own. */
export const mayBeSame = (tag: string, name: string | null) =>
  !CORE.has(last(tag)) && !(name && CORE.has(name))

const forPattern = (name: string) => name.replaceAll('$', '\\$')

/** Past what opens at `at`: a string, a template or a bracketed expression; `at` if nothing does. */
function skipGroup(source: string, at: number): number {
  const open = source[at]
  if (open === '"' || open === "'" || open === '`') {
    for (let i = at + 1; i < source.length; i++) {
      if (source[i] === '\\') i++
      else if (open === '`' && source.startsWith('${', i)) i = skipGroup(source, i + 1) - 1
      else if (source[i] === open) return i + 1
    }
    return source.length
  }
  if (open !== '{') return at
  for (let i = at + 1; i < source.length; ) {
    if (source[i] === '}') return i + 1
    // Text between tags may hold an apostrophe, which opens nothing.
    const apostrophe = source[i] === "'" && /\w/.test(source[i - 1] ?? '')
    i = apostrophe ? i + 1 : Math.max(i + 1, skipGroup(source, i))
  }
  return source.length
}

/** Where the opening tag at `offset` ends, and whether it closes itself. */
function opening(source: string, offset: number): { end: number; closed: boolean } | null {
  for (let i = offset + 1; i < source.length; ) {
    if (source[i] === '>') return { end: i + 1, closed: source[i - 1] === '/' }
    i = Math.max(i + 1, skipGroup(source, i))
  }
  return null
}

/** Whether the element whose tag opens at `offset` holds `inside`. */
function holds(source: string, offset: number, tag: string, inside: number): boolean {
  const first = opening(source, offset)
  if (!first || first.closed || first.end > inside) return false
  const name = forPattern(tag).replaceAll('.', '\\.')
  const tags = new RegExp(`<(/?)${name}(?![\\w$.])`, 'g')
  tags.lastIndex = first.end
  let depth = 1
  for (let found = tags.exec(source); found; found = tags.exec(source)) {
    if (found.index >= inside) return true
    if (found[1]) depth--
    else {
      const { end, closed } = opening(source, found.index) ?? { end: source.length, closed: true }
      if (!closed) depth++
      tags.lastIndex = end
    }
    if (depth === 0) return false
  }
  return false
}

/** Where the innermost tag opens that's `name`'s and holds what's at `inside`; -1 without one. */
export function enclosingTag(text: string, inside: number, name: string | null): number {
  const source = text.replace(COMMENT, (comment) => comment.replace(/[^\n]/g, ' '))
  for (let at = source.lastIndexOf('<', inside - 1); at >= 0; ) {
    const tag = tagAt(source, at)
    if (tag && sameComponent(tag, name, source) && holds(source, at, tag, inside)) return at
    at = at ? source.lastIndexOf('<', at - 1) : -1
  }
  return -1
}
