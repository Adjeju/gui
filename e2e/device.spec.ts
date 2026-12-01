import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { IPHONE_CORNER_RADIUS_PT, WHEEL_PAUSE_MS } from '../src/renderer/src/app/device-view'
import type { DeviceInput } from '../src/shared/device'
import { fakeMetro, framesOf } from '../tests/fixtures/fake-metro'
import { writeFakeExpo } from './helpers/expo'
import { chooseFromButtonMenu } from './helpers/menus'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'
import { ask, installToolAgent, type ToolResult } from './helpers/tool-agent'

// The phone preview's core (main/device/) with the fake phone: choosing it in place of the web
// page, its frames on a port of their own, input back to it, and the choice kept per project.

/** Runs in main: what the fake phone was asked to do. */
function phone() {
  const device = (globalThis as { guiFakeDevice?: Record<string, unknown> }).guiFakeDevice
  if (!device) return null
  const { opened, launched, inputs, disposed } = device
  return { opened, launched, inputs, disposed }
}

/** Runs in the chrome: the size of a decoded frame, once `count` have come. */
async function frames(count: number) {
  const { gui } = window
  const session = (await gui.getState()).preview.deviceSession ?? ''
  return new Promise<{ width: number; height: number; bytes: boolean }>((resolve) => {
    let seen = 0
    window.addEventListener('message', (event) => {
      if (event.data?.type !== 'gui:device-port' || event.data.session !== session) return
      const port = event.ports[0] as MessagePort
      port.onmessage = async ({ data: frame }) => {
        port.postMessage(null)
        if (++seen < count) return
        const image = await createImageBitmap(new Blob([frame.data], { type: 'image/jpeg' }))
        const { width, height } = image
        resolve({ width, height, bytes: frame.data instanceof Uint8Array })
        port.close()
      }
    })
    gui.watchDevice(session)
  })
}

test('a phone in place of the web preview', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  const state = () => chrome.evaluate(() => window.gui.getState())
  await expect.poll(async () => (await state()).preview.visible).toBe(true)
  const shown = () =>
    app.evaluate(({ BrowserWindow, WebContentsView }) =>
      BrowserWindow.getAllWindows()[0]?.contentView.children.some(
        (view) =>
          view instanceof WebContentsView &&
          /^http:/.test(view.webContents.getURL()) &&
          view.getVisible(),
      ),
    )
  expect(await shown()).toBe(true)

  await chrome.evaluate(() => window.gui.setPreviewTarget('iphone'))
  await expect.poll(async () => (await state()).preview.device.status).toBe('running')
  expect(await shown()).toBe(false)
  const { url } = (await state()).devServer
  await expect.poll(async () => (await app.evaluate(phone))?.opened).toEqual([url])

  // More than main sends unanswered, so the answers are heard.
  expect(await chrome.evaluate(frames, 8)).toEqual({ width: 390, height: 844, bytes: true })

  const id = (await state()).preview.deviceSession ?? ''
  await chrome.evaluate((id) => {
    window.gui.deviceInput(id, { kind: 'key', key: 'home' })
    window.gui.deviceInput('another', { kind: 'key', key: 'home' })
    window.gui.deviceInput(id, { kind: 'text', text: 'a' })
  }, id)
  await expect
    .poll(async () => (await app.evaluate(phone))?.inputs)
    .toEqual([
      { kind: 'key', key: 'home' },
      { kind: 'text', text: 'a' },
    ])

  // Opened again (in a tab of its own), the project is on a phone as it was left; closing the
  // first tab ends only its phone.
  const { activeTab: firstTab } = await state()
  const root = (await state()).project?.root ?? ''
  await app.evaluate(() => {
    const store = globalThis as { guiFakeDevice?: unknown; firstDevice?: unknown }
    store.firstDevice = store.guiFakeDevice
  })
  await chrome.evaluate((root) => window.gui.openRecent(root), root)
  await expect
    .poll(async () => {
      const { device, deviceSession } = (await state()).preview
      return device.status === 'running' && deviceSession !== id
    })
    .toBe(true)
  await chrome.evaluate((tab) => window.gui.closeTab(tab), firstTab)
  const firstDisposed = () =>
    app.evaluate(
      () => (globalThis as { firstDevice?: { disposed: boolean } }).firstDevice?.disposed,
    )
  await expect.poll(firstDisposed).toBe(true)
  expect((await state()).preview.device.status).toBe('running')

  await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
  await expect.poll(shown, { timeout: 30_000 }).toBe(true)
  expect((await app.evaluate(phone))?.disposed).toBe(true)
  expect((await state()).preview).toMatchObject({
    target: 'web',
    device: { status: 'off' },
    deviceSession: null,
  })
})

/** Runs in main: what the fake phone was told by the window, as short lines. */
function lines() {
  const device = (globalThis as { guiFakeDevice?: { inputs: DeviceInput[] } }).guiFakeDevice
  return (device?.inputs ?? []).map((input) => {
    if (input.kind === 'touch') return `${input.phase} ${input.at.x},${input.at.y}`
    return input.kind === 'text' ? `text ${input.text}` : `${input.kind}`
  })
}

/** Runs in main: forgets what the fake phone was told. */
function forget() {
  const device = (globalThis as { guiFakeDevice?: { inputs: DeviceInput[] } }).guiFakeDevice
  device?.inputs.splice(0)
}

const viewportButton = (chrome: Page) => chrome.getByRole('button', { name: /^Viewport: / })
const phoneScreen = (chrome: Page) => chrome.locator('[data-device-screen]')
const status = (session: GuiSession) => session.state().then(({ preview }) => preview.device.status)

/** Gui on the fixture with the fake phone chosen in the toolbar, drawing. */
async function onPhone(session: GuiSession) {
  await session.waitForPreview()
  const { app, chrome } = session
  const offered = await chooseFromButtonMenu(app, viewportButton(chrome), 'iPhone')
  await expect.poll(() => status(session)).toBe('running')
  await expect(phoneScreen(chrome)).toBeVisible()
  return offered
}

/** Runs in main: whether the app's page is on screen. */
const pageShown = (session: GuiSession) =>
  session.app.evaluate(({ BrowserWindow, WebContentsView }) =>
    BrowserWindow.getAllWindows().some((win) =>
      win.contentView.children.some(
        (view) =>
          view instanceof WebContentsView &&
          /^http:/.test(view.webContents.getURL()) &&
          view.getVisible(),
      ),
    ),
  )

/** Runs in the chrome: a fingerprint of what the phone's screen shows now. */
const picture = (chrome: Page) =>
  phoneScreen(chrome).evaluate((el) => {
    const canvas = el as HTMLCanvasElement
    return { width: canvas.width, height: canvas.height, url: canvas.toDataURL('image/jpeg', 0.3) }
  })

test('the toolbar shows the phone, drawn in the page’s place, and a viewport the page', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  expect(await onPhone(session)).toEqual(['Desktop', 'Laptop', 'Tablet', 'Mobile', 'iPhone'])
  await expect(viewportButton(chrome)).toHaveAccessibleName('Viewport: iPhone')
  expect(await pageShown(session)).toBe(false)

  // Its frames, moving: each half the screen's pixels each way, drawn in points.
  await expect.poll(async () => (await picture(chrome)).width).toBe(390)
  const first = await picture(chrome)
  expect(first.height).toBe(844)
  await expect.poll(async () => (await picture(chrome)).url).not.toBe(first.url)
  await expect(chrome.locator('main p').first()).toContainText('Fake phone')
  await session.shot('phone')

  // Within the canvas, at the screen's own shape, no larger than its points, with rounded corners.
  const box = await phoneScreen(chrome).boundingBox()
  const canvas = await chrome.locator('main').boundingBox()
  if (!box || !canvas) throw new Error('No phone on screen')
  expect(box.width).toBeLessThanOrEqual(390)
  expect(box.width / box.height).toBeCloseTo(780 / 1688, 2)
  expect(box.y + box.height).toBeLessThanOrEqual(canvas.y + canvas.height)
  expect(Math.abs(box.x + box.width / 2 - (canvas.x + canvas.width / 2))).toBeLessThanOrEqual(1)
  const expectedRadius = IPHONE_CORNER_RADIUS_PT * (box.width / 390)
  const radii = await chrome.evaluate(() => {
    const screen = document.querySelector<HTMLElement>('[data-device-screen]')
    const frame = document.querySelector<HTMLElement>('[data-device-frame]')
    return {
      screen: screen ? parseFloat(getComputedStyle(screen).borderTopLeftRadius) : 0,
      frame: frame ? parseFloat(getComputedStyle(frame).borderTopLeftRadius) : 0,
    }
  })
  expect(Math.abs(radii.screen - expectedRadius)).toBeLessThanOrEqual(1)
  expect(Math.abs(radii.frame - (radii.screen + 1))).toBeLessThanOrEqual(0.5)

  // The page's own tools are off; Reload opens the app on the phone again.
  for (const name of ['Rulers', 'Record preview'])
    await expect(chrome.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
  await expect(chrome.getByLabel('App address')).toHaveJSProperty('readOnly', true)
  expect((await app.evaluate(phone))?.opened).toHaveLength(1)
  await chrome.getByRole('button', { name: 'Reload preview' }).click()
  await expect.poll(async () => (await app.evaluate(phone))?.opened).toHaveLength(2)
  await chrome.getByRole('button', { name: 'Home', exact: true }).click()
  await expect.poll(() => app.evaluate(lines)).toEqual(['key'])

  // Another tab and back: the screen is drawn again.
  const { activeTab } = await session.state()
  await chrome.evaluate(() => window.gui.newTab())
  await expect(phoneScreen(chrome)).toHaveCount(0)
  await chrome.evaluate((tab) => window.gui.selectTab(tab), activeTab)
  await expect.poll(async () => (await picture(chrome)).width).toBe(390)

  await chooseFromButtonMenu(app, viewportButton(chrome), 'Mobile')
  await expect.poll(() => pageShown(session)).toBe(true)
  await expect(phoneScreen(chrome)).toHaveCount(0)
  await expect(viewportButton(chrome)).toHaveAccessibleName('Viewport: Mobile')
  // Web viewport frames stay sharp.
  await expect
    .poll(() =>
      chrome.evaluate(() => {
        const frame = document.querySelector<HTMLElement>('[data-device-frame]')
        return frame ? parseFloat(getComputedStyle(frame).borderTopLeftRadius) : null
      }),
    )
    .toBe(0)
  expect((await app.evaluate(phone))?.disposed).toBe(true)
  expect((await session.state()).preview).toMatchObject({ target: 'web', viewport: 'mobile' })
})

test('the mouse, the wheel and the keys reach the phone', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await onPhone(session)
  const told = () => app.evaluate(lines)

  // Typing reaches it only while it has the keyboard.
  await chrome.locator('body').press('a')
  await app.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)))
  expect(await told()).toEqual([])

  const box = await phoneScreen(chrome).boundingBox()
  if (!box) throw new Error('No phone on screen')
  const scale = box.width / 780
  /** The line of a touch at view pixels from the screen's corner, give or take a device pixel. */
  const near = async (line: string | undefined, phase: string, x: number, y: number) => {
    const [said, at = ''] = (line ?? '').split(' ')
    const [toldX = NaN, toldY = NaN] = at.split(',').map(Number)
    expect(said).toBe(phase)
    expect(Math.abs(toldX - x / scale)).toBeLessThanOrEqual(3)
    expect(Math.abs(toldY - y / scale)).toBeLessThanOrEqual(3)
  }

  await chrome.mouse.move(box.x + 60, box.y + 100)
  await chrome.mouse.down()
  await chrome.mouse.up()
  await expect.poll(told).toHaveLength(2)
  await near((await told())[0], 'down', 60, 100)
  await near((await told())[1], 'up', 60, 100)

  // Let go outside the screen, the finger lifts at its edge.
  await app.evaluate(forget)
  await chrome.mouse.move(box.x + 60, box.y + 100)
  await chrome.mouse.down()
  await chrome.mouse.move(box.x - 50, box.y + 140)
  await chrome.mouse.up()
  await expect.poll(async () => (await told()).at(-1)).toMatch(/^up 0,/)
  expect((await told()).filter((line) => /^(down|up)/.test(line))).toHaveLength(2)
  await near((await told()).at(-1), 'up', 0, 140)

  await app.evaluate(forget)
  await chrome.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await chrome.mouse.wheel(0, 60)
  await expect.poll(async () => (await told()).at(-1)).toMatch(/^up/)
  await app.evaluate(
    (_electron, ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    WHEEL_PAUSE_MS * 2,
  )
  const drag = await told()
  await near(drag[0], 'down', box.width / 2, box.height / 2)
  await near(drag.at(-1), 'up', box.width / 2, box.height / 2 - 60)
  expect(drag.slice(1, -1).every((line) => line.startsWith('move'))).toBe(true)

  await app.evaluate(forget)
  await expect(phoneScreen(chrome)).toBeFocused()
  const rulers = (await session.state()).preview.rulers
  for (const key of ['h', 'i', 'Shift+R', 'Enter', 'Backspace', 'Tab'])
    await chrome.keyboard.press(key)
  await expect.poll(told).toEqual(['text h', 'text i', 'text R', 'text \n', 'text \b'])
  expect((await session.state()).preview.rulers).toBe(rulers)
  // Tab left it, as it leaves anything.
  await chrome.keyboard.press('z')
  await phoneScreen(chrome).focus()
  await chrome.evaluate(() => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'pasted')
    const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
    document.activeElement?.dispatchEvent(paste)
  })
  await expect.poll(async () => (await told()).at(-1)).toBe('text pasted')
  expect(await told()).not.toContain('text z')

  // Gui's own keys aren't swallowed, and a key that is one of its isn't typed.
  await app.evaluate(forget)
  const free = await phoneScreen(chrome).evaluate((el) =>
    ['r', '1', 'b'].map((key) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true }),
      ),
    ),
  )
  expect(free).toEqual([true, true, true])
  expect(await told()).toEqual([])

  // Another tab chosen by the keyboard, mid-press or mid-scroll: the finger lifts.
  const { activeTab } = await session.state()
  const away = async () => {
    await chrome.evaluate(() => window.gui.newTab())
    await expect(phoneScreen(chrome)).toHaveCount(0)
    await expect.poll(async () => (await told()).at(-1)).toMatch(/^up/)
    expect((await told()).filter((line) => /^(down|up)/.test(line))).toHaveLength(2)
    await chrome.evaluate((tab) => window.gui.selectTab(tab), activeTab)
    await expect(phoneScreen(chrome)).toBeVisible()
    await app.evaluate(forget)
  }
  await chrome.mouse.move(box.x + 60, box.y + 100)
  await chrome.mouse.down()
  await expect.poll(told).toHaveLength(1)
  await away()
  await chrome.mouse.up()
  // The wheel's finger is down until it pauses, so the tab changes right after.
  await chrome.evaluate(() => {
    document.addEventListener('wheel', () => window.gui.newTab(), { once: true })
  })
  await chrome.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await chrome.mouse.wheel(0, 60)
  await expect(phoneScreen(chrome)).toHaveCount(0)
  await expect.poll(async () => (await told()).at(-1)).toMatch(/^up/)
  await chrome.evaluate((tab) => window.gui.selectTab(tab), activeTab)
  await expect(phoneScreen(chrome)).toBeVisible()

  // The viewports' menu items go back to the page.
  await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? [])
    items?.find((item) => item.label === 'Desktop Viewport')?.click()
  })
  await expect.poll(() => pageShown(session)).toBe(true)
})

for (const { stage, heading, message } of [
  {
    stage: 'check',
    heading: 'iPhone needs setting up',
    message: 'The fake phone needs setting up.',
  },
  {
    stage: 'start',
    heading: 'Couldn’t show the iPhone',
    message: 'The fake phone failed (start).',
  },
  { stage: 'stream', heading: 'Couldn’t show the iPhone', message: 'The fake phone stopped.' },
  { stage: 'open', heading: 'Couldn’t show the iPhone', message: 'The fake phone failed (open).' },
]) {
  test(`a phone that fails (${stage}) says why, and can be tried again`, async ({ launch }) => {
    const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: stage } })
    const { app, chrome } = session
    await session.waitForPreview()
    await chooseFromButtonMenu(app, viewportButton(chrome), 'iPhone')
    const again = chrome.getByRole('button', { name: 'Try again' })
    await expect(again).toBeVisible()
    await expect(chrome.getByText(heading)).toBeVisible()
    await expect(chrome.getByText(message)).toBeVisible()
    await expect(phoneScreen(chrome)).toHaveCount(0)
    await session.shot(`phone-${stage}`)
    const before = (await session.state()).preview.deviceSession
    await again.click()
    await expect
      .poll(async () => {
        const { deviceSession, device } = (await session.state()).preview
        return deviceSession !== before && /needs_setup|failed/.test(device.status)
      })
      .toBe(true)
    await chrome.getByRole('button', { name: 'Show the web page' }).click()
    await expect.poll(() => pageShown(session)).toBe(true)
    expect((await session.state()).preview.target).toBe('web')
  })
}

test('without its server, the server’s card has the canvas; the phone is back with it', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await onPhone(session)
  await chrome.evaluate(() => window.gui.stopDevServer())
  await expect(chrome.getByRole('button', { name: 'Start dev server' })).toBeVisible()
  await expect(phoneScreen(chrome)).toHaveCount(0)
  // Nor the picture a stopped web page leaves.
  expect((await session.state()).preview.still).toBeNull()
  expect((await app.evaluate(phone))?.opened).toHaveLength(1)
  await chrome.getByRole('button', { name: 'Start dev server' }).click()
  await expect(phoneScreen(chrome)).toBeVisible({ timeout: 60_000 })
  await expect.poll(async () => (await app.evaluate(phone))?.opened).toHaveLength(2)
})

test('a phone isn’t started before the app is, chosen or remembered', async ({ launch }) => {
  const env = { GUI_E2E_DEVICE: '1' }
  const session = await launch({ fixture: 'vite', trusted: false, open: 'recent', env })
  await session.declineConsentDialogs()
  const { app, chrome } = session
  const { root } = session.fixture
  await chrome.evaluate((path) => window.gui.openRecent(path), root)
  await session.consentCard()
  const preview = async () => (await session.state()).preview
  const waiting = { target: 'iphone', device: { status: 'off' }, deviceSession: null }
  await chrome.evaluate(() => window.gui.setPreviewTarget('iphone'))
  await expect.poll(preview).toMatchObject(waiting)

  const { activeTab } = await session.state()
  await chrome.evaluate((path) => window.gui.openRecent(path), root)
  await expect.poll(async () => (await session.state()).activeTab).not.toBe(activeTab)
  const { id } = await session.consentCard()
  await expect.poll(preview).toMatchObject(waiting)
  expect(await app.evaluate(phone)).toBeNull()

  await chrome.evaluate((card) => window.gui.agreeToStart(card), id)
  await expect.poll(() => status(session), { timeout: 60_000 }).toBe('running')
  await expect(phoneScreen(chrome)).toBeVisible()
  const { url } = (await session.state()).devServer
  await expect.poll(async () => (await app.evaluate(phone))?.opened).toEqual([url])
})

test('an H.264 screen is drawn', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await onPhone(session)
  // A real stream, encoded here: red, then green.
  const packets = await chrome.evaluate(async () => {
    const config = { codec: 'avc1.42e01f', width: 320, height: 640, avc: { format: 'annexb' } }
    const options = { ...config, latencyMode: 'realtime' } as VideoEncoderConfig
    if (!(await VideoEncoder.isConfigSupported(options)).supported) return null
    const out: { data: number[]; key: boolean }[] = []
    const encoder = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        out.push({ data: [...data], key: chunk.type === 'key' })
      },
      error: (error) => console.error(error),
    })
    encoder.configure(options)
    const canvas = new OffscreenCanvas(320, 640)
    const context = canvas.getContext('2d')
    if (!context) return null
    for (const [n, color] of ['red', 'red', 'lime', 'lime'].entries()) {
      context.fillStyle = color
      context.fillRect(0, 0, 320, 640)
      const frame = new VideoFrame(canvas, { timestamp: n * 100_000 })
      encoder.encode(frame, { keyFrame: n === 0 })
      frame.close()
    }
    await encoder.flush()
    encoder.close()
    return out
  })
  test.skip(!packets, 'No H.264 encoder here')
  await app.evaluate(async (_electron, packets) => {
    const device = (
      globalThis as unknown as {
        guiFakeDevice: { timer: NodeJS.Timeout; on: { frame(frame: unknown): void } }
      }
    ).guiFakeDevice
    clearInterval(device.timer)
    for (const { data, key } of packets ?? []) {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const config = key ? { codec: 'avc1.42e01f', width: 320, height: 640 } : undefined
      device.on.frame({ kind: 'h264', data: new Uint8Array(data), key, config })
    }
  }, packets)
  const pixel = () =>
    phoneScreen(chrome).evaluate((el) => {
      const canvas = el as HTMLCanvasElement
      const [red = 0, green = 0] = canvas.getContext('2d')?.getImageData(100, 100, 1, 1).data ?? []
      return { width: canvas.width, green: green > 200 && red < 60 }
    })
  await expect.poll(pixel).toEqual({ width: 320, green: true })
})

test('a screen that can’t be decoded fails, and can be tried again', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await onPhone(session)
  await app.evaluate(async () => {
    const device = (
      globalThis as unknown as {
        guiFakeDevice: { timer: NodeJS.Timeout; on: { frame(frame: unknown): void } }
      }
    ).guiFakeDevice
    clearInterval(device.timer)
    const config = { codec: 'avc1.000000', width: 320, height: 640 }
    for (let n = 0; n < 3; n++) {
      device.on.frame({ kind: 'h264', data: new Uint8Array([n]), key: true, config })
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })
  await expect(chrome.getByText('Gui couldn’t draw the iPhone’s screen. Try again.')).toBeVisible()
  expect((await session.state()).preview.device).toMatchObject({ reason: 'stream_failed' })
  await expect(phoneScreen(chrome)).toHaveCount(0)
  await chrome.getByRole('button', { name: 'Try again' }).click()
  await expect(phoneScreen(chrome)).toBeVisible()
})

const said = (result: ToolResult) => result.content.map((item) => item.text ?? '').join('\n')

/** A PNG's size, from its header. */
function pngSize(file: string) {
  const png = readFileSync(file)
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

test('the agent sees and uses the phone, and its page tools say so', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app } = session
  await onPhone(session)
  await installToolAgent(session)
  const file = join(session.fixture.base, 'phone.png')
  const [viewport, early, shot, tap, drag, type, home, snapshot, click, opened] = await ask(
    session,
    [
      { context: 'The user is viewing the preview' },
      { name: 'preview_click', args: { x: 5, y: 5 } },
      { name: 'preview_screenshot', save: file },
      { name: 'preview_click', args: { x: 120, y: 340 } },
      { name: 'preview_scroll', args: { deltaY: 200, x: 390, y: 800 } },
      { name: 'preview_type', args: { text: 'hello' } },
      { name: 'preview_press', args: { key: 'Home' } },
      { name: 'preview_snapshot' },
      { name: 'preview_click', args: { selector: 'h1' } },
      { name: 'preview_navigate', args: { path: '/pricing' } },
    ],
  )
  expect(said(viewport)).toContain('on an iPhone (390×844 points)')
  expect(said(early)).toContain('Take preview_screenshot first')
  expect(said(shot)).toContain('780×1688 image')
  expect(pngSize(file)).toEqual({ width: 780, height: 1688 })
  expect([tap, drag, type, home, opened].map((result) => result.isError ?? false)).toEqual(
    new Array(5).fill(false),
  )
  for (const result of [snapshot, click]) {
    expect(result.isError).toBe(true)
    expect(said(result)).toContain("The preview is on an iPhone, where this doesn't work")
  }
  const told = await app.evaluate(lines)
  expect(told.slice(0, 3)).toEqual(['down 120,340', 'up 120,340', 'down 390,800'])
  expect(told.slice(-3)).toEqual(['up 390,600', 'text hello', 'key'])
  await expect
    .poll(async () => ((await app.evaluate(phone))?.opened as string[] | undefined)?.at(-1))
    .toMatch(/\/pricing$/)
})

test('Screenshot is of the phone', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome, chat } = session
  await onPhone(session)
  const file = join(session.fixture.base, 'saved.png')
  await app.evaluate(({ dialog }, filePath) => {
    Object.assign(dialog, { showSaveDialog: async () => ({ canceled: false, filePath }) })
  }, file)
  const button = chrome.getByRole('button', { name: 'Screenshot', exact: true })
  const offered = await chooseFromButtonMenu(app, button, 'Save Screenshot…')
  expect(offered).toEqual(['Copy Screenshot', 'Save Screenshot…', 'Attach to Chat'])
  await expect.poll(() => existsSync(file)).toBe(true)
  await expect.poll(() => readFileSync(file).length).toBeGreaterThan(100)
  expect(pngSize(file)).toEqual({ width: 780, height: 1688 })
  await chooseFromButtonMenu(app, button, 'Attach to Chat')
  await expect(chat.getByRole('img', { name: /fixture|vite/i }).first()).toBeVisible()
})

test('an area dragged in design mode goes to the chat, and the phone gets none of it', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await onPhone(session)
  const select = chrome.getByRole('button', { name: 'Design mode', exact: true })
  const overlay = chrome.locator('[data-device-pick]')
  const selecting = async () => (await session.state()).preview.selecting
  const picked = async () => (await session.chatSnapshot()).meta.selection

  await select.click()
  await expect(overlay).toBeFocused()
  await expect(overlay).toContainText('Drag for a screenshot')
  await expect(overlay).not.toContainText('Click')
  const box = await overlay.boundingBox()
  if (!box) throw new Error('No overlay')
  const scale = box.width / 390
  const pickRadius = await overlay.evaluate((el) =>
    parseFloat(getComputedStyle(el).borderTopLeftRadius),
  )
  expect(Math.abs(pickRadius - IPHONE_CORNER_RADIUS_PT * scale)).toBeLessThanOrEqual(1)

  // A click and the wheel do nothing; Esc mid-drag lets go of the area, then ends it.
  await chrome.mouse.click(box.x + 60, box.y + 100)
  await chrome.mouse.wheel(0, 80)
  await chrome.keyboard.press('a')
  await chrome.mouse.move(box.x + 60, box.y + 100)
  await chrome.mouse.down()
  await chrome.mouse.move(box.x + 160, box.y + 200)
  await expect(chrome.locator('[data-dragged-area]')).toBeVisible()
  // The dimmed scrim clips to the phone's rounded corners, while the size label stays unclipped.
  expect(
    await chrome.locator('[data-dragged-area]').evaluate((el) => {
      const clip = el.parentElement
      if (!clip) return null
      const style = getComputedStyle(clip)
      return { overflow: style.overflow, radius: parseFloat(style.borderTopLeftRadius) }
    }),
  ).toMatchObject({ overflow: 'hidden' })
  expect(
    await chrome.locator('[data-device-pick] [data-label]').evaluate((el) => {
      const parent = el.parentElement
      return parent ? getComputedStyle(parent).overflow : null
    }),
  ).toBe('visible')
  await session.shot('phone-area')
  await chrome.keyboard.press('Escape')
  await expect(chrome.locator('[data-dragged-area]')).toHaveCount(0)
  await chrome.mouse.up()
  expect(await selecting()).toBe(true)
  await chrome.keyboard.press('Escape')
  await expect.poll(selecting).toBe(false)
  await expect(overlay).toHaveCount(0)
  expect(await picked()).toEqual([])

  await chrome.evaluate(() => window.gui.toggleSelect())
  await expect(overlay).toBeVisible()
  await chrome.mouse.move(box.x + 50, box.y + 60)
  await chrome.mouse.down()
  await chrome.mouse.move(box.x + 100, box.y + 100)
  await chrome.mouse.move(box.x + 150, box.y + 140)
  await chrome.mouse.up()
  await expect.poll(picked).toHaveLength(1)
  const [area] = await picked()
  expect(area).toMatchObject({
    kind: 'region',
    phone: 'iPhone',
    viewport: { width: 390, height: 844 },
    container: null,
  })
  for (const [value, wanted] of [
    [area?.rect.x, 50 / scale],
    [area?.rect.y, 60 / scale],
    [area?.rect.width, 100 / scale],
    [area?.rect.height, 80 / scale],
  ])
    expect(Math.abs((value ?? NaN) - (wanted ?? NaN))).toBeLessThanOrEqual(2)
  expect(area?.screenshot).toMatch(/^data:image\/png/)
  expect(await selecting()).toBe(true)
  expect(await app.evaluate(lines)).toEqual([])

  // Gone with the phone; on the web page it's the page's own.
  await chooseFromButtonMenu(app, viewportButton(chrome), 'Desktop')
  await expect.poll(() => pageShown(session)).toBe(true)
  expect(await selecting()).toBe(false)
  await chooseFromButtonMenu(app, viewportButton(chrome), 'iPhone')
  await expect.poll(() => status(session)).toBe('running')

  // The turn says what the area is, and its "after" is the phone's screen there.
  await installToolAgent(session)
  const [context] = await ask(session, [
    { context: '<selected_area_' },
    { css: 'body { color: red }' },
  ])
  expect(said(context as ToolResult)).toContain("of the iPhone's screen")
  await expect
    .poll(async () => (await session.chatSnapshot()).turns.at(-1)?.preview?.after ?? '', {
      timeout: 20_000,
    })
    .toMatch(/^data:image/)
})

test('the agent can switch the preview between web and iPhone with preview_device', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', env: { GUI_E2E_DEVICE: '1' } })
  const { app, chrome } = session
  await session.waitForPreview()
  await installToolAgent(session)
  const file = join(session.fixture.base, 'agent-phone.png')

  const [before, toPhone, shot, toWeb] = await ask(session, [
    { name: 'preview_device' },
    { name: 'preview_device', args: { target: 'iphone' } },
    { name: 'preview_screenshot', save: file },
    { name: 'preview_device', args: { target: 'web' } },
  ])

  expect(before.isError).not.toBe(true)
  expect(said(before)).toContain('web page')

  expect(toPhone.isError).not.toBe(true)
  expect(said(toPhone)).toContain('Fake iPhone')
  expect(said(toPhone)).toContain('FAKE-UDID')
  expect(said(toPhone)).toContain('390×844 points')

  expect(shot.isError).not.toBe(true)
  expect(said(shot)).toContain('780×1688 image')
  expect(pngSize(file)).toEqual({ width: 780, height: 1688 })

  expect(toWeb.isError).not.toBe(true)
  expect(said(toWeb)).toContain('Switched the preview back to the web page.')
  await expect.poll(() => pageShown(session)).toBe(true)
  await expect(phoneScreen(chrome)).toHaveCount(0)
  expect((await app.evaluate(phone))?.disposed).toBe(true)
  expect((await session.state()).preview).toMatchObject({
    target: 'web',
    device: { status: 'off' },
    deviceSession: null,
  })
})

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** Expo's API, with an Expo Go for SDK 58 that stops half way until `finish`. */
async function fakeExpoGo(folder: string) {
  const bundle = join(folder, 'bundle')
  const archive = join(folder, 'Expo-Go-58.0.7.tar.gz')
  mkdirSync(bundle, { recursive: true })
  const info = { CFBundleIdentifier: 'host.exp.Exponent', CFBundleShortVersionString: '58.0.7' }
  const keys = Object.entries({ ...info, CFBundleExecutable: 'Expo Go' })
  writeFileSync(
    join(bundle, 'Info.plist'),
    `<plist version="1.0"><dict>${keys.map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join('')}</dict></plist>`,
  )
  writeFileSync(join(bundle, 'Expo Go'), 'binary')
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', bundle, '.'])
  const bytes = readFileSync(archive)
  const asked: string[] = []
  let finish!: () => void
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  const api = { up: true, asked, finish, versions: '', close: () => {} }
  const server = createServer(async ({ url = '' }, response) => {
    asked.push(url)
    if (!api.up) return void response.destroy()
    if (url === '/versions') {
      const { origin } = new URL(api.versions)
      const iosClientUrl = `${origin}/Expo-Go-58.0.7.tar.gz`
      const sdkVersions = { '58.0.0': { iosClientUrl, iosClientVersion: '58.0.7' } }
      return void response.end(JSON.stringify({ data: { sdkVersions } }))
    }
    const half = Math.ceil(bytes.length / 2)
    response.setHeader('content-length', bytes.length)
    response.write(bytes.subarray(0, half))
    await finished
    response.end(bytes.subarray(half))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  api.versions = `http://127.0.0.1:${(server.address() as AddressInfo).port}/versions`
  api.close = () => {
    server.closeAllConnections()
    server.close()
  }
  return api
}

test.describe('an Expo project', () => {
  // Expo Go is a Mac's: its version is read with macOS's own tool.
  test.skip(process.platform !== 'darwin', 'Expo projects are on an iPhone, on a Mac')

  test('opens on the iPhone in Expo Go, and the web page stays the user’s choice', async ({
    launch,
  }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions, CI: '1' }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { app, chrome, fixture } = session
    writeFakeExpo(fixture)
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)

    // Nothing to choose; its card says what it's getting.
    await expect(chrome.getByText(/Getting Expo Go… (49|50|51|52)%/)).toBeVisible({
      timeout: 60_000,
    })
    await session.shot('expo-go')
    expect(await app.evaluate(phone)).toMatchObject({ opened: [], launched: [] })
    api.finish()
    await expect(phoneScreen(chrome)).toBeVisible()

    const state = await session.state()
    const { port } = new URL(state.devServer.url ?? '')
    expect(state.project?.devCommand).toBe('npx expo start --localhost')
    expect(state.devServer.command).toBe(`npx expo start --localhost --port ${port}`)
    const started = await (await fetch(`http://127.0.0.1:${port}/started`)).json()
    expect(started).toEqual({
      args: ['start', '--localhost', '--port', port],
      env: {
        BROWSER: 'none',
        EXPO_UNSTABLE_HEADLESS: '1',
        EXPO_NO_TELEMETRY: '1',
        NODE_OPTIONS: '--dns-result-order=ipv4first',
      },
      tty: true,
    })
    const launched = async () =>
      (await app.evaluate(phone))?.launched as {
        app: { id: string; version: string; path: string }
        args: string[]
      }[]
    expect(await launched()).toHaveLength(1)
    const [first] = await launched()
    expect(first?.app).toMatchObject({ id: 'host.exp.Exponent', version: '58.0.7' })
    expect(first?.app.path).toBe(join(fixture.userData, 'expo-go', '58-58.0.7.app'))
    expect(first?.args.slice(0, 2)).toEqual(['--initialUrl', `exp://127.0.0.1:${port}`])
    // Its web page, a build of its own, isn't loaded behind it.
    expect(state.preview).toMatchObject({ target: 'iphone', url: null, visible: false })

    await chrome.getByRole('button', { name: 'Reload preview' }).click()
    await expect.poll(async () => (await launched()).length).toBe(2)
    await expect(phoneScreen(chrome)).toBeVisible()

    await installToolAgent(session)
    const [viewport, opened, elsewhere] = await ask(session, [
      { context: 'The user is viewing the preview' },
      { name: 'preview_navigate', args: { path: '/explore?a=1' } },
      { name: 'preview_navigate', args: { path: 'https://example.com/' } },
    ])
    expect(said(viewport)).toContain('Expo app running natively in Expo Go')
    expect(opened.isError ?? false).toBe(false)
    expect(elsewhere.isError).toBe(true)
    await expect
      .poll(async () => (await launched()).at(-1)?.args[1])
      .toBe(`exp://127.0.0.1:${port}/--/explore?a=1`)

    // The web page, once it's chosen, and the next time.
    await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
    await expect.poll(() => pageShown(session)).toBe(true)
    const { activeTab } = await session.state()
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect.poll(async () => (await session.state()).activeTab).not.toBe(activeTab)
    await chrome.evaluate((tab) => window.gui.closeTab(tab), activeTab)
    await expect
      .poll(async () => (await session.state()).preview, { timeout: 60_000 })
      .toMatchObject({ target: 'web', visible: true })
    expect(api.asked).toEqual(['/versions', '/Expo-Go-58.0.7.tar.gz'])
    api.close()
  })

  test('a click in design mode picks the view there, with its component and line', async ({
    launch,
  }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    api.finish()
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions, CI: '1' }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { app, chrome, fixture } = session
    writeFakeExpo(fixture)
    const card = `${realpathSync(fixture.root)}/Card.js`
    writeFileSync(
      card,
      'export const Card = () => (\n  <View>\n    <Text>Hello</Text>\n  </View>\n)\n',
    )
    let port = 0
    const metro = await fakeMetro('Fake phone', () => port)
    writeFileSync(join(fixture.root, 'metro-port'), String(metro.port))
    const box = [40, 100, 200, 50]
    const text = {
      ...{ name: 'Text', owner: 'Card', current: true, text: 'Hello' },
      ...{ frames: framesOf(1), box },
    }
    metro.places = { 1: [card, 3, 5] }
    metro.found = [[text]]
    metro.started = Date.now() + 5
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect(phoneScreen(chrome)).toBeVisible({ timeout: 60_000 })
    port = Number(new URL((await session.state()).devServer.url ?? '').port)

    const overlay = chrome.locator('[data-device-pick]')
    const outlined = chrome.locator('[data-device-pick] [data-outline="picked"]')
    const picked = async () => (await session.chatSnapshot()).meta.selection
    const failed = async () => (await session.chatSnapshot()).meta.selectionError
    const on = async () => {
      await chrome.evaluate(() => window.gui.toggleSelect())
      await expect(overlay).toContainText('Click a view')
      const at = await overlay.boundingBox()
      if (!at) throw new Error('No overlay')
      return { at, scale: at.width / 390 }
    }
    const { at, scale } = await on()
    const click = () => chrome.mouse.click(at.x + 60 * scale, at.y + 120 * scale)
    await expect
      .poll(
        async () => {
          if (!(await picked()).length) await click()
          return picked()
        },
        { intervals: [1000], timeout: 20_000 },
      )
      .toHaveLength(1)
    const [view] = await picked()
    expect(view).toMatchObject({
      kind: 'element',
      phone: 'iPhone',
      tag: 'Text',
      text: 'Hello',
      componentStack: ['Card'],
      source: { file: 'Card.js', line: 3, column: 5 },
      rect: { x: 40, y: 100, width: 200, height: 50 },
      viewport: { width: 390, height: 844 },
    })
    expect(view?.screenshot).toMatch(/^data:image\/png/)
    const outline = await outlined.boundingBox()
    for (const [value, wanted] of [
      [outline?.x, at.x + 40 * scale],
      [outline?.y, at.y + 100 * scale],
      [outline?.width, 200 * scale],
      [outline?.height, 50 * scale],
    ])
      expect(Math.abs((value ?? NaN) - (wanted ?? NaN))).toBeLessThanOrEqual(1)
    await expect(outlined).toHaveText('1')
    // Its marker in the message box names its component, file and line.
    const marker = session.chat.locator('[data-pick-number="1"]')
    await expect(marker).toContainText('Text')
    await expect(marker).toHaveAttribute('title', 'Text “Hello”\nCard · Card.js:3')
    await session.shot('phone-view')
    // The app got none of it, and picking goes on: a click there again drops it.
    expect(await app.evaluate(lines)).toEqual([])
    expect((await session.state()).preview.selecting).toBe(true)
    await click()
    await expect.poll(picked).toEqual([])
    await expect(outlined).toHaveCount(0)

    // A view that can't be told is picked as an area; none at all, and that's said.
    metro.found = [[{ ...text, frames: framesOf() }]]
    await click()
    await expect.poll(picked).toHaveLength(1)
    expect((await picked())[0]).toMatchObject({ kind: 'region', phone: 'iPhone' })
    metro.found = []
    await click()
    await expect.poll(failed).toBe('Gui couldn’t find that view. Drag an area instead.')
    expect(await picked()).toHaveLength(1)
    await session.shot('phone-view-none')

    // The user's own debugger takes the app's place for one; Gui leaves it to it.
    metro.kick('[NEW_DEBUGGER_OPENED] New debugger opened for the same app instance')
    const { connections } = metro
    await expect
      .poll(async () => {
        await click()
        return failed()
      })
      .toContain('Another debugger is connected to the app')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(metro.connections).toBe(connections)

    // The app opened again, it's Gui's to ask; and the agent gets what was picked.
    metro.found = [[text]]
    const launches = async () =>
      ((await app.evaluate(phone))?.launched as unknown[] | undefined)?.length
    const before = await launches()
    await chrome.keyboard.press('Escape')
    await chrome.evaluate(() => window.gui.reload())
    await expect.poll(launches).toBe((before ?? 0) + 1)
    await expect(phoneScreen(chrome)).toBeVisible()
    await on()
    await expect
      .poll(
        async () => {
          if ((await picked()).length < 2) await click()
          return picked()
        },
        { intervals: [1000], timeout: 20_000 },
      )
      .toHaveLength(2)
    await installToolAgent(session)
    const [context] = await ask(session, [{ context: '<selected_element_' }])
    expect(said(context as ToolResult)).toContain('Source: Card.js:3:5')

    // A view looked for afresh, which takes a while, is nobody's once picking ends, and holds
    // up nothing after it.
    metro.sources = [`${realpathSync(fixture.root)}/app?ctx=1f2e3d`]
    const lookAfresh = async () => {
      const launched = await launches()
      writeFileSync(card, `${readFileSync(card, 'utf8')}// ${Math.random()}\n`)
      await click()
      await expect.poll(launches).toBe((launched ?? 0) + 1)
    }
    const { length: had } = await picked()
    await lookAfresh()
    await chrome.keyboard.press('Escape')
    await on()
    await chrome.mouse.move(at.x + 20, at.y + 20)
    await chrome.mouse.down()
    await chrome.mouse.move(at.x + 120, at.y + 120, { steps: 5 })
    await chrome.mouse.up()
    await expect.poll(async () => (await picked()).length).toBe(had + 1)
    expect((await picked()).at(-1)).toMatchObject({ kind: 'region' })
    await lookAfresh()
    await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(await failed()).toBeNull()
    expect(await picked()).toHaveLength(had + 1)
    await chrome.evaluate(() => window.gui.setPreviewTarget('iphone'))
    await expect(phoneScreen(chrome)).toBeVisible({ timeout: 60_000 })
    // With the server, the connection to its debugger goes.
    await chrome.evaluate(() => window.gui.stopDevServer())
    const { length } = metro.asked
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(metro.asked.length).toBe(length)
    metro.stop()
    api.close()
  })

  test('starts with its own script, steps and environment', async ({ launch }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    api.finish()
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { chrome, fixture } = session
    const script = 'APP_VARIANT=development expo start --clear'
    writeFakeExpo(fixture, script)
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect(phoneScreen(chrome)).toBeVisible({ timeout: 60_000 })
    const { project, devServer } = await session.state()
    const { port } = new URL(devServer.url ?? '')
    expect(project).toMatchObject({
      devCommand: 'npm run start -- --localhost',
      devScript: script,
    })
    expect(devServer.command).toBe(`npm run start -- --localhost --port ${port}`)
    expect(await (await fetch(`http://127.0.0.1:${port}/started`)).json()).toMatchObject({
      args: ['start', '--clear', '--localhost', '--port', port],
      env: { APP_VARIANT: 'development', BROWSER: 'none', EXPO_UNSTABLE_HEADLESS: '1' },
    })
    expect(existsSync(join(fixture.root, 'pre-ran'))).toBe(true)
    api.close()
  })

  test('starts where its own script says', async ({ launch }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    api.finish()
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { app, chrome, fixture } = session
    const port = await freePort()
    writeFakeExpo(fixture, `expo start --lan --port ${port}`)
    // Another's server there.
    const other = createServer((_request, response) => response.end('<h1>Another</h1>'))
    await new Promise<void>((resolve) => other.listen(port, '127.0.0.1', resolve))
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    const taken = `Port ${port} is in use. Stop what is using it, or take the port out of the start script.`
    await expect
      .poll(async () => (await session.state()).devServer, { timeout: 30_000 })
      .toMatchObject({ status: 'exited', errorLine: taken })
    await session.shot('expo-port-taken')
    expect(existsSync(join(fixture.root, 'pre-ran'))).toBe(false)
    other.closeAllConnections()
    await new Promise((resolve) => other.close(resolve))
    await chrome.evaluate(() => window.gui.restartDevServer())
    await expect(phoneScreen(chrome)).toBeVisible({ timeout: 60_000 })
    const { devServer } = await session.state()
    expect(devServer.command).toBe('npm run start')
    expect(new URL(devServer.url ?? '').port).toBe(String(port))
    expect((await app.evaluate(phone))?.launched).toMatchObject([
      { args: expect.arrayContaining([`exp://127.0.0.1:${port}`]) },
    ])
    api.close()
  })

  test('is a web project when its start command serves something else', async ({
    launch,
  }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { chrome, fixture } = session
    writeFakeExpo(fixture)
    const book = `require('node:http').createServer((_request, response) => {
      response.setHeader('content-type', 'text/html')
      response.end('<!doctype html><h1>' + process.env.EXPO_UNSTABLE_HEADLESS + '</h1>')
    }).listen(0, '127.0.0.1', function () { console.log('http://localhost:' + this.address().port) })`
    writeFileSync(join(fixture.root, 'storybook.js'), book)
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect(chrome.getByText(/Getting Expo Go… \d+%/)).toBeVisible({ timeout: 60_000 })
    await chrome.evaluate(() => window.gui.setStartCommand({ command: 'node storybook.js' }))
    await expect.poll(() => pageShown(session), { timeout: 30_000 }).toBe(true)
    const { project, preview } = await session.state()
    expect(project?.expo).toBeNull()
    expect(preview).toMatchObject({ target: 'web', visible: true })
    expect(await (await fetch(preview.url ?? '')).text()).toContain('undefined')
    await installToolAgent(session)
    const [viewport] = await ask(session, [{ context: 'The user is viewing the preview' }])
    expect(said(viewport as ToolResult)).not.toContain('Expo')
    api.close()
  })

  test('without a connection says so, and tries again', async ({ launch }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    api.up = false
    api.finish()
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { chrome, fixture } = session
    writeFakeExpo(fixture)
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect(
      chrome.getByText('Gui couldn’t get Expo Go: check your internet connection and try again.'),
    ).toBeVisible({ timeout: 60_000 })
    api.up = true
    await chrome.getByRole('button', { name: 'Try again' }).click()
    await expect(phoneScreen(chrome)).toBeVisible()
    api.close()
  })

  test('closed while it downloads, the download ends', async ({ launch }, testInfo) => {
    const api = await fakeExpoGo(testInfo.outputPath('expo-go'))
    const env = { GUI_E2E_DEVICE: '1', GUI_E2E_EXPO_VERSIONS: api.versions }
    const session = await launch({ fixture: 'vite', open: 'recent', env })
    const { chrome, fixture } = session
    writeFakeExpo(fixture)
    await chrome.evaluate((path) => window.gui.openRecent(path), fixture.root)
    await expect(chrome.getByText(/Getting Expo Go… \d+%/)).toBeVisible({ timeout: 60_000 })
    await chrome.evaluate(() => window.gui.setPreviewTarget('web'))
    await expect.poll(() => pageShown(session), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => readdirSync(join(fixture.userData, 'expo-go'))).toEqual([])
    api.close()
  })
})
