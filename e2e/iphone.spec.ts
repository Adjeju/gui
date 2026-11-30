import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent, type ToolResult } from './helpers/tool-agent'

// The iPhone preview with a real simulator (main/device/iphone.ts): boots one, so only on
// request. Nothing shows: the simulator has no window, and Gui's is hidden with GUI_E2E_HIDDEN=1.
test.skip(process.env.GUI_E2E_REAL_IPHONE !== '1', 'GUI_E2E_REAL_IPHONE=1 boots a simulator')
test.setTimeout(6 * 60_000)

/** The simulators are called this, and the erased one `ERASED`: no one else's are. */
const PREFIX = process.env.GUI_E2E_IPHONES ?? 'Gui Dev iPhone'
const ERASED = `Gui Erase ${process.pid} iPhone`

const BOOT = { timeout: 3 * 60_000 }

interface Heard {
  kind: string
  at: number
  value?: string
  x?: number
  y?: number
  origin?: string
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
      if (body) heard.push(JSON.parse(body) as Heard)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})
test.afterEach(() => {
  server.closeAllConnections()
  server.close()
})
test.afterAll(async () => {
  const left = () => simulators(ERASED)
  await expect
    .poll(() => left().every(({ state }) => state === 'Shutdown'), { timeout: 90_000 })
    .toBe(true)
  for (const { udid } of left()) execFileSync('/usr/bin/xcrun', ['simctl', 'delete', udid])
})

/** A page that says what it's touched by and what is typed: the top half, then a field. */
const page = (port: number) => `<!doctype html>
<meta name="viewport" content="width=device-width,user-scalable=no" />
<title>Phone</title>
<style>
  body { margin: 0; touch-action: none }
  canvas { position: fixed; top: 0; width: 100%; height: 20% }
  input { position: fixed; top: 50%; left: 0; width: 100%; height: 30%; font-size: 20px }
</style>
<canvas width="60" height="60"></canvas><input />
<script>
  const say = (message) =>
    fetch('http://127.0.0.1:${port}/', {
      method: 'POST',
      mode: 'no-cors',
      body: JSON.stringify({ at: Date.now(), ...message }),
    })
  if (/iPhone/.test(navigator.userAgent)) {
    addEventListener('touchstart', (event) => {
      const { clientX: x, clientY: y } = event.changedTouches[0]
      say({ kind: 'touch', x, y })
    })
    const field = document.querySelector('input')
    field.addEventListener('focus', () => say({ kind: 'focus' }))
    field.addEventListener('input', () => say({ kind: 'typed', value: field.value }))
    field.addEventListener('keydown', (event) => say({ kind: 'key', value: event.key }))
    say({ kind: 'load', x: innerWidth, y: innerHeight, value: localStorage.kept ?? 'new' })
    localStorage.kept = 'kept'
    const context = document.querySelector('canvas').getContext('2d')
    let hue = 0
    const draw = () => {
      context.fillStyle = 'hsl(' + (hue = (hue + 3) % 360) + ', 90%, 50%)'
      context.fillRect(0, 0, 60, 60)
      requestAnimationFrame(draw)
    }
    draw()
  }
</script>`

/** A Next.js component that says how often it was tapped, filling the screen. */
const nextComponent = (port: number, word: string) => `'use client'

import { useEffect, useState } from 'react'

export function Hero() {
  const [count, setCount] = useState(0)
  useEffect(() => {
    if (!/iPhone/.test(navigator.userAgent)) return
    fetch('http://127.0.0.1:${port}/', {
      method: 'POST',
      mode: 'no-cors',
      body: JSON.stringify({ kind: 'count', value: '${word} ' + count, origin: location.origin }),
    })
  })
  return (
    <button type="button" style={{ position: 'fixed', inset: 0 }} onClick={() => setCount(count + 1)}>
      ${word} {count}
    </button>
  )
}
`

/** A server on one address only, and the iPhone's requests for its page. */
async function serverOn(host: string) {
  const asked: string[] = []
  const at = createServer(({ headers, socket }, response) => {
    if (/iPhone/.test(headers['user-agent'] ?? ''))
      asked.push(`${headers.host} from ${socket.remoteAddress}`)
    response.setHeader('content-type', 'text/html')
    response.end('<title>One address</title>Hello')
  })
  await new Promise<void>((resolve) => at.listen(0, host, resolve))
  return {
    port: (at.address() as AddressInfo).port,
    asked,
    close: () => {
      at.closeAllConnections()
      at.close()
    },
  }
}

/** Gui's simulators called `prefix`: their names, and whether they run. */
function simulators(prefix = PREFIX) {
  const listed = execFileSync('/usr/bin/xcrun', ['simctl', 'list', '-j', 'devices'], {
    encoding: 'utf8',
  })
  const { devices } = JSON.parse(listed) as {
    devices: Record<string, { name: string; state: string; udid: string; dataPath: string }[]>
  }
  return Object.values(devices)
    .flat()
    .filter(({ name }) => name.startsWith(prefix))
}
const booted = () => simulators().filter(({ state }) => state !== 'Shutdown')

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const helpers = ({ app }: GuiSession) =>
  app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((each) => each.name === 'Gui iPhone')
      .map((each) => each.pid),
  )

const screen = ({ chrome }: GuiSession) => chrome.locator('[data-device-screen]')

const device = async (session: GuiSession) => (await session.state()).preview.device

async function showPhone(session: GuiSession) {
  await session.chrome.evaluate(() => {
    const store = window as unknown as { painted: number; first: number }
    store.painted = 0
    store.first = 0
    const { drawImage } = CanvasRenderingContext2D.prototype
    CanvasRenderingContext2D.prototype.drawImage = function (
      this: CanvasRenderingContext2D,
      ...args: unknown[]
    ) {
      store.painted++
      store.first ||= Date.now()
      return (drawImage as (...args: unknown[]) => void).apply(this, args)
    } as typeof drawImage
  })
  const began = Date.now()
  await session.chrome.evaluate(() => window.gui.setPreviewTarget('iphone'))
  await expect
    .poll(async () => {
      const state = await device(session)
      if (state.status === 'failed' || state.status === 'needs_setup')
        throw new Error(state.message)
      return state.status
    }, BOOT)
    .toBe('running')
  const ran = Date.now() - began
  const first = () => session.chrome.evaluate(() => (window as unknown as { first: number }).first)
  await expect.poll(first).toBeGreaterThan(0)
  console.log(`[e2e] running after ${ran} ms, first picture after ${(await first()) - began} ms`)
  return began
}

test('a web page on an iPhone, touched and typed into', async ({ launch }) => {
  const session = await launch({ fixture: 'vite' })
  const { chrome } = session
  const { port } = server.address() as AddressInfo
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'index.html'), page(port))
  console.log(`[e2e] simulators before: ${JSON.stringify(simulators())}`)
  const began = await showPhone(session)
  const state = await device(session)
  if (state.status !== 'running') throw new Error('Not running')
  expect(state.screen.height).toBeGreaterThan(state.screen.width)
  console.log(`[e2e] ${state.name} ${JSON.stringify(state.screen)} @${state.scale}x`)
  expect(booted()).toHaveLength(1)
  const [helper] = await helpers(session)
  if (!helper) throw new Error('No helper')

  await expect.poll(() => heard.some(({ kind }) => kind === 'load'), BOOT).toBe(true)
  console.log(`[e2e] page on the phone after ${Date.now() - began} ms`)
  expect(heard.find(({ kind }) => kind === 'load')?.x).toBe(state.screen.width / state.scale)

  // Decoded and drawn, at the stream's own speed once the phone has settled.
  const painted = () =>
    chrome.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const store = window as unknown as { painted: number }
          const from = store.painted
          setTimeout(() => resolve((store.painted - from) / 4), 4000)
        }),
    )
  let fps = 0
  await expect
    .poll(async () => {
      fps = await painted()
      return fps
    }, BOOT)
    .toBeGreaterThan(30)
  console.log(`[e2e] ${fps.toFixed(1)} pictures a second`)

  const box = await screen(session).boundingBox()
  if (!box) throw new Error('No phone on screen')
  await chrome.evaluate(() => {
    const store = window as unknown as { pressed: number }
    addEventListener(
      'pointerdown',
      () => {
        store.pressed = Date.now()
      },
      true,
    )
  })
  const touches = () => heard.filter(({ kind }) => kind === 'touch')
  // A phone just booted may answer late; every touch is in before they're timed.
  await expect
    .poll(async () => {
      await chrome.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.36)
      return touches().length
    }, BOOT)
    .toBeGreaterThan(0)
  let before = -1
  await expect
    .poll(
      () => {
        const settled = before === touches().length
        before = touches().length
        return settled
      },
      { intervals: [2000] },
    )
    .toBe(true)
  const late: number[] = []
  for (let i = 0; i < 20; i++) {
    before = touches().length
    await chrome.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.36)
    await expect.poll(() => touches().length).toBe(before + 1)
    const pressed = await chrome.evaluate(() => (window as unknown as { pressed: number }).pressed)
    late.push((touches().at(-1)?.at ?? 0) - pressed)
  }
  late.sort((a, b) => a - b)
  console.log(`[e2e] touch, from the click to the page: ${late.join(' ')} ms`)
  expect(touches().at(-1)?.x).toBeCloseTo((state.screen.width / state.scale) * 0.4, -1)

  await chrome.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.6)
  await expect.poll(() => heard.some(({ kind }) => kind === 'focus')).toBe(true)
  const typed = () => heard.filter(({ kind }) => kind === 'typed').at(-1)?.value
  const text = `teh "Gui" it's (A+b)  1--2`
  const typing = Date.now()
  await chrome.keyboard.type(text)
  await expect.poll(typed, { timeout: 30_000 }).toBe(text)
  console.log(`[e2e] ${text.length} keys typed in ${Date.now() - typing} ms`)
  await chrome.keyboard.press('Backspace')
  await expect.poll(typed).toBe(text.slice(0, -1))
  await chrome.keyboard.press('Enter')
  await expect.poll(() => heard.some((each) => each.value === 'Enter')).toBe(true)
  await session.shot('iphone')

  // Closed, nothing of it is left running.
  const { activeTab } = await session.state()
  await chrome.evaluate(() => window.gui.newTab())
  await chrome.evaluate((tab) => window.gui.closeTab(tab), activeTab)
  await expect.poll(booted, { timeout: 90_000 }).toEqual([])
  await expect.poll(() => helpers(session)).toEqual([])
  expect(running(helper)).toBe(false)
})

test('what is typed is in its field before the next tap, the user’s and the agent’s', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { chrome } = session
  const { port } = server.address() as AddressInfo
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'index.html'), page(port))
  await showPhone(session)
  const state = await device(session)
  if (state.status !== 'running') throw new Error('Not running')
  await expect.poll(() => heard.some(({ kind }) => kind === 'load'), BOOT).toBe(true)
  const id = (await session.state()).preview.deviceSession ?? ''
  const { width, height } = state.screen
  /** A tap as long as a person's, of which nothing is waited for. */
  const tap = (y: number) =>
    chrome.evaluate(
      async ({ id, at }) => {
        const touch = { kind: 'touch', pointer: 0, at } as const
        window.gui.deviceInput(id, { ...touch, phase: 'down' } as never)
        await new Promise((resolve) => setTimeout(resolve, 60))
        window.gui.deviceInput(id, { ...touch, phase: 'up' } as never)
      },
      { id, at: { x: width / 2, y: height * y } },
    )
  await expect
    .poll(
      async () => {
        await tap(0.36)
        return heard.some(({ kind }) => kind === 'touch')
      },
      { ...BOOT, intervals: [2000] },
    )
    .toBe(true)
  await session.app.evaluate(() => new Promise((resolve) => setTimeout(resolve, 3000)))

  const order = () =>
    [...heard]
      .sort((a, b) => a.at - b.at)
      .filter(({ kind }) => kind === 'touch' || kind === 'typed')
      .map(({ kind, value }) => value ?? kind)
  heard = []
  await tap(0.6)
  await chrome.evaluate((id) => window.gui.deviceInput(id, { kind: 'text', text: 'abc' }), id)
  await tap(0.3)
  await expect.poll(order, { timeout: 30_000 }).toEqual(['touch', 'a', 'ab', 'abc', 'touch'])

  await installToolAgent(session)
  const [shot] = (await ask(session, [{ name: 'preview_screenshot' }])) as [ToolResult]
  const size = /(\d+)×(\d+) image/.exec(shot.content.map(({ text }) => text ?? '').join(''))
  const at = (y: number) => ({ x: Number(size?.[1]) / 2, y: Number(size?.[2]) * y })
  // The field has moved up from under the keyboard; its Paste bubble is in its middle.
  heard = []
  const long = 'x'.repeat(200)
  const began = Date.now()
  const answers = await ask(session, [
    { name: 'preview_click', args: at(0.42) },
    { name: 'preview_type', args: { text: 'café' } },
    { name: 'preview_type', args: { text: long } },
    { name: 'preview_click', args: at(0.2) },
  ])
  console.log(`[e2e] ${long.length} keys typed by the agent in ${Date.now() - began} ms`)
  expect(answers.map((answer) => answer.isError ?? false)).toEqual([false, true, false, false])
  expect(answers[1]?.content[0]?.text).toContain('no key for é')
  // Every key landed, between the two taps: the caret is wherever the first one put it.
  await expect
    .poll(() => order().map((each) => (each === 'touch' ? each : each.length)))
    .toEqual(['touch', ...Array.from(long, (_, i) => 'abc'.length + i + 1), 'touch'])
})

test('a Next.js app is live on an iPhone, and localhost is either loopback address', async ({
  launch,
}) => {
  test.setTimeout(10 * 60_000)
  const session = await launch({ fixture: 'next' })
  const { chrome } = session
  const { port } = server.address() as AddressInfo
  const component = join(session.fixture.root, session.fixture.spec.file)
  writeFileSync(component, nextComponent(port, 'before'))
  await session.waitForPreview()
  const { url } = (await session.state()).devServer
  await showPhone(session)
  const last = () => heard.at(-1)?.value
  await expect.poll(last, BOOT).toBe('before 0')
  expect(heard.at(-1)?.origin).toBe(new URL(url ?? '').origin)
  console.log(`[e2e] Next.js at ${url}`)

  const box = await screen(session).boundingBox()
  if (!box) throw new Error('No phone on screen')
  await expect
    .poll(async () => {
      await chrome.mouse.click(box.x + box.width / 2, box.y + box.height * 0.4)
      return last()
    }, BOOT)
    .toMatch(/^before [1-9]/)
  await expect
    .poll(
      () => {
        const before = heard.length
        return new Promise((resolve) => setTimeout(() => resolve(heard.length === before), 2000))
      },
      { timeout: 60_000 },
    )
    .toBe(true)
  const tapped = last()

  // Hot reloaded: what it counted stays.
  writeFileSync(component, nextComponent(port, 'after'))
  await expect.poll(last, BOOT).toBe(tapped?.replace('before', 'after'))
  console.log(`[e2e] tapped: ${tapped}, edited: ${last()}`)

  await chrome.evaluate(() => window.gui.stopDevServer())
  const status = async () => (await session.state()).devServer.status
  await expect.poll(status, { timeout: 60_000 }).not.toBe('running')
  for (const host of ['127.0.0.1', '::1']) {
    const one = await serverOn(host)
    const address = `http://localhost:${one.port}/`
    await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
    await chrome.evaluate((to) => window.gui.navigate(to), address)
    await expect.poll(async () => (await session.state()).preview.visible).toBe(true)
    await showPhone(session)
    await expect.poll(() => one.asked.length, BOOT).toBeGreaterThan(0)
    console.log(`[e2e] a server on ${host}: the iPhone asked ${one.asked[0]}`)
    expect(one.asked[0]).toContain(`localhost:${one.port}`)
    one.close()
  }
})

for (const how of ['quit', 'killed']) {
  test(`Gui ${how} with an iPhone up leaves nothing running`, async ({ launch }) => {
    const session = await launch({ fixture: 'vite' })
    await session.waitForPreview()
    await showPhone(session)
    expect(booted()).toHaveLength(1)
    const udid = booted()[0]?.udid
    const [helper] = await helpers(session)
    if (!helper) throw new Error('No helper')
    if (how === 'killed') {
      // Only the phone is in question: a dev server outlives a killed Gui.
      await session.chrome.evaluate(() => window.gui.stopDevServer())
      await expect.poll(async () => (await session.state()).devServer.status).not.toBe('running')
      session.app.process().kill('SIGKILL')
    }
    await session.close()
    await expect.poll(booted, { timeout: 90_000 }).toEqual([])
    await expect.poll(() => running(helper)).toBe(false)
    expect(execFileSync('/bin/ps', ['-axo', 'args'], { encoding: 'utf8' })).not.toContain(
      ` gui-iphone ${udid}`,
    )
  })
}

test('two tabs have a phone each; one shut down elsewhere fails, and can be tried again', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite' })
  const { chrome } = session
  await session.waitForPreview()
  await showPhone(session)
  const { activeTab, project } = await session.state()
  // Opened again, the project is on a phone as it was left.
  await chrome.evaluate((root) => window.gui.openRecent(root), project?.root ?? '')
  await expect.poll(async () => (await session.state()).activeTab).not.toBe(activeTab)
  await expect.poll(async () => (await device(session)).status, BOOT).toBe('running')
  expect(booted().map(({ name }) => name)).toEqual([PREFIX, `${PREFIX} 2`])
  expect(await helpers(session)).toHaveLength(2)
  await chrome.evaluate((tab) => window.gui.closeTab(tab), activeTab)
  await expect.poll(() => booted().map(({ name }) => name)).toEqual([`${PREFIX} 2`])

  // Nothing moving on its screen isn't a screen that stopped.
  await chrome.getByRole('button', { name: 'Home', exact: true }).click()
  const idle = Date.now() + 15_000
  await expect
    .poll(async () => {
      expect((await device(session)).status).toBe('running')
      return Date.now() > idle
    }, BOOT)
    .toBe(true)

  const udid = booted()[0]?.udid ?? ''
  const shut = Date.now()
  execFileSync('/usr/bin/xcrun', ['simctl', 'shutdown', udid])
  await expect
    .poll(() => device(session), { intervals: [50] })
    .toMatchObject({ status: 'failed', reason: 'boot_failed' })
  console.log(`[e2e] shut down elsewhere, failed after ${Date.now() - shut} ms`)
  await expect.poll(() => helpers(session)).toEqual([])
  await chrome.getByRole('button', { name: 'Try again' }).click()
  await expect.poll(async () => (await device(session)).status, BOOT).toBe('running')
  // The first is free again.
  expect(booted().map(({ name }) => name)).toEqual([PREFIX])
})

test('erased as Settings does, the next iPhone has forgotten the page, and types what it’s told', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_IPHONES: ERASED } })
  const { chrome } = session
  const { port } = server.address() as AddressInfo
  await session.waitForPreview()
  writeFileSync(join(session.fixture.root, 'index.html'), page(port))
  const loads = () =>
    heard
      .filter(({ kind }) => kind === 'load')
      .map(({ value }) => value)
      .slice(0, 1)
  const off = async () => {
    await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
    await expect
      .poll(() => simulators(ERASED).map(({ state }) => state), { timeout: 90_000 })
      .toEqual(['Shutdown'])
  }
  await showPhone(session)
  await expect.poll(loads, BOOT).toEqual(['new'])
  // Safari writes what a page keeps half a second later; a phone closed before that forgets it.
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await off()
  heard = []
  await showPhone(session)
  await expect.poll(loads, BOOT).toEqual(['kept'])
  await off()

  const [phone] = simulators(ERASED)
  if (!phone) throw new Error('No simulator')
  const opened = join(phone.dataPath, 'gui-opened')
  expect(existsSync(opened)).toBe(true)
  await session.acceptConsentDialogs()
  await chrome.evaluate(() => window.gui.openSettings('storage'))
  const settings = await waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((each) => each.url().endsWith('/settings.html')),
    'the Settings window',
  )
  await settings.waitForFunction(() => 'gui' in window)
  expect(await settings.evaluate(() => window.gui.clearStorage('previewData'))).toBe(true)
  expect(existsSync(opened)).toBe(false)
  await settings.close()

  heard = []
  await showPhone(session)
  expect(simulators(ERASED).map(({ udid }) => udid)).toEqual([phone.udid])
  await expect.poll(loads, BOOT).toEqual(['new'])
  const state = await device(session)
  if (state.status !== 'running') throw new Error('Not running')
  const { width, height } = state.screen
  const id = (await session.state()).preview.deviceSession ?? ''
  const at = { x: width / 2, y: height * 0.6 }
  await expect
    .poll(
      async () => {
        await chrome.evaluate(
          async ({ id, at }) => {
            const touch = { kind: 'touch', pointer: 0, at } as const
            window.gui.deviceInput(id, { ...touch, phase: 'down' } as never)
            await new Promise((resolve) => setTimeout(resolve, 60))
            window.gui.deviceInput(id, { ...touch, phase: 'up' } as never)
          },
          { id, at },
        )
        return heard.some(({ kind }) => kind === 'focus')
      },
      { ...BOOT, intervals: [3000] },
    )
    .toBe(true)
  const text = `teh "Gui" it's  1--2`
  await chrome.evaluate(({ id, text }) => window.gui.deviceInput(id, { kind: 'text', text }), {
    id,
    text,
  })
  const typed = () => heard.filter(({ kind }) => kind === 'typed').at(-1)?.value
  await expect.poll(typed, { timeout: 60_000 }).toBe(text)
})
