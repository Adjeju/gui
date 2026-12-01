import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { TestInfo } from '@playwright/test'
import { emptyProject } from './helpers/expo'
import type { GuiSession, LaunchOptions } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// A real Expo project on a real simulator, in an Expo Go really downloaded from Expo: only on
// request. GUI_E2E_EXPO is a folder with a blank project, its dependencies installed
// (create-expo-app -t expo-template-blank), GUI_E2E_EXPO_ROUTER one of Expo's default
// (create-expo-app); the tests work on copies. The starter's test makes its own project, and
// installs it from npm. Nothing shows.
const PROJECT = process.env.GUI_E2E_EXPO ?? ''
const ROUTER = process.env.GUI_E2E_EXPO_ROUTER ?? ''
test.skip(process.env.GUI_E2E_REAL_IPHONE !== '1', 'GUI_E2E_REAL_IPHONE=1 boots a simulator')
test.setTimeout(10 * 60_000)

const SLOW = { timeout: 4 * 60_000 }

interface Heard {
  kind: 'count' | 'typed'
  /** This run of the app's code: hot reload keeps it, a reload doesn't */
  run: number
  word: string
  count: number
  text: string
  url: string | null
  at: number
}

let server: Server
let heard: Heard[] = []
test.beforeEach(async () => {
  heard = []
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (data) => {
      body += data
    })
    request.on('end', () => {
      if (body) heard.push({ ...(JSON.parse(body) as Heard), at: Date.now() })
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})
test.afterEach(() => {
  server.closeAllConnections()
  server.close()
})

/** An app that says how often it was tapped, what was typed and how it was opened. */
const appSource = (word: string) => `
import { useEffect, useState } from 'react'
import { Linking, Pressable, Text, TextInput, View } from 'react-native'
globalThis.run ??= Math.random()
export default function App() {
  const [count, setCount] = useState(0)
  const [text, setText] = useState('')
  const [url, setUrl] = useState(null)
  useEffect(() => void Linking.getInitialURL().then(setUrl), [])
  useEffect(() => {
    fetch('http://127.0.0.1:${(server.address() as AddressInfo).port}/', {
      method: 'POST',
      body: JSON.stringify({ run: globalThis.run, word: '${word}', count, text, url }),
    }).catch(() => {})
  })
  return (
    <View style={{ flex: 1 }}>
      <Pressable
        style={{ height: '45%', backgroundColor: '#cde', justifyContent: 'flex-end' }}
        onPress={() => setCount((now) => now + 1)}>
        <Text style={{ fontSize: 40 }}>${word} {count}</Text>
      </Pressable>
      <TextInput
        style={{ height: '15%', fontSize: 30, backgroundColor: '#eee' }}
        autoCapitalize="none" autoCorrect={false} value={text} onChangeText={setText} />
    </View>
  )
}
`

const PREFIX = process.env.GUI_E2E_IPHONES ?? 'Gui Dev iPhone'
const booted = () =>
  execFileSync('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'booted'], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(PREFIX))

const device = async (session: GuiSession) => (await session.state()).preview.device

/** The phone shows; every line of its card on the way, with how long after `began` each came. */
async function onPhone(session: GuiSession, began: number) {
  const lines: string[] = []
  await expect
    .poll(
      async () => {
        const state = await device(session)
        if ('message' in state) throw new Error(state.message)
        const line =
          'doing' in state ? state.doing?.replace(/ \d+%/, '') : 'name' in state ? state.name : ''
        const said = `${state.status} ${line ?? ''}`.trim()
        if (!lines.some((each) => each.endsWith(said)))
          lines.push(`${Date.now() - began} ms: ${said}`)
        return state.status
      },
      { ...SLOW, intervals: [100] },
    )
    .toBe('running')
  console.log(`[e2e] ${lines.join('; ')}`)
}

/** A copy of the project, with `text` for its app if it's one to change, not opened yet. */
async function withProject(
  launch: (options: LaunchOptions) => Promise<GuiSession>,
  testInfo: TestInfo,
  text: string | null,
  project = PROJECT,
) {
  const scratch = testInfo.outputPath('scratch')
  const opens = join(scratch, 'opened.log')
  mkdirSync(scratch, { recursive: true })
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    // What Expo keeps of its own stays out of the user's folders.
    env: { __UNSAFE_EXPO_HOME_DIRECTORY: join(scratch, 'expo'), DOTSLASH_CACHE: scratch },
  })
  const { fixture } = session
  emptyProject(fixture)
  execFileSync('cp', ['-cR', `${project}/.`, fixture.root])
  const source = join(fixture.root, 'App.js')
  if (text !== null) writeFileSync(source, text)
  // First on the server's PATH: anything it opens is written down instead.
  for (const name of ['open', 'osascript']) {
    const file = join(fixture.root, 'node_modules', '.bin', name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $@" >> '${opens}'\n`)
    chmodSync(file, 0o755)
  }
  return { session, source, opens }
}

test('an Expo project runs on the iPhone, hot reloads and is reloaded', async ({
  launch,
}, testInfo) => {
  test.skip(!PROJECT, 'GUI_E2E_EXPO is an Expo project to show on the iPhone')
  const { version } = JSON.parse(
    readFileSync(join(PROJECT, 'node_modules', 'expo', 'package.json'), 'utf8'),
  ) as { version: string }
  const { session, source, opens } = await withProject(launch, testInfo, appSource('First'))
  const { chrome, fixture } = session
  const write = (text: string) => writeFileSync(source, text)
  expect(booted()).toEqual([])

  let began = Date.now()
  const since = () => `${Date.now() - began} ms`
  await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
  await onPhone(session, began)
  const last = () => heard.at(-1)
  await expect.poll(() => last()?.word, SLOW).toBe('First')
  console.log(`[e2e] SDK ${version}: the app’s first screen after ${since()}`)
  const { port } = new URL((await session.state()).devServer.url ?? '')
  await expect.poll(() => last()?.url, SLOW).toBe(`exp://127.0.0.1:${port}`)
  expect((await session.state()).preview.url).toBeNull()
  const copies = join(fixture.userData, 'expo-go')
  console.log(`[e2e] kept ${readdirSync(copies).join(' ')}`)

  const screen = chrome.locator('[data-device-screen]')
  const box = await screen.boundingBox()
  if (!box) throw new Error('No phone on screen')
  const click = (y: number) =>
    chrome.mouse.click(box.x + box.width * 0.5, box.y + box.height * y, { delay: 60 })
  await expect
    .poll(
      async () => {
        await click(0.25)
        return last()?.count ?? 0
      },
      { ...SLOW, intervals: [1500] },
    )
    .toBeGreaterThan(0)
  // Every tap so far is in before they're timed and counted.
  let settled = -1
  await expect
    .poll(
      () => {
        const same = settled === last()?.count
        settled = last()?.count ?? 0
        return same
      },
      { intervals: [2000] },
    )
    .toBe(true)
  const late: number[] = []
  for (let i = 0; i < 20; i++) {
    const { count } = last() as Heard
    // As far apart as a person's: some less than 30 ms apart don't arrive (measured; not why).
    await new Promise((resolve) => setTimeout(resolve, 150))
    const pressed = Date.now()
    await click(0.25)
    await expect.poll(() => last()?.count, { intervals: [10] }).toBe(count + 1)
    late.push((last()?.at ?? 0) - pressed - 60)
  }
  console.log(`[e2e] taps, from letting go to the app: ${late.join(' ')} ms`)
  await click(0.52)
  await expect
    .poll(
      async () => {
        await chrome.keyboard.type('a')
        return last()?.text
      },
      { ...SLOW, intervals: [1500] },
    )
    .toMatch(/^a+$/)
  const { run, count } = last() as Heard

  for (let i = 0; i < 3; i++) {
    began = Date.now()
    write(appSource(`Hot${i}`))
    await expect.poll(() => last()?.word, { ...SLOW, intervals: [20] }).toBe(`Hot${i}`)
    console.log(`[e2e] an edit on the phone after ${(last()?.at ?? 0) - began} ms`)
  }
  expect(last()).toMatchObject({ run, count })

  const reload = chrome.getByRole('button', { name: 'Reload preview' })
  let before = run
  for (let i = 0; i < 3; i++) {
    began = Date.now()
    await reload.click()
    await expect
      .poll(() => last()?.run !== before && last()?.word === 'Hot2', { ...SLOW, intervals: [20] })
      .toBe(true)
    console.log(`[e2e] Reload after ${(last()?.at ?? 0) - began} ms`)
    expect(last()?.count).toBe(0)
    expect((await device(session)).status).toBe('running')
    before = last()?.run ?? 0
  }

  // Started with an error, the app isn't mended by the edit; Reload does it.
  write('export default function App() { return <View }')
  await reload.click()
  await new Promise((resolve) => setTimeout(resolve, 8000))
  write(appSource('Mended'))
  await reload.click()
  await expect.poll(() => last()?.word, SLOW).toBe('Mended')

  // The agent's tools are the web page's on a phone.
  await installToolAgent(session)
  const shot = testInfo.outputPath('expo.png')
  before = last()?.run ?? 0
  const results = await ask(session, [
    { name: 'preview_screenshot', save: shot },
    { name: 'preview_click', args: { x: 300, y: 500 } },
    { name: 'preview_wait', args: { ms: 1500 } },
    { name: 'preview_navigate', args: { path: '/explore?a=1' } },
    { name: 'preview_navigate', args: { path: 'https://example.com/' } },
  ])
  console.log(`[e2e] the phone’s screen: ${shot} (${statSync(shot).size} bytes)`)
  expect(results.map(({ isError }) => isError ?? false)).toEqual([false, false, false, false, true])
  expect(heard.some((each) => each.run === before && each.count === 1)).toBe(true)
  await expect.poll(() => last()?.url, SLOW).toBe(`exp://127.0.0.1:${port}/--/explore?a=1`)

  // Stopped and started again, it's on the phone again.
  before = last()?.run ?? 0
  began = Date.now()
  await chrome.evaluate(() => window.gui.restartDevServer())
  await expect.poll(() => last()?.run !== before, SLOW).toBe(true)
  console.log(`[e2e] the server restarted, the app back after ${since()}`)

  // Closed, nothing of it is left running; and opened again, nothing is downloaded.
  const { activeTab } = await session.state()
  await chrome.evaluate(() => window.gui.newTab())
  await chrome.evaluate((tab) => window.gui.closeTab(tab), activeTab)
  await expect.poll(booted, { timeout: 90_000 }).toEqual([])
  const [copy = ''] = readdirSync(copies)
  const made = statSync(join(copies, copy)).birthtimeMs
  heard = []
  began = Date.now()
  await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
  await onPhone(session, began)
  await expect.poll(() => last()?.word, SLOW).toBe('Mended')
  console.log(`[e2e] opened again, its first screen after ${since()}`)
  expect(statSync(join(copies, copy)).birthtimeMs).toBe(made)

  // The web page is the user's to choose: without web support, whatever the server answers.
  await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
  await expect
    .poll(async () => {
      const { url, visible, error } = (await session.state()).preview
      return url !== null && (visible || error !== null)
    }, SLOW)
    .toBe(true)
  const web = (await session.state()).preview
  console.log(`[e2e] on the web: ${JSON.stringify({ visible: web.visible, error: web.error })}`)
  await session.shot('expo-web')
  const log = existsSync(opens) ? readFileSync(opens, 'utf8') : ''
  console.log(`[e2e] opened: ${JSON.stringify(log.split('\n').filter(Boolean))}`)
  expect(log).not.toMatch(/^open /m)
  expect(log).not.toMatch(/activate|launch/)
})

test('a new Mobile app project runs on the iPhone, in light and dark', async ({
  launch,
}, testInfo) => {
  const scratch = testInfo.outputPath('scratch')
  mkdirSync(scratch, { recursive: true })
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    env: { __UNSAFE_EXPO_HOME_DIRECTORY: join(scratch, 'expo'), DOTSLASH_CACHE: scratch },
  })
  const { app, chrome, fixture } = session
  await app.evaluate(({ dialog }, parent) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [parent] })
  }, fixture.base)
  await chrome.getByRole('button', { name: 'New project…' }).click()
  await chrome.getByText('Mobile app', { exact: true }).click()
  await chrome.getByLabel('Project name').fill('Pocket Notes')
  await session.shot('new-mobile-app')
  const began = Date.now()
  await chrome.getByRole('button', { name: 'Create…' }).click()
  await onPhone(session, began)
  const root = join(fixture.base, 'Pocket Notes')
  expect(readdirSync(root)).toContain('node_modules')

  await installToolAgent(session)
  const picture = async (name: string) => {
    const save = testInfo.outputPath(name)
    const [result] = await ask(session, [{ name: 'preview_screenshot', save }])
    expect(result?.isError ?? false).toBe(false)
    console.log(`[e2e] ${save}`)
    return readFileSync(save)
  }
  // The one thing that changes: the button's count, under a finger two thirds down.
  const screen = chrome.locator('[data-device-screen]')
  const box = await screen.boundingBox()
  if (!box) throw new Error('No phone on screen')
  await new Promise((resolve) => setTimeout(resolve, 30_000))
  const light = await picture('light.png')
  await chrome.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.69, { delay: 60 })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  expect((await picture('tapped.png')).equals(light)).toBe(false)

  const udid = /\(([0-9A-F-]{36})\)/.exec(booted()[0] ?? '')?.[1] ?? ''
  const appearance = (value: string) =>
    execFileSync('/usr/bin/xcrun', ['simctl', 'ui', udid, 'appearance', value])
  appearance('dark')
  await new Promise((resolve) => setTimeout(resolve, 3000))
  await picture('dark.png')
  appearance('light')
})

const CARD = `import { Text, View } from 'react-native'

export function Label({ text }) {
  return <Text style={{ height: 40, fontSize: 20 }}>{text}</Text>
}

export function Card({ title, big }) {
  if (big) return <View style={{ height: 200 }} />
  return (
    <View style={{ height: 100, padding: 10, backgroundColor: '#cde' }}>
      <Text style={{ height: 40, fontSize: 20 }}>{title}</Text>
    </View>
  )
}
`
/** It starts with the card it never shows again, as an app that's loading does. */
const listSource = (port: number) => `
import { useEffect, useState } from 'react'
import { Button, FlatList, Pressable, ScrollView, Text, View } from 'react-native'
import { Card, Label } from './Card'
globalThis.run ??= Math.random()
const items = Array.from({ length: 100 }, (_, i) => ({ id: String(i), name: 'Item ' + i }))
function Row({ item }) {
  return (
    <View style={{ height: 50 }}>
      <Text style={{ height: 30, fontSize: 20 }}>{item.name}</Text>
    </View>
  )
}
export default function App() {
  const [count, setCount] = useState(0)
  const [big, setBig] = useState(true)
  useEffect(() => void setTimeout(() => setBig(false), 100), [])
  useEffect(() => {
    fetch('http://127.0.0.1:${port}/', {
      method: 'POST',
      body: JSON.stringify({ run: globalThis.run, word: big ? 'big' : 'ready', count }),
    }).catch(() => {})
  })
  return (
    <View style={{ flex: 1, paddingTop: 100, backgroundColor: '#fff' }}>
      <Card title="A card" big={big} />
      <Label text="A label" />
      <ScrollView horizontal style={{ height: 80, flexGrow: 0, flexShrink: 0, backgroundColor: '#eee' }}>
        <Pressable style={{ width: 200, height: 80 }} onPress={() => setCount((now) => now + 1)}>
          <View style={{ height: 40 }} />
        </Pressable>
      </ScrollView>
      <Button title="A button" onPress={() => setCount((now) => now + 1)} />
      <FlatList data={items} renderItem={({ item }) => <Row item={item} />} />
    </View>
  )
}
`

test('a click in design mode picks the view there, where it’s written', async ({
  launch,
}, testInfo) => {
  test.skip(!PROJECT, 'GUI_E2E_EXPO is an Expo project to show on the iPhone')
  const reports = (server.address() as AddressInfo).port
  const app = listSource(reports)
  const { session, opens } = await withProject(launch, testInfo, app)
  const { chrome, fixture } = session
  const card = join(fixture.root, 'Card.js')
  writeFileSync(card, CARD)
  const { version } = JSON.parse(
    readFileSync(join(PROJECT, 'node_modules', 'expo', 'package.json'), 'utf8'),
  ) as { version: string }
  await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
  await onPhone(session, Date.now())
  const last = () => heard.at(-1)
  await expect.poll(() => last()?.word, SLOW).toBe('ready')
  // The map of what it loaded, fetched as it has.
  await new Promise((resolve) => setTimeout(resolve, 5000))
  const state = await device(session)
  if (state.status !== 'running') throw new Error('No phone')
  const { screen, scale } = state
  const box = await chrome.locator('[data-device-screen]').boundingBox()
  if (!box) throw new Error('No phone on screen')
  const perPoint = (box.width * scale) / screen.width
  const at = (x: number, y: number) => ({ x: box.x + x * perPoint, y: box.y + y * perPoint })
  const selection = async () => (await session.chatSnapshot()).meta.selection
  const times: string[] = []
  /** Picks at that point, in points; the pick is let go of after. */
  const pick = async (what: string, x: number, y: number) => {
    const before = last()?.run
    const began = Date.now()
    const point = at(x, y)
    await chrome.mouse.click(point.x, point.y)
    await expect
      .poll(async () => (await selection()).length, { timeout: 60_000, intervals: [10] })
      .toBe(1)
    const [picked] = await selection()
    const reloaded = last()?.run !== before ? ', after a reload' : ''
    times.push(`${what} ${Date.now() - began} ms${reloaded}`)
    await session.chat.evaluate(() => window.gui.clearSelection())
    await expect.poll(async () => (await selection()).length).toBe(0)
    if (!picked || picked.kind === 'region') throw new Error(`${what} was picked as an area`)
    const { tag, text, source, componentStack, rect } = picked
    return { tag, text, at: `${source?.file}:${source?.line}`, componentStack, rect }
  }
  const line = (text: string, part: string) => text.slice(0, text.indexOf(part)).split('\n').length
  const inCard = (part: string, more = 0) => `Card.js:${line(CARD, part) + more}`
  const inApp = (part: string) => `App.js:${line(app, part)}`
  const selecting = (on: boolean) =>
    chrome.evaluate(
      (wanted) => (wanted ? window.gui.toggleSelect() : window.gui.stopSelecting()),
      on,
    )

  await selecting(true)
  await expect(chrome.locator('[data-device-pick]')).toBeVisible()
  expect(await pick('a text', 30, 120)).toMatchObject({
    ...{
      tag: 'Text',
      text: 'A card',
      at: inCard('<Text style={{ height: 40, fontSize: 20 }}>{title}'),
    },
    ...{ componentStack: ['Card', 'App'], rect: { x: 10, y: 110, height: 40 } },
  })
  // Not the one it returned first.
  expect(await pick('a view', 30, 180)).toMatchObject({
    ...{ tag: 'View', at: inCard('<View style={{ height: 100'), rect: { y: 100, height: 100 } },
  })
  expect(await pick('a component’s only text', 30, 220)).toMatchObject({
    ...{
      tag: 'Text',
      text: 'A label',
      at: inCard('<Text style={{ height: 40, fontSize: 20 }}>{text}'),
    },
    componentStack: ['Label', 'App'],
  })
  expect(await pick('a Pressable in a ScrollView', 100, 300)).toMatchObject({
    ...{ tag: 'Pressable', at: inApp('<Pressable'), rect: { x: 0, y: 240, width: 200 } },
  })
  expect(await pick('a ScrollView', 300, 280)).toMatchObject({
    ...{ tag: 'ScrollView', at: inApp('<ScrollView'), componentStack: ['App'] },
  })
  expect(await pick('a library’s Button', screen.width / scale / 2, 340)).toMatchObject({
    ...{ tag: 'Button', text: 'A button', at: inApp('<Button') },
  })
  expect(await pick('a list’s item', 30, 420)).toMatchObject({
    ...{ tag: 'Text', at: inApp('<Text style={{ height: 30'), componentStack: ['Row', 'App'] },
  })

  await selecting(false)
  const list = at(200, 600)
  await chrome.mouse.move(list.x, list.y)
  for (let i = 0; i < 12; i++) {
    await chrome.mouse.wheel(0, 60)
    await new Promise((resolve) => setTimeout(resolve, 16))
  }
  await new Promise((resolve) => setTimeout(resolve, 3000))
  await selecting(true)
  await expect(chrome.locator('[data-device-pick]')).toBeVisible()
  const item = await pick('a scrolled list’s item', 30, 600)
  expect(item).toMatchObject({ at: expect.stringMatching(/^App.js:/) })
  expect(Number(item.text.replace('Item ', ''))).toBeGreaterThan(6)
  expect(item.rect.y).toBeLessThanOrEqual(600)
  expect(item.rect.y + item.rect.height).toBeGreaterThanOrEqual(600)
  expect([inApp('<Text style={{ height: 30'), inApp('<View style={{ height: 50')]).toContain(
    item.at,
  )

  // Edited, the lines are the new ones; where only a reload tells, there's one.
  const { run } = last() as Heard
  writeFileSync(card, `// One\n// two\n// three\n${CARD.replace("'#cde'", "'#dec'")}`)
  expect(await pick('a text, just edited', 30, 120)).toMatchObject({
    ...{ tag: 'Text', at: inCard('<Text style={{ height: 40, fontSize: 20 }}>{title}', 3) },
  })
  expect(await pick('a view, edited', 30, 180)).toMatchObject({
    ...{ tag: 'View', at: inCard('<View style={{ height: 100', 3) },
  })
  expect(last()?.run).toBe(run)
  expect(await pick('a component’s only text, edited', 30, 220)).toMatchObject({
    ...{ tag: 'Text', at: inCard('<Text style={{ height: 40, fontSize: 20 }}>{text}', 3) },
  })
  expect(last()?.run).not.toBe(run)

  // Gui's Reload starts the app afresh, with its connection.
  const reloaded = last()?.run
  await chrome.getByRole('button', { name: 'Reload preview' }).click()
  await expect.poll(() => last()?.run !== reloaded && last()?.word === 'ready', SLOW).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 5000))
  if (!(await session.state()).preview.selecting) await selecting(true)
  expect(await pick('a text, after Reload', 30, 120)).toMatchObject({
    at: inCard('<Text style={{ height: 40, fontSize: 20 }}>{title}', 3),
  })
  console.log(`[e2e] SDK ${version}, ${perPoint.toFixed(2)} px a point: ${times.join('; ')}`)
  // No click was the app's, and nothing opened.
  expect(heard.every(({ count }) => count === 0)).toBe(true)
  const log = existsSync(opens) ? readFileSync(opens, 'utf8') : ''
  expect(log).not.toMatch(/^open /m)
})

test('a click in an Expo Router app picks the view there, with no reload it doesn’t need', async ({
  launch,
}, testInfo) => {
  test.skip(!ROUTER, 'GUI_E2E_EXPO_ROUTER is an Expo Router project to show on the iPhone')
  const { session, opens } = await withProject(launch, testInfo, null, ROUTER)
  const { chrome, fixture } = session
  const path = (name: string) => join(fixture.root, 'src', name)
  const read = (name: string) => readFileSync(path(name), 'utf8')
  // It says when it starts, and nothing else of it is changed.
  const reports = (server.address() as AddressInfo).port
  const hello = `const run = Math.random();
fetch('http://127.0.0.1:${reports}/', { method: 'POST', body: JSON.stringify({ run }) }).catch(() => {});
`
  writeFileSync(
    path('app/_layout.tsx'),
    read('app/_layout.tsx').replace('SplashScreen.prevent', `${hello}SplashScreen.prevent`),
  )
  const runs = () => new Set(heard.map(({ run }) => run)).size
  const began = Date.now()
  await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
  await onPhone(session, began)
  await expect.poll(runs, SLOW).toBe(1)
  console.log(`[e2e] the app’s code ran after ${Date.now() - began} ms`)
  const state = await device(session)
  if (state.status !== 'running') throw new Error('No phone')
  const { screen, scale } = state
  const box = await chrome.locator('[data-device-screen]').boundingBox()
  if (!box) throw new Error('No phone on screen')
  const perPoint = (box.width * scale) / screen.width
  const meta = async () => (await session.chatSnapshot()).meta
  const times: number[] = []
  const pick = async (x: number, y: number) => {
    const before = runs()
    const from = Date.now()
    await chrome.mouse.click(box.x + x * perPoint, box.y + y * perPoint)
    let found = await meta()
    await expect
      .poll(
        async () => {
          found = await meta()
          return found.selection.length > 0 || found.selectionError !== null
        },
        { timeout: 60_000, intervals: [10] },
      )
      .toBe(true)
    const took = Date.now() - from
    const [picked] = found.selection
    await session.chat.evaluate(() => window.gui.clearSelection())
    await expect.poll(async () => (await meta()).selection.length).toBe(0)
    const reloaded = runs() !== before
    const element = picked && picked.kind !== 'region' ? picked : null
    const at = element && `${element.source?.file}:${element.source?.line}`
    times.push(took)
    if (reloaded) console.log(`[e2e] ${at} after a reload, ${took} ms`)
    return { reloaded, at, tag: element?.tag, text: element?.text, stack: element?.componentStack }
  }
  await chrome.evaluate(() => window.gui.toggleSelect())
  await expect(chrome.locator('[data-device-pick]')).toBeVisible()
  const width = screen.width / scale
  const height = screen.height / scale
  // Straight away, whatever is there by then.
  const first = await pick(width / 2, height * 0.55)
  expect(first).toMatchObject({ reloaded: false, at: expect.stringMatching(/^src\//) })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  /** Where the template has each, from the top, looked for by what's there. */
  const places = new Map<string, number>()
  const find = async (x: number, text: string, tag: string) => {
    const known = places.get(`${x} ${text} ${tag}`)
    for (let y = known ?? 60; y < height - 40; y += 12) {
      const found = await pick(x, y)
      expect(found.reloaded && known === undefined).toBe(false)
      if (found.text !== text || found.tag !== tag) {
        if (known !== undefined) throw new Error(`${text} isn’t there: ${JSON.stringify(found)}`)
        continue
      }
      places.set(`${x} ${text} ${tag}`, y)
      return found
    }
    throw new Error(`No ${tag} “${text}”`)
  }
  const lineOf = (name: string, part: string) => {
    const text = read(name)
    const at = text.indexOf(part)
    expect(at).toBeGreaterThan(0)
    return `src/${name}:${text.slice(0, at).split('\n').length}`
  }
  const texts = () => lineOf('components/themed-text.tsx', '<Text style')
  const rows = () => lineOf('components/hint-row.tsx', '<View style={styles.stepRow}')
  const screens = () => lineOf('app/index.tsx', '<SafeAreaView')
  const title = () => find(width / 2, 'Welcome to Expo', 'Text')
  const hint = () => find(70, 'Try editing', 'Text')
  const row = () => find(width / 2, 'Try editing src/app/index.tsx', 'View')
  const started = expect.arrayContaining(['HomeScreen'])
  expect(await title()).toMatchObject({ at: texts(), stack: started })
  expect((await title()).stack?.slice(0, 2)).toEqual(['ThemedText', 'HomeScreen'])
  expect(await hint()).toMatchObject({ at: texts() })
  expect((await hint()).stack?.slice(0, 2)).toEqual(['ThemedText', 'HintRow'])
  expect(await row()).toMatchObject({ at: rows() })
  // Between the rows and the title, in the route’s own file.
  const above = (places.get('70 Try editing Text') ?? 0) - 60
  expect(await pick(70, above)).toMatchObject({ tag: 'SafeAreaView', at: screens() })
  expect(runs()).toBe(1)

  const edited = times.length
  // A hot edit that moves lines, in a component and in the route.
  for (const name of ['components/hint-row.tsx', 'app/index.tsx'])
    writeFileSync(path(name), `// One\n// two\n// three\n${read(name)}`)
  expect(await row()).toMatchObject({ at: rows(), reloaded: false })
  expect(await hint()).toMatchObject({ at: texts(), reloaded: false })
  expect(await title()).toMatchObject({ at: texts(), reloaded: false, stack: started })
  // A library's view, whose name is its own, is taken for it only in code the app started with.
  expect(await pick(70, above)).toMatchObject({ tag: 'SafeAreaView', at: screens() })
  const { size } = new Set(heard.map(({ run }) => run))
  // With nothing written since, nothing starts it afresh.
  expect(await title()).toMatchObject({ at: texts(), reloaded: false })
  expect(await pick(70, above)).toMatchObject({ at: screens(), reloaded: false })
  expect(await pick(70, 40)).toMatchObject({ reloaded: false })
  expect(runs()).toBe(size)
  const [quickest, median, slowest] = [0, 0.5, 1].map(
    (part) => [...times].sort((a, b) => a - b)[Math.round((times.length - 1) * part)],
  )
  console.log(
    `[e2e] ${times.length} picks, ${size} runs: the first ${times[0]} ms, then ${quickest}–${slowest}, half within ${median}; since the edit ${times.slice(edited).join(' ')} ms`,
  )
  const log = existsSync(opens) ? readFileSync(opens, 'utf8') : ''
  expect(log).not.toMatch(/^open /m)
})
