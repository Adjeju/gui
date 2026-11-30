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
import { emptyProject } from './helpers/expo'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent } from './helpers/tool-agent'

// A real Expo project on a real simulator, in an Expo Go really downloaded from Expo: only on
// request. GUI_E2E_EXPO is a folder with a blank project, its dependencies installed
// (create-expo-app -t expo-template-blank); the test works on a copy. The starter's test makes
// its own project, and installs it from npm. Nothing shows.
const PROJECT = process.env.GUI_E2E_EXPO ?? ''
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

test('an Expo project runs on the iPhone, hot reloads and is reloaded', async ({
  launch,
}, testInfo) => {
  test.skip(!PROJECT, 'GUI_E2E_EXPO is an Expo project to show on the iPhone')
  const { version } = JSON.parse(
    readFileSync(join(PROJECT, 'node_modules', 'expo', 'package.json'), 'utf8'),
  ) as { version: string }
  const scratch = testInfo.outputPath('scratch')
  const opens = join(scratch, 'opened.log')
  mkdirSync(scratch, { recursive: true })
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    // What Expo keeps of its own stays out of the user's folders.
    env: { __UNSAFE_EXPO_HOME_DIRECTORY: join(scratch, 'expo'), DOTSLASH_CACHE: scratch },
  })
  const { chrome, fixture } = session
  emptyProject(fixture)
  execFileSync('cp', ['-cR', `${PROJECT}/.`, fixture.root])
  const source = join(fixture.root, 'App.js')
  const write = (text: string) => writeFileSync(source, text)
  write(appSource('First'))
  // First on the server's PATH: anything it opens is written down instead.
  for (const name of ['open', 'osascript']) {
    const file = join(fixture.root, 'node_modules', '.bin', name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $@" >> '${opens}'\n`)
    chmodSync(file, 0o755)
  }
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
