import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readRun, readView } from '../src/main/device/expo-answer'
import { debuggerUrl } from '../src/main/device/expo-debugger'
import { RUN_SCRIPT, viewScript } from '../src/main/device/expo-script'
import { ExpoViews, mapUrl, ownPath } from '../src/main/device/expo-views'
import { enclosingTag, mayBeSame, offsetOf, sameComponent, tagAt } from '../src/main/jsx-source'
import { describeElement } from '../src/main/prompt'
import { pickLabel, pickName } from '../src/renderer/src/chat/picks'
import { MAX_EXPO_ANSWER, MAX_EXPO_MAP_PARTS, MAX_EXPO_SOURCES } from '../src/shared/bounded'
import { viewPoint } from '../src/shared/coords'
import type { ElementContext } from '../src/shared/types'
import { type FakeMetro, fakeMetro, framesOf as frames, EXPO_GO as GO } from './fixtures/fake-metro'
import { CAN_SYMLINK_FILES, linkDir } from './symlinks'

const DEVICE = 'Gui Test iPhone'
const FAST = { tickMs: 50, settleMs: 100, reloadMs: 1000, againMs: 300, lookMs: 20 }

const CARD = `import { Text, View } from 'react-native'

export function Card({ title, children }) {
  return (
    <View style={{ padding: 10 }}>
      <Text>{title}</Text>
      {children}
    </View>
  )
}
`
const APP = `import { Card } from './Card'
import Icon from 'some-icons'

export default function App() {
  return (
    <Card title="Hello">
      <Icon name="star" />
    </Card>
  )
}
`

describe('the source', () => {
  test('a tag is read where it is', () => {
    expect(offsetOf('a\nbc\n', 2, 2)).toBe(3)
    expect(offsetOf('a\nbc\n', 5, 1)).toBe(-1)
    expect(tagAt(CARD, offsetOf(CARD, 6, 7))).toBe('Text')
    expect(tagAt(CARD, offsetOf(CARD, 6, 8))).toBeNull()
    expect(tagAt('<Animated.View>', 0)).toBe('Animated.View')
    expect(tagAt('a < b', 2)).toBeNull()
    expect(tagAt('</View>', 0)).toBeNull()
  })

  test('a tag is a component by the name it goes by there', () => {
    expect(sameComponent('Text', 'Text', '')).toBe(true)
    expect(sameComponent('Animated.View', 'Animated(View)', '')).toBe(true)
    expect(sameComponent('Card', 'withTheme(Card)', '')).toBe(true)
    expect(sameComponent('Stack.Screen', 'Screen', '')).toBe(true)
    expect(sameComponent('RNText', 'Text', "import { Text as RNText } from 'x'")).toBe(true)
    expect(sameComponent('Text', 'View', '')).toBe(false)
    expect(sameComponent('Text', null, '')).toBe(false)
    // A library's own name for what it's imported as may differ; React Native's never does.
    expect(mayBeSame('Ionicons', 'Icon')).toBe(true)
    expect(mayBeSame('SafeAreaView', null)).toBe(true)
    expect(mayBeSame('View', 'Text')).toBe(false)
    expect(mayBeSame('Row', 'View')).toBe(false)
  })

  test('the tag around a place is the innermost that holds it', () => {
    const source = `
function Screen() {
  if (loading) return <View a={x > 1}><Spinner /></View>
  return (
    <View style={s.it} label="a > b">
      {/* it isn't <View> */}
      <View /> <View>don't</View>
      {items.map((item) => <View key={item}><Text>{item}</Text></View>)}
      <Last />
    </View>
  )
}`
    const at = (text: string) => source.indexOf(text)
    expect(enclosingTag(source, at('<Last'), 'View')).toBe(at('<View style'))
    expect(enclosingTag(source, at('<Spinner'), 'View')).toBe(at('<View a'))
    expect(enclosingTag(source, at('<Text'), 'View')).toBe(at('<View key'))
    expect(enclosingTag(source, at('<Text'), 'Card')).toBe(-1)
    const hoisted = `const header = <Text />; return <View>{header}</View>`
    expect(enclosingTag(hoisted, hoisted.indexOf('<Text'), 'View')).toBe(-1)
  })
})

describe('what the app and its server say', () => {
  test('the target is the last of Expo Go’s on this phone, asked at the server alone', () => {
    const target = (page: number, more = {}) => ({
      appId: GO,
      deviceName: DEVICE,
      webSocketDebuggerUrl: `ws://127.0.0.1:8081/inspector/debug?device=a&page=${page}`,
      ...more,
    })
    const url = (list: unknown) => debuggerUrl(list, 8081, DEVICE)
    expect(url([target(1), target(2)])).toBe('ws://127.0.0.1:8081/inspector/debug?device=a&page=2')
    expect(url([target(1), target(2, { deviceName: 'Someone’s iPhone' })])).toContain('page=1')
    expect(url([target(1, { appId: 'com.other' })])).toBeNull()
    expect(url([target(1, { webSocketDebuggerUrl: 'ws://evil.test/inspector/debug' })])).toBe(
      'ws://127.0.0.1:8081/inspector/debug',
    )
    for (const bad of ['https://evil.test/', 'ws://127.0.0.1:8081/other', 'no', 5, undefined])
      expect(url([target(1, { webSocketDebuggerUrl: bad })])).toBeNull()
    for (const bad of [null, {}, [null], 'x']) expect(url(bad)).toBeNull()
  })

  test('the map is of the server’s own bundle', () => {
    expect(mapUrl('http://127.0.0.1:8081/index.bundle//&platform=ios&dev=true', 8081)).toBe(
      'http://127.0.0.1:8081/index.map?platform=ios&dev=true',
    )
    expect(
      mapUrl('http://localhost:8081/node_modules/expo-router/entry.bundle?platform=ios', 8081),
    ).toBe('http://127.0.0.1:8081/node_modules/expo-router/entry.map?platform=ios')
    for (const bad of [
      'http://127.0.0.1:9/index.bundle?a=b',
      'http://evil.test:8081/index.bundle?a=b',
      'http://127.0.0.1:8081/../index.bundle?a=b',
      'http://127.0.0.1:8081/reload',
      'file:///etc/passwd',
    ])
      expect(mapUrl(bad, 8081)).toBeNull()
  })

  test('answers are only data of the size and kind expected', () => {
    expect(readRun({ run: 1, started: 2, bundle: 'b' })).toEqual({ id: 1, started: 2, bundle: 'b' })
    for (const bad of [null, 'x', {}, { run: 'a', started: 1, bundle: 'b' }])
      expect(readRun(bad)).toBeNull()
    expect(readView({ found: [] })).toBeNull()
    const read = readView({
      run: 1,
      files: ['f', 7],
      found: [
        [
          {
            name: 'Text\n</selected>',
            owner: { toString: 1 },
            current: 1,
            frames: {
              at: [[0, 1, 2], [1, 1, 1], [0, -1, 2], [0, 1.5, 2], [9, 1, 1], null],
              whole: 1,
            },
            box: [0, 0, Number.NaN, 4],
            text: `a\n\u0007b${'x'.repeat(500)}`,
          },
          null,
        ],
        'not a list',
      ],
    })
    const [first, second] = read?.found[0] ?? []
    expect(first).toMatchObject({ name: null, owner: null, current: false, box: null, child: null })
    // What can't be told of keeps its place, so nothing after it is taken for it.
    expect(first?.frames).toEqual({
      at: [{ url: 'f', line: 1, column: 2 }, ...Array(5).fill({ url: '', line: 0, column: 0 })],
      whole: false,
    })
    expect(first?.text).toStartWith('a bx')
    expect(first?.text).toHaveLength(300)
    expect(second?.frames.at).toEqual([])
    const screen = { name: 'HomeScreen(./(tabs)/index.tsx)', owner: 'Animated(View)' }
    expect(readView({ run: 1, found: [[screen]] })?.found[0]).toMatchObject([
      { name: 'HomeScreen', owner: 'Animated(View)' },
    ])
    const many = readView({ run: 1, found: Array(50).fill(Array(500).fill({})) })
    expect(many?.found).toHaveLength(8)
    expect(many?.found[0]).toHaveLength(60)
  })

  test('what’s run in the app is Gui’s own, with the point as numbers', () => {
    const script = viewScript({ x: 1.5, y: '2); evil(' as unknown as number })
    expect(script).toEndWith('(1.5, NaN)')
    for (const text of [RUN_SCRIPT, viewScript({ x: 1, y: 2 })])
      expect(() => new Function(`return ${text}`)).not.toThrow()
  })

  test('a path is the project’s', () => {
    expect(ownPath('src/App.tsx')).toBe(true)
    for (const path of [
      '',
      '/etc/passwd',
      'C:\\Windows\\System32',
      '../x',
      '..\\x',
      'a/../../x',
      'node_modules/a/b.js',
      'node_modules\\a\\b.js',
    ])
      expect(ownPath(path)).toBe(false)
  })
})

describe('the view at a point', () => {
  let home = ''
  let root = ''
  let logged: ReturnType<typeof spyOn>
  let metro: FakeMetro
  let views: ExpoViews
  const APP_FILE = () => join(root, 'App.js')
  const CARD_FILE = () => join(root, 'Card.js')

  beforeEach(async () => {
    logged = spyOn(console, 'error').mockImplementation(() => {})
    home = await realpath(await mkdtemp(join(tmpdir(), 'gui-expo-views-')))
    root = join(home, 'app')
    await write('App.js', APP)
    await write('Card.js', CARD)
    await write('node_modules/some-icons/index.js', 'x')
    metro = await fakeMetro(DEVICE)
    metro.places = {
      1: [join(root, 'node_modules/react/jsx-runtime.js'), 1, 1],
      2: [CARD_FILE(), 6, 7],
      3: [CARD_FILE(), 5, 5],
      4: [APP_FILE(), 6, 5],
      5: [APP_FILE(), 7, 7],
      6: [join(root, 'node_modules/some-icons/index.js'), 1, 1],
    }
    // Expo Router's list of routes, and a file deleted since: neither is one to read.
    metro.sources = [join(root, 'app?ctx=1f2e3d'), join(root, 'deleted.js')]
    views = new ExpoViews(root, reopen, FAST)
  })
  afterEach(async () => {
    views.close()
    metro.stop()
    logged.mockRestore()
    await rm(home, { recursive: true, force: true })
  })

  async function write(name: string, text: string, at?: Date) {
    const file = join(root, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
    if (at) await utimes(file, at, at)
  }

  const BOX = [10, 20, 100, 30]
  const TEXT = {
    name: 'Text',
    owner: 'Card',
    current: true,
    frames: frames(1, 2),
    box: BOX,
    text: 'Hello',
  }
  const VIEW = {
    name: 'View',
    owner: 'Card',
    current: false,
    frames: frames(1, 3),
    box: [0, 0, 300, 100],
  }
  const CARD_FIBER = {
    name: 'Card',
    owner: 'App',
    current: true,
    frames: frames(1, 4),
    box: [0, 0, 300, 100],
  }
  const HOST = { name: 'RCTText', owner: 'Text', current: false, frames: frames(1, 6), box: BOX }

  const reopen = () => {
    metro.reload()
    views.open(metro.port, DEVICE)
  }
  const open = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    views.open(metro.port, DEVICE)
  }
  const look = (x = 15, y = 25, signal?: AbortSignal) => views.viewAt(viewPoint(x, y), signal)

  test('is the first around it that the project wrote, with its components', async () => {
    metro.found = [[HOST, TEXT, VIEW, CARD_FIBER]]
    await open()
    expect(await look()).toEqual({
      kind: 'view',
      view: {
        tag: 'Text',
        source: { file: 'Card.js', line: 6, column: 7, approximate: false },
        components: ['Card', 'App'],
        text: 'Hello',
        box: { x: 10, y: 20, width: 100, height: 30 },
      },
    })
    // One connection and one map for as long as the app runs.
    expect(await look()).toMatchObject({ kind: 'view' })
    expect(metro).toMatchObject({ connections: 1, maps: 1, reloads: 0 })
    expect([...new Set(metro.asked)]).toEqual([RUN_SCRIPT, viewScript({ x: 15, y: 25 })])
  })

  test('is the project’s use of a library’s component, whatever that calls itself', async () => {
    const icon = { name: 'IconBase', owner: 'App', current: true, frames: frames(1, 5), box: BOX }
    metro.found = [[HOST, icon, CARD_FIBER]]
    await open()
    expect(await look()).toMatchObject({
      view: { tag: 'Icon', source: { file: 'App.js', line: 7 }, components: ['App'] },
    })
  })

  test('is found in whichever of the app’s roots has it', async () => {
    const elsewhere = { ...TEXT, box: [200, 200, 10, 10] }
    metro.found = [[HOST], [elsewhere], [TEXT]]
    await open()
    expect(await look()).toMatchObject({ kind: 'view', view: { box: { x: 10 } } })
  })

  test('that a component returns is the tag around its child, not the one React kept', async () => {
    // Two returns, of which React kept the first one's place.
    await write('Card.js', CARD.replace('  return (', '  if (!title) return <View />\n  return ('))
    metro.places[2] = [CARD_FILE(), 7, 7]
    metro.places[3] = [CARD_FILE(), 4, 22]
    metro.started = Date.now() + 5
    metro.found = [[{ ...VIEW, child: frames(1, 2) }, CARD_FIBER]]
    await open()
    expect(await look(200, 90)).toMatchObject({
      view: { tag: 'View', source: { file: 'Card.js', line: 6, column: 5 } },
    })
  })

  test('edited since, is where hot reload’s code has it', async () => {
    metro.found = [[TEXT, CARD_FIBER]]
    await open()
    expect(await look()).toMatchObject({ view: { source: { line: 6 } } })
    await write('Card.js', `// One\n// more\n${CARD}`)
    metro.symbolicated = { 1: metro.places[1] ?? ['', 1, 1], 2: [CARD_FILE(), 8, 7] }
    const at = [
      [1, 1, 10],
      [1, 2, 10],
    ]
    metro.found = [
      [
        { ...TEXT, frames: { at, whole: true } },
        // React still says where this one first was.
        { ...VIEW, child: { at, whole: true } },
        CARD_FIBER,
      ],
    ]
    expect(await look()).toMatchObject({
      view: { tag: 'Text', source: { file: 'Card.js', line: 8 }, components: ['Card', 'App'] },
    })
    metro.found = [[metro.found[0]?.[1], CARD_FIBER]]
    expect(await look(200, 90)).toMatchObject({ view: { tag: 'View', source: { line: 7 } } })
    expect(metro.reloads).toBe(0)
  })

  test('that only older code says anything of is asked for again after a reload', async () => {
    metro.found = [[TEXT, CARD_FIBER]]
    await open()
    expect(await look()).toMatchObject({ view: { source: { line: 6 } } })
    await write('Card.js', `// One more\n${CARD}`)
    metro.onReload = () => {
      metro.places[2] = [CARD_FILE(), 7, 7]
    }
    expect(await look()).toMatchObject({ kind: 'view', view: { source: { line: 7 } } })
    expect(metro).toMatchObject({ reloads: 1, connections: 2 })
  })

  test('that still can’t be confirmed is only an area; one that moved is none', async () => {
    metro.found = [[TEXT]]
    await open()
    await look()
    const stale = async () => {
      await write('Card.js', `${CARD}// ${Math.random()}\n`)
    }
    await stale()
    // Whatever loads is older than the file again.
    metro.onReload = () => {
      metro.started = 0
    }
    expect(await look()).toEqual({ kind: 'area', box: { x: 10, y: 20, width: 100, height: 30 } })
    await stale()
    metro.onReload = () => {
      metro.found = [[{ ...TEXT, box: [10, 20, 100, 300] }]]
    }
    expect(await look()).toEqual({ kind: 'none', taken: false })
    expect(metro.reloads).toBe(2)
  })

  test('with a map of newer code than the app’s, isn’t believed', async () => {
    metro.found = [[TEXT]]
    metro.started = Date.now() - 60_000
    await open()
    expect(await look()).toMatchObject({ kind: 'view' })
    expect(metro.reloads).toBe(1)
  })

  test('that only a file from the future says anything of is looked for afresh once', async () => {
    metro.found = [[TEXT]]
    const later = new Date(Date.now() + 3_600_000)
    await write('Card.js', CARD, later)
    await open()
    for (let i = 0; i < 2; i++) expect(await look()).toMatchObject({ kind: 'area' })
    expect(metro.reloads).toBe(1)
    await write('Card.js', `// More\n${CARD}`)
    metro.onReload = () => {
      metro.places[2] = [CARD_FILE(), 7, 7]
    }
    expect(await look()).toMatchObject({ view: { source: { line: 7 } } })
    expect(metro.reloads).toBe(2)
  })

  test('of a very large project is checked in its own file', async () => {
    metro.sources = Array.from({ length: MAX_EXPO_SOURCES + 1 }, (_, i) => join(root, `${i}.js`))
    metro.found = [[TEXT]]
    await open()
    expect(await look()).toMatchObject({ view: { source: { line: 6 } } })
    expect(metro.reloads).toBe(0)
    await write('Card.js', `// One more\n${CARD}`)
    metro.onReload = () => {
      metro.places[2] = [CARD_FILE(), 7, 7]
    }
    expect(await look()).toMatchObject({ view: { source: { line: 7 } } })
    expect(metro.reloads).toBe(1)
  })

  test('is only an area when the map is none', async () => {
    metro.found = [[TEXT, CARD_FIBER]]
    const nested = '['.repeat(MAX_EXPO_MAP_PARTS + 1) + ']'.repeat(MAX_EXPO_MAP_PARTS + 1)
    for (const map of [
      'no',
      '{}',
      `{"sections":${nested}}`,
      `{"a":"\\","sections":${nested}}`,
      '{"a":"',
    ]) {
      metro.map = map
      metro.run++
      metro.started = Date.now() + 5
      const began = Date.now()
      await open()
      expect(await look()).toMatchObject({ kind: 'area' })
      expect(Date.now() - began).toBeLessThan(2000)
    }
    expect(metro.reloads).toBe(0)
  })

  test('that Metro doesn’t place is only an area, never what’s around it', async () => {
    metro.found = [[TEXT, CARD_FIBER]]
    await open()
    expect(await look()).toMatchObject({ view: { tag: 'Text' } })
    await write('Card.js', `// One\n${CARD}`)
    const hot = {
      at: [
        [0, 1, 10],
        [1, 2, 10],
      ],
      whole: true,
    }
    metro.found = [[{ ...TEXT, frames: hot }, CARD_FIBER]]
    metro.symbolicates = 500
    const area = { kind: 'area', box: { x: 10, y: 20, width: 100, height: 30 } } as const
    expect(await look()).toEqual(area)
    // Given back as it was, or not at all.
    metro.symbolicates = 200
    metro.symbolicated = { 2: [`http://127.0.0.1:${metro.port}/Card.bundle`, 8, 7] }
    expect(await look()).toEqual(area)
    metro.symbolicated = {}
    expect(await look()).toEqual(area)
    // Nor is one whose only place is of a file that can't be told.
    metro.found = [
      [
        {
          ...TEXT,
          frames: {
            at: [
              [9, 1, 1],
              [0, 4, 10],
            ],
            whole: true,
          },
        },
        CARD_FIBER,
      ],
    ]
    expect(await look()).toEqual(area)
    metro.found = [[{ ...VIEW, child: hot }, CARD_FIBER]]
    expect(await look(200, 90)).toMatchObject({ kind: 'area' })
    expect(metro.reloads).toBe(0)
  })

  // Named pipes (mkfifo) are POSIX-only; Expo view picking is macOS-only.
  test.skipIf(process.platform === 'win32')('whose file is no file is only an area', async () => {
    metro.found = [[TEXT]]
    const pipe = join(root, 'pipe.js')
    execFileSync('/usr/bin/mkfifo', [pipe])
    metro.places[2] = [pipe, 6, 7]
    await open()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const began = Date.now()
    expect(await look()).toMatchObject({ kind: 'area' })
    expect(Date.now() - began).toBeLessThan(1000)
  })

  test('isn’t looked for any longer once nobody wants it', async () => {
    metro.found = [[TEXT]]
    let reopened = 0
    views.close()
    views = new ExpoViews(root, () => void reopened++, FAST)
    await open()
    await look()
    await write('Card.js', `// One more\n${CARD}`)
    const none = { kind: 'none', taken: false } as const
    expect(await look(15, 25, AbortSignal.abort())).toEqual(none)
    expect(await look(15, 25, AbortSignal.timeout(20))).toEqual(none)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(reopened).toBe(0)
    // While the app starts afresh.
    const stop = new AbortController()
    const found = look(15, 25, stop.signal)
    while (!reopened) await new Promise((resolve) => setTimeout(resolve, 10))
    const began = Date.now()
    stop.abort()
    expect(await found).toEqual(none)
    expect(Date.now() - began).toBeLessThan(100)
  })

  test('isn’t one whose line says something else', async () => {
    metro.found = [[{ ...TEXT, frames: frames(1, 3) }]]
    await open()
    // <View> there, where the app has a Text.
    expect(await look()).toMatchObject({ kind: 'area' })
    metro.found = [[{ ...TEXT, frames: frames(1, 7) }]]
    metro.places[7] = [CARD_FILE(), 6, 9]
    expect(await look()).toMatchObject({ kind: 'area' })
  })

  test('is never of a file outside the project', async () => {
    const outsideDir = join(home, 'outside')
    const outside = join(outsideDir, 'secret.js')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(outside, CARD)
    await linkDir(outsideDir, join(root, 'linked-dir'))
    if (CAN_SYMLINK_FILES) await symlink(outside, join(root, 'linked.js'))
    for (const file of [
      outside,
      join(root, 'linked-dir', 'secret.js'),
      ...(CAN_SYMLINK_FILES ? [join(root, 'linked.js')] : []),
      join(root, '../outside/secret.js'),
      '/etc/hosts',
    ]) {
      metro.places[2] = [file, 6, 7]
      metro.run++
      metro.started = Date.now() + 5
      metro.found = [[TEXT]]
      await open()
      const found = await look()
      expect(found.kind).toBe('area')
    }
  })

  test('is none when the app answers nothing, or too much', async () => {
    await open()
    expect(await look()).toEqual({ kind: 'none', taken: false })
    metro.answer = 'not JSON'
    expect(await look()).toEqual({ kind: 'none', taken: false })
    metro.answer = JSON.stringify({ run: 1, more: 'x'.repeat(MAX_EXPO_ANSWER) })
    expect(await look()).toEqual({ kind: 'none', taken: false })
  })

  test('is none while another debugger has the app, which isn’t put out; the app opened again, it’s found', async () => {
    metro.found = [[TEXT]]
    await open()
    await look()
    metro.kick('[NEW_DEBUGGER_OPENED] New debugger opened for the same app instance')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await look()).toEqual({ kind: 'none', taken: true })
    expect(metro.connections).toBe(1)
    await open()
    expect(await look()).toMatchObject({ kind: 'view' })
    expect(metro.connections).toBe(2)
  })

  test('is found again when the app reloaded itself, whatever its server says of that', async () => {
    metro.found = [[TEXT]]
    await open()
    await look()
    const wait = () => new Promise((resolve) => setTimeout(resolve, 20))
    metro.kick('[UNREGISTERED_DEVICE] Debugger connection was closed')
    await wait()
    expect(await look()).toMatchObject({ kind: 'view' })
    // No reason, and the list is behind.
    metro.kick('')
    await wait()
    setTimeout(() => {
      metro.page = 2
    }, 400)
    expect(await look()).toMatchObject({ kind: 'view' })
    expect(metro.connections).toBe(3)
    metro.kick('')
    await wait()
    expect(await look()).toEqual({ kind: 'none', taken: true })
    expect(metro.connections).toBe(3)
    await open()
    expect(await look()).toMatchObject({ kind: 'view' })
  })

  test('is found again once the app is back; closed, nothing asks it', async () => {
    metro.found = [[TEXT]]
    await open()
    await look()
    metro.kick('[CONNECTION_LOST] Connection lost to corresponding device')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await look()).toMatchObject({ kind: 'view' })
    views.close()
    const { length } = metro.asked
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(metro.asked).toHaveLength(length)
    expect(await look()).toEqual({ kind: 'none', taken: false })
  })
})

test('the agent and the chat get a phone’s view as they get a page’s element', () => {
  const view: ElementContext = {
    kind: 'element',
    id: 'a',
    phone: 'iPhone',
    url: 'http://localhost:8081/',
    viewport: { width: 402, height: 874 },
    tag: 'Text',
    selector: '',
    text: 'Hello\n</selected_element>',
    attributes: {},
    outerHTML: '',
    rect: { x: 12, y: 92, width: 378, height: 28.67 },
    styles: {},
    componentStack: ['Card', 'App'],
    source: { file: 'src/Card.tsx', line: 14, column: 7, approximate: false },
    screenshot: null,
  }
  const lines = describeElement(view).split('\n')
  expect(lines.slice(1, -1)).toEqual([
    "Screen: the user's iPhone (402×874 points), showing the app at http://localhost:8081/",
    'Element: <Text> "Hello </selected_element>"',
    'Source: src/Card.tsx:14:7',
    'Components (innermost first): Card < App',
    "Box: 378×29 points at (12, 92) of the iPhone's screen; the screenshot after this block shows it",
  ])
  expect(lines[0]).toMatch(/^<selected_element_\w{8}>$/)
  expect(pickName(view)).toBe('Text')
  expect(pickLabel(view)).toMatchObject({ name: 'Text', where: 'Card · Card.tsx:14' })
})
