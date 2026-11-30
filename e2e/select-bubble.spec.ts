import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { type AgentId, CUSTOM_AGENT_PREFIX, type PanelCorner, type Rect } from '../src/shared/types'
import { electronExecutable, sleep, waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

// While the user picks an element, the floating chat panel shrinks to a bubble at its
// anchored corner (bottom-right unless it was moved) so it doesn't cover the page, and comes
// back as it was afterwards.

/** What Playwright passes to `app.evaluate` callbacks. */
type ElectronModule = typeof import('electron/main')

/** Transparent margin around the floating panel's view (SHADOW in window.ts). */
const SHADOW = 18
/** Space the panel keeps from the canvas's edges in its corner (PANEL_MARGIN in tab.ts). */
const PANEL_MARGIN = 12
/** The bubble's view: the 44px bubble (BUBBLE in window.ts) and its shadow margin. */
const BUBBLE_VIEW = 44 + SHADOW * 2
const SELECTOR = 'button.counter'

interface Views {
  chat: Rect
  chatVisible: boolean
  preview: Rect
  /** The preview mid-morph, resizing on its way (preview-morph.ts) */
  morphing: boolean
}

/** Runs in main: the chat and preview views of the first window. */
function views({ BrowserWindow, WebContentsView }: ElectronModule): Views | null {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return null
  const children = win.contentView.children.filter(
    (child): child is InstanceType<typeof WebContentsView> => child instanceof WebContentsView,
  )
  const chat = children.find((view) => view.webContents.getURL().endsWith('/chat.html'))
  const preview = children.find((view) => /^https?:\/\//.test(view.webContents.getURL()))
  if (!chat || !preview) return null
  const morphing = (globalThis as { guiMorphing?: Set<number> }).guiMorphing?.size ?? 0
  return {
    chat: chat.getBounds(),
    chatVisible: chat.getVisible(),
    preview: preview.getBounds(),
    morphing: morphing > 0,
  }
}

/**
 * Waits for the visible chat view's bounds to satisfy `check`, outside a morph of the preview's
 * layout (mid-morph the preview resizes on its way, and a docked chat slides in).
 */
function chatWhere(session: GuiSession, label: string, check: (chat: Rect) => boolean) {
  return waitFor(async () => {
    const layout = await session.app.evaluate(views)
    const settled = layout !== null && !layout.morphing
    return settled && layout.chatVisible && check(layout.chat) ? layout : null
  }, label)
}

const isBubble = (chat: Rect) => chat.width === BUBBLE_VIEW && chat.height === BUBBLE_VIEW

const BOTTOM_LEFT: PanelCorner = { x: 'left', y: 'bottom' }
/** These start from the bottom-left corner (new windows default to the bottom-right). */
const BOTTOM_LEFT_PREFS = { chatCorner: BOTTOM_LEFT }

/** The bubble's view: in the anchored corner of where the panel's view is. */
const bubbleAt = (panel: Rect, corner = BOTTOM_LEFT): Rect => ({
  x: corner.x === 'left' ? panel.x : panel.x + panel.width - BUBBLE_VIEW,
  y: corner.y === 'top' ? panel.y : panel.y + panel.height - BUBBLE_VIEW,
  width: BUBBLE_VIEW,
  height: BUBBLE_VIEW,
})

/** The visible panel: its view without the shadow margin. */
const inner = (view: Rect): Rect => ({
  x: view.x + SHADOW,
  y: view.y + SHADOW,
  width: view.width - SHADOW * 2,
  height: view.height - SHADOW * 2,
})

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

async function selecting(session: GuiSession, on: boolean) {
  const label = on ? 'design mode' : 'design mode to end'
  await waitFor(async () => (await session.state()).preview.selecting === on, label)
}

async function startSelecting(session: GuiSession) {
  await session.chrome.evaluate(() => window.gui.toggleSelect())
  await selecting(session, true)
}

/** Esc over the preview, as the user ends picking. */
async function pressEscape(session: GuiSession) {
  await (await session.pickPage()).keyboard.press('Escape')
  await selecting(session, false)
}

const showChat = (chat: Page) => chat.getByRole('button', { name: 'Show chat' })

/** A shot once the bubble's pop-in has finished (GUI_E2E_SHOTS=1). */
async function shot(session: GuiSession, name: string) {
  await sleep(300)
  await session.shot(name)
}

test('the floating chat is a bubble while picking and comes back as it was', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.waitForPreview()
  const preview = await session.previewPage()
  await expect(preview.locator(SELECTOR)).toBeVisible({ timeout: 30_000 })
  await session.expandChat()
  const panel = await chatWhere(session, 'the floating panel', (chat) => !isBubble(chat))

  // Picking: the view shrinks to the bubble at the panel's bottom-left corner.
  await startSelecting(session)
  await chatWhere(session, 'the bubble', isBubble)
  expect((await session.app.evaluate(views))?.chat).toEqual(bubbleAt(panel.chat))
  await expect(showChat(session.chat)).toBeVisible()
  await expect(showChat(session.chat)).toHaveAccessibleDescription('Exits design mode.')
  await shot(session, 'bubble-idle')

  // The toolbar's chat button hides the bubble and brings it back without ending the pick.
  await session.chrome.evaluate(() => window.gui.toggleChat())
  await waitFor(async () => !(await session.app.evaluate(views))?.chatVisible, 'a hidden chat')
  await session.chrome.evaluate(() => window.gui.toggleChat())
  await chatWhere(session, 'the bubble again', isBubble)
  expect((await session.state()).preview.selecting).toBe(true)

  // Esc: back exactly as it was.
  await pressEscape(session)
  const restored = await chatWhere(session, 'the panel again', (chat) => !isBubble(chat))
  expect(restored.chat).toEqual(panel.chat)
  await expect(showChat(session.chat)).toHaveCount(0)
  await expect(session.chat.getByRole('button', { name: 'Minimize' })).toHaveCount(0)
  await shot(session, 'bubble-restored')

  // Over the element to pick: the bubble leaves it uncovered, then the panel moves aside.
  // The panel rests in a corner, so the element goes under it: in the page, at the middle of
  // the panel as the window draws it.
  const middle = {
    x: panel.chat.x + panel.chat.width / 2 - panel.preview.x,
    y: panel.chat.y + panel.chat.height / 2 - panel.preview.y,
  }
  await preview.evaluate(({ x, y }) => {
    const covered = document.createElement('button')
    covered.id = 'covered'
    covered.textContent = 'Covered'
    covered.style.cssText = `position:fixed;left:${x - 60}px;top:${y - 20}px;width:120px;height:40px`
    document.body.append(covered)
  }, middle)
  const box = await preview.locator('#covered').boundingBox()
  if (!box) throw new Error('"#covered" has no layout box')
  const element = { ...box, x: panel.preview.x + box.x, y: panel.preview.y + box.y }
  expect(overlaps(inner(panel.chat), element)).toBe(true)
  await startSelecting(session)
  await chatWhere(session, 'the bubble over the panel', isBubble)
  const bubble = await session.app.evaluate(views)
  expect(bubble?.chat).toEqual(bubbleAt(panel.chat))
  expect(overlaps(inner(bubble?.chat ?? panel.chat), element)).toBe(false)
  await pressEscape(session)

  // Picked, the panel springs to the far side of the canvas, keeping its height and size.
  const selection = await session.pickElement('#covered')
  expect(selection.tag).toBe('button')
  const dodged = await chatWhere(
    session,
    'the panel against the right edge',
    (chat) =>
      !isBubble(chat) &&
      chat.x + chat.width - SHADOW === panel.preview.x + panel.preview.width - PANEL_MARGIN,
  )
  expect(overlaps(inner(dodged.chat), element)).toBe(false)
  expect(dodged.chat.width).toBe(panel.chat.width)
  expect(dodged.chat.height).toBe(panel.chat.height)
  expect(dodged.chat.y).toBe(panel.chat.y)
  await expect(showChat(session.chat)).toHaveCount(0)
  await shot(session, 'bubble-picked')
})

test('the bubble ends picking, docked stays put', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.waitForPreview()
  const panel = await chatWhere(session, 'the floating panel', (chat) => !isBubble(chat))

  // Clicking the bubble stops picking and brings the chat back as it was.
  await startSelecting(session)
  await chatWhere(session, 'the bubble', isBubble)
  expect((await session.app.evaluate(views))?.chat).toEqual(bubbleAt(panel.chat))
  await showChat(session.chat).click()
  await selecting(session, false)
  const shown = await chatWhere(session, 'the panel after the click', (chat) => !isBubble(chat))
  expect(shown.chat).toEqual(panel.chat)

  // As the sidebar beside the preview, the chat covers nothing and stays as it is.
  await session.chat.evaluate(() => window.gui.toggleDock())
  // In its place down the window's left side, once it has slid in.
  const docked = await chatWhere(
    session,
    'the sidebar',
    (chat) => chat.width === 380 && chat.x === 0 && chat.y === 0,
  )
  await startSelecting(session)
  await sleep(500)
  expect((await session.app.evaluate(views))?.chat).toEqual(docked.chat)
  await expect(showChat(session.chat)).toHaveCount(0)
  await pressEscape(session)
  expect((await session.app.evaluate(views))?.chat).toEqual(docked.chat)
})

/** Runs in main: whether the chat view has the keyboard. */
function chatFocused({ webContents }: ElectronModule) {
  return webContents
    .getAllWebContents()
    .some((wc) => wc.getURL().endsWith('/chat.html') && wc.isFocused())
}

test('a press in the page hides a floating chat not in use to its bubble', async ({ launch }) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.waitForPreview()
  const preview = await session.previewPage()
  const counter = preview.locator(SELECTOR)
  await expect(counter).toBeVisible({ timeout: 30_000 })
  const box = await chatWhere(session, 'the message box', (chat) => !isBubble(chat))

  // A press in the page: the empty chat hides to its bubble at its corner, and the page
  // keeps the keyboard.
  await counter.click()
  await chatWhere(session, 'the bubble', isBubble)
  expect((await session.app.evaluate(views))?.chat).toEqual(bubbleAt(box.chat))
  await expect(showChat(session.chat)).toHaveAccessibleDescription('')
  expect(await session.app.evaluate(chatFocused)).toBe(false)
  expect(await counter.evaluate((el) => el === document.activeElement)).toBe(true)

  // Clicking the bubble brings the panel back at the same corner.
  await showChat(session.chat).click()
  const panel = await chatWhere(session, 'the panel', (chat) => !isBubble(chat))
  expect(panel.chat.x).toBe(box.chat.x)
  expect(panel.chat.y + panel.chat.height).toBe(box.chat.y + box.chat.height)
  await expect(showChat(session.chat)).toHaveCount(0)

  // A draft in the message box keeps it open.
  const composer = session.chat.locator('[data-composer]')
  await composer.fill('Make the heading blue')
  await counter.click()
  await sleep(500)
  expect(isBubble((await session.app.evaluate(views))?.chat ?? panel.chat)).toBe(false)
  await expect(showChat(session.chat)).toHaveCount(0)
  await composer.fill('')

  // As the sidebar, it covers nothing and stays as it is.
  await session.chat.evaluate(() => window.gui.toggleDock())
  const docked = await chatWhere(
    session,
    'the sidebar',
    (chat) => chat.width === 380 && chat.x === 0 && chat.y === 0,
  )
  await counter.click()
  await sleep(500)
  expect((await session.app.evaluate(views))?.chat).toEqual(docked.chat)
  await expect(showChat(session.chat)).toHaveCount(0)
})

// A stand-in ACP agent (a small Node script) keeps a turn running, or asks a permission
// question, so the bubble's states show without an agent login or usage.

const AGENT: AgentId = `${CUSTOM_AGENT_PREFIX}Bubble`
/** Works until it's stopped. */
const WORK = 'SCENARIO=work Keep working'
/** Asks to run a command, which Ask mode leaves to the user, then ends. */
const ASK = 'SCENARIO=ask Clean the build folder'

const AGENT_SCRIPT = String.raw`
const write = (message) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}
const pending = new Map()
let lastId = 1000
let stop = null
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = ++lastId
    pending.set(id, resolve)
    write({ id, method, params })
  })

const prompt = async ({ sessionId, prompt }) => {
  const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  if (/SCENARIO=ask/.test(text)) {
    const toolCall = { toolCallId: 'clean-1', title: 'rm -rf build', kind: 'execute', status: 'pending' }
    write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } })
    const options = [
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    ]
    await ask('session/request_permission', { sessionId, toolCall, options })
    return { stopReason: 'end_turn' }
  }
  return new Promise((resolve) => {
    stop = () => resolve({ stopReason: 'cancelled' })
  })
}

const handle = (message) => {
  const { id, method, params } = message
  if (method === undefined) {
    const resolve = pending.get(id)
    pending.delete(id)
    resolve?.(message.result)
    return
  }
  if (method === 'session/cancel') {
    stop?.()
    stop = null
    return
  }
  if (id === undefined) return
  if (method === 'initialize') {
    return write({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  }
  if (method === 'session/new') {
    return write({ id, result: { sessionId: 'session-' + process.pid } })
  }
  if (method === 'session/prompt') {
    prompt(params).then(
      (result) => write({ id, result }),
      (error) => write({ id, error: { code: -32603, message: error.message } }),
    )
    return
  }
  write({ id, error: { code: -32601, message: 'Method not found' } })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
  }
})
`

/** Adds the stand-in to agents.json, waits for Gui to list it, selects it, and turns on Ask mode. */
async function useStandIn(session: GuiSession) {
  const script = join(session.fixture.base, 'bubble-agent.cjs')
  writeFileSync(script, AGENT_SCRIPT)
  const agents = {
    Bubble: { command: electronExecutable(), args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } },
  }
  writeFileSync(join(session.fixture.userData, 'agents.json'), JSON.stringify(agents))
  await session.chrome.evaluate(() => window.gui.checkAgents())
  const listed = async () => (await session.state()).agents.some((agent) => agent.id === AGENT)
  await waitFor(listed, 'the stand-in agent to be listed')
  await waitFor(async () => (await session.state()).project !== null, 'the project to open')
  await session.chrome.evaluate((id) => window.gui.setAgent(id), AGENT)
  const selected = async () => (await session.chatSnapshot()).meta.agentId === AGENT
  await waitFor(selected, 'the stand-in agent to be selected')
  // Auto mode allows every permission request, so Ask mode brings the question to the user.
  await session.chat.evaluate(() => window.gui.setAutoApprove(false))
  const asks = async () => !(await session.chatSnapshot()).meta.autoApprove
  await waitFor(asks, 'Ask mode')
}

const send = (chat: Page, text: string) =>
  chat.evaluate((message) => window.gui.send(message), text)

test('the bubble shows a running turn, and a permission card waits behind it', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.declineConsentDialogs()
  await useStandIn(session)
  await session.waitForPreview()
  const bubble = showChat(session.chat)

  // A running turn: the panel shows the conversation, and the bubble spins.
  expect(await send(session.chat, WORK)).toBe(true)
  const working = async () => (await session.chatSnapshot()).meta.status === 'working'
  await waitFor(working, 'the agent to be working')
  const panel = await chatWhere(session, 'the floating panel', (chat) => chat.height > 300)
  await startSelecting(session)
  await chatWhere(session, 'the bubble', isBubble)
  await expect(bubble).toHaveAccessibleDescription('The agent is working. Exits design mode.')
  await shot(session, 'bubble-running')
  await session.chat.evaluate(() => window.gui.cancel())
  expect((await session.waitForTurn(0)).turn.status).toBe('cancelled')
  await expect(bubble).toHaveAccessibleDescription('Exits design mode.')

  // A permission card while picking: a badge on the bubble, and the pick goes on.
  expect(await send(session.chat, ASK)).toBe(true)
  const waiting = async () => {
    const turn = (await session.chatSnapshot()).turns[1]
    return turn?.items.some((item) => item.kind === 'permission' && item.resolved === null)
  }
  await waitFor(waiting, 'the permission card')
  await expect(bubble).toHaveAccessibleDescription(
    'The agent is waiting for you. Exits design mode.',
  )
  await sleep(500)
  expect((await session.state()).preview.selecting).toBe(true)
  expect((await session.app.evaluate(views))?.chat).toEqual(bubbleAt(panel.chat))
  await shot(session, 'bubble-waiting')

  // Picking ends: the panel is back as it was, with the card.
  await pressEscape(session)
  const restored = await chatWhere(session, 'the panel with the card', (chat) => !isBubble(chat))
  expect(restored.chat).toEqual(panel.chat)
  await expect(session.chat.getByRole('button', { name: 'Don’t allow' })).toBeVisible()
  await shot(session, 'bubble-card')
  await session.chat.getByRole('button', { name: 'Don’t allow' }).click()
  expect((await session.waitForTurn(1)).turn.status).toBe('done')
})

test('the floating chat is its message box until there is a conversation, and again once the user is back in the app', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.declineConsentDialogs()
  await useStandIn(session)
  await session.waitForPreview()
  const panel = session.chat.locator('[data-chat-panel]')
  const showConversation = session.chat.getByRole('button', { name: 'Show conversation' })

  // No conversation: the message box alone, its view no taller than the box and its shadow,
  // in the panel's bottom-left corner. Nothing to show yet, so nothing offers to.
  await expect(panel).toHaveAttribute('data-collapsed', 'true')
  const boxHeight = await panel.evaluate((el) => Math.round(el.getBoundingClientRect().height))
  const box = await chatWhere(
    session,
    'the message box',
    (chat) => chat.height === boxHeight + SHADOW * 2,
  )
  expect(box.chat.x + SHADOW).toBe(box.preview.x + PANEL_MARGIN)
  expect(box.chat.y + box.chat.height - SHADOW).toBe(
    box.preview.y + box.preview.height - PANEL_MARGIN,
  )
  await expect(showConversation).toHaveCount(0)
  await session.shot('message-box')

  const heights = await panel.evaluateHandle((el) => {
    const samples = { heights: new Set<string>(), clips: 0 }
    const observer = new MutationObserver(() => {
      const style = (el as HTMLElement).style
      samples.heights.add(style.height)
      if (style.clipPath) samples.clips++
    })
    observer.observe(el, { attributes: true, attributeFilter: ['style'] })
    return { samples, observer }
  })
  // A question from the agent: the panel grows to show it, its bottom edge where it was.
  expect(await send(session.chat, ASK)).toBe(true)
  const open = await chatWhere(session, 'the panel', (chat) => chat.height > box.chat.height + 100)
  expect(open.chat.y + open.chat.height).toBe(box.chat.y + box.chat.height)
  await session.chat.getByRole('button', { name: 'Don’t allow' }).click()
  expect((await session.waitForTurn(0)).turn.status).toBe('done')
  await expect.poll(() => panel.evaluate((el) => (el as HTMLElement).style.clipPath)).toBe('')
  const motion = await heights.evaluate(({ samples, observer }) => {
    observer.disconnect()
    return { heights: [...samples.heights], clips: samples.clips }
  })
  await heights.dispose()
  expect(motion.heights.length).toBeLessThanOrEqual(3)
  expect(motion.clips).toBeGreaterThan(2)
  console.log(
    `[panel] expansion: ${motion.heights.length} layout heights, ${motion.clips} clip samples`,
  )

  // Done, the reply stays until the user goes back to their app...
  await sleep(3000)
  expect((await session.app.evaluate(views))?.chat).toEqual(open.chat)
  await expect(panel).not.toHaveAttribute('data-collapsed')

  // ...and a moment after they use the page (typing there; a press hides it to its bubble),
  // it's the message box again.
  await session.chat.mouse.move(1, 1)
  const preview = await session.previewPage()
  await preview.keyboard.press('x')
  await expect(panel).toHaveAttribute('data-collapsed', 'true', { timeout: 10_000 })
  const back = await chatWhere(
    session,
    'the message box again',
    (chat) => chat.height < open.chat.height - 100,
  )
  expect(back.chat.y + back.chat.height).toBe(box.chat.y + box.chat.height)
  await expect(showConversation).toBeVisible()
  await session.shot('message-box-history')

  // Its corner control brings the conversation back, as it was.
  await showConversation.click()
  const shown = await chatWhere(
    session,
    'the panel again',
    (chat) => chat.height === open.chat.height,
  )
  expect(shown.chat).toEqual(open.chat)
  await expect(session.chat.getByRole('article')).toHaveCount(1)
})

/** Runs in main: main's springs run `scale` times slower (unpackaged builds). */
function slowMotion(_: ElectronModule, scale: number) {
  ;(globalThis as { guiMotionScale?: number }).guiMotionScale = scale
}

interface DockWatchStore {
  guiDockTargetSeen?: boolean
  guiDockTargetTimer?: NodeJS.Timeout
}

/** Runs in main: starts watching whether the dock target view ever becomes visible. */
function startDockWatch({ BrowserWindow, WebContentsView }: ElectronModule) {
  const store = globalThis as unknown as DockWatchStore
  store.guiDockTargetSeen = false
  const check = () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const visible = win.contentView.children.some(
      (view): view is InstanceType<typeof WebContentsView> =>
        view instanceof WebContentsView &&
        view.webContents.getURL().startsWith('data:text/html') &&
        view.getVisible(),
    )
    if (visible) store.guiDockTargetSeen = true
  }
  check()
  store.guiDockTargetTimer = setInterval(check, 4)
}

/** Runs in main: stops watching and reports whether the dock target ever showed. */
function stopDockWatch() {
  const store = globalThis as unknown as DockWatchStore
  if (store.guiDockTargetTimer) clearInterval(store.guiDockTargetTimer)
  store.guiDockTargetTimer = undefined
  return store.guiDockTargetSeen ?? false
}

/**
 * Drags the bubble with real pointer events from its current corner toward `target` (window
 * content coordinates for the bubble's center), checking that it stays bubble-sized and never
 * shows a dock target at any point along the way.
 */
async function dragBubbleTo(session: GuiSession, target: { x: number; y: number }) {
  const start = await chatWhere(session, 'the bubble before dragging', isBubble)
  const center = BUBBLE_VIEW / 2
  await session.app.evaluate(startDockWatch)
  try {
    // Press the bubble's center, cross the drag slop, then move all the way to `target`.
    await session.chat.mouse.move(center, center)
    await session.chat.mouse.down()
    const nudge = {
      x: target.x >= start.chat.x + center ? 12 : -12,
      y: target.y >= start.chat.y + center ? 12 : -12,
    }
    await session.chat.mouse.move(center + nudge.x, center + nudge.y)
    const started = await chatWhere(
      session,
      'the bubble following the drag',
      (chat) =>
        isBubble(chat) && chat.x === start.chat.x + nudge.x && chat.y === start.chat.y + nudge.y,
    )
    const syncFrame = () =>
      session.chat.evaluate(
        () =>
          new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      )
    await syncFrame()
    // Pass through a midpoint and then into the target edge in the view's current coordinates.
    const mid = {
      x: Math.round((started.chat.x + center + target.x) / 2),
      y: Math.round((started.chat.y + center + target.y) / 2),
    }
    await session.chat.mouse.move(mid.x - started.chat.x, mid.y - started.chat.y)
    const halfway = await chatWhere(
      session,
      'the bubble halfway through the drag',
      (chat) =>
        isBubble(chat) &&
        Math.abs(chat.x + center - mid.x) <= 4 &&
        Math.abs(chat.y + center - mid.y) <= 4,
    )
    await syncFrame()
    await session.chat.mouse.move(target.x - halfway.chat.x, target.y - halfway.chat.y)
    await chatWhere(
      session,
      'the bubble at the target edge',
      (chat) =>
        isBubble(chat) &&
        Math.abs(chat.x + center - target.x) <= 4 &&
        Math.abs(chat.y + center - target.y) <= 4,
    )
    await session.chat.mouse.up()
  } finally {
    expect(await session.app.evaluate(stopDockWatch)).toBe(false)
  }
}

test('dragging the bubble moves it to another corner without expanding, and expanding opens on the new side', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', prefs: BOTTOM_LEFT_PREFS })
  await session.waitForPreview()
  const preview = await session.previewPage()
  const counter = preview.locator(SELECTOR)
  await expect(counter).toBeVisible({ timeout: 30_000 })

  const profile = await session.app.evaluate(({ app }) => app.getPath('userData'))
  const cornerSaved = (corner: PanelCorner) =>
    waitFor(() => {
      const prefs = JSON.parse(readFileSync(join(profile, 'prefs.json'), 'utf8'))
      return prefs.chatCorner?.x === corner.x && prefs.chatCorner?.y === corner.y
    }, `chatCorner ${corner.x}-${corner.y} in prefs.json`)
  const atAnyCorner = (chat: Rect, area: Rect) =>
    isBubble(chat) &&
    (chat.x + SHADOW === area.x + PANEL_MARGIN ||
      chat.x + chat.width - SHADOW === area.x + area.width - PANEL_MARGIN) &&
    (chat.y + SHADOW === area.y + PANEL_MARGIN ||
      chat.y + chat.height - SHADOW === area.y + area.height - PANEL_MARGIN)

  // Press in the page so the floating chat tucks into its bubble at bottom-left.
  await counter.click()
  const start = await chatWhere(session, 'the bubble at bottom-left', isBubble)
  expect(start.chat.x + SHADOW).toBe(start.preview.x + PANEL_MARGIN)
  expect(start.chat.y + start.chat.height - SHADOW).toBe(
    start.preview.y + start.preview.height - PANEL_MARGIN,
  )

  // Drag the bubble all the way into the top-right corner (inside the dock zone): it stays a
  // bubble, never docks, blurs so Space/Enter won't expand it, does not expand on release, and
  // saves the new corner.
  await dragBubbleTo(session, {
    x: start.preview.x + start.preview.width - 24,
    y: start.preview.y + 24,
  })
  const topRight = await chatWhere(
    session,
    'the bubble settled in top-right',
    (chat) =>
      isBubble(chat) &&
      chat.x + chat.width - SHADOW === start.preview.x + start.preview.width - PANEL_MARGIN &&
      chat.y + SHADOW === start.preview.y + PANEL_MARGIN,
  )
  await expect(showChat(session.chat)).toBeVisible()
  await expect(showChat(session.chat)).not.toBeFocused()
  expect((await session.state()).sidebarWidth).toBe(0)
  await cornerSaved({ x: 'right', y: 'top' })

  // A click with sub-slop pointer jitter (< 5 px) still expands cleanly at top-right.
  const center = BUBBLE_VIEW / 2
  await session.chat.mouse.move(center, center)
  await session.chat.mouse.down()
  await session.chat.mouse.move(center + 2, center - 2)
  await session.chat.mouse.up()
  const expanded = await chatWhere(
    session,
    'the panel expanded at top-right after sub-slop jitter click',
    (chat) => !isBubble(chat),
  )
  expect(expanded.chat.x + expanded.chat.width - SHADOW).toBe(
    topRight.preview.x + topRight.preview.width - PANEL_MARGIN,
  )
  expect(expanded.chat.y + SHADOW).toBe(topRight.preview.y + PANEL_MARGIN)

  // In design mode, dragging the bubble moves it to another corner without ending picking.
  await startSelecting(session)
  await chatWhere(session, 'the bubble in design mode at top-right', isBubble)
  await dragBubbleTo(session, {
    x: start.preview.x + 24,
    y: start.preview.y + start.preview.height - 24,
  })
  await chatWhere(
    session,
    'the bubble settled in bottom-left while picking',
    (chat) =>
      isBubble(chat) &&
      chat.x + SHADOW === start.preview.x + PANEL_MARGIN &&
      chat.y + chat.height - SHADOW === start.preview.y + start.preview.height - PANEL_MARGIN,
  )
  await expect(showChat(session.chat)).not.toBeFocused()
  expect((await session.state()).preview.selecting).toBe(true)
  await cornerSaved({ x: 'left', y: 'bottom' })

  // Keyboard activation on the bubble still exits design mode and restores the panel there.
  await showChat(session.chat).focus()
  await session.chat.keyboard.press('Enter')
  await selecting(session, false)
  const restored = await chatWhere(
    session,
    'the panel restored at bottom-left',
    (chat) => !isBubble(chat),
  )
  expect(restored.chat.x + SHADOW).toBe(start.preview.x + PANEL_MARGIN)
  expect(restored.chat.y + restored.chat.height - SHADOW).toBe(
    start.preview.y + start.preview.height - PANEL_MARGIN,
  )

  // Clicking a mid-flight bubble catches and re-lands it without expanding or exiting design mode.
  await startSelecting(session)
  const beforeClickCatch = await chatWhere(session, 'the bubble before click-catch throw', isBubble)
  await session.app.evaluate(slowMotion, 10)
  try {
    await session.chat.evaluate(() => window.gui.endDragChat({ x: 3000, y: -2500 }))
    await waitFor(
      async () => {
        const layout = await session.app.evaluate(views)
        if (!layout || !isBubble(layout.chat)) return null
        const away =
          layout.chat.x !== beforeClickCatch.chat.x || layout.chat.y !== beforeClickCatch.chat.y
        return away && !atAnyCorner(layout.chat, layout.preview) ? layout : null
      },
      'the bubble in flight before click catch',
      { interval: 10 },
    )
    await session.chat.mouse.click(center, center)
    await sleep(150)
    const afterClickCatch = await session.app.evaluate(views)
    expect(afterClickCatch?.chat && isBubble(afterClickCatch.chat)).toBe(true)
    expect((await session.state()).preview.selecting).toBe(true)
  } finally {
    await session.app.evaluate(slowMotion, 1)
  }
  await chatWhere(session, 'the click-caught bubble settled in a corner', (chat) =>
    atAnyCorner(chat, start.preview),
  )
  expect((await session.state()).preview.selecting).toBe(true)

  // Pressing and holding the bubble mid-flight catches it where it is, staying bubble-sized.
  await dragBubbleTo(session, {
    x: start.preview.x + 24,
    y: start.preview.y + start.preview.height - 24,
  })
  const beforeThrow = await chatWhere(
    session,
    'the bubble at bottom-left before throw',
    (chat) =>
      isBubble(chat) &&
      chat.x + SHADOW === start.preview.x + PANEL_MARGIN &&
      chat.y + chat.height - SHADOW === start.preview.y + start.preview.height - PANEL_MARGIN,
  )
  await session.app.evaluate(slowMotion, 10)
  try {
    await session.chat.evaluate(() => window.gui.endDragChat({ x: 3000, y: -2500 }))
    const moving = await waitFor(
      async () => {
        const layout = await session.app.evaluate(views)
        if (!layout || !isBubble(layout.chat)) return null
        const away = layout.chat.x !== beforeThrow.chat.x || layout.chat.y !== beforeThrow.chat.y
        return away && !atAnyCorner(layout.chat, layout.preview) ? layout : null
      },
      'the bubble in flight',
      { interval: 10 },
    )
    const content = await session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.getContentBounds(),
    )
    if (!content) throw new Error('No window')
    await session.chat.evaluate((g) => window.gui.grabChat(g), {
      screenX: content.x + moving.chat.x + center,
      screenY: content.y + moving.chat.y + center,
      clientX: center,
      clientY: center,
    })
    const caught = await chatWhere(
      session,
      'the bubble caught mid-flight',
      (chat) => isBubble(chat) && chat.x === moving.chat.x && chat.y === moving.chat.y,
    )
    await sleep(300)
    expect((await session.app.evaluate(views))?.chat).toEqual(caught.chat)
  } finally {
    await session.app.evaluate(slowMotion, 1)
  }
  await session.chat.evaluate(() => window.gui.endDragChat({ x: 0, y: 0 }))
  await chatWhere(session, 'the caught bubble settled in a corner', (chat) =>
    atAnyCorner(chat, start.preview),
  )

  // Programmatic expand while a bubble is flying lands directly at the destination corner.
  await dragBubbleTo(session, {
    x: start.preview.x + 24,
    y: start.preview.y + start.preview.height - 24,
  })
  const beforeExpandThrow = await chatWhere(
    session,
    'the bubble at bottom-left before programmatic expand',
    (chat) =>
      isBubble(chat) &&
      chat.x + SHADOW === start.preview.x + PANEL_MARGIN &&
      chat.y + chat.height - SHADOW === start.preview.y + start.preview.height - PANEL_MARGIN,
  )
  await session.app.evaluate(slowMotion, 10)
  try {
    await session.chat.evaluate(() => window.gui.endDragChat({ x: 3000, y: -2500 }))
    await waitFor(
      async () => {
        const layout = await session.app.evaluate(views)
        if (!layout || !isBubble(layout.chat)) return null
        const away =
          layout.chat.x !== beforeExpandThrow.chat.x || layout.chat.y !== beforeExpandThrow.chat.y
        return away && !atAnyCorner(layout.chat, layout.preview) ? layout : null
      },
      'the bubble in flight before programmatic expand',
      { interval: 10 },
    )
    await session.chrome.evaluate(() => window.gui.stopSelecting())
    await selecting(session, false)
    const landedPanel = await chatWhere(
      session,
      'the panel opened cleanly at top-right destination corner',
      (chat) => !isBubble(chat),
    )
    expect(landedPanel.chat.x + landedPanel.chat.width - SHADOW).toBe(
      start.preview.x + start.preview.width - PANEL_MARGIN,
    )
    expect(landedPanel.chat.y + SHADOW).toBe(start.preview.y + PANEL_MARGIN)
  } finally {
    await session.app.evaluate(slowMotion, 1)
  }
})
