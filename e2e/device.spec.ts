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
