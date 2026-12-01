import { parentPort } from 'node:worker_threads'
import { type RawSourceMap, SourceMapConsumer } from 'source-map-js'
import { MAX_EXPO_MAP, MAX_EXPO_MAP_PARTS, MAX_EXPO_SOURCES } from '../shared/bounded'
import { readCapped } from './capped-body'
import type { MetroMapAnswer, MetroMapRequest, Place } from './metro-map-protocol'

/**
 * Keeps the source map of the code an Expo app loaded. It has its own thread: the map is 8 MB
 * and more. It's Metro's, for what the app loads, so it's fetched once the app has loaded it.
 */

const FETCH_MS = 60_000
const MAX_PATH = 1024
const [OPEN_ARRAY, OPEN_OBJECT, QUOTE, BACKSLASH] = [91, 123, 34, 92]

const MapConsumer = SourceMapConsumer as unknown as new (map: unknown) => SourceMapConsumer
let kept: SourceMapConsumer | null = null

/**
 * Whether JSON has no more arrays and objects than a map. Nothing stops its parsing once it has
 * begun, and it takes a minute for tens of millions.
 */
function fewParts(text: string): boolean {
  let parts = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === OPEN_ARRAY || code === OPEN_OBJECT) {
      if (++parts > MAX_EXPO_MAP_PARTS) return false
    } else if (code === QUOTE) {
      for (;;) {
        i = text.indexOf('"', i + 1)
        if (i < 0) return false
        let before = i
        while (text.charCodeAt(before - 1) === BACKSLASH) before--
        if ((i - before) % 2 === 0) break
      }
    }
  }
  return true
}

const isAbsoluteSource = (path: string) => path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)

async function load(url: string): Promise<MetroMapAnswer> {
  kept = null
  const { protocol, hostname } = new URL(url)
  if (protocol !== 'http:' || hostname !== '127.0.0.1') throw new Error('Not a local server')
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS), redirect: 'error' })
  const text = response.ok && response.body ? await readCapped(response.body, MAX_EXPO_MAP) : null
  if (text === null || !fewParts(text)) throw new Error('No source map')
  const raw = JSON.parse(text) as RawSourceMap & { sections?: { map?: RawSourceMap }[] }
  kept = new MapConsumer(raw)
  const maps = Array.isArray(raw.sections) ? raw.sections.map(({ map }) => map) : [raw]
  const sources = new Set<string>()
  for (const source of maps.flatMap((map) => map?.sources ?? [])) {
    if (typeof source !== 'string' || !isAbsoluteSource(source) || source.length > MAX_PATH)
      continue
    // With a query it's code Metro made: Expo Router's list of routes, say.
    if (source.includes('?') || source.split(/[/\\]/).includes('node_modules')) continue
    sources.add(source)
    if (sources.size > MAX_EXPO_SOURCES) return { sources: null }
  }
  return { sources: [...sources] }
}

function find({ line, column }: Place) {
  const at: { source: string | null; line: number | null; column: number | null } | undefined =
    kept?.originalPositionFor({ line, column: column - 1 })
  if (!at?.source || at.line === null || at.column === null) return null
  return { source: at.source, line: at.line, column: at.column + 1 }
}

parentPort?.on('message', async (request: MetroMapRequest) => {
  try {
    const result = 'load' in request ? await load(request.load) : { found: request.find.map(find) }
    parentPort?.postMessage({ result })
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
})
