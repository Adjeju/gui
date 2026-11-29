import type { Page } from '@playwright/test'
import { WHEEL_PAUSE_MS } from '../src/renderer/src/app/device-view'
import type { DeviceInput } from '../src/shared/device'
import { chooseFromButtonMenu } from './helpers/menus'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// The phone preview's core (main/device/) with the fake phone: choosing it in place of the web
// page, its frames on a port of their own, input back to it, and the choice kept per project.

/** Runs in main: what the fake phone was asked to do. */
function phone() {
  const device = (globalThis as { guiFakeDevice?: Record<string, unknown> }).guiFakeDevice
  return device ? { opened: device.opened, inputs: device.inputs, disposed: device.disposed } : null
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
  await expect
    .poll(async () => (await app.evaluate(phone))?.opened)
    .toEqual([expect.stringMatching(/^http:\/\/(127\.0\.0\.1|\[::1\]):/)])
  expect(url).not.toBeNull()

  // More than main sends unanswered, so the answers are heard.
  expect(await chrome.evaluate(frames, 8)).toEqual({ width: 390, height: 844, bytes: true })

  const id = (await state()).preview.deviceSession ?? ''
  await chrome.evaluate((id) => {
    window.gui.deviceInput(id, { kind: 'key', key: 'home' })
    window.gui.deviceInput('another', { kind: 'key', key: 'lock' })
    window.gui.deviceInput(id, { kind: 'rotate', to: 'landscape' })
  }, id)
  await expect
    .poll(async () => (await app.evaluate(phone))?.inputs)
    .toEqual([
      { kind: 'key', key: 'home' },
      { kind: 'rotate', to: 'landscape' },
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

  // Within the canvas, at the screen's own shape, no larger than its points.
  const box = await phoneScreen(chrome).boundingBox()
  const canvas = await chrome.locator('main').boundingBox()
  if (!box || !canvas) throw new Error('No phone on screen')
  expect(box.width).toBeLessThanOrEqual(390)
  expect(box.width / box.height).toBeCloseTo(780 / 1688, 2)
  expect(box.y + box.height).toBeLessThanOrEqual(canvas.y + canvas.height)
  expect(Math.abs(box.x + box.width / 2 - (canvas.x + canvas.width / 2))).toBeLessThanOrEqual(1)

  // The page's own tools are off; Reload opens the app on the phone again.
  for (const name of ['Rulers', 'Design mode', 'Screenshot', 'Record preview'])
    await expect(chrome.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
  await expect(chrome.getByLabel('App address')).toHaveJSProperty('readOnly', true)
  await chrome.evaluate(() => window.gui.toggleSelect())
  expect((await session.state()).preview.selecting).toBe(false)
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
