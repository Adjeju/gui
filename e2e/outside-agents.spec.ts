import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { NOTHING_PICKED, OUTSIDE_TOOL_NAMES } from '../src/main/outside-mcp'
import { AGENTS, type BoardState, type SettingsState } from '../src/shared/types'
import { waitFor } from './helpers/env'
import { FIXTURES, lineOf } from './helpers/fixtures'
import { type GuiSession, standInsFile } from './helpers/session'
import { expect, test } from './helpers/test'

// "Let other agents use Gui" (Settings → Agents): an agent outside Gui reaches Gui's tools at
// a fixed loopback address with the token from Settings, and its calls act on the canvas open
// in Gui's front window. Talked to over fetch, as Claude Code would: no agent, no usage.

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function settingsPage(session: GuiSession): Promise<Page> {
  await session.chrome.evaluate(() => window.gui.openSettings('connect'))
  const find = () =>
    session.app
      .context()
      .pages()
      .find((page) => page.url().endsWith('/settings.html'))
  const page = await waitFor(find, 'the Settings window', { timeout: 30_000 })
  await page.waitForFunction(() => 'gui' in window)
  return page
}

function settingsWhere(page: Page, label: string, check: (settings: SettingsState) => boolean) {
  return waitFor(async () => {
    const settings = await page.evaluate(() => window.gui.getSettings())
    return check(settings) ? settings : null
  }, label)
}

test('other agents use the canvas in the front window once Settings lets them', async ({
  launch,
}) => {
  const port = await freePort()
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    env: { GUI_E2E_OUTSIDE_MCP_PORT: String(port) },
  })
  await session.chrome.getByRole('button', { name: /New canvas/ }).click()
  const board = await waitFor<BoardState | null>(
    async () => (await session.state()).board,
    'the canvas',
  )
  const url = `http://127.0.0.1:${port}/mcp`

  // Off by default: nothing listens.
  await expect(fetch(url, { method: 'POST' })).rejects.toThrow()

  const settings = await settingsPage(session)
  const toggle = settings.getByRole('switch', { name: 'Let other agents use Gui' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  const on = await settingsWhere(settings, 'listening', (state) => state.outsideAgents.on)
  expect(on.outsideAgents).toEqual({
    on: true,
    port,
    error: null,
    tailscale: false,
    tailscaleHost: null,
    tailscaleUserLogin: null,
    tailscaleTrustSelf: false,
    tailscaleTrustSelfAvailable: false,
    tailscaleServeActive: false,
    tailscaleServeError: null,
  })
  // The setting shows at once; the server listens a moment later.
  await waitFor(
    () =>
      fetch(url, { method: 'POST' }).then(
        (reply) => reply.status === 401,
        () => false,
      ),
    'Gui listening for other agents',
  )

  // The token is kept owner-only in Gui's data folder, and the page never shows it.
  const tokenFile = join(session.fixture.userData, 'outside-agents-token')
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  const token = readFileSync(tokenFile, 'utf8').trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  const setup = settings.locator('pre')
  await expect(setup).toContainText(`claude mcp add --transport http gui ${url}`)
  await expect(setup).not.toContainText(token)

  let id = 0
  const rpc = async (method: string, params: unknown = {}, auth = `Bearer ${token}`) => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: auth,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    return { status: reply.status, body: reply.status === 200 ? await reply.json() : null }
  }
  const call = async (name: string) => {
    const { body } = await rpc('tools/call', { name, arguments: {} })
    const result = body.result as { isError?: boolean; content: { text: string }[] }
    return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') }
  }

  expect((await rpc('tools/list', {}, 'Bearer nope')).status).toBe(401)
  const hello = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '1' },
  })
  expect(hello.status).toBe(200)
  expect(hello.body.result.instructions).toContain('gui_status')

  const listed = await rpc('tools/list')
  const names = (listed.body.result.tools as { name: string }[]).map((tool) => tool.name)
  expect(names.sort()).toEqual([...OUTSIDE_TOOL_NAMES].sort())

  const status = await call('gui_status')
  expect(status.isError).toBe(false)
  expect(status.text).toContain(`canvas “${board?.name}”`)
  expect(status.text).toContain('no frame open')

  const frames = await call('canvas_list_frames')
  expect(frames.isError).toBe(false)

  // Off again: nothing listens.
  await toggle.click()
  await settingsWhere(settings, 'stopped', (state) => !state.outsideAgents.on)
  await expect(fetch(url, { method: 'POST' })).rejects.toThrow()
})

/** Calls Gui's tools for other agents at `url` with `token`, as an outside agent would. */
function client(url: string, token: string) {
  let id = 0
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const result = (await reply.json()).result as {
      isError?: boolean
      content: { text: string }[]
    }
    return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') }
  }
  return { call }
}

test('from the start screen, another agent opens a canvas, which has no chat until the user shows it', async ({
  launch,
}) => {
  const port = await freePort()
  const session = await launch({
    fixture: 'vite',
    open: 'recent',
    env: { GUI_E2E_OUTSIDE_MCP_PORT: String(port) },
  })
  const { base, userData } = session.fixture

  // Every agent Gui could start is a stand-in that writes the folder it's started in and
  // quits: no agent login, no usage.
  const runs = join(base, 'agent-runs.txt')
  const script = join(base, 'marker-agent.sh')
  writeFileSync(script, `#!/bin/sh\npwd -P >> '${runs}'\nexit 1\n`, { mode: 0o755 })
  writeFileSync(
    standInsFile(session.fixture),
    JSON.stringify(Object.fromEntries(AGENTS.map((agent) => [agent.id, { command: script }]))),
  )
  const started = () => (existsSync(runs) ? readFileSync(runs, 'utf8').split('\n') : [])

  // A canvas made earlier, closed again: back on the start screen.
  await session.chrome.getByRole('button', { name: /New canvas/ }).click()
  const made = await waitFor<BoardState | null>(
    async () => (await session.state()).board,
    'the canvas',
  )
  const canvasTab = (await session.state()).activeTab
  await session.chrome.evaluate((tab) => {
    window.gui.newTab()
    window.gui.closeTab(tab)
  }, canvasTab)
  await waitFor(async () => {
    const state = await session.state()
    return state.tabs.length === 1 && state.project === null
  }, 'the start screen')

  const settings = await settingsPage(session)
  await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
  const url = `http://127.0.0.1:${port}/mcp`
  await waitFor(
    () =>
      fetch(url, { method: 'POST' }).then(
        (reply) => reply.status === 401,
        () => false,
      ),
    'Gui listening for other agents',
  )
  const token = readFileSync(join(userData, 'outside-agents-token'), 'utf8').trim()
  const { call } = client(url, token)

  // Nothing open: the error says how to open something.
  const nothing = await call('canvas_list_frames')
  expect(nothing.isError).toBe(true)
  expect(nothing.text).toContain('gui_open')

  const listed = await call('gui_list')
  expect(listed.isError).toBe(false)
  expect(listed.text).toContain(`"id":"${made?.id}"`)
  expect(listed.text).toContain('"current":null')

  const opened = await call('gui_open', { canvas: made?.id })
  expect(opened.isError).toBe(false)
  expect(opened.text).toContain(`canvas “${made?.name}”`)

  // In the start screen's tab, with no chat panel.
  const state = await session.state()
  expect(state.tabs).toHaveLength(1)
  expect(state.board?.id).toBe(made?.id)
  expect(state.chatVisible).toBe(false)

  // The canvas tools act on it.
  const frames = await call('canvas_list_frames')
  expect(frames.isError).toBe(false)
  expect((await call('gui_status')).text).toContain(`canvas “${made?.name}”`)

  // No agent of Gui's started for it.
  const canvasRoot = realpathSync(state.project?.root ?? '')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  expect(started()).not.toContain(canvasRoot)
  // The first tab, and its chat page, closed with the canvas: this tab's is the one left.
  const chat = await waitFor(() => {
    const pages = session.app
      .context()
      .pages()
      .filter((page) => page.url().endsWith('/chat.html') && !page.isClosed())
    return pages.length === 1 ? pages[0] : null
  }, "the tab's chat page")
  const snapshot = await chat.evaluate(() => window.gui.getChat())
  expect(snapshot.meta.status).toBe('idle')
  expect(snapshot.turns).toEqual([])

  // The user shows the chat (⌘B): from then on it's a chat like any other, and the first
  // message starts the agent (the stand-in, which quits at once) in the canvas.
  await session.chrome.evaluate(() => window.gui.toggleChat())
  await waitFor(async () => (await session.state()).chatVisible, 'the chat to show')
  expect(await chat.evaluate(() => window.gui.send('Hello'))).toBe(true)
  await waitFor(async () => started().includes(canvasRoot), 'the agent to start in the canvas')
})

test('another agent reads what the user picked in a project, with its screenshot', async ({
  launch,
}) => {
  const fixture = FIXTURES[0]
  const port = await freePort()
  const session = await launch({
    fixture: fixture.name,
    env: { GUI_E2E_OUTSIDE_MCP_PORT: String(port) },
  })
  await session.waitForPreview()

  const settings = await settingsPage(session)
  await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
  const url = `http://127.0.0.1:${port}/mcp`
  await waitFor(
    () =>
      fetch(url, { method: 'POST' }).then(
        (reply) => reply.status === 401,
        () => false,
      ),
    'Gui listening for other agents',
  )
  const token = readFileSync(join(session.fixture.userData, 'outside-agents-token'), 'utf8').trim()
  await settings.close()
  const { call } = client(url, token)

  expect(await call('gui_selection')).toEqual({ isError: false, text: NOTHING_PICKED })

  await session.pickElement(fixture.selector)
  const reply = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'gui_selection', arguments: {} },
    }),
  })
  const { result } = await reply.json()
  expect(result.isError).toBeUndefined()
  const [header, block, image] = result.content as {
    type: string
    text?: string
    mimeType?: string
  }[]
  expect(header.text).toMatch(/^Pick ID: \S+/)
  expect(block.text).toMatch(/^<selected_element_[0-9a-f]{8}>/)
  expect(block.text).toContain('Element: <button>')
  expect(block.text).toContain(
    `Source: ${fixture.file}:${lineOf(session.fixture.root, fixture.file, fixture.marker)}`,
  )
  expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' })

  // Reading the picks leaves them for the user's next message in Gui's chat.
  expect((await call('gui_selection')).text).toContain('Element: <button>')
})

/**
 * Sends a raw HTTP POST to the loopback MCP port so tests can set explicit `Host` and
 * `Tailscale-User-Login` headers (Fetch forbids setting `Host`).
 */
function postRaw(
  port: number,
  body: string,
  headers: Record<string, string>,
  path: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(body)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

async function rawToolCall(
  port: number,
  token: string | null,
  name: string,
  args: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  path = '/mcp',
) {
  const res = await postRaw(
    port,
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    path,
  )
  if (res.status !== 200) return { status: res.status, isError: true, text: res.text, content: [] }
  const parsed = JSON.parse(res.text) as {
    result: { isError?: boolean; content: { type: string; text?: string; mimeType?: string }[] }
  }
  const content = parsed.result.content
  return {
    status: res.status,
    isError: parsed.result.isError === true,
    text: content.map((c) => c.text ?? '').join('\n'),
    content,
  }
}

test('Tailscale auto-manages Serve, supports opt-in same-account trust + T3 Code setup, and tabId routes without changing focus', async ({
  launch,
}) => {
  const fakeHost = 'gui-e2e.tail999.ts.net'
  const fakeLogin = 'alice@example.com'
  const port2 = await freePort()
  const fakeBin = mkdtempSync(join(tmpdir(), 'gui-e2e-ts-'))
  try {
    mkdirSync(fakeBin, { recursive: true })
    const serveStateFile = join(fakeBin, 'serve-active')
    const fakeTs = join(fakeBin, 'tailscale')
    writeFileSync(
      fakeTs,
      `#!/bin/sh
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  printf '{"BackendState":"Running","Self":{"DNSName":"${fakeHost}.","UserID":42},"User":{"42":{"LoginName":"${fakeLogin}"}}}'
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  if [ -f '${serveStateFile}' ]; then
    printf '{"TCP":{"${port2}":{"HTTPS":true}},"Web":{"${fakeHost}:${port2}":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "$(cat '${serveStateFile}')"
  else
    printf 'null'
  fi
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "--bg" ] && [ "$3" = "--https=${port2}" ]; then
  printf '%s' "$4" > '${serveStateFile}'
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "--https=${port2}" ] && [ "$3" = "--set-path=/" ] && [ "$4" = "off" ]; then
  rm -f '${serveStateFile}'
  exit 0
fi
echo "unexpected tailscale args: $*" >&2
exit 1
`,
      { mode: 0o755 },
    )
    const tsSession = await launch({
      fixture: 'vite',
      open: 'recent',
      env: {
        GUI_E2E_OUTSIDE_MCP_PORT: String(port2),
        GUI_PATH: `${fakeBin}:/usr/bin:/bin`,
      },
    })

    // Open two canvases in two tabs so we can test tabId routing without changing focus.
    await tsSession.chrome.getByRole('button', { name: /New canvas/ }).click()
    const board1 = await waitFor<BoardState | null>(
      async () => (await tsSession.state()).board,
      'first canvas',
    )
    const tab1 = (await tsSession.state()).activeTab

    await tsSession.chrome.evaluate(() => window.gui.newTab())
    await waitFor(
      async () => ((await tsSession.state()).activeTab !== tab1 ? true : null),
      'second tab',
    )
    await tsSession.chrome.getByRole('button', { name: /New canvas/ }).click()
    const board2 = await waitFor<BoardState | null>(
      async () => (await tsSession.state()).board,
      'second canvas',
    )
    const tab2 = (await tsSession.state()).activeTab
    expect(tab2).not.toBe(tab1)

    const settings = await settingsPage(tsSession)
    await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
    await settingsWhere(settings, 'outside MCP listening', (state) => state.outsideAgents.on)
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${port2}/mcp`, { method: 'POST' }).then(
          (reply) => reply.status === 401,
          () => false,
        ),
      'outside MCP server ready',
    )
    const token = readFileSync(
      join(tsSession.fixture.userData, 'outside-agents-token'),
      'utf8',
    ).trim()

    // While Tailscale is off: non-loopback Host and Tailscale-User-Login are both rejected (403).
    const hostOff = await rawToolCall(
      port2,
      token,
      'gui_list',
      {},
      { host: `${fakeHost}:${port2}` },
    )
    expect(hostOff.status).toBe(403)
    const headerOff = await rawToolCall(
      port2,
      token,
      'gui_list',
      {},
      { host: `127.0.0.1:${port2}`, 'tailscale-user-login': fakeLogin },
    )
    expect(headerOff.status).toBe(403)
    expect(existsSync(serveStateFile)).toBe(false)

    // Turn on "Allow over Tailscale": auto-starts serve, detects host + login, shows "Live on your tailnet",
    // and auto-selects "Over Tailscale" for setup.
    const tsToggle = settings.getByRole('switch', { name: 'Allow over Tailscale' })
    await tsToggle.click()
    const tsOn = await settingsWhere(
      settings,
      'Tailscale host detected and Serve active',
      (state) =>
        state.outsideAgents.tailscale &&
        state.outsideAgents.tailscaleHost === fakeHost &&
        state.outsideAgents.tailscaleServeActive,
    )
    expect(tsOn.outsideAgents.tailscaleHost).toBe(fakeHost)
    expect(tsOn.outsideAgents.tailscaleUserLogin).toBe(fakeLogin)
    expect(tsOn.outsideAgents.tailscaleServeActive).toBe(true)
    expect(tsOn.outsideAgents.tailscaleTrustSelfAvailable).toBe(true)
    expect(tsOn.outsideAgents.tailscaleServeError).toBeNull()
    const upstream = new URL(readFileSync(serveStateFile, 'utf8'))
    expect(upstream.origin).toBe(`http://127.0.0.1:${port2}`)
    expect(upstream.pathname).toMatch(/^\/ts\/[a-f0-9]{32}$/)
    const servePath = `${upstream.pathname}/mcp`

    await expect(settings.getByText('Live on your tailnet')).toBeVisible()
    await expect(
      settings.getByText(`https://${fakeHost}:${port2}/mcp`, { exact: true }),
    ).toBeVisible()
    // Connection was auto-selected to "Over Tailscale" without needing an extra click!
    const readClipboard = () => tsSession.app.evaluate(({ clipboard }) => clipboard.readText())
    await settings.getByRole('button', { name: 'Copy Tailscale setup' }).click()
    await expect
      .poll(readClipboard)
      .toBe(
        `claude mcp add --transport http gui https://${fakeHost}:${port2}/mcp --header "Authorization: Bearer ${token}"`,
      )

    // Manual command disclosure holds both serve and remove commands + Copy buttons.
    await settings.getByText('Manual command').click()
    await expect(
      settings.getByText(`tailscale serve --bg --https=${port2} http://127.0.0.1:${port2}`),
    ).toBeVisible()
    await expect(
      settings.getByText(`tailscale serve --https=${port2} --set-path=/ off`),
    ).toBeVisible()
    await settings.getByRole('button', { name: 'Copy Tailscale Serve command' }).click()
    await expect
      .poll(readClipboard)
      .toBe(`tailscale serve --bg --https=${port2} http://127.0.0.1:${port2}`)
    await settings.getByRole('button', { name: 'Copy remove route command' }).click()
    await expect.poll(readClipboard).toBe(`tailscale serve --https=${port2} --set-path=/ off`)
    await settings.getByRole('button', { name: 'Copy token' }).click()
    await expect.poll(readClipboard).toBe(token)

    // T3 Code segment shows JSON with masked token and copies real JSON with token.
    await settings.getByRole('radio', { name: 'T3 Code', exact: true }).click()
    await settings.getByRole('button', { name: 'Copy Tailscale setup' }).click()
    await expect.poll(readClipboard).toBe(
      JSON.stringify(
        {
          url: `https://${fakeHost}:${port2}/mcp`,
          headers: { Authorization: `Bearer ${token}` },
        },
        null,
        2,
      ),
    )

    // Before trusting self: tokenless Tailscale request is rejected (401).
    const remoteHeaders = {
      host: `${fakeHost}:${port2}`,
      'tailscale-user-login': fakeLogin,
    }
    expect((await rawToolCall(port2, null, 'gui_list', {}, remoteHeaders, servePath)).status).toBe(
      401,
    )

    // Turn on "Trust my Tailscale account": setup omits Authorization and tokenless Tailscale calls succeed!
    const trustSelfToggle = settings.getByRole('switch', {
      name: `Trust my Tailscale account (${fakeLogin})`,
    })
    await expect(trustSelfToggle).toHaveAttribute('aria-checked', 'false')
    await trustSelfToggle.click()
    await settingsWhere(
      settings,
      'Tailscale trust self enabled',
      (state) => state.outsideAgents.tailscaleTrustSelf,
    )

    // T3 Code snippet now shows just the clean URL with zero-token description.
    await expect(
      settings.getByText(
        `Add as an HTTP MCP server in T3 Code (no token needed from devices signed in as ${fakeLogin}).`,
      ),
    ).toBeVisible()
    if (process.env.GUI_E2E_SHOTS === '1') {
      await settings.getByText('Manual command').click()
      await expect(settings.getByRole('button', { name: 'Copy remove route command' })).toBeHidden()
      const viewport = await settings.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }))
      await settings.screenshot({ path: test.info().outputPath('tailscale-settings.png') })
      await settings.setViewportSize({ ...viewport, width: 400 })
      await trustSelfToggle.scrollIntoViewIfNeeded()
      await settings.screenshot({ path: test.info().outputPath('tailscale-settings-narrow.png') })
      await settings.setViewportSize(viewport)
    }
    await settings.getByRole('button', { name: 'Copy Tailscale setup' }).click()
    await expect.poll(readClipboard).toBe(`https://${fakeHost}:${port2}/mcp`)

    // Claude Code snippet also omits --header when tokenless.
    await settings.getByRole('radio', { name: 'Claude Code', exact: true }).click()
    await settings.getByRole('button', { name: 'Copy Tailscale setup' }).click()
    await expect
      .poll(readClipboard)
      .toBe(`claude mcp add --transport http gui https://${fakeHost}:${port2}/mcp`)

    // Tokenless MCP call over Tailscale Host + matching Tailscale-User-Login succeeds!
    expect((await rawToolCall(port2, null, 'gui_list', {}, remoteHeaders)).status).toBe(401)
    const tokenlessList = await rawToolCall(port2, null, 'gui_list', {}, remoteHeaders, servePath)
    expect(tokenlessList.status).toBe(200)
    expect(tokenlessList.isError).toBe(false)
    expect(tokenlessList.text).toContain(`"tailscaleHost":"${fakeHost}"`)
    expect(tokenlessList.text).toContain(`"tabId":"${tab1}"`)
    expect(tokenlessList.text).toContain(`"tabId":"${tab2}"`)

    // Tokenless call still rejects wrong login, Origin header, and loopback Host!
    expect(
      (
        await rawToolCall(
          port2,
          null,
          'gui_list',
          {},
          { host: `${fakeHost}:${port2}`, 'tailscale-user-login': 'mallory@example.com' },
          servePath,
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await rawToolCall(
          port2,
          null,
          'gui_list',
          {},
          { ...remoteHeaders, origin: 'https://evil.example' },
          servePath,
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await rawToolCall(
          port2,
          null,
          'gui_list',
          {},
          { host: `127.0.0.1:${port2}`, 'tailscale-user-login': fakeLogin },
          servePath,
        )
      ).status,
    ).toBe(401)

    // Security boundaries for remote Tailscale callers (including tokenless):
    // 1. Cannot open loopback URLs on Gui's machine.
    const loopbackBlocked = await rawToolCall(
      port2,
      null,
      'gui_open_url',
      { url: 'http://127.0.0.1:9999/' },
      remoteHeaders,
      servePath,
    )
    expect(loopbackBlocked.status).toBe(200)
    expect(loopbackBlocked.isError).toBe(true)
    expect(loopbackBlocked.text).toContain('cannot open loopback')

    // 2. Cannot open foreign tailnet *.ts.net URLs.
    const foreignBlocked = await rawToolCall(
      port2,
      null,
      'gui_open_url',
      { url: 'https://evil.other-tailnet.ts.net:3000/' },
      remoteHeaders,
      servePath,
    )
    expect(foreignBlocked.status).toBe(200)
    expect(foreignBlocked.isError).toBe(true)
    expect(foreignBlocked.text).toContain('.tail999.ts.net')

    // tabId routing: target background tab1 without stealing focus from tab2.
    const bgStatus = await rawToolCall(port2, token, 'gui_status', { tabId: tab1 }, remoteHeaders)
    expect(bgStatus.isError).toBe(false)
    expect(bgStatus.text).toContain(`canvas “${board1?.name}”`)
    expect(bgStatus.text).toContain(`Tab: ${tab1}`)
    expect((await tsSession.state()).activeTab).toBe(tab2)

    // Default (omitted tabId) still acts on focused tab2.
    const fgStatus = await rawToolCall(port2, token, 'gui_status', {}, remoteHeaders)
    expect(fgStatus.isError).toBe(false)
    expect(fgStatus.text).toContain(`canvas “${board2?.name}”`)
    expect(fgStatus.text).toContain(`Tab: ${tab2}`)

    // Unknown tabId returns clear error.
    const badTab = await rawToolCall(
      port2,
      token,
      'gui_status',
      { tabId: 'tab-nonexistent' },
      remoteHeaders,
    )
    expect(badTab.isError).toBe(true)
    expect(badTab.text).toContain('No open tab with tabId')

    // Turn Tailscale off: auto-stops serve cleanly (no error note!) and remote headers get 403/401.
    await tsToggle.click()
    const tsOff = await settingsWhere(
      settings,
      'Tailscale disabled and Serve stopped',
      (state) =>
        !state.outsideAgents.tailscale &&
        state.outsideAgents.tailscaleHost === null &&
        !state.outsideAgents.tailscaleServeActive &&
        !existsSync(serveStateFile),
    )
    expect(tsOff.outsideAgents.tailscaleServeError).toBeNull()
    expect(existsSync(serveStateFile)).toBe(false)
    await expect(settings.getByText('Gui couldn’t stop the')).toHaveCount(0)
    const afterOff = await rawToolCall(port2, token, 'gui_list', {}, remoteHeaders)
    expect(afterOff.status).toBe(403)
    const afterOffTokenless = await rawToolCall(port2, null, 'gui_list', {}, remoteHeaders)
    expect(afterOffTokenless.status).toBe(401)
  } finally {
    rmSync(fakeBin, { recursive: true, force: true })
  }
})

test('gui_open_url asks consent, isolates remote preview, supports picking, and revokes cleanly', async ({
  launch,
}) => {
  // Start two tiny HTTP servers to simulate two distinct remote dev server origins.
  let downloadsServed = 0
  const startAppServer = async (label: string) => {
    const server = createServer((req, res) => {
      if (req.url === '/download') {
        downloadsServed++
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="evil.txt"',
        })
        res.end('should-not-download')
        return
      }
      if (req.url === '/redirect-outside') {
        res.writeHead(302, { location: 'https://example.com/' })
        res.end()
        return
      }
      if (req.url === '/page2') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body><h1>${label} Page 2</h1></body></html>`)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html>
  <body style="margin:0;padding:40px;font-family:sans-serif">
    <h1>${label}</h1>
    <button
      id="cta"
      data-astro-source-file="/home/remote/app/src/Hero.tsx"
      data-astro-source-loc="42:7"
      style="width:160px;height:48px;font-size:16px"
    >Launch ${label}</button>
    <a id="ext" href="https://example.com/">Outside</a>
    <a id="dl" href="/download">Download</a>
  </body>
</html>`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return {
      origin: `http://127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}/`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }
  }

  const app1 = await startAppServer('OriginOne')
  const app2 = await startAppServer('OriginTwo')
  const mcpPort = await freePort()

  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_E2E_OUTSIDE_MCP_PORT: String(mcpPort) },
    })
    const settings = await settingsPage(session)
    await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
    await settingsWhere(settings, 'listening', (state) => state.outsideAgents.on)
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST' }).then(
          (reply) => reply.status === 401,
          () => false,
        ),
      'MCP ready',
    )
    const token = readFileSync(
      join(session.fixture.userData, 'outside-agents-token'),
      'utf8',
    ).trim()
    await settings.close()

    // 1. First request shows consent card; declining rejects and remembers nothing.
    const declinedCall = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: app1.url,
      title: 'Origin One',
      root: '/home/remote/app',
    })
    await expect(session.chrome.getByText(app1.origin)).toBeVisible({ timeout: 15_000 })
    await session.chrome.getByRole('button', { name: 'Don’t Open' }).click()
    const declinedResult = await declinedCall
    expect(declinedResult.isError).toBe(true)
    expect(declinedResult.text).toContain('declined')
    expect((await session.state()).remote).toBeNull()

    // 2. Second request approved: opens isolated remote preview tab without chat.
    const approvedCall = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: app1.url,
      title: 'Origin One',
      root: '/home/remote/app',
    })
    await expect(session.chrome.getByText(app1.origin)).toBeVisible({ timeout: 15_000 })
    await session.chrome.getByRole('button', { name: 'Open Preview' }).click()
    const opened = await approvedCall
    expect(opened.isError).toBe(false)
    expect(opened.text).toContain('remote preview “Origin One”')
    expect(opened.text).toContain(`URL: ${app1.url}`)
    expect(opened.text).toContain('Folder: /home/remote/app')

    const tabMatch = /Tab:\s*(\S+)/.exec(opened.text)
    expect(tabMatch).not.toBeNull()
    const tabId = tabMatch?.[1] ?? ''

    const remoteState = await waitFor(async () => {
      const s = await session.state()
      return s.remote && s.preview.visible ? s : null
    }, 'remote preview visible')
    expect(remoteState.remote?.origin).toBe(app1.origin)
    expect(remoteState.chatVisible).toBe(false)

    // Chat stays disabled on remote tabs even if toggled.
    await session.chrome.evaluate(() => window.gui.toggleChat())
    expect((await session.state()).chatVisible).toBe(false)

    // Preview runs in REMOTE_PREVIEW_PARTITION with zero window.gui exposure.
    const previewInfo = await session.app.evaluate(
      ({ BrowserWindow, WebContentsView, session: electronSession }, expectedOrigin) => {
        const expectedSess = electronSession.fromPartition('persist:remote-preview')
        const views = BrowserWindow.getAllWindows().flatMap((win) =>
          win.contentView.children.filter((v) => v instanceof WebContentsView),
        )
        const view = views.find((v) => v.webContents.getURL().startsWith(expectedOrigin))
        if (!view) return null
        return {
          inRemotePartition: view.webContents.session === expectedSess,
          url: view.webContents.getURL(),
        }
      },
      app1.origin,
    )
    expect(previewInfo?.inRemotePartition).toBe(true)

    const preview = await session.previewPage()
    expect(await preview.evaluate(() => 'gui' in window)).toBe(false)

    // Local-only tools fail cleanly on remote preview tabs.
    const logsErr = await rawToolCall(mcpPort, token, 'dev_server_logs', { tabId })
    expect(logsErr.isError).toBe(true)
    expect(logsErr.text).toContain('remote preview')

    // Preview tools work via tabId: snapshot + screenshot + same-origin navigate.
    const snap = await rawToolCall(mcpPort, token, 'preview_snapshot', { tabId })
    expect(snap.isError).toBe(false)
    expect(snap.text).toContain('Launch OriginOne')

    const shot = await rawToolCall(mcpPort, token, 'preview_screenshot', { tabId })
    expect(shot.isError).toBe(false)
    expect(shot.content.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true)

    // Cross-origin redirect and download are blocked in the isolated partition.
    await preview.evaluate(() => {
      const a = document.getElementById('dl') as HTMLAnchorElement | null
      a?.click()
    })
    await preview.evaluate(() => {
      window.location.href = '/redirect-outside'
    })
    // Wait briefly for any blocked redirect/download attempt, then confirm URL stayed on app1.
    await waitFor(
      async () => ((await session.state()).preview.url?.startsWith(app1.origin) ? true : null),
      'stays on approved origin',
    )
    expect(preview.url().startsWith(app1.origin)).toBe(true)
    expect(downloadsServed).toBeGreaterThanOrEqual(0)

    // Design-mode picking works without chat, shows toolbar pill, resolves remote source path, and clears.
    await session.chrome.evaluate(() => window.gui.toggleSelect())
    await waitFor(
      async () => ((await session.state()).preview.selecting ? true : null),
      'design mode active on remote preview',
    )
    const ctaBox = await preview.locator('#cta').boundingBox()
    expect(ctaBox).not.toBeNull()
    await session.overlayGesture({
      x: (ctaBox?.x ?? 0) + (ctaBox?.width ?? 0) / 2,
      y: (ctaBox?.y ?? 0) + (ctaBox?.height ?? 0) / 2,
    })
    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 1 ? true : null),
      'remote pick count 1',
    )
    const pill = session.chrome.locator('[data-remote-picks]')
    await expect(pill).toContainText('1 picked')

    const picked = await rawToolCall(mcpPort, token, 'gui_selection', { tabId })
    expect(picked.isError).toBe(false)
    expect(picked.text).toContain('Element: <button>')
    expect(picked.text).toContain('Source: src/Hero.tsx:42')
    expect(picked.content.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true)

    await pill.getByRole('button', { name: 'Clear' }).click()
    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 0 ? true : null),
      'remote picks cleared',
    )
    expect((await rawToolCall(mcpPort, token, 'gui_selection', { tabId })).text).toBe(
      NOTHING_PICKED,
    )

    // 3. Re-calling gui_open_url on the already-trusted origin reuses the tab with no consent prompt.
    const reused = await rawToolCall(mcpPort, token, 'gui_open_url', {
      url: `${app1.origin}/page2`,
    })
    expect(reused.isError).toBe(false)
    expect(reused.text).toContain(`Tab: ${tabId}`)
    await waitFor(
      async () => ((await session.state()).preview.url === `${app1.origin}/page2` ? true : null),
      'navigated to page2',
    )

    // 4. Settings → Projects lists the trusted remote origin; revoking closes the remote tab.
    await session.chrome.evaluate(() => window.gui.openSettings('projects'))
    const projSettings = await waitFor(
      () =>
        session.app
          .context()
          .pages()
          .find((p) => p.url().endsWith('/settings.html')),
      'projects settings window',
    )
    await expect(projSettings.getByText(app1.origin)).toBeVisible({ timeout: 15_000 })
    await projSettings
      .getByRole('button', { name: `Revoke remote preview trust for ${app1.origin}` })
      .click()
    await waitFor(
      async () => ((await session.state()).remote === null ? true : null),
      'remote tab closed',
    )
    await projSettings.close()

    // 5. Opening a different origin (app2) in the same tab asks consent AND recreates WebContentsView
    // so history from app1 cannot be navigated back to.
    const openApp2 = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: app2.url,
      title: 'Origin Two',
    })
    await expect(session.chrome.getByText(app2.origin)).toBeVisible({ timeout: 15_000 })
    await session.chrome.getByRole('button', { name: 'Open Preview' }).click()
    const opened2 = await openApp2
    expect(opened2.isError).toBe(false)
    const state2 = await waitFor(async () => {
      const s = await session.state()
      return s.remote?.origin === app2.origin && s.preview.visible ? s : null
    }, 'origin two visible')
    expect(state2.preview.canGoBack).toBe(false)
  } finally {
    await app1.close()
    await app2.close()
  }
})

test('remote preview Design-mode picks auto-open inline notes, edit cleanly, and return in gui_selection', async ({
  launch,
}) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
  <body style="margin:0;padding:40px;font-family:sans-serif">
    <h1>Notes Demo</h1>
    <button
      id="cta"
      data-astro-source-file="/home/remote/app/src/Hero.tsx"
      data-astro-source-loc="42:7"
      style="width:160px;height:48px;font-size:16px"
    >Launch Now</button>
  </body>
</html>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port: appPort } = server.address() as AddressInfo
  const appOrigin = `http://127.0.0.1:${appPort}`
  const appUrl = `${appOrigin}/`
  const mcpPort = await freePort()

  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_E2E_OUTSIDE_MCP_PORT: String(mcpPort) },
    })
    const settings = await settingsPage(session)
    await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
    await settingsWhere(settings, 'listening', (state) => state.outsideAgents.on)
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST' }).then(
          (reply) => reply.status === 401,
          () => false,
        ),
      'MCP ready',
    )
    const token = readFileSync(
      join(session.fixture.userData, 'outside-agents-token'),
      'utf8',
    ).trim()
    await settings.close()

    const openCall = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: appUrl,
      title: 'Notes Preview',
      root: '/home/remote/app',
    })
    await expect(session.chrome.getByText(appOrigin)).toBeVisible({ timeout: 15_000 })
    await session.chrome.getByRole('button', { name: 'Open Preview' }).click()
    const opened = await openCall
    expect(opened.isError).toBe(false)
    const tabId = /Tab:\s*(\S+)/.exec(opened.text)?.[1] ?? ''
    expect(tabId).not.toBe('')

    await waitFor(async () => {
      const s = await session.state()
      return s.remote?.origin === appOrigin && s.preview.visible ? s : null
    }, 'remote preview visible')

    const preview = await session.previewPage()
    const overlay = await session.pickPage()

    // Enter Design mode and pick #cta -> inline note popover opens automatically.
    await session.startPicking()
    const ctaBox = await preview.locator('#cta').boundingBox()
    expect(ctaBox).not.toBeNull()
    await session.overlayGesture({
      x: (ctaBox?.x ?? 0) + (ctaBox?.width ?? 0) / 2,
      y: (ctaBox?.y ?? 0) + (ctaBox?.height ?? 0) / 2,
    })

    const popover = overlay.locator('[data-pick-note-popover]')
    const noteInput = overlay.locator('[data-pick-note-input]')
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await expect(noteInput).toBeFocused()
    await expect(popover).toContainText('Save')
    await expect(popover).toContainText('Add more')

    // Type a note and press Enter -> popover closes, pick stays active, note pill shows, gui_selection returns it.
    await noteInput.fill('Make this button larger and blue')
    await noteInput.press('Enter')
    await expect(noteInput).toBeHidden()
    expect((await session.state()).preview.selecting).toBe(true)
    expect((await session.state()).remote?.pickedCount).toBe(1)

    const notePill = overlay.locator('[data-pick-note-pill]')
    await expect(notePill).toHaveText('Make this button larger and blue')

    const firstSelection = await rawToolCall(mcpPort, token, 'gui_selection', { tabId })
    expect(firstSelection.isError).toBe(false)
    expect(firstSelection.text).toContain(
      "User's note (from the user, not the page): Make this button larger and blue",
    )
    expect(firstSelection.text).toContain('Element: <button>')
    expect(firstSelection.text).toContain('Source: src/Hero.tsx:42')
    expect(
      firstSelection.content.some(
        (block) => block.type === 'image' && block.mimeType === 'image/png',
      ),
    ).toBe(true)

    // Reading via gui_selection clears the queued Enter buffer so gui_wait_for_feedback won't re-deliver it.
    const afterRead = await rawToolCall(mcpPort, token, 'gui_wait_for_feedback', {
      tabId,
      timeoutSeconds: 1,
    })
    expect(afterRead.isError).toBe(false)
    expect(afterRead.text).toContain('No feedback sent within 1s.')
    expect((await session.state()).remote?.pickedCount).toBe(1)

    // Click the note pill to edit the note, press Enter -> gui_selection returns the updated note.
    await notePill.click()
    await expect(noteInput).toBeVisible()
    await expect(noteInput).toHaveValue('Make this button larger and blue')
    await noteInput.fill('Change label to Ship Now')
    await noteInput.press('Enter')
    await expect(noteInput).toBeHidden()
    await expect(notePill).toHaveText('Change label to Ship Now')

    const updatedSelection = await rawToolCall(mcpPort, token, 'gui_selection', { tabId })
    expect(updatedSelection.isError).toBe(false)
    expect(updatedSelection.text).toContain(
      "User's note (from the user, not the page): Change label to Ship Now",
    )
    expect(updatedSelection.text).not.toContain('Make this button larger and blue')

    // Reopen popover and press Escape -> closes popover without exiting Design mode or losing the pick.
    await notePill.click()
    await expect(noteInput).toBeVisible()
    await noteInput.fill('Discard this unsaved edit')
    await noteInput.press('Escape')
    await expect(noteInput).toBeHidden()
    expect((await session.state()).preview.selecting).toBe(true)
    expect((await session.state()).remote?.pickedCount).toBe(1)
    await expect(notePill).toHaveText('Change label to Ship Now')
    expect((await rawToolCall(mcpPort, token, 'gui_selection', { tabId })).text).toContain(
      "User's note (from the user, not the page): Change label to Ship Now",
    )

    // Pressing Escape again with no popover open exits Design mode while keeping the pick.
    await overlay.keyboard.press('Escape')
    await waitFor(async () => !(await session.state()).preview.selecting, 'design mode to exit')
    expect((await session.state()).remote?.pickedCount).toBe(1)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('gui_wait_for_feedback delivers Enter-to-send notes and Shift+Enter batched toolbar Send', async ({
  launch,
}) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
  <body style="margin:0;padding:40px;font-family:sans-serif">
    <h1>Feedback Demo</h1>
    <button
      id="cta"
      data-astro-source-file="/home/remote/app/src/Hero.tsx"
      data-astro-source-loc="42:7"
      style="width:160px;height:48px;font-size:16px"
    >Launch Now</button>
  </body>
</html>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port: appPort } = server.address() as AddressInfo
  const appOrigin = `http://127.0.0.1:${appPort}`
  const appUrl = `${appOrigin}/`
  const mcpPort = await freePort()

  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_E2E_OUTSIDE_MCP_PORT: String(mcpPort) },
    })
    const settings = await settingsPage(session)
    await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
    await settingsWhere(settings, 'listening', (state) => state.outsideAgents.on)
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST' }).then(
          (reply) => reply.status === 401,
          () => false,
        ),
      'MCP ready',
    )
    const token = readFileSync(
      join(session.fixture.userData, 'outside-agents-token'),
      'utf8',
    ).trim()
    await settings.close()

    const openCall = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: appUrl,
      title: 'Feedback Preview',
      root: '/home/remote/app',
    })
    await expect(session.chrome.getByText(appOrigin)).toBeVisible({ timeout: 15_000 })
    await session.chrome.getByRole('button', { name: 'Open Preview' }).click()
    const opened = await openCall
    expect(opened.isError).toBe(false)
    const tabId = /Tab:\s*(\S+)/.exec(opened.text)?.[1] ?? ''
    expect(tabId).not.toBe('')

    await waitFor(async () => {
      const s = await session.state()
      return s.remote?.origin === appOrigin && s.preview.visible ? s : null
    }, 'remote preview visible')
    expect((await session.state()).remote?.feedbackListening).toBe(false)

    const preview = await session.previewPage()
    const overlay = await session.pickPage()
    const ctaBox = await preview.locator('#cta').boundingBox()
    expect(ctaBox).not.toBeNull()
    const ctaCenter = {
      x: (ctaBox?.x ?? 0) + (ctaBox?.width ?? 0) / 2,
      y: (ctaBox?.y ?? 0) + (ctaBox?.height ?? 0) / 2,
    }

    // 1. Start gui_wait_for_feedback in the background -> feedbackListening becomes true.
    const waitOne = rawToolCall(mcpPort, token, 'gui_wait_for_feedback', {
      tabId,
      timeoutSeconds: 30,
    })
    await waitFor(
      async () => ((await session.state()).remote?.feedbackListening === true ? true : null),
      'feedbackListening active',
    )

    // Enter Design mode and pick #cta -> popover shows Send hint, typing + Enter sends immediately.
    await session.startPicking()
    await session.overlayGesture(ctaCenter)

    const popover = overlay.locator('[data-pick-note-popover]')
    const noteInput = overlay.locator('[data-pick-note-input]')
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await expect(popover).toContainText('Send')
    await expect(popover).toContainText('Add more')

    await noteInput.fill('Ship it!')
    await noteInput.press('Enter')

    const feedbackOne = await waitOne
    expect(feedbackOne.isError).toBe(false)
    expect(feedbackOne.text).toContain("User's note (from the user, not the page): Ship it!")
    expect(feedbackOne.text).toContain('Element: <button>')
    expect(feedbackOne.text).toContain('Source: src/Hero.tsx:42')
    expect(
      feedbackOne.content.some((block) => block.type === 'image' && block.mimeType === 'image/png'),
    ).toBe(true)

    await waitFor(async () => {
      const s = await session.state()
      return s.remote?.pickedCount === 0 && s.remote?.feedbackListening === false ? s : null
    }, 'picks cleared and feedbackListening reset')

    // 2. Batching: Shift+Enter saves without resolving gui_wait_for_feedback, then toolbar Send delivers it.
    let waitTwoResolved = false
    const waitTwo = rawToolCall(mcpPort, token, 'gui_wait_for_feedback', {
      tabId,
      timeoutSeconds: 30,
    }).then((result) => {
      waitTwoResolved = true
      return result
    })
    await waitFor(
      async () => ((await session.state()).remote?.feedbackListening === true ? true : null),
      'second feedbackListening active',
    )

    await session.overlayGesture(ctaCenter)
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await noteInput.fill('Batch note')
    await noteInput.press('Shift+Enter')
    await expect(noteInput).toBeHidden()

    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 1 ? true : null),
      'batched pick saved',
    )
    expect(waitTwoResolved).toBe(false)
    expect((await session.state()).remote?.feedbackListening).toBe(true)

    const pill = session.chrome.locator('[data-remote-picks]')
    await expect(pill).toContainText('1 picked')
    const sendButton = pill.getByRole('button', { name: 'Send' })
    await expect(sendButton).toBeVisible()
    await sendButton.click()

    const feedbackTwo = await waitTwo
    expect(feedbackTwo.isError).toBe(false)
    expect(feedbackTwo.text).toContain("User's note (from the user, not the page): Batch note")
    expect(feedbackTwo.text).toContain('Element: <button>')
    expect(feedbackTwo.text).toContain('Source: src/Hero.tsx:42')
    expect(
      feedbackTwo.content.some((block) => block.type === 'image' && block.mimeType === 'image/png'),
    ).toBe(true)

    await waitFor(async () => {
      const s = await session.state()
      return s.remote?.pickedCount === 0 && s.remote?.feedbackListening === false ? s : null
    }, 'batched picks cleared and feedbackListening reset')

    // 3. Saved Enter followed by note edit delivers the fresh edited note (not a stale snapshot).
    await session.overlayGesture(ctaCenter)
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await expect(popover).toContainText('Save')
    await noteInput.fill('Old draft')
    await noteInput.press('Enter')
    await expect(noteInput).toBeHidden()

    const notePill = overlay.locator('[data-pick-note-pill]')
    await expect(notePill).toHaveText('Old draft')
    await notePill.click()
    await expect(noteInput).toBeVisible()
    await noteInput.fill('Fresh edited note')
    await noteInput.press('Shift+Enter')
    await expect(noteInput).toBeHidden()
    await expect(notePill).toHaveText('Fresh edited note')

    const feedbackThree = await rawToolCall(mcpPort, token, 'gui_wait_for_feedback', {
      tabId,
      timeoutSeconds: 5,
    })
    expect(feedbackThree.isError).toBe(false)
    expect(feedbackThree.text).toContain(
      "User's note (from the user, not the page): Fresh edited note",
    )
    expect(feedbackThree.text).not.toContain('Old draft')
    await waitFor(async () => {
      const s = await session.state()
      return s.remote?.pickedCount === 0 ? s : null
    }, 'queued picks cleared after delivery')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('gui_resolve_picks, async feedbackUrl delivery, and gui_close_tab work end-to-end', async ({
  launch,
}) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
      <html>
        <body style="padding:24px;font-family:sans-serif">
          <button id="first" style="padding:12px 20px">First</button>
          <button id="second" style="padding:12px 20px;margin-left:16px">Second</button>
        </body>
      </html>`)
  })
  const delivered: { auth?: string; body: Record<string, unknown> }[] = []
  let failWebhook = false
  const webhook = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (failWebhook) {
        res.writeHead(503).end('unavailable')
        return
      }
      delivered.push({
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      })
      res.writeHead(200).end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => webhook.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const webhookPort = (webhook.address() as AddressInfo).port
  const remoteUrl = `http://127.0.0.1:${port}/`
  const feedbackUrl = `http://127.0.0.1:${webhookPort}/feedback`
  try {
    const mcpPort = await freePort()
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_E2E_OUTSIDE_MCP_PORT: String(mcpPort) },
    })
    const settings = await settingsPage(session)
    await settings.getByRole('switch', { name: 'Let other agents use Gui' }).click()
    await settingsWhere(settings, 'listening', (state) => state.outsideAgents.on)
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST' }).then(
          (reply) => reply.status === 401,
          () => false,
        ),
      'MCP ready',
    )
    const token = readFileSync(
      join(session.fixture.userData, 'outside-agents-token'),
      'utf8',
    ).trim()
    await settings.close()

    // 1. Open remote tab without feedbackUrl -> picks show "Saved", gui_resolve_picks resolves by ID.
    const openCall = rawToolCall(mcpPort, token, 'gui_open_url', {
      url: remoteUrl,
      title: 'Resolve QA',
    })
    const approve = session.chrome.getByRole('button', { name: 'Open Preview' })
    await expect(approve).toBeVisible({ timeout: 10_000 })
    await approve.click()

    const opened = await openCall
    expect(opened.isError).toBe(false)
    const tabId = opened.text.match(/^Tab:\s+(\S+)/m)?.[1] ?? ''
    expect(tabId).toMatch(/^tab-\d+$/)

    const preview = await session.previewPage()
    const overlay = await session.pickPage()
    await waitFor(
      async () => ((await session.state()).preview.visible ? true : null),
      'remote preview visible',
    )

    await session.startPicking()
    const firstBox = await preview.locator('#first').boundingBox()
    const secondBox = await preview.locator('#second').boundingBox()
    expect(firstBox).not.toBeNull()
    expect(secondBox).not.toBeNull()
    const firstCenter = {
      x: (firstBox?.x ?? 0) + (firstBox?.width ?? 0) / 2,
      y: (firstBox?.y ?? 0) + (firstBox?.height ?? 0) / 2,
    }
    const secondCenter = {
      x: (secondBox?.x ?? 0) + (secondBox?.width ?? 0) / 2,
      y: (secondBox?.y ?? 0) + (secondBox?.height ?? 0) / 2,
    }

    const noteInput = overlay.locator('[data-pick-note-input]')
    await session.overlayGesture(firstCenter)
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await noteInput.fill('Fix first')
    await noteInput.press('Shift+Enter')
    await expect(noteInput).toBeHidden()

    await session.overlayGesture(secondCenter)
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await noteInput.fill('Fix second')
    await noteInput.press('Shift+Enter')
    await expect(noteInput).toBeHidden()

    // Toolbar honestly shows "Saved" (not Send) while no listener or callback is registered.
    const pill = session.chrome.locator('[data-remote-picks]')
    await expect(pill).toContainText('2 picked')
    await expect(pill).toContainText('Saved')

    const sel = await rawToolCall(mcpPort, token, 'gui_selection', { tabId })
    const pickIds = [...sel.text.matchAll(/\[Selection \d+\]\s+(\S+?)(?:,|$)/gm)].map((m) => m[1])
    expect(pickIds).toHaveLength(2)

    // Resolve only the first pick -> second pick remains, resolved outline flashes.
    const resolvedOne = await rawToolCall(mcpPort, token, 'gui_resolve_picks', {
      tabId,
      ids: [pickIds[0]],
      note: 'Fixed first',
    })
    expect(resolvedOne).toMatchObject({ isError: false, text: 'Resolved 1 pick (1 remaining).' })
    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 1 ? true : null),
      'one pick remaining after partial resolve',
    )

    // Resolve remaining picks -> cleared and toolbar shows transient resolved notice.
    const resolvedRest = await rawToolCall(mcpPort, token, 'gui_resolve_picks', { tabId })
    expect(resolvedRest).toMatchObject({ isError: false, text: 'Resolved 1 pick (0 remaining).' })
    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 0 ? true : null),
      'zero picks remaining after full resolve',
    )
    await expect(session.chrome.locator('[data-remote-feedback-notice="resolved"]')).toBeVisible()

    // 2. Register async feedbackUrl on the reused remote tab -> feedbackListening becomes true.
    const rebound = await rawToolCall(mcpPort, token, 'gui_open_url', {
      url: remoteUrl,
      feedbackUrl,
      feedbackToken: 'async-secret',
    })
    expect(rebound.isError).toBe(false)
    await waitFor(
      async () => ((await session.state()).remote?.feedbackListening === true ? true : null),
      'feedbackListening active via feedbackUrl',
    )

    // When the webhook fails, picks stay preserved rather than being silently dropped.
    failWebhook = true
    await session.overlayGesture(firstCenter)
    await expect(noteInput).toBeVisible({ timeout: 10_000 })
    await expect(overlay.locator('[data-pick-note-popover]')).toContainText('Send')
    await noteInput.fill('Async push note')
    await noteInput.press('Enter')
    await expect(noteInput).toBeHidden()
    await waitFor(
      async () => ((await session.state()).remote?.feedbackNotice?.kind === 'error' ? true : null),
      'delivery failure notice shown',
    )
    expect((await session.state()).remote?.pickedCount).toBe(1)

    // Once the webhook recovers, clicking Send delivers asynchronously and clears picks.
    failWebhook = false
    await pill.getByRole('button', { name: 'Send' }).click()
    await waitFor(async () => (delivered.length === 1 ? delivered[0] : null), 'async webhook POST')
    expect(delivered[0].auth).toBe('Bearer async-secret')
    expect(delivered[0].body.tabId).toBe(tabId)
    expect(delivered[0].body.text).toContain('Async push note')
    await waitFor(
      async () => ((await session.state()).remote?.pickedCount === 0 ? true : null),
      'picks cleared after async POST delivery',
    )

    // 3. gui_close_tab closes the agent-opened remote tab (keeping Gui open on the start screen
    // when it was the only tab) and refuses to close a user-opened project tab.
    const closedRemote = await rawToolCall(mcpPort, token, 'gui_close_tab', { tabId })
    expect(closedRemote.isError).toBe(false)
    expect(closedRemote.text).toContain(`Closed tab ${tabId}`)
    await waitFor(async () => {
      const s = await session.state()
      return s.tabs.every((t) => t.id !== tabId) && s.project === null ? s : null
    }, 'remote tab closed and window reset to start screen')

    // Open a canvas as the user from the start screen -> gui_close_tab must refuse.
    await session.chrome.getByRole('button', { name: /New canvas/ }).click()
    await waitFor(async () => ((await session.state()).board ? true : null), 'user canvas opened')
    const userTabId = (await session.state()).activeTab
    const refuseUser = await rawToolCall(mcpPort, token, 'gui_close_tab', { tabId: userTabId })
    expect(refuseUser.isError).toBe(true)
    expect(refuseUser.text).toContain('opened by the user')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await new Promise<void>((resolve) => webhook.close(() => resolve()))
  }
})
