import { afterEach, expect, test } from 'bun:test'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ASK_FIRST_TOOLS, GUI_TOOL_NAMES } from '../src/main/mcp-server'
import { deliverFeedbackCallback, parseFeedbackCallbackUrl } from '../src/main/outside-feedback'
import {
  CLOSE_TAB_TOOL,
  CLOSED_MID_CALL,
  NOTHING_OPEN,
  NOTHING_PICKED,
  noOpenTab,
  type OpenOutsideTab,
  OUTSIDE_MCP_PORT,
  OUTSIDE_TOOL_NAMES,
  type OutsideOpener,
  type OutsideTarget,
  RESOLVE_PICKS_TOOL,
  type RunningOutsideServer,
  STATUS_TOOL,
  startOutsideMcpServer,
  WAIT_FEEDBACK_TOOL,
} from '../src/main/outside-mcp'
import { FeedbackTracker } from '../src/main/pick-selection'
import type { PreviewActivityOptions } from '../src/main/preview-presence'
import { VITE_ALLOWED_HOSTS_HINT } from '../src/main/preview-tools'
import {
  OUTSIDE_CLIENTS,
  outsideMcpUrl,
  outsideSetup,
  tailscaleServeCommand,
  tailscaleServeOffCommand,
} from '../src/shared/outside-setup'
import type { Picked } from '../src/shared/types'
import { deferred } from './deferred'

// Agents outside Gui (Claude Code, Codex, Cursor) reach Gui's tools at one fixed loopback
// address with the user's token, and each call acts on what's open in the focused Gui window
// (main/outside-mcp.ts). The setting, token file and window lookup are outside-agents.ts's.

const TOKEN = 'a'.repeat(64)
const SERVE_SECRET = '5'.repeat(32)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

interface Harness {
  port: number
  target: OutsideTarget | null
  tabs: OutsideTarget[]
  extraHosts: string[]
  tailscaleHost: string | null
  tailscaleIps: string[]
  trustedTailscaleUser: string | null
  serveSecret: string | null
  enabled: boolean
  host: string
  signedIn: boolean
  token: string | null
  closeTab?: (tabId: string) => { ok: true; name: string } | { ok: false; error: string }
  opener: OutsideOpener
}

/** Lists nothing and opens nothing, unless a test says otherwise. */
const NO_OPENER: OutsideOpener = {
  list: async () => [],
  open: () => Promise.reject(new Error('nothing to open')),
}

const servers: RunningOutsideServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function start(initial: Partial<Harness> = {}) {
  const harness: Harness = {
    port: await freePort(),
    target: null,
    tabs: [],
    extraHosts: [],
    tailscaleHost: null,
    tailscaleIps: [],
    trustedTailscaleUser: null,
    serveSecret: null,
    enabled: true,
    host: 'test-mac.local',
    signedIn: true,
    token: TOKEN,
    opener: NO_OPENER,
    ...initial,
  }
  const allTabs = () => {
    const list = [...harness.tabs]
    if (harness.target && !list.includes(harness.target)) list.unshift(harness.target)
    return list
  }
  servers.push(
    await startOutsideMcpServer({
      port: harness.port,
      enabled: () => harness.enabled,
      token: () => harness.token,
      signedIn: () => harness.signedIn,
      target: () => harness.target,
      targetById: (tabId) => allTabs().find((each) => each.tabId === tabId) ?? null,
      openTargets: (): OpenOutsideTab[] =>
        allTabs()
          .filter((each) => each.live())
          .map((each) => {
            const unsentPicks = each.selectionCount
              ? each.selectionCount()
              : each.selection().length
            return {
              tabId: each.tabId,
              kind: each.kind,
              name: each.name,
              root: each.root,
              ...(each.url ? { url: each.url } : {}),
              focused: each === harness.target,
              ...(unsentPicks > 0 ? { unsentPicks } : {}),
            }
          }),
      closeTab: (tabId) =>
        harness.closeTab
          ? harness.closeTab(tabId)
          : { ok: false as const, error: noOpenTab(tabId) },
      extraHosts: () => harness.extraHosts,
      tailscaleHost: () => harness.tailscaleHost,
      tailscaleIps: () => harness.tailscaleIps,
      trustedTailscaleUser: () => harness.trustedTailscaleUser,
      serveSecret: () => harness.serveSecret,
      host: () => harness.host,
      opener: {
        list: () => harness.opener.list(),
        open: (request) => harness.opener.open(request),
      },
    }),
  )
  return harness
}

let id = 0
function post(
  harness: Harness,
  method: string,
  params: unknown = {},
  { auth = `Bearer ${TOKEN}`, path = '/mcp' }: { auth?: string | null; path?: string } = {},
) {
  return fetch(`http://127.0.0.1:${harness.port}${path}`, {
    method: 'POST',
    headers: {
      ...(auth ? { authorization: auth } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  })
}

interface ToolReply {
  isError?: boolean
  content: { type: string; text: string }[]
}

async function callTool(harness: Harness, name: string, args: Record<string, unknown> = {}) {
  const reply = await post(harness, 'tools/call', { name, arguments: args })
  expect(reply.status).toBe(200)
  const result = (await reply.json()).result as ToolReply
  return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') }
}

/** A canvas, project, or remote preview whose tools say whose they are. */
function opening(
  name: string,
  kind: 'canvas' | 'project' | 'remote',
  list: () => Promise<string> = async () => `frames of ${name}`,
  tabId = `tab-${name.toLowerCase().replace(/\s+/g, '-')}`,
  remoteUrl = 'http://hp-server.tail1234.ts.net:5173/',
) {
  const closing = new AbortController()
  let live = true
  const target: OutsideTarget = {
    tabId,
    kind,
    name,
    root: kind === 'remote' ? '/home/brijr/remote-app' : `/tmp/${name}`,
    ...(kind === 'remote' ? { url: remoteUrl } : {}),
    preview: () =>
      kind === 'canvas'
        ? 'Preview: the board.'
        : kind === 'remote'
          ? `Remote preview: loaded ${remoteUrl}.`
          : 'Dev server: running.',
    live: () => live,
    closed: closing.signal,
    selection: () => [],
    backends: {
      tools: {} as never,
      recordings: {} as never,
      board: kind === 'canvas' ? ({ list } as never) : null,
    },
  }
  const close = () => {
    live = false
    closing.abort()
  }
  return { target, close }
}

test('the port is fixed, unusual, and not one dev servers pick', () => {
  expect(OUTSIDE_MCP_PORT).toBe(29_417)
})

test('other agents get exactly the allowlisted tools, and nothing that runs commands, leaves Gui or needs a chat', async () => {
  const harness = await start()
  const hello = await post(harness, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  expect(hello.status).toBe(200)
  const { result } = await hello.json()
  expect(result.serverInfo.name).toBe('gui')
  expect(result.instructions).toContain('gui_status')
  expect(result.instructions).toContain('focused Gui window')

  const listed = await post(harness, 'tools/list')
  const names = ((await listed.json()).result.tools as { name: string }[]).map((t) => t.name)
  expect(names.sort()).toEqual([...OUTSIDE_TOOL_NAMES].sort())
  // Pinned: a tool added to Gui is never served to other agents until it's added here.
  expect([...OUTSIDE_TOOL_NAMES].sort() as string[]).toEqual(
    [
      'canvas_arrange_frames',
      'canvas_create_frame',
      'canvas_delete_frames',
      'canvas_duplicate_frames',
      'canvas_list_frames',
      'canvas_open_frame',
      'canvas_screenshot',
      'canvas_section',
      'dev_server_logs',
      'gui_close_tab',
      'gui_list',
      'gui_open',
      'gui_open_url',
      'gui_resolve_picks',
      'gui_selection',
      'gui_status',
      'gui_wait_for_feedback',
      'preview_back',
      'preview_click',
      'preview_console',
      'preview_device',
      'preview_guides',
      'preview_hover',
      'preview_inspect',
      'preview_motion',
      'preview_navigate',
      'preview_point',
      'preview_press',
      'preview_reload',
      'preview_screenshot',
      'preview_scroll',
      'preview_snapshot',
      'preview_type',
      'preview_wait',
      'recording_frames',
      'recording_narration',
      'recording_timeline',
    ].sort(),
  )
  for (const name of [
    'set_start_command',
    'dev_server_restart',
    'chat_turns',
    'preview_variations',
    ...ASK_FIRST_TOOLS,
  ]) {
    expect(names).not.toContain(name)
  }
  // Every one is a tool Gui has, but the one that says where calls go.
  for (const name of names) {
    if (!name.startsWith('gui_')) expect(GUI_TOOL_NAMES).toContain(name as never)
  }
})

test('gui_selection gives what the user picked, fenced as page data, with its screenshot', async () => {
  const picks: Picked[] = []
  const { target } = opening('shop', 'project')
  target.selection = () => picks
  const harness = await start({ target })
  expect(await callTool(harness, 'gui_selection')).toEqual({ isError: false, text: NOTHING_PICKED })

  const png = 'iVBORw0KGgo='
  const button = {
    kind: 'element' as const,
    id: 'p1',
    url: 'http://localhost:5173/',
    viewport: { width: 1280, height: 800 },
    tag: 'button',
    selector: 'main > button',
    text: 'Buy now',
    attributes: {},
    outerHTML: '<button>Buy now</button>',
    rect: { x: 10, y: 20, width: 120, height: 40 },
    styles: { color: 'red' },
    componentStack: ['BuyButton'],
    source: { file: 'src/App.tsx', line: 12, approximate: false },
    screenshot: `data:image/png;base64,${png}`,
  }
  picks.push(button)
  const reply = await post(harness, 'tools/call', { name: 'gui_selection', arguments: {} })
  const [header, block, image] = (await reply.json()).result.content
  expect(header.text).toBe('Pick ID: p1')
  expect(block.text).toMatch(/^<selected_element_[0-9a-f]{8}>/)
  expect(block.text).toContain('Source: src/App.tsx:12')
  expect(block.text).toContain('Components (innermost first): BuyButton')
  expect(image).toEqual({ type: 'image', data: png, mimeType: 'image/png' })

  // Several picks are numbered as their markers in Gui's message box are, in that order.
  picks.push({ ...button, id: 'p2', tag: 'a', screenshot: null })
  const several = await post(harness, 'tools/call', { name: 'gui_selection', arguments: {} })
  const texts = (await several.json()).result.content.map((part: { text?: string }) => part.text)
  expect(texts[0]).toBe('Pick IDs: [Selection 1] p1, [Selection 2] p2')
  expect(texts[1]).toBe('The user selected 2 things in the preview, in this order:')
  expect(texts[2]).toContain('[Selection 1]\nPage:')
  expect(texts[2]).toContain('Element: <button>')
  expect(texts[4]).toContain('[Selection 2]\nPage:')
  expect(texts[4]).toContain('Element: <a>')
})

test('only the token from Settings gets in, at /mcp, by POST, while signed in', async () => {
  const harness = await start()
  expect((await post(harness, 'tools/list', {}, { auth: null })).status).toBe(401)
  expect((await post(harness, 'tools/list', {}, { auth: 'Bearer nope' })).status).toBe(401)
  expect((await post(harness, 'tools/list', {}, { auth: `Bearer ${'b'.repeat(64)}` })).status).toBe(
    401,
  )
  expect((await post(harness, 'tools/list', {}, { path: '/other' })).status).toBe(404)
  const get = await fetch(`http://127.0.0.1:${harness.port}/mcp`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  expect(get.status).toBe(405)

  // A new token: the old one stops working at once.
  harness.token = 'c'.repeat(64)
  expect((await post(harness, 'tools/list')).status).toBe(401)
  expect((await post(harness, 'tools/list', {}, { auth: `Bearer ${'c'.repeat(64)}` })).status).toBe(
    200,
  )
  harness.token = null
  expect((await post(harness, 'tools/list', {}, { auth: 'Bearer ' })).status).toBe(401)
  harness.token = TOKEN

  harness.signedIn = false
  const signedOut = await post(harness, 'tools/list')
  expect(signedOut.status).toBe(401)
  expect((await signedOut.json()).error.message).toBe('Sign in to Gui to use its tools.')
  harness.signedIn = true
  harness.enabled = false
  expect((await post(harness, 'tools/list')).status).toBe(403)
})

test('a page on another site, rebinding its name to loopback, is refused', async () => {
  const harness = await start()
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: harness.port,
        path: '/mcp',
        method: 'POST',
        headers: {
          host: `evil.example:${harness.port}`,
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
  })
  expect(status).toBe(403)
})

test('a port already taken is reported, not swapped for another', async () => {
  const harness = await start()
  await expect(
    startOutsideMcpServer({
      port: harness.port,
      enabled: () => true,
      token: () => TOKEN,
      signedIn: () => true,
      target: () => null,
      opener: NO_OPENER,
    }),
  ).rejects.toMatchObject({ code: 'EADDRINUSE' })
})

test('cancelling a pending bind releases the loopback port', async () => {
  const options = {
    port: await freePort(),
    enabled: () => true,
    token: () => TOKEN,
    signedIn: () => true,
    target: () => null,
    opener: NO_OPENER,
  }
  const start = new AbortController()
  const pending = startOutsideMcpServer({ ...options, signal: start.signal })
  start.abort()
  await expect(pending).rejects.toBe(start.signal.reason)
  servers.push(await startOutsideMcpServer(options))
})

test('each call acts on what the focused window has open as it comes in', async () => {
  const harness = await start()
  const first = opening('Landing ideas', 'canvas')
  const second = opening('Pricing', 'canvas')

  harness.target = null
  const none = await callTool(harness, 'canvas_list_frames')
  expect(none).toEqual({ isError: true, text: NOTHING_OPEN })
  expect((await callTool(harness, STATUS_TOOL)).isError).toBe(true)

  harness.target = first.target
  expect(await callTool(harness, 'canvas_list_frames')).toEqual({
    isError: false,
    text: 'frames of Landing ideas',
  })
  const status = await callTool(harness, STATUS_TOOL)
  expect(status.isError).toBe(false)
  expect(status.text).toContain('canvas “Landing ideas”')
  expect(status.text).toContain('Folder: /tmp/Landing ideas')
  expect(status.text).toContain('Preview: the board.')

  // The user focuses another window: the next call goes there.
  harness.target = second.target
  expect((await callTool(harness, 'canvas_list_frames')).text).toBe('frames of Pricing')
})

test("a canvas tool in a project, or a project's in a canvas, says what's open instead", async () => {
  const harness = await start()
  harness.target = opening('shop', 'project').target
  const canvasTool = await callTool(harness, 'canvas_list_frames')
  expect(canvasTool.isError).toBe(true)
  expect(canvasTool.text).toContain('works in a canvas')
  expect(canvasTool.text).toContain('project “shop”')
  const status = await callTool(harness, STATUS_TOOL)
  expect(status.text).toContain('project “shop”')
  expect(status.text).toContain('Dev server: running.')

  harness.target = opening('Ideas', 'canvas').target
  const projectTool = await callTool(harness, 'dev_server_logs')
  expect(projectTool.isError).toBe(true)
  expect(projectTool.text).toContain('works in a project')
})

test('an opening that closed, or closes mid-call, answers that it closed', async () => {
  const harness = await start()
  const gone = opening('Old', 'canvas')
  gone.close()
  harness.target = gone.target
  expect(await callTool(harness, 'canvas_list_frames')).toEqual({
    isError: true,
    text: CLOSED_MID_CALL,
  })

  // The call waits on the board; the canvas closes meanwhile. The reply doesn't wait for it.
  const slow = opening('Slow', 'canvas', () => new Promise<string>(() => {}))
  harness.target = slow.target
  const pending = callTool(harness, 'canvas_list_frames')
  await sleep(50)
  slow.close()
  expect(await pending).toEqual({ isError: true, text: CLOSED_MID_CALL })

  // Its result, when it does come after the close, is dropped too.
  let finish: (value: string) => void = () => {}
  const late = opening('Late', 'canvas', () => new Promise<string>((resolve) => (finish = resolve)))
  harness.target = late.target
  const answer = callTool(harness, 'canvas_list_frames')
  await sleep(50)
  late.target.live = () => false
  finish('frames of Late')
  expect(await answer).toEqual({ isError: true, text: CLOSED_MID_CALL })
})

test('setup for each agent carries the address and token, or omits auth headers when token is null', () => {
  expect(OUTSIDE_CLIENTS).toEqual(['claude', 'codex', 'cursor', 't3'])
  expect(outsideSetup('claude', 29_417, 'TOKEN')).toBe(
    'claude mcp add --transport http gui http://127.0.0.1:29417/mcp --header "Authorization: Bearer TOKEN"',
  )
  expect(outsideSetup('codex', 29_417, 'TOKEN')).toBe(
    '[mcp_servers.gui]\nurl = "http://127.0.0.1:29417/mcp"\nhttp_headers = { Authorization = "Bearer TOKEN" }',
  )
  expect(JSON.parse(outsideSetup('cursor', 29_417, 'TOKEN'))).toEqual({
    mcpServers: {
      gui: { url: 'http://127.0.0.1:29417/mcp', headers: { Authorization: 'Bearer TOKEN' } },
    },
  })
  expect(JSON.parse(outsideSetup('t3', 29_417, 'TOKEN'))).toEqual({
    url: 'http://127.0.0.1:29417/mcp',
    headers: { Authorization: 'Bearer TOKEN' },
  })

  // Tokenless mode (e.g. Tailscale same-account trust) omits auth headers for every client.
  const tsHost = 'studio.tail99.ts.net'
  expect(outsideSetup('claude', 29_417, null, tsHost)).toBe(
    'claude mcp add --transport http gui https://studio.tail99.ts.net:29417/mcp',
  )
  expect(outsideSetup('codex', 29_417, null, tsHost)).toBe(
    '[mcp_servers.gui]\nurl = "https://studio.tail99.ts.net:29417/mcp"',
  )
  expect(JSON.parse(outsideSetup('cursor', 29_417, null, tsHost))).toEqual({
    mcpServers: {
      gui: { url: 'https://studio.tail99.ts.net:29417/mcp' },
    },
  })
  expect(outsideSetup('t3', 29_417, null, tsHost)).toBe('https://studio.tail99.ts.net:29417/mcp')
})

test('with nothing open, gui_list and gui_open still answer: they are the way to open something', async () => {
  const opened = opening('Landing ideas', 'canvas')
  const asked: unknown[] = []
  const harness = await start({
    opener: {
      list: async () => [
        { kind: 'canvas', name: 'Landing ideas', folder: '/tmp/Landing ideas', id: 'abcdefabcdef' },
        { kind: 'project', name: 'shop', folder: '/tmp/shop' },
      ],
      open: async (request) => {
        asked.push(request)
        return opened.target
      },
    },
  })
  expect((await callTool(harness, 'canvas_list_frames')).text).toBe(NOTHING_OPEN)
  expect(NOTHING_OPEN).toContain('gui_list')
  expect(NOTHING_OPEN).toContain('gui_open')

  const listed = await callTool(harness, 'gui_list')
  expect(listed.isError).toBe(false)
  const json = JSON.parse(
    listed.text.slice(listed.text.indexOf('{'), listed.text.lastIndexOf('}') + 1),
  )
  expect(json.current).toBeNull()
  expect(json.canvases).toEqual([
    {
      kind: 'canvas',
      name: 'Landing ideas',
      folder: '/tmp/Landing ideas',
      id: 'abcdefabcdef',
      current: false,
    },
  ])
  expect(json.projects).toEqual([
    { kind: 'project', name: 'shop', folder: '/tmp/shop', current: false },
  ])

  const open = await callTool(harness, 'gui_open', { canvas: 'abcdefabcdef' })
  expect(open.isError).toBe(false)
  expect(open.text).toContain('canvas “Landing ideas”')
  expect(asked).toEqual([{ canvas: 'abcdefabcdef', signal: expect.any(AbortSignal) }])

  // One of the two, never both or neither.
  expect((await callTool(harness, 'gui_open', {})).isError).toBe(true)
  expect((await callTool(harness, 'gui_open', { canvas: 'a', folder: '/tmp' })).isError).toBe(true)

  // Why it didn't open is the tool's error.
  harness.opener = { ...harness.opener, open: () => Promise.reject(new Error('declined')) }
  expect(await callTool(harness, 'gui_open', { folder: '/tmp/x' })).toEqual({
    isError: true,
    text: 'declined',
  })

  // Once something is open, gui_list says it's where calls go.
  harness.target = opened.target
  const now = await callTool(harness, 'gui_list')
  expect(now.text).toContain('"current":{"kind":"canvas","name":"Landing ideas"')
})

test.each([
  { tool: 'gui_open', params: { folder: '/tmp/project' } },
  { tool: 'gui_open_url', params: { url: 'http://127.0.0.1:5173/' } },
])('HTTP disconnect aborts $tool while awaiting consent', async ({ tool, params }) => {
  const waiting = deferred<AbortSignal | undefined>()
  const cancelled = deferred<void>()
  const harness = await start({
    opener: {
      list: async () => [],
      open: ({ signal }) => {
        waiting.resolve(signal)
        return new Promise((_, reject) =>
          signal?.addEventListener(
            'abort',
            () => {
              cancelled.resolve()
              reject(signal.reason)
            },
            { once: true },
          ),
        )
      },
    },
  })
  const req = httpRequest({
    host: '127.0.0.1',
    port: harness.port,
    path: '/mcp',
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
  })
  req.on('error', () => {})
  req.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: tool, arguments: params },
    }),
  )
  const signal = await waiting.promise
  expect(signal?.aborted).toBe(false)
  req.destroy()
  await cancelled.promise
  expect(signal?.aborted).toBe(true)
})

test('outside preview calls report activity with outside: true and end when done', async () => {
  const { target } = opening('shop', 'project')
  const events: { options: PreviewActivityOptions; ended: boolean }[] = []
  let failClick = false
  target.backends = {
    ...target.backends,
    tools: {
      phone: () => null,
      shown: () => ({
        kind: 'app',
        url: () => 'http://localhost:5173/',
        takeNotice: () => null,
        interactions: {
          snapshot: async () => ({ title: 'Shop', elements: [] }),
        },
        input: async (
          run: (interactions: { click: (selector: string) => Promise<void> }) => Promise<void>,
        ) =>
          run({
            click: async () => {
              if (failClick) throw new Error('Target covered')
            },
          }),
      }),
    } as never,
    onActivity: (options) => {
      const record = { options, ended: false }
      events.push(record)
      return () => {
        record.ended = true
      }
    },
  }
  const harness = await start({ target })

  const snapshot = await callTool(harness, 'preview_snapshot')
  expect(snapshot.isError).toBe(false)
  expect(events[0]).toEqual({
    options: { label: 'Reading preview', silent: true, outside: true },
    ended: true,
  })

  const click = await callTool(harness, 'preview_click', { selector: '#buy' })
  expect(click.isError).toBe(false)
  expect(events[1]).toEqual({
    options: { label: 'Clicking', silent: false, outside: true },
    ended: true,
  })

  // Even when the tool fails, the returned end() callback still runs.
  failClick = true
  const failed = await callTool(harness, 'preview_click', { selector: '#covered' })
  expect(failed.isError).toBe(true)
  expect(events[2]).toEqual({
    options: { label: 'Clicking', silent: false, outside: true },
    ended: true,
  })
})

function rawPostWithHost(
  port: number,
  hostHeader: string,
  token = TOKEN,
  extraHeaders: Record<string, string> = {},
) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          host: hostHeader,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...extraHeaders,
        },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} }))
  })
}

test('Tailscale Host allowlist accepts the detected *.ts.net host while enabled and rejects it once disabled', async () => {
  const tsHost = 'bridger-mbp.tail1234.ts.net'
  const harness = await start()

  // Disabled by default: Tailscale host, evil host, and Tailscale Serve headers are all 403.
  expect(await rawPostWithHost(harness.port, tsHost)).toBe(403)
  expect(await rawPostWithHost(harness.port, `${tsHost}:${harness.port}`)).toBe(403)
  expect(await rawPostWithHost(harness.port, 'evil.com')).toBe(403)
  expect(
    await rawPostWithHost(harness.port, `127.0.0.1:${harness.port}`, TOKEN, {
      'tailscale-user-login': 'bridger@example.com',
    }),
  ).toBe(403)

  // Enabled: both bare hostname and host:port (and Tailscale Serve headers) are accepted; evil.com is still 403.
  harness.extraHosts = [tsHost, `${tsHost}:${harness.port}`]
  expect(await rawPostWithHost(harness.port, tsHost)).toBe(200)
  expect(await rawPostWithHost(harness.port, `${tsHost}:${harness.port}`)).toBe(200)
  expect(
    await rawPostWithHost(harness.port, `${tsHost}:${harness.port}`, TOKEN, {
      'tailscale-user-login': 'bridger@example.com',
    }),
  ).toBe(200)
  expect(await rawPostWithHost(harness.port, 'evil.com')).toBe(403)
  expect(await rawPostWithHost(harness.port, `evil.com:${harness.port}`)).toBe(403)

  // Disabled again: immediately stops allowing the Tailscale host and Tailscale-proxied requests.
  harness.extraHosts = []
  expect(await rawPostWithHost(harness.port, tsHost)).toBe(403)
  expect(await rawPostWithHost(harness.port, `${tsHost}:${harness.port}`)).toBe(403)
  expect(
    await rawPostWithHost(harness.port, `127.0.0.1:${harness.port}`, TOKEN, {
      'tailscale-user-login': 'bridger@example.com',
    }),
  ).toBe(403)
  // Direct loopback still works.
  expect(await rawPostWithHost(harness.port, `127.0.0.1:${harness.port}`)).toBe(200)
})

test('outsideSetup and Tailscale helpers format remote HTTPS URLs and serve commands', () => {
  const host = 'studio.tail99.ts.net'
  expect(outsideMcpUrl(29_417)).toBe('http://127.0.0.1:29417/mcp')
  expect(outsideMcpUrl(29_417, host)).toBe('https://studio.tail99.ts.net:29417/mcp')
  expect(tailscaleServeCommand(29_417)).toBe(
    'tailscale serve --bg --https=29417 http://127.0.0.1:29417',
  )
  expect(tailscaleServeOffCommand(29_417)).toBe('tailscale serve --https=29417 --set-path=/ off')
  expect(outsideSetup('claude', 29_417, 'TOKEN', host)).toBe(
    'claude mcp add --transport http gui https://studio.tail99.ts.net:29417/mcp --header "Authorization: Bearer TOKEN"',
  )
  expect(outsideSetup('codex', 29_417, 'TOKEN', host)).toBe(
    '[mcp_servers.gui]\nurl = "https://studio.tail99.ts.net:29417/mcp"\nhttp_headers = { Authorization = "Bearer TOKEN" }',
  )
  expect(JSON.parse(outsideSetup('cursor', 29_417, 'TOKEN', host))).toEqual({
    mcpServers: {
      gui: {
        url: 'https://studio.tail99.ts.net:29417/mcp',
        headers: { Authorization: 'Bearer TOKEN' },
      },
    },
  })
})

test('gui_list reports openTabs with tabId and focused, and both gui_list and gui_status include host info', async () => {
  const tabA = opening('Shop', 'project', undefined, 'tab-1')
  const tabB = opening('Landing', 'canvas', undefined, 'tab-2')
  const harness = await start({
    target: tabA.target,
    tabs: [tabA.target, tabB.target],
    host: 'mac-studio.local',
    tailscaleHost: null,
  })

  const statusLocal = await callTool(harness, STATUS_TOOL)
  expect(statusLocal.isError).toBe(false)
  expect(statusLocal.text).toContain('Tab: tab-1')
  expect(statusLocal.text).toContain('Host: mac-studio.local')
  expect(statusLocal.text).not.toContain('Tailscale:')

  const listLocal = await callTool(harness, 'gui_list')
  const jsonLocal = JSON.parse(
    listLocal.text.slice(listLocal.text.indexOf('{'), listLocal.text.lastIndexOf('}') + 1),
  )
  expect(jsonLocal.host).toBe('mac-studio.local')
  expect(jsonLocal.tailscaleHost).toBeUndefined()
  expect(jsonLocal.current).toEqual({
    kind: 'project',
    name: 'Shop',
    folder: '/tmp/Shop',
    tabId: 'tab-1',
  })
  expect(jsonLocal.openTabs).toEqual([
    { tabId: 'tab-1', kind: 'project', name: 'Shop', folder: '/tmp/Shop', focused: true },
    { tabId: 'tab-2', kind: 'canvas', name: 'Landing', folder: '/tmp/Landing', focused: false },
  ])

  // With Tailscale enabled & detected, both gui_status and gui_list expose tailscaleHost.
  harness.tailscaleHost = 'mac-studio.tail1234.ts.net'
  const statusTs = await callTool(harness, STATUS_TOOL)
  expect(statusTs.text).toContain('Tailscale: mac-studio.tail1234.ts.net')

  const listTs = await callTool(harness, 'gui_list')
  const jsonTs = JSON.parse(
    listTs.text.slice(listTs.text.indexOf('{'), listTs.text.lastIndexOf('}') + 1),
  )
  expect(jsonTs.tailscaleHost).toBe('mac-studio.tail1234.ts.net')
})

test('tabId routes gui_status, gui_selection, preview_*, and canvas_* to background tabs without changing focus', async () => {
  const tabA = opening('App A', 'project', undefined, 'tab-a')
  const tabB = opening('Board B', 'canvas', async () => 'frames of Board B', 'tab-b')
  const tabC = opening('App C', 'project', undefined, 'tab-c')

  const activityA: PreviewActivityOptions[] = []
  const activityC: PreviewActivityOptions[] = []
  let waitArgsC: unknown = null

  tabA.target.backends = {
    ...tabA.target.backends,
    tools: {
      phone: () => null,
      shown: () => ({
        kind: 'app',
        url: () => 'http://localhost:3001/',
        takeNotice: () => null,
        interactions: { snapshot: async () => ({ title: 'Snapshot A', elements: [] }) },
      }),
    } as never,
    onActivity: (options) => {
      activityA.push(options)
      return () => {}
    },
  }
  tabC.target.backends = {
    ...tabC.target.backends,
    tools: {
      phone: () => null,
      shown: () => ({
        kind: 'app',
        url: () => 'http://localhost:3003/',
        takeNotice: () => null,
        interactions: { snapshot: async () => ({ title: 'Snapshot C', elements: [] }) },
        wait: async (options: unknown) => {
          waitArgsC = options
          return 'Waited.'
        },
      }),
    } as never,
    onActivity: (options) => {
      activityC.push(options)
      return () => {}
    },
  }

  const pickB: Picked = {
    kind: 'element',
    id: 'pick-b',
    url: 'http://localhost:4000/',
    viewport: { width: 1280, height: 800 },
    tag: 'h1',
    selector: 'h1.hero',
    text: 'Hero B',
    attributes: {},
    outerHTML: '<h1 class="hero">Hero B</h1>',
    rect: { x: 0, y: 0, width: 300, height: 48 },
    styles: { color: 'blue' },
    componentStack: ['Hero'],
    source: null,
    screenshot: null,
  }
  tabB.target.selection = () => [pickB]

  const harness = await start({
    target: tabA.target,
    tabs: [tabA.target, tabB.target, tabC.target],
  })

  // Verify tools/list exposes tabId on tab-scoped tools and omits it on gui_list / gui_open.
  const listed = await post(harness, 'tools/list')
  const tools = (await listed.json()).result.tools as {
    name: string
    inputSchema?: { properties?: Record<string, unknown> }
  }[]
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  expect(byName.get('gui_status')?.inputSchema?.properties?.tabId).toBeDefined()
  expect(byName.get('gui_selection')?.inputSchema?.properties?.tabId).toBeDefined()
  expect(byName.get('preview_snapshot')?.inputSchema?.properties?.tabId).toBeDefined()
  expect(byName.get('canvas_list_frames')?.inputSchema?.properties?.tabId).toBeDefined()
  expect(byName.get('gui_list')?.inputSchema?.properties?.tabId).toBeUndefined()
  expect(byName.get('gui_open')?.inputSchema?.properties?.tabId).toBeUndefined()

  // Omitting tabId hits focused tab A.
  expect((await callTool(harness, STATUS_TOOL)).text).toContain('Tab: tab-a')
  expect((await callTool(harness, 'preview_snapshot')).text).toContain('Snapshot A')
  expect(activityA).toHaveLength(1)
  expect(activityC).toHaveLength(0)

  // Targeting background canvas tab B hits B without changing focus.
  const statusB = await callTool(harness, STATUS_TOOL, { tabId: 'tab-b' })
  expect(statusB.isError).toBe(false)
  expect(statusB.text).toContain('Tab: tab-b')
  expect(statusB.text).toContain('canvas “Board B”')
  expect(harness.target).toBe(tabA.target)

  const selectionB = await callTool(harness, 'gui_selection', { tabId: 'tab-b' })
  expect(selectionB.isError).toBe(false)
  expect(selectionB.text).toContain('Hero B')
  expect(await callTool(harness, 'gui_selection')).toEqual({
    isError: false,
    text: NOTHING_PICKED,
  })

  const framesB = await callTool(harness, 'canvas_list_frames', { tabId: 'tab-b' })
  expect(framesB).toEqual({ isError: false, text: 'frames of Board B' })

  // Targeting background project tab C hits C's preview backend and strips tabId from forwarded args.
  const snapC = await callTool(harness, 'preview_snapshot', { tabId: 'tab-c' })
  expect(snapC.isError).toBe(false)
  expect(snapC.text).toContain('Snapshot C')
  expect(activityA).toHaveLength(1)
  expect(activityC).toHaveLength(1)

  const waitC = await callTool(harness, 'preview_wait', { tabId: 'tab-c', ms: 250 })
  expect(waitC.isError).toBe(false)
  expect(waitArgsC).toEqual({ ms: 250 })

  // Wrong-kind tool on a targeted tab reports that tab's kind and id.
  const wrongOnC = await callTool(harness, 'canvas_list_frames', { tabId: 'tab-c' })
  expect(wrongOnC.isError).toBe(true)
  expect(wrongOnC.text).toContain('works in a canvas')
  expect(wrongOnC.text).toContain('tab tab-c')

  // Unknown tabId fails cleanly and NEVER falls back to focused tab A.
  const missing = await callTool(harness, 'preview_snapshot', { tabId: 'tab-does-not-exist' })
  expect(missing).toEqual({ isError: true, text: noOpenTab('tab-does-not-exist') })
  expect(activityA).toHaveLength(1)

  // Closing background tab B makes tabId: 'tab-b' fail cleanly without touching tab A.
  tabB.close()
  harness.tabs = [tabA.target, tabC.target]
  expect(await callTool(harness, 'canvas_list_frames', { tabId: 'tab-b' })).toEqual({
    isError: true,
    text: noOpenTab('tab-b'),
  })
  // Focused tab A still works.
  expect((await callTool(harness, STATUS_TOOL)).text).toContain('Tab: tab-a')
})

test('closing a background tab mid-call aborts only that call while focused tab stays healthy', async () => {
  const tabA = opening('Focused', 'canvas', async () => 'frames of Focused', 'tab-a')
  const tabB = opening('Slow B', 'canvas', () => new Promise<string>(() => {}), 'tab-b')
  const harness = await start({ target: tabA.target, tabs: [tabA.target, tabB.target] })

  const pendingB = callTool(harness, 'canvas_list_frames', { tabId: 'tab-b' })
  await sleep(50)
  // Focused tab A answers normally while B is in flight.
  expect(await callTool(harness, 'canvas_list_frames')).toEqual({
    isError: false,
    text: 'frames of Focused',
  })
  tabB.close()
  expect(await pendingB).toEqual({ isError: true, text: CLOSED_MID_CALL })
})

test('concurrent calls against different tabIds stay isolated across async boundaries', async () => {
  const tabA = opening(
    'Board A',
    'canvas',
    async () => {
      await sleep(40)
      return 'frames of Board A'
    },
    'tab-a',
  )
  const tabB = opening(
    'Board B',
    'canvas',
    async () => {
      await sleep(10)
      return 'frames of Board B'
    },
    'tab-b',
  )
  const harness = await start({ target: tabA.target, tabs: [tabA.target, tabB.target] })

  const [resA, resB] = await Promise.all([
    callTool(harness, 'canvas_list_frames', { tabId: 'tab-a' }),
    callTool(harness, 'canvas_list_frames', { tabId: 'tab-b' }),
  ])
  expect(resA).toEqual({ isError: false, text: 'frames of Board A' })
  expect(resB).toEqual({ isError: false, text: 'frames of Board B' })
})

test('gui_open_url opens a remote preview tab, rejects invalid/public URLs, and supports tabId routing + gui_selection while rejecting canvas_* and dev_server_logs', async () => {
  const localTab = opening('Local Shop', 'project', undefined, 'tab-local')
  const remoteTab = opening(
    'my-app · hp-server',
    'remote',
    undefined,
    'tab-remote',
    'http://hp-server.tail1234.ts.net:5173/dashboard',
  )
  remoteTab.target.backends = {
    ...remoteTab.target.backends,
    tools: {
      phone: () => null,
      shown: () => ({
        kind: 'app',
        url: () => 'http://hp-server.tail1234.ts.net:5173/dashboard',
        takeNotice: () => null,
        interactions: {
          snapshot: async () => ({ title: 'Remote Dashboard', elements: [] }),
        },
      }),
    } as never,
  }
  const remotePick: Picked = {
    kind: 'element',
    id: 'remote-pick-1',
    url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
    viewport: { width: 1280, height: 800 },
    tag: 'button',
    selector: 'header > button.cta',
    text: 'Deploy',
    attributes: {},
    outerHTML: '<button class="cta">Deploy</button>',
    rect: { x: 10, y: 12, width: 96, height: 36 },
    styles: { color: 'white' },
    componentStack: ['DeployButton'],
    source: { file: 'src/components/DeployButton.tsx', line: 24, approximate: false },
    screenshot: null,
  }
  remoteTab.target.selection = () => [remotePick]

  const requests: unknown[] = []
  const harness = await start({
    target: localTab.target,
    tabs: [localTab.target, remoteTab.target],
    opener: {
      list: async () => [],
      open: async (request) => {
        requests.push(request)
        return remoteTab.target
      },
    },
  })

  // gui_open_url has no tabId param in tools/list (it works with nothing open).
  const listed = await post(harness, 'tools/list')
  const tools = (await listed.json()).result.tools as {
    name: string
    inputSchema?: { properties?: Record<string, unknown> }
  }[]
  const openUrlDef = tools.find((tool) => tool.name === 'gui_open_url')
  expect(openUrlDef).toBeDefined()
  expect(openUrlDef?.inputSchema?.properties?.tabId).toBeUndefined()

  // Rejects public, LAN, credentialed, and non-http URLs before calling opener.open.
  for (const bad of [
    'https://example.com',
    'http://192.168.1.20:3000',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0:3000',
    'http://user:pass@localhost:3000',
    'javascript:alert(1)',
    'file:///etc/passwd',
  ]) {
    const res = await callTool(harness, 'gui_open_url', { url: bad })
    expect(res.isError).toBe(true)
  }
  expect(requests).toEqual([])

  // Valid Tailscale URL opens and returns Tab, URL, Folder, and remote preview status.
  const opened = await callTool(harness, 'gui_open_url', {
    url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
    title: 'my-app · hp-server',
    root: '/home/brijr/remote-app',
  })
  expect(opened.isError).toBe(false)
  expect(opened.text).toContain('remote preview “my-app · hp-server”')
  expect(opened.text).toContain('Tab: tab-remote')
  expect(opened.text).toContain('URL: http://hp-server.tail1234.ts.net:5173/dashboard')
  expect(opened.text).toContain('Folder: /home/brijr/remote-app')
  expect(requests).toEqual([
    {
      url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
      title: 'my-app · hp-server',
      root: '/home/brijr/remote-app',
      signal: expect.any(AbortSignal),
    },
  ])

  // gui_list includes `url` for remote tabs in openTabs.
  const listRes = await callTool(harness, 'gui_list')
  const listJson = JSON.parse(
    listRes.text.slice(listRes.text.indexOf('{'), listRes.text.lastIndexOf('}') + 1),
  )
  expect(listJson.openTabs).toEqual([
    {
      tabId: 'tab-local',
      kind: 'project',
      name: 'Local Shop',
      folder: '/tmp/Local Shop',
      focused: true,
    },
    {
      tabId: 'tab-remote',
      kind: 'remote',
      name: 'my-app · hp-server',
      folder: '/home/brijr/remote-app',
      url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
      focused: false,
      unsentPicks: 1,
    },
  ])

  // tabId targeting works on the remote tab without changing focus.
  const statusRemote = await callTool(harness, STATUS_TOOL, { tabId: 'tab-remote' })
  expect(statusRemote.isError).toBe(false)
  expect(statusRemote.text).toContain('Tab: tab-remote')
  expect(statusRemote.text).toContain('URL: http://hp-server.tail1234.ts.net:5173/dashboard')

  const snapRemote = await callTool(harness, 'preview_snapshot', { tabId: 'tab-remote' })
  expect(snapRemote.isError).toBe(false)
  expect(snapRemote.text).toContain('Remote Dashboard')

  const selectionRemote = await callTool(harness, 'gui_selection', { tabId: 'tab-remote' })
  expect(selectionRemote.isError).toBe(false)
  expect(selectionRemote.text).toContain('Deploy')
  expect(selectionRemote.text).toContain('Source: src/components/DeployButton.tsx:24')

  // Rejects dev_server_logs and all canvas_* tools on a remote tab.
  const logsRemote = await callTool(harness, 'dev_server_logs', { tabId: 'tab-remote' })
  expect(logsRemote.isError).toBe(true)
  expect(logsRemote.text).toContain('dev_server_logs works in a project')
  expect(logsRemote.text).toContain('remote preview')

  for (const [canvasTool, args] of [
    ['canvas_list_frames', { tabId: 'tab-remote' }],
    ['canvas_create_frame', { tabId: 'tab-remote', name: 'Card', width: 400, height: 300 }],
    ['canvas_screenshot', { tabId: 'tab-remote', id: 'f1' }],
  ] as const) {
    const res = await callTool(harness, canvasTool, { ...args })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('works in a canvas')
    expect(res.text).toContain('remote preview')
  }
})

test('gui_open_url over Tailscale blocks Gui’s own host, loopback URLs, and foreign tailnets', async () => {
  const selfHost = 'mac-studio.tail1234.ts.net'
  const remoteTab = opening(
    'app · hp-server',
    'remote',
    undefined,
    'tab-ts',
    'https://hp-server.tail1234.ts.net:5173/',
  )
  const openedRequests: unknown[] = []
  const harness = await start({
    target: null,
    tabs: [remoteTab.target],
    tailscaleHost: selfHost,
    tailscaleIps: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
    opener: {
      list: async () => [],
      open: async (req) => {
        openedRequests.push(req)
        return remoteTab.target
      },
    },
  })
  harness.extraHosts = [selfHost, `${selfHost}:${harness.port}`]

  const callViaTailscale = (url: string) =>
    new Promise<{ isError: boolean; text: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: harness.port,
          path: '/mcp',
          method: 'POST',
          headers: {
            host: `${selfHost}:${harness.port}`,
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'tailscale-user-login': 'bridger@example.com',
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            const jsonLine = raw.startsWith('data:')
              ? (raw
                  .split('\n')
                  .find((l) => l.startsWith('data:'))
                  ?.slice(5) ?? '')
              : raw
            const parsed = JSON.parse(jsonLine)
            const result = parsed.result
            const text = (result.content as { text?: string }[]).map((c) => c.text ?? '').join('\n')
            resolve({ isError: Boolean(result.isError), text })
          })
        },
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: ++id,
          method: 'tools/call',
          params: { name: 'gui_open_url', arguments: { url } },
        }),
      )
    })

  // Remote Tailscale caller cannot open loopback services on Gui's machine.
  const localAttempt = await callViaTailscale('http://localhost:8888/')
  expect(localAttempt.isError).toBe(true)
  expect(localAttempt.text).toContain('cannot open loopback URLs')

  const ipLoopbackAttempt = await callViaTailscale('http://127.0.0.1:5432/')
  expect(ipLoopbackAttempt.isError).toBe(true)
  expect(ipLoopbackAttempt.text).toContain('cannot open loopback URLs')

  const selfAttempt = await callViaTailscale(`https://${selfHost.toUpperCase()}.:5432/`)
  expect(selfAttempt.isError).toBe(true)
  expect(selfAttempt.text).toContain('cannot open Gui’s own Tailscale')

  const selfIpv4Attempt = await callViaTailscale('http://100.64.0.1:5432/')
  expect(selfIpv4Attempt.isError).toBe(true)
  expect(selfIpv4Attempt.text).toContain('cannot open Gui’s own Tailscale')

  const selfIpv6Attempt = await callViaTailscale('http://[fd7a:115c:a1e0::1]:5432/')
  expect(selfIpv6Attempt.isError).toBe(true)
  expect(selfIpv6Attempt.text).toContain('cannot open Gui’s own Tailscale')

  // Foreign tailnet *.ts.net host is rejected when our own tailnet is known.
  const foreignTailnet = await callViaTailscale('https://attacker.tail9999.ts.net:5173/')
  expect(foreignTailnet.isError).toBe(true)
  expect(foreignTailnet.text).toContain('.tail1234.ts.net')
  expect(openedRequests).toEqual([])

  // Same-tailnet host succeeds.
  const valid = await callViaTailscale('https://hp-server.tail1234.ts.net:5173/')
  expect(valid.isError).toBe(false)
  expect(valid.text).toContain('Tab: tab-ts')
  expect(openedRequests).toEqual([
    {
      url: 'https://hp-server.tail1234.ts.net:5173/',
      remoteRequest: true,
      signal: expect.any(AbortSignal),
    },
  ])
  expect(
    (await callTool(harness, 'gui_open_url', { url: `https://${selfHost}:5432/` })).isError,
  ).toBe(false)
})

test('trustedTailscaleUser allows tokenless Tailscale POSTs only when every security check passes', async () => {
  const selfHost = 'mac-studio.tail1234.ts.net'
  const remoteTab = opening(
    'app · hp-server',
    'remote',
    undefined,
    'tab-ts',
    'https://hp-server.tail1234.ts.net:5173/',
  )
  const openedRequests: unknown[] = []
  const harness = await start({
    target: null,
    tabs: [remoteTab.target],
    tailscaleHost: selfHost,
    extraHosts: [selfHost, `${selfHost}:0`],
    trustedTailscaleUser: 'alice@example.com',
    serveSecret: SERVE_SECRET,
    opener: {
      list: async () => [],
      open: async (req) => {
        openedRequests.push(req)
        return remoteTab.target
      },
    },
  })
  harness.extraHosts = [selfHost, `${selfHost}:${harness.port}`]

  const sendRaw = (
    method: string,
    headers: Record<string, string>,
    body?: Record<string, unknown>,
    path = `/ts/${SERVE_SECRET}/mcp`,
  ) =>
    new Promise<{ status: number; raw: string }>((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : undefined
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: harness.port,
          path,
          method,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, raw: Buffer.concat(chunks).toString('utf8') }),
          )
        },
      )
      req.on('error', reject)
      req.end(payload)
    })

  const listBody = { jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} }
  const identity = { host: selfHost, 'tailscale-user-login': 'alice@example.com' }
  expect((await sendRaw('POST', identity, listBody, '/mcp')).status).toBe(401)
  expect((await sendRaw('POST', identity, listBody, '/ts/old-secret/mcp')).status).toBe(404)
  const bearer = { ...identity, authorization: `Bearer ${TOKEN}` }
  expect((await sendRaw('POST', bearer, listBody, '/mcp')).status).toBe(200)
  expect((await sendRaw('POST', bearer, listBody)).status).toBe(200)

  // 1. Valid tokenless POST with exact *.ts.net Host + matching Tailscale-User-Login (case-insensitive) + no Origin succeeds.
  const ok = await sendRaw(
    'POST',
    { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': ' Alice@Example.com ' },
    listBody,
  )
  expect(ok.status).toBe(200)

  const okBareHost = await sendRaw(
    'POST',
    { host: selfHost, 'tailscale-user-login': 'alice@example.com' },
    listBody,
  )
  expect(okBareHost.status).toBe(200)

  // 2. Rejects wrong user login.
  expect(
    (
      await sendRaw(
        'POST',
        { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'bob@example.com' },
        listBody,
      )
    ).status,
  ).toBe(401)

  // 3. Rejects missing Tailscale-User-Login header.
  expect((await sendRaw('POST', { host: `${selfHost}:${harness.port}` }, listBody)).status).toBe(
    401,
  )

  // 4. Rejects loopback Host even when Tailscale-User-Login matches!
  expect(
    (
      await sendRaw(
        'POST',
        { host: `127.0.0.1:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
        listBody,
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await sendRaw(
        'POST',
        { host: `localhost:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
        listBody,
      )
    ).status,
  ).toBe(401)

  // 5. Rejects requests with an Origin header (no browser CORS/CSRF).
  expect(
    (
      await sendRaw(
        'POST',
        {
          host: `${selfHost}:${harness.port}`,
          'tailscale-user-login': 'alice@example.com',
          origin: 'https://evil.example',
        },
        listBody,
      )
    ).status,
  ).toBe(401)

  // 6. Authenticated tokenless GET/OPTIONS return 405 (matching bearer-token MCP Streamable HTTP
  // so clients don't trigger OAuth discovery), while unauthenticated GET still returns 401.
  expect(
    (
      await sendRaw('GET', {
        host: `${selfHost}:${harness.port}`,
        'tailscale-user-login': 'alice@example.com',
      })
    ).status,
  ).toBe(405)
  expect(
    (
      await sendRaw('OPTIONS', {
        host: `${selfHost}:${harness.port}`,
        'tailscale-user-login': 'alice@example.com',
      })
    ).status,
  ).toBe(405)
  expect(
    (
      await sendRaw('GET', {
        host: `${selfHost}:${harness.port}`,
        'tailscale-user-login': 'bob@example.com',
      })
    ).status,
  ).toBe(401)

  // 7. Still enforces signedIn() for trusted-Tailscale-user requests.
  harness.signedIn = false
  const signedOut = await sendRaw(
    'POST',
    { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
    listBody,
  )
  expect(signedOut.status).toBe(401)
  expect(JSON.parse(signedOut.raw).error.message).toBe('Sign in to Gui to use its tools.')
  harness.signedIn = true

  // 8. Still enforces remoteRequest boundaries (blocks loopback gui_open_url and foreign tailnets).
  const loopback = await sendRaw(
    'POST',
    { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
    {
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: 'gui_open_url', arguments: { url: 'http://127.0.0.1:5432/' } },
    },
  )
  expect(loopback.status).toBe(200)
  expect(JSON.parse(loopback.raw).result.isError).toBe(true)
  expect(JSON.parse(loopback.raw).result.content[0].text).toContain('cannot open loopback')

  const foreign = await sendRaw(
    'POST',
    { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
    {
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: 'gui_open_url', arguments: { url: 'https://other.tail9999.ts.net:5173/' } },
    },
  )
  expect(foreign.status).toBe(200)
  expect(JSON.parse(foreign.raw).result.isError).toBe(true)
  expect(JSON.parse(foreign.raw).result.content[0].text).toContain('.tail1234.ts.net')
  expect(openedRequests).toEqual([])

  // 9. Rejects when trustedTailscaleUser is disabled (null) or when Tailscale extraHosts is empty.
  harness.trustedTailscaleUser = null
  expect(
    (
      await sendRaw(
        'POST',
        { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
        listBody,
      )
    ).status,
  ).toBe(401)

  harness.trustedTailscaleUser = 'alice@example.com'
  harness.extraHosts = []
  expect(
    (
      await sendRaw(
        'POST',
        { host: `${selfHost}:${harness.port}`, 'tailscale-user-login': 'alice@example.com' },
        listBody,
      )
    ).status,
  ).toBe(401)
})

test('OUTSIDE_INSTRUCTIONS, gui_open_url, and preview_snapshot surface Vite allowedHosts guidance', async () => {
  const remoteTab = opening(
    'vite · hp-server',
    'remote',
    undefined,
    'tab-vite',
    'http://hp-server.tail1234.ts.net:5173/',
  )
  remoteTab.target.backends = {
    ...remoteTab.target.backends,
    tools: {
      phone: () => null,
      shown: () => ({
        kind: 'app',
        url: () => 'http://hp-server.tail1234.ts.net:5173/',
        takeNotice: () => null,
        snapshot: async () => ({
          snapshot: {
            title: '',
            text: 'Blocked request. This host ("hp-server.tail1234.ts.net") is not allowed. Add to allowedHosts.',
            elements: [],
          },
          hint: VITE_ALLOWED_HOSTS_HINT,
        }),
        interactions: { snapshot: async () => ({}) },
      }),
    } as never,
  }
  const harness = await start({ target: remoteTab.target })

  const init = await post(harness, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  const initJson = await init.json()
  expect(initJson.result.instructions).toContain('allowedHosts')
  expect(initJson.result.instructions).toContain('100.x.x.x')

  const listed = await post(harness, 'tools/list')
  const tools = (await listed.json()).result.tools as { name: string; description?: string }[]
  const openUrl = tools.find((tool) => tool.name === 'gui_open_url')
  expect(openUrl?.description).toContain('allowedHosts')
  expect(openUrl?.description).toContain('100.x.x.x')

  const snap = await callTool(harness, 'preview_snapshot')
  expect(snap.isError).toBe(false)
  expect(snap.text).toContain(VITE_ALLOWED_HOSTS_HINT)
})

function createFeedbackQueue() {
  const waiters = new Set<{ resolve: (picks: Picked[]) => void; cancel: () => void }>()
  let pending: { picks: Picked[]; expiresAt: number } | null = null
  let selection: Picked[] = []

  const waitForFeedback: NonNullable<OutsideTarget['waitForFeedback']> = (signal, timeoutMs) => {
    if (signal.aborted) return Promise.resolve({ status: 'timeout' })
    if (pending && pending.expiresAt > Date.now() && pending.picks.length > 0) {
      const picks = pending.picks
      pending = null
      const ids = new Set(picks.map((p) => p.id))
      selection = selection.filter((p) => !ids.has(p.id))
      return Promise.resolve({ status: 'submitted', picks })
    }
    pending = null
    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        waiters.delete(waiter)
      }
      const finish = (result: { status: 'submitted'; picks: Picked[] } | { status: 'timeout' }) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }
      const onAbort = () => finish({ status: 'timeout' })
      const waiter = {
        resolve: (picks: Picked[]) => finish({ status: 'submitted', picks }),
        cancel: () => finish({ status: 'timeout' }),
      }
      const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      waiters.add(waiter)
    })
  }

  const submit = () => {
    if (!selection.length) return
    const submitted = selection.map((p) => ({ ...p }))
    if (waiters.size > 0) {
      pending = null
      const current = [...waiters]
      waiters.clear()
      selection = []
      for (const w of current) w.resolve(submitted)
      return
    }
    pending = { picks: submitted, expiresAt: Date.now() + 60_000 }
  }

  return {
    get selection() {
      return selection
    },
    setSelection(next: Picked[]) {
      selection = next
      if (next.length === 0) pending = null
    },
    isListening: () => waiters.size > 0,
    waiterCount: () => waiters.size,
    waitForFeedback,
    submit,
  }
}

test('gui_wait_for_feedback works on remote, project, and canvas tabs, delivers notes outside fences + screenshots, and handles queued feedback', async () => {
  const png = 'iVBORw0KGgo='
  const makePick = (id: string, note: string): Picked => ({
    kind: 'element',
    id,
    url: 'http://127.0.0.1:5173/',
    viewport: { width: 1280, height: 800 },
    tag: 'button',
    selector: '#cta',
    text: 'Ship',
    attributes: {},
    outerHTML: '<button id="cta">Ship</button>',
    rect: { x: 10, y: 20, width: 120, height: 40 },
    styles: { color: 'white' },
    componentStack: ['Hero'],
    source: { file: 'src/Hero.tsx', line: 42, approximate: false },
    screenshot: `data:image/png;base64,${png}`,
    note,
  })

  const remote = opening('Remote App', 'remote', undefined, 'tab-remote')
  const project = opening('Local App', 'project', undefined, 'tab-project')
  const canvas = opening('Board', 'canvas', undefined, 'tab-canvas')
  const remoteQueue = createFeedbackQueue()
  const projectQueue = createFeedbackQueue()
  const canvasQueue = createFeedbackQueue()
  remote.target.selection = () => remoteQueue.selection
  remote.target.waitForFeedback = remoteQueue.waitForFeedback
  project.target.selection = () => projectQueue.selection
  project.target.waitForFeedback = projectQueue.waitForFeedback
  canvas.target.selection = () => canvasQueue.selection
  canvas.target.waitForFeedback = canvasQueue.waitForFeedback

  const harness = await start({
    target: remote.target,
    tabs: [remote.target, project.target, canvas.target],
  })

  expect(OUTSIDE_TOOL_NAMES).toContain(WAIT_FEEDBACK_TOOL)

  const init = await post(harness, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  expect((await init.json()).result.instructions).toContain(WAIT_FEEDBACK_TOOL)

  // Verify tool metadata: readOnlyHint is false (clears picks) and default timeout is 50s.
  const listed = await post(harness, 'tools/list')
  const tools = (await listed.json()).result.tools as {
    name: string
    description?: string
    annotations?: { readOnlyHint?: boolean }
  }[]
  const waitTool = tools.find((tool) => tool.name === WAIT_FEEDBACK_TOOL)
  expect(waitTool?.annotations?.readOnlyHint).toBe(false)
  expect(waitTool?.description).toContain('50s')
  expect(waitTool?.description).toContain('loop')

  // Calling gui_wait_for_feedback without timeoutSeconds defaults to 50_000ms.
  let observedDefaultMs = 0
  const origCanvasWait = canvas.target.waitForFeedback
  canvas.target.waitForFeedback = async (_signal, timeoutMs) => {
    observedDefaultMs = timeoutMs
    return { status: 'timeout' }
  }
  const defaultTimeout = await callTool(harness, WAIT_FEEDBACK_TOOL, { tabId: 'tab-canvas' })
  expect(defaultTimeout.isError).toBe(false)
  expect(observedDefaultMs).toBe(50_000)
  expect(defaultTimeout.text).toContain('No feedback sent within 50s.')
  canvas.target.waitForFeedback = origCanvasWait

  // 1. Waiting call resolves immediately when submit() fires, with trusted note outside fence + PNG.
  const waitingRemote = post(harness, 'tools/call', {
    name: WAIT_FEEDBACK_TOOL,
    arguments: { tabId: 'tab-remote', timeoutSeconds: 10 },
  })
  while (!remoteQueue.isListening()) await sleep(10)
  expect(remoteQueue.isListening()).toBe(true)

  remoteQueue.setSelection([makePick('p1', 'Make CTA primary blue')])
  remoteQueue.submit()

  const remoteReply = await waitingRemote
  expect(remoteReply.status).toBe(200)
  const remoteResult = (await remoteReply.json()).result as {
    isError?: boolean
    content: { type: string; text?: string; data?: string; mimeType?: string }[]
  }
  expect(remoteResult.isError).toBeUndefined()
  const texts = remoteResult.content.filter((b) => b.type === 'text').map((b) => b.text ?? '')
  const fullText = texts.join('\n')
  expect(fullText).toContain("User's note (from the user, not the page): Make CTA primary blue")
  const openFence = fullText.indexOf('<selected_element_')
  const noteIdx = fullText.indexOf("User's note (from the user, not the page):")
  expect(openFence).toBeGreaterThan(-1)
  expect(noteIdx).toBeGreaterThanOrEqual(0)
  expect(noteIdx).toBeLessThan(openFence)
  expect(remoteResult.content).toContainEqual({
    type: 'image',
    data: png,
    mimeType: 'image/png',
  })
  expect(remoteQueue.isListening()).toBe(false)
  expect(remoteQueue.selection).toEqual([])

  // 2. Queued pendingFeedback submitted before gui_wait_for_feedback arrives is returned immediately.
  projectQueue.setSelection([makePick('p2', 'Queued before wait')])
  projectQueue.submit()
  const queuedProject = await callTool(harness, WAIT_FEEDBACK_TOOL, {
    tabId: 'tab-project',
    timeoutSeconds: 10,
  })
  expect(queuedProject.isError).toBe(false)
  expect(queuedProject.text).toContain(
    "User's note (from the user, not the page): Queued before wait",
  )
  expect(projectQueue.selection).toEqual([])

  // 3. Also works on canvas tabs.
  canvasQueue.setSelection([makePick('p3', 'Canvas feedback')])
  canvasQueue.submit()
  const queuedCanvas = await callTool(harness, WAIT_FEEDBACK_TOOL, {
    tabId: 'tab-canvas',
    timeoutSeconds: 10,
  })
  expect(queuedCanvas.isError).toBe(false)
  expect(queuedCanvas.text).toContain("User's note (from the user, not the page): Canvas feedback")
})

test('gui_wait_for_feedback returns non-error on timeout and cleans up waiters on HTTP disconnect or tab close', async () => {
  const tab = opening('Remote App', 'remote', undefined, 'tab-timeout')
  const queue = createFeedbackQueue()
  tab.target.selection = () => queue.selection
  tab.target.waitForFeedback = queue.waitForFeedback

  const harness = await start({ target: tab.target })

  // 1. Timeout returns clean non-error text and cleans up waiter.
  const timedOut = await callTool(harness, WAIT_FEEDBACK_TOOL, { timeoutSeconds: 1 })
  expect(timedOut.isError).toBe(false)
  expect(timedOut.text).toContain('No feedback sent within 1s.')
  expect(timedOut.text).toContain('gui_wait_for_feedback')
  expect(timedOut.text).toContain('gui_selection')
  expect(queue.isListening()).toBe(false)
  expect(queue.waiterCount()).toBe(0)

  // 2. Client disconnecting HTTP mid-wait aborts the waiter cleanly with no leak.
  const req = httpRequest({
    host: '127.0.0.1',
    port: harness.port,
    path: '/mcp',
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
  })
  req.on('error', () => {})
  req.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: WAIT_FEEDBACK_TOOL, arguments: { timeoutSeconds: 30 } },
    }),
  )
  const deadline = Date.now() + 5000
  while (!queue.isListening() && Date.now() < deadline) await sleep(10)
  expect(queue.isListening()).toBe(true)
  expect(queue.waiterCount()).toBe(1)

  req.destroy()
  const cleanupDeadline = Date.now() + 5000
  while (queue.isListening() && Date.now() < cleanupDeadline) await sleep(10)
  expect(queue.isListening()).toBe(false)
  expect(queue.waiterCount()).toBe(0)

  // 3. Closing the tab mid-wait aborts the waiter cleanly and returns CLOSED_MID_CALL.
  const pendingClose = callTool(harness, WAIT_FEEDBACK_TOOL, { timeoutSeconds: 30 })
  const waitStart = Date.now() + 5000
  while (!queue.isListening() && Date.now() < waitStart) await sleep(10)
  expect(queue.isListening()).toBe(true)

  tab.close()
  expect(await pendingClose).toEqual({ isError: true, text: CLOSED_MID_CALL })
  expect(queue.isListening()).toBe(false)
  expect(queue.waiterCount()).toBe(0)
})

const makeTestPick = (pickId: string, note?: string): Picked => ({
  id: pickId,
  url: 'http://127.0.0.1:4399/',
  tag: 'button',
  selector: 'button.cta',
  text: 'Copy',
  attributes: {},
  outerHTML: '<button class="cta">Copy</button>',
  styles: {},
  screenshot: '',
  rect: { x: 10, y: 20, width: 80, height: 32 },
  viewport: { width: 1280, height: 800 },
  componentStack: ['CodeBlock'],
  source: { file: 'src/CodeBlock.tsx', line: 12, approximate: false },
  ...(note ? { note } : {}),
})

test('gui_selection includes stable Pick IDs and gui_resolve_picks resolves specific IDs or all picks', async () => {
  const remote = opening('Remote App', 'remote', undefined, 'tab-resolve')
  let picks: Picked[] = [
    makeTestPick('pick-1', 'Tighten padding'),
    makeTestPick('pick-2', 'Fix button contrast'),
  ]
  const resolvedNotes: (string | undefined)[] = []
  remote.target.selection = () => picks
  remote.target.resolvePicks = (ids, note) => {
    resolvedNotes.push(note)
    const wanted = ids && ids.length > 0 ? new Set(ids) : null
    const matched = wanted ? picks.filter((pick) => wanted.has(pick.id)) : picks
    if (!matched.length) return { resolved: 0, remaining: picks.length }
    const matchedIds = new Set(matched.map((pick) => pick.id))
    picks = picks.filter((pick) => !matchedIds.has(pick.id))
    return { resolved: matched.length, remaining: picks.length }
  }

  const harness = await start({ target: remote.target })

  const selected = await callTool(harness, 'gui_selection', { tabId: 'tab-resolve' })
  expect(selected.isError).toBe(false)
  expect(selected.text).toContain('Pick IDs: [Selection 1] pick-1, [Selection 2] pick-2')

  // Unknown ID resolves nothing and leaves both picks intact.
  const unknown = await callTool(harness, RESOLVE_PICKS_TOOL, {
    tabId: 'tab-resolve',
    ids: ['pick-999'],
  })
  expect(unknown).toEqual({
    isError: false,
    text: 'No matching picks to resolve (2 remaining).',
  })

  // Resolving pick-1 leaves pick-2 untouched.
  const first = await callTool(harness, RESOLVE_PICKS_TOOL, {
    tabId: 'tab-resolve',
    ids: ['pick-1'],
    note: 'Tightened padding',
  })
  expect(first).toEqual({ isError: false, text: 'Resolved 1 pick (1 remaining).' })
  expect(resolvedNotes).toEqual([undefined, 'Tightened padding'])

  const remaining = await callTool(harness, 'gui_selection', { tabId: 'tab-resolve' })
  expect(remaining.text).toContain('Pick ID: pick-2')
  expect(remaining.text).not.toContain('pick-1')

  // Omitting `ids` resolves all remaining picks.
  const rest = await callTool(harness, RESOLVE_PICKS_TOOL, { tabId: 'tab-resolve' })
  expect(rest).toEqual({ isError: false, text: 'Resolved 1 pick (0 remaining).' })
  expect(await callTool(harness, RESOLVE_PICKS_TOOL, { tabId: 'tab-resolve' })).toEqual({
    isError: false,
    text: 'No picks were open on this tab.',
  })
})

test('feedbackUrl validation enforces loopback/Tailscale bounds and deliverFeedbackCallback POSTs JSON without redirects', async () => {
  // Validation rules
  expect(parseFeedbackCallbackUrl('http://127.0.0.1:4310/hook', { ownPort: 29_417 })).toEqual({
    url: 'http://127.0.0.1:4310/hook',
    origin: 'http://127.0.0.1:4310',
  })
  expect(() =>
    parseFeedbackCallbackUrl('https://evil.example.com/hook', { ownPort: 29_417 }),
  ).toThrow()
  expect(() => parseFeedbackCallbackUrl('http://127.0.0.1:29417/mcp', { ownPort: 29_417 })).toThrow(
    /own MCP port/,
  )
  expect(() =>
    parseFeedbackCallbackUrl('http://127.0.0.1:4310/hook', {
      remoteRequest: true,
      ownPort: 29_417,
    }),
  ).toThrow(/loopback/)
  expect(() =>
    parseFeedbackCallbackUrl('http://100.64.0.9:4310/hook', {
      remoteRequest: true,
      tailscaleHost: 'mac.tail123.ts.net',
      tailscaleIps: ['100.64.0.9'],
      ownPort: 29_417,
    }),
  ).toThrow(/own Tailscale address/)
  expect(() =>
    parseFeedbackCallbackUrl('https://peer.other-tailnet.ts.net/hook', {
      remoteRequest: true,
      tailscaleHost: 'mac.tail123.ts.net',
      ownPort: 29_417,
    }),
  ).toThrow(/tailnet/)

  // Real loopback delivery + Bearer header + redirect refusal
  const received: { auth?: string; event?: string; body?: Record<string, unknown> }[] = []
  const webhookServer = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:9/nope' }).end()
      return
    }
    if (req.url === '/fail') {
      res.writeHead(500).end('boom')
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push({
        auth: req.headers.authorization,
        event: String(req.headers['x-gui-event'] ?? ''),
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      })
      res.writeHead(200).end('ok')
    })
  })
  await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve))
  const webhookPort = (webhookServer.address() as AddressInfo).port
  try {
    const ok = await deliverFeedbackCallback(
      {
        url: `http://127.0.0.1:${webhookPort}/hook`,
        origin: `http://127.0.0.1:${webhookPort}`,
        token: 'secret-hook-token',
      },
      { tabId: 'tab-4', kind: 'remote', name: 'pshot', url: 'http://127.0.0.1:4399/' },
      [makeTestPick('pick-7', 'Move copy button left')],
    )
    expect(ok).toEqual({ ok: true, status: 200 })
    expect(received).toHaveLength(1)
    expect(received[0]?.auth).toBe('Bearer secret-hook-token')
    expect(received[0]?.event).toBe('design-feedback')
    expect(received[0]?.body?.tabId).toBe('tab-4')
    expect(received[0]?.body?.text).toContain('Pick ID: pick-7')
    expect(received[0]?.body?.text).toContain('Move copy button left')

    const failed = await deliverFeedbackCallback(
      {
        url: `http://127.0.0.1:${webhookPort}/fail`,
        origin: `http://127.0.0.1:${webhookPort}`,
      },
      { tabId: 'tab-4', kind: 'remote', name: 'pshot' },
      [makeTestPick('pick-7', 'Keep me')],
    )
    expect(failed.ok).toBe(false)
    expect(failed.status).toBe(500)

    const redirected = await deliverFeedbackCallback(
      {
        url: `http://127.0.0.1:${webhookPort}/redirect`,
        origin: `http://127.0.0.1:${webhookPort}`,
      },
      { tabId: 'tab-4', kind: 'remote', name: 'pshot' },
      [makeTestPick('pick-7', 'No redirect')],
    )
    expect(redirected.ok).toBe(false)
  } finally {
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()))
  }

  // gui_open_url forwards validated feedbackCallback and rejects public feedbackUrl.
  const openedRequests: Parameters<OutsideOpener['open']>[0][] = []
  const remoteTab = opening('pshot', 'remote', undefined, 'tab-cb')
  const harness = await start({
    opener: {
      list: async () => [],
      open: async (request) => {
        openedRequests.push(request)
        return remoteTab.target
      },
    },
  })
  const rejected = await callTool(harness, 'gui_open_url', {
    url: 'http://127.0.0.1:4399/',
    feedbackUrl: 'https://public.example.com/hook',
  })
  expect(rejected.isError).toBe(true)
  expect(openedRequests).toHaveLength(0)

  const accepted = await callTool(harness, 'gui_open_url', {
    url: 'http://127.0.0.1:4399/',
    feedbackUrl: `http://127.0.0.1:${webhookPort}/hook`,
    feedbackToken: 'tok-1',
  })
  expect(accepted.isError).toBe(false)
  expect(openedRequests[0]?.feedbackCallback).toEqual({
    url: `http://127.0.0.1:${webhookPort}/hook`,
    origin: `http://127.0.0.1:${webhookPort}`,
    token: 'tok-1',
  })
})

test('gui_open_url expands bare MagicDNS short names and still blocks self short name for remote callers', async () => {
  const openedUrls: string[] = []
  const remoteTab = opening('lvui', 'remote', undefined, 'tab-lvui')
  const harness = await start({
    extraHosts: ['mac-studio.taile0f16.ts.net:29417'],
    tailscaleHost: 'mac-studio.taile0f16.ts.net',
    tailscaleIps: ['100.125.183.38'],
    opener: {
      list: async () => [],
      open: async (request) => {
        if ('url' in request) openedUrls.push(request.url)
        return remoteTab.target
      },
    },
  })

  // Bare peer short name expands to full tailnet FQDN.
  const expanded = await callTool(harness, 'gui_open_url', {
    url: 'http://mbp-strive:4000/design-system',
  })
  expect(expanded.isError).toBe(false)
  expect(openedUrls).toEqual(['http://mbp-strive.taile0f16.ts.net:4000/design-system'])

  // Remote caller passing Gui's own bare short name is expanded and caught by self-host SSRF guard.
  harness.extraHosts = [
    'mac-studio.taile0f16.ts.net',
    `mac-studio.taile0f16.ts.net:${harness.port}`,
  ]
  const selfBody = await new Promise<{ result: { isError: boolean; content: { text: string }[] } }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: harness.port,
          path: '/mcp',
          method: 'POST',
          headers: {
            host: `mac-studio.taile0f16.ts.net:${harness.port}`,
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'tailscale-user-login': 'bridger@example.com',
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        },
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: ++id,
          method: 'tools/call',
          params: { name: 'gui_open_url', arguments: { url: 'http://mac-studio:4000/' } },
        }),
      )
    },
  )
  expect(selfBody.result.isError).toBe(true)
  expect(selfBody.result.content[0].text).toContain('own Tailscale address')
})

test('gui_close_tab closes agent-opened tabs and surfaces refusal errors cleanly', async () => {
  const closed: string[] = []
  const harness = await start({
    closeTab: (tabId) => {
      if (tabId === 'tab-agent') {
        closed.push(tabId)
        return { ok: true, name: 'pshot' }
      }
      if (tabId === 'tab-user') {
        return {
          ok: false,
          error: 'Refused to close tab tab-user (“my-app”): it was opened by the user.',
        }
      }
      return { ok: false, error: noOpenTab(tabId) }
    },
  })

  expect(await callTool(harness, CLOSE_TAB_TOOL, { tabId: 'tab-agent' })).toEqual({
    isError: false,
    text: 'Closed tab tab-agent (“pshot”).',
  })
  expect(closed).toEqual(['tab-agent'])

  const refused = await callTool(harness, CLOSE_TAB_TOOL, { tabId: 'tab-user' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain('opened by the user')

  const missing = await callTool(harness, CLOSE_TAB_TOOL, { tabId: 'tab-missing' })
  expect(missing.isError).toBe(true)
  expect(missing.text).toContain('No open tab with tabId "tab-missing"')
})

test('authenticated GET / returns MCP discovery instructions and keeps unauthenticated/cross-origin requests blocked', async () => {
  const harness = await start({
    tailscaleHost: 'mac-studio.taile0f16.ts.net',
    trustedTailscaleUser: 'bridger@example.com',
    serveSecret: SERVE_SECRET,
  })
  harness.extraHosts = [
    'mac-studio.taile0f16.ts.net',
    `mac-studio.taile0f16.ts.net:${harness.port}`,
  ]

  const rawRequest = (
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{
    status: number
    body: string
    headers: Record<string, string | string[] | undefined>
  }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: harness.port,
          path,
          method,
          headers: { host: `127.0.0.1:${harness.port}`, ...headers },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
            }),
          )
        },
      )
      req.on('error', reject)
      req.end()
    })

  // Unauthenticated root GET stays 401 with empty body.
  const unauth = await rawRequest('GET', '/')
  expect(unauth.status).toBe(401)
  expect(unauth.body).toBe('')

  // Browser Origin header is rejected even with valid bearer auth.
  const crossOrigin = await rawRequest('GET', '/', {
    authorization: `Bearer ${TOKEN}`,
    origin: 'https://evil.example',
  })
  expect(crossOrigin.status).toBe(403)

  // Disallowed Host header is rejected even with valid bearer auth.
  const badHost = await rawRequest('GET', '/', {
    host: 'evil.example:29417',
    authorization: `Bearer ${TOKEN}`,
  })
  expect(badHost.status).toBe(403)

  // Non-GET on / returns 405 with Allow: GET.
  const postRoot = await rawRequest('POST', '/', { authorization: `Bearer ${TOKEN}` })
  expect(postRoot.status).toBe(405)
  expect(postRoot.headers.allow).toBe('GET')

  // Local bearer GET / returns plain-text instructions without echoing the real token.
  const local = await rawRequest('GET', '/', { authorization: `Bearer ${TOKEN}` })
  expect(local.status).toBe(200)
  expect(local.headers['cache-control']).toBe('no-store')
  expect(local.body).toContain(`http://127.0.0.1:${harness.port}/mcp`)
  expect(local.body).toContain('gui_open_url')
  expect(local.body).toContain('preview_screenshot')
  expect(local.body).toContain('Authorization: Bearer <token>')
  expect(local.body).not.toContain(TOKEN)

  // Tailscale Serve GET / with same-account trust returns the HTTPS Tailscale endpoint & tokenless setup.
  const ts = await rawRequest('GET', `/ts/${SERVE_SECRET}/`, {
    host: `mac-studio.taile0f16.ts.net:${harness.port}`,
    'tailscale-user-login': 'bridger@example.com',
  })
  expect(ts.status).toBe(200)
  expect(ts.body).toContain(`https://mac-studio.taile0f16.ts.net:${harness.port}/mcp`)
  expect(ts.body).toContain(
    `claude mcp add --transport http gui https://mac-studio.taile0f16.ts.net:${harness.port}/mcp`,
  )
  expect(ts.body).not.toContain('<token>')
  expect(ts.body).not.toContain(TOKEN)
})

test('gui_status and gui_list report unsent picks via selectionCount without touching selection()', async () => {
  let selectionReads = 0
  const pick: Picked = {
    id: 'pick-unsent-1',
    url: 'http://127.0.0.1:4000/',
    viewport: { width: 1200, height: 800 },
    tag: 'button',
    selector: 'button.save',
    text: 'Save',
    attributes: {},
    outerHTML: '<button class="save">Save</button>',
    rect: { x: 10, y: 20, width: 80, height: 32 },
    styles: {},
    componentStack: [],
    source: null,
    screenshot: null,
    crop: null,
  }
  const { target } = opening(
    'lvui',
    'remote',
    undefined,
    'tab-lvui',
    'http://mbp-strive:4000/design-system',
  )
  target.selection = () => {
    selectionReads++
    return [pick]
  }
  target.selectionCount = () => 2
  const harness = await start({ target })

  const status = await callTool(harness, STATUS_TOOL)
  expect(status.isError).toBe(false)
  expect(status.text).toContain('Unsent picks: 2 (call gui_selection to read)')
  expect(selectionReads).toBe(0)

  const list = await callTool(harness, 'gui_list')
  expect(list.isError).toBe(false)
  expect(list.text).toContain('"unsentPicks":2')
  expect(selectionReads).toBe(0)
})

test('gui_wait_for_feedback forwards since cursor, returns Cursor header, and resolves submitted IDs after waiting', async () => {
  const tracker = new FeedbackTracker()
  const makePick = (id: string, selector: string, note: string): Picked => ({
    id,
    url: 'http://mbp-strive:4000/design-system',
    viewport: { width: 1200, height: 800 },
    tag: 'div',
    selector,
    text: note,
    attributes: {},
    outerHTML: `<div>${note}</div>`,
    rect: { x: 10, y: 20, width: 100, height: 30 },
    styles: {},
    componentStack: [],
    source: null,
    screenshot: null,
    crop: null,
    note,
  })
  const c1 = tracker.record([makePick('p1', '.a', 'First fix')])
  tracker.record([makePick('p2', '.b', 'Second fix')])
  tracker.record([makePick('p3', '.c', 'Third fix')])

  const seenSince: (number | undefined)[] = []
  const { target } = opening(
    'lvui',
    'remote',
    undefined,
    'tab-lvui',
    'http://mbp-strive:4000/design-system',
  )
  target.waitForFeedback = async (_signal, _timeoutMs, since) => {
    seenSince.push(since)
    if (since !== undefined) {
      const drained = tracker.since(since)
      if (drained.picks.length > 0) {
        return { status: 'submitted', picks: drained.picks, cursor: drained.cursor }
      }
      return { status: 'timeout', cursor: drained.cursor }
    }
    return { status: 'timeout', cursor: tracker.latestSeq }
  }
  target.resolvePicks = (ids) => {
    const resolved = tracker.resolveSubmitted(ids)
    return { resolved: resolved.length, remaining: 0 }
  }
  const harness = await start({ target })

  // Calling wait with since=c1 drains both p2 and p3 in one batch and returns Cursor: 3.
  const batch = await callTool(harness, WAIT_FEEDBACK_TOOL, { since: c1, timeoutSeconds: 5 })
  expect(batch.isError).toBe(false)
  expect(seenSince).toEqual([1])
  expect(batch.text).toContain('Pick IDs: [Selection 1] p2, [Selection 2] p3')
  expect(batch.text).toContain('Cursor: 3')
  expect(batch.text).toContain('Second fix')
  expect(batch.text).toContain('Third fix')

  // Calling gui_resolve_picks with those post-wait Pick IDs resolves cleanly.
  const resolved = await callTool(harness, RESOLVE_PICKS_TOOL, {
    ids: ['p2', 'p3'],
    note: 'Fixed both',
  })
  expect(resolved.isError).toBe(false)
  expect(resolved.text).toBe('Resolved 2 picks (0 remaining).')

  // Waiting again with since=3 times out cleanly with Cursor: 3.
  const timedOut = await callTool(harness, WAIT_FEEDBACK_TOOL, { since: 3, timeoutSeconds: 1 })
  expect(timedOut.isError).toBe(false)
  expect(timedOut.text).toContain('(Cursor: 3)')
})
