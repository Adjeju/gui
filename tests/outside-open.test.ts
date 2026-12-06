import { expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import type { OutsideTarget } from '../src/main/outside-mcp'
import {
  declined,
  OPEN_ASK_MS,
  type OpenDeps,
  type OpenRequest,
  openForOutside,
  type RemoteOpenSpec,
} from '../src/main/outside-open'
import { deferred } from './deferred'

// gui_open (main/outside-open.ts): an agent outside Gui opens a project or canvas in the front
// window, without a chat, in the start-screen tab or a new tab there; a folder Gui has never
// opened is the user's to agree to first, on that start screen.

/** A fixture path as this platform spells it (`D:\\data\\…` on Windows). */
const p = (path: string) => resolve(path)
const CANVASES = p('/data/canvases')
/** A canvas kept in a folder of the user's, inside a project's repo */
const IN_REPO = p('/work/shop/design/landing')
const FOLDER_ID = '0123456789ab'

class FakeTab {
  root: string | null = null
  remote: { origin: string; url: string; host: string; title?: string; root?: string } | null = null
  answer = true
  prompt: { id: string; answer: (yes: boolean) => void } | null = null
  onAsk: (() => Promise<boolean>) | null = null
  asked: { folder: string; ms: number }[] = []
  askedUrls: { origin: string; url: string; title: string | undefined; ms: number }[] = []
  navigatedRemote: { url: string; title?: string; root?: string }[] = []
  constructor(readonly name: string) {}
  get hasProject() {
    return this.root !== null || this.remote !== null
  }
  get projectRoot() {
    return this.root
  }
  get remoteOrigin() {
    return this.remote?.origin ?? null
  }
  get previewUrl() {
    return this.remote?.url ?? null
  }
  outsideTarget(): OutsideTarget | null {
    if (this.remote) {
      return {
        tabId: this.name,
        kind: 'remote',
        name: this.remote.title ?? this.remote.host,
        root: this.remote.root ?? '',
        url: this.remote.url,
        preview: () => `Remote preview: loaded ${this.remote?.url}.`,
        live: () => true,
        closed: new AbortController().signal,
        selection: () => [],
        backends: { tools: {} as never, recordings: {} as never, board: null },
      }
    }
    if (!this.root) return null
    return {
      tabId: this.name,
      kind: this.root.startsWith(CANVASES) || this.root === IN_REPO ? 'canvas' : 'project',
      name: basename(this.root),
      root: this.root,
      preview: () => '',
      live: () => true,
      closed: new AbortController().signal,
      selection: () => [],
      backends: { tools: {} as never, recordings: {} as never, board: null },
    }
  }
  getState() {
    return { openRequest: this.prompt }
  }
  answerOpenRequest(id: string, yes: boolean) {
    if (this.prompt?.id === id) this.prompt.answer(yes)
  }
  async askToOpenFolder(folder: string, ms: number) {
    this.asked.push({ folder, ms })
    return this.onAsk ? this.onAsk() : this.answer
  }
  async askToOpenUrl(origin: string, url: string, title: string | undefined, ms: number) {
    this.askedUrls.push({ origin, url, title, ms })
    return this.onAsk ? this.onAsk() : this.answer
  }
  async navigateRemote(url: string, title?: string, root?: string) {
    this.navigatedRemote.push({ url, title, root })
    if (this.remote) {
      this.remote = {
        ...this.remote,
        url,
        ...(title !== undefined ? { title } : {}),
        ...(root !== undefined ? { root } : {}),
      }
    }
  }
}

class FakeWindow {
  tabs: FakeTab[]
  activeTab: FakeTab
  shownInactive = 0
  constructor(
    readonly name: string,
    tab = new FakeTab(`${name}:1`),
  ) {
    this.tabs = [tab]
    this.activeTab = tab
  }
  newTab() {
    const tab = new FakeTab(`${this.name}:${this.tabs.length + 1}`)
    this.tabs.push(tab)
    this.activeTab = tab
    return tab
  }
  showTab(tab: FakeTab) {
    if (this.tabs.includes(tab)) this.activeTab = tab
  }
}

/** Folders that exist, and those Gui knows (recent or trusted). */
function world({
  windows = [new FakeWindow('front')],
  folders = [p('/work/shop'), p('/work/new-app'), join(CANVASES, 'abcdefabcdef'), IN_REPO],
  known = [p('/work/shop')],
  trustedRemoteOrigins = [],
}: {
  windows?: FakeWindow[]
  folders?: string[]
  known?: string[]
  trustedRemoteOrigins?: string[]
} = {}) {
  const opened: { tab: string; kind: string; path: string }[] = []
  const openedRemote: { tab: string; remote: RemoteOpenSpec }[] = []
  const trustedOrigins = new Set<string>(trustedRemoteOrigins)
  const closed: string[] = []
  const deps: OpenDeps<FakeTab, FakeWindow> = {
    windows: () => windows,
    front: () => windows[0],
    newWindow: () => {
      const win = new FakeWindow(`new${windows.length}`)
      windows.push(win)
      return win
    },
    reveal: (win) => {
      win.shownInactive++
    },
    closeTab: (win, tab) => {
      win.tabs = win.tabs.filter((each) => each !== tab)
      win.activeTab = win.tabs[0]
      closed.push(tab.name)
    },
    isDirectory: async (path) => folders.includes(path),
    canvasRoot: async (id) =>
      id === FOLDER_ID ? IN_REPO : /^[a-z0-9]{12}$/.test(id) ? join(CANVASES, id) : null,
    canvasAt: async (path) =>
      path.startsWith(`${CANVASES}${sep}`) || path === IN_REPO ? path : null,
    projectRoot: async (folder) => folder,
    known: async (root) => known.includes(root),
    opening: () => false,
    open: async (tab, kind, path) => {
      opened.push({ tab: tab.name, kind, path })
      tab.root = path
    },
    knownRemoteOrigin: (origin) => trustedOrigins.has(origin),
    trustRemoteOrigin: (origin) => {
      trustedOrigins.add(origin)
    },
    openRemote: async (tab, remote) => {
      openedRemote.push({ tab: tab.name, remote })
      tab.remote = {
        origin: remote.origin,
        url: remote.url,
        host: remote.host,
        title: remote.title,
        root: remote.root,
      }
    },
  }
  const open = (request: OpenRequest) => openForOutside(request, deps)
  return { windows, deps, opened, openedRemote, trustedOrigins, closed, open }
}

test('from the start screen, a canvas opens in that tab, which shows without taking focus', async () => {
  const { windows, opened, open } = world()
  const target = await open({ canvas: 'abcdefabcdef' })
  expect(target.kind).toBe('canvas')
  expect(target.root).toBe(join(CANVASES, 'abcdefabcdef'))
  expect(opened).toEqual([{ tab: 'front:1', kind: 'canvas', path: join(CANVASES, 'abcdefabcdef') }])
  expect(windows[0].tabs).toHaveLength(1)
  expect(windows[0].shownInactive).toBeGreaterThan(0)
})

test('with a project in the front tab, it opens in a new tab there, which becomes the front one', async () => {
  const front = new FakeWindow('front')
  front.activeTab.root = p('/work/other')
  const { opened, open } = world({ windows: [front], folders: [p('/work/shop'), p('/work/other')] })
  await open({ folder: p('/work/shop') })
  expect(opened).toEqual([{ tab: 'front:2', kind: 'project', path: p('/work/shop') }])
  expect(front.activeTab.name).toBe('front:2')
  expect(front.tabs[0].root).toBe(p('/work/other'))
})

test('with no window, a new one opens for it', async () => {
  const { windows, opened, open } = world({ windows: [] })
  await open({ canvas: 'abcdefabcdef' })
  expect(windows).toHaveLength(1)
  expect(opened[0].tab).toBe('new0:1')
})

test('a canvas folder opens as a canvas; one already open shows its tab instead', async () => {
  const front = new FakeWindow('front')
  front.activeTab.root = join(CANVASES, 'abcdefabcdef')
  front.newTab()
  const { opened, open } = world({ windows: [front] })
  const target = await open({ folder: join(CANVASES, 'abcdefabcdef') })
  expect(target.kind).toBe('canvas')
  expect(opened).toEqual([])
  expect(front.activeTab.name).toBe('front:1')
})

test('a canvas in a folder of the user’s opens as a canvas, without asking, by folder or id', async () => {
  const { windows, opened, open } = world()
  const target = await open({ folder: IN_REPO })
  expect(target.kind).toBe('canvas')
  expect(windows[0].activeTab.asked).toEqual([])
  expect(opened).toEqual([{ tab: 'front:1', kind: 'canvas', path: IN_REPO }])

  const byId = world()
  expect((await byId.open({ canvas: FOLDER_ID })).root).toBe(IN_REPO)
})

test('a recent project opens without asking', async () => {
  const { windows, open } = world()
  await open({ folder: p('/work/shop') })
  expect(windows[0].activeTab.asked).toEqual([])
})

test('a folder Gui has never opened asks the user first, naming it, then opens', async () => {
  const { windows, opened, open } = world()
  const tab = windows[0].activeTab
  const target = await open({ folder: p('/work/new-app') })
  expect(tab.asked).toEqual([{ folder: p('/work/new-app'), ms: OPEN_ASK_MS }])
  expect(target.root).toBe(p('/work/new-app'))
  expect(opened).toEqual([{ tab: 'front:1', kind: 'project', path: p('/work/new-app') }])
})

test('declined, nothing opens, the tab made to ask goes, and the agent is told', async () => {
  const front = new FakeWindow('front')
  front.activeTab.root = p('/work/shop')
  const { opened, closed, open } = world({ windows: [front] })
  // The new tab is the one that asks; it says no.
  const newTab = front.newTab.bind(front)
  front.newTab = () => {
    const tab = newTab()
    tab.answer = false
    return tab
  }
  await expect(open({ folder: p('/work/new-app') })).rejects.toThrow(declined(p('/work/new-app')))
  expect(opened).toEqual([])
  expect(closed).toEqual(['front:2'])
  expect(front.tabs.map((tab) => tab.name)).toEqual(['front:1'])

  // Declined on the start screen: the tab stays, as it was.
  const start = world()
  start.windows[0].activeTab.answer = false
  await expect(start.open({ folder: p('/work/new-app') })).rejects.toThrow('declined')
  expect(start.closed).toEqual([])
  expect(start.windows[0].tabs).toHaveLength(1)
})

test("a path that isn't an existing folder, or isn't a full path, is refused before anything", async () => {
  const { windows, opened, open } = world({ folders: [p('/work/shop'), p('/work/package.json')] })
  await expect(open({ folder: p('/work/missing') })).rejects.toThrow(
    p('/work/missing is not a folder.'),
  )
  await expect(open({ folder: 'work/shop' })).rejects.toThrow("Give the folder's full path")
  await expect(open({ canvas: 'nope' })).rejects.toThrow('Gui has no canvas nope')
  await expect(open({ canvas: 'zzzzzzzzzzzz' })).rejects.toThrow('Gui has no canvas')
  expect(opened).toEqual([])
  expect(windows[0].activeTab.asked).toEqual([])
})

test('~ is the home folder', async () => {
  const shop = join(homedir(), 'shop')
  const { opened, open } = world({ folders: [shop], known: [shop] })
  await open({ folder: '~/shop' })
  expect(opened[0].path).toBe(shop)
})

test('gui_open_url asks once on an untrusted origin, remembers approval, and opens without taking focus', async () => {
  const { windows, openedRemote, trustedOrigins, open } = world()
  const tab = windows[0].activeTab
  const target = await open({
    url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
    title: 'my-app · hp-server',
    root: '/home/brijr/my-app',
  })

  expect(tab.askedUrls).toEqual([
    {
      origin: 'http://hp-server.tail1234.ts.net:5173',
      url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
      title: 'my-app · hp-server',
      ms: OPEN_ASK_MS,
    },
  ])
  expect(trustedOrigins.has('http://hp-server.tail1234.ts.net:5173')).toBe(true)
  expect(openedRemote).toEqual([
    {
      tab: 'front:1',
      remote: {
        url: 'http://hp-server.tail1234.ts.net:5173/dashboard',
        origin: 'http://hp-server.tail1234.ts.net:5173',
        host: 'hp-server.tail1234.ts.net:5173',
        title: 'my-app · hp-server',
        root: '/home/brijr/my-app',
      },
    },
  ])
  expect(target.kind).toBe('remote')
  expect(target.tabId).toBe('front:1')
  expect(target.name).toBe('my-app · hp-server')
  expect(target.url).toBe('http://hp-server.tail1234.ts.net:5173/dashboard')
  expect(target.root).toBe('/home/brijr/my-app')
  expect(windows[0].shownInactive).toBeGreaterThan(0)
})

test.each([
  { request: { folder: p('/work/new-app') } },
  { request: { url: 'http://127.0.0.1:5173/' } },
])('an aborted outside open dismisses its pending consent prompt', async ({ request }) => {
  const { windows, open, opened, openedRemote, trustedOrigins } = world()
  const tab = windows[0].activeTab
  const asked = deferred<void>()
  tab.onAsk = () =>
    new Promise((resolve) => {
      tab.prompt = {
        id: 'first',
        answer: (yes) => {
          tab.prompt = null
          resolve(yes)
        },
      }
      asked.resolve()
    })
  const caller = new AbortController()
  const pending = open({ ...request, signal: caller.signal })
  await asked.promise
  expect(tab.getState().openRequest?.id).toBe('first')
  caller.abort()
  expect(tab.getState().openRequest).toBeNull()
  await expect(pending).rejects.toBe(caller.signal.reason)
  expect(opened).toEqual([])
  expect(openedRemote).toEqual([])
  expect(trustedOrigins.size).toBe(0)
})

test('gui_open_url skips consent for already-trusted remote origins', async () => {
  const { windows, openedRemote, open } = world({
    trustedRemoteOrigins: ['http://100.64.10.2:3000'],
  })
  const target = await open({ url: 'http://100.64.10.2:3000/app' })
  expect(windows[0].activeTab.askedUrls).toEqual([])
  expect(openedRemote).toHaveLength(1)
  expect(target.kind).toBe('remote')
  expect(target.url).toBe('http://100.64.10.2:3000/app')
})

test('gui_open_url declined closes a freshly created tab and does not trust the origin', async () => {
  const front = new FakeWindow('front')
  front.activeTab.root = p('/work/shop')
  const { openedRemote, trustedOrigins, closed, open } = world({ windows: [front] })
  const newTab = front.newTab.bind(front)
  front.newTab = () => {
    const tab = newTab()
    tab.answer = false
    return tab
  }
  await expect(open({ url: 'http://100.64.0.5:5173/' })).rejects.toThrow(
    declined('http://100.64.0.5:5173'),
  )
  expect(openedRemote).toEqual([])
  expect(trustedOrigins.size).toBe(0)
  expect(closed).toEqual(['front:2'])
  expect(front.tabs.map((tab) => tab.name)).toEqual(['front:1'])
})

test('gui_open_url reuses an already-open tab with the same origin and navigates when path/query changes', async () => {
  const front = new FakeWindow('front')
  const { openedRemote, open } = world({
    windows: [front],
    trustedRemoteOrigins: ['http://hp-server.tail1234.ts.net:5173'],
  })
  const first = await open({
    url: 'http://hp-server.tail1234.ts.net:5173/',
    title: 'my-app · hp-server',
  })
  // Switch away to a fresh tab, then call gui_open_url on the same origin with a new path.
  front.newTab()
  expect(front.activeTab.name).toBe('front:2')

  const reused = await open({
    url: 'http://hp-server.tail1234.ts.net:5173/settings?tab=billing',
  })
  expect(reused.tabId).toBe(first.tabId)
  expect(reused.url).toBe('http://hp-server.tail1234.ts.net:5173/settings?tab=billing')
  expect(front.activeTab.name).toBe('front:1')
  expect(openedRemote).toHaveLength(1)
  expect(front.tabs[0].navigatedRemote).toEqual([
    {
      url: 'http://hp-server.tail1234.ts.net:5173/settings?tab=billing',
      title: undefined,
      root: undefined,
    },
  ])
})

test('gui_open_url rejects public, LAN, credentialed, and non-http URLs before asking or opening', async () => {
  const { windows, openedRemote, open } = world()
  for (const bad of [
    'https://example.com',
    'http://192.168.1.5:3000',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0:3000',
    'http://user:pass@localhost:3000',
    'file:///etc/passwd',
    'http://0144.0100.0.1:3000',
  ]) {
    await expect(open({ url: bad })).rejects.toThrow()
  }
  expect(openedRemote).toEqual([])
  expect(windows[0].activeTab.askedUrls).toEqual([])
})

test('gui_open_url rejects loopback for remote Tailscale callers and re-asks after trust is revoked', async () => {
  const front = new FakeWindow('front')
  const { trustedOrigins, open } = world({
    windows: [front],
    trustedRemoteOrigins: ['http://hp-server.tail1234.ts.net:5173'],
  })

  await expect(open({ url: 'http://localhost:5173/', remoteRequest: true })).rejects.toThrow(
    /cannot open loopback URLs/,
  )

  await open({ url: 'http://hp-server.tail1234.ts.net:5173/' })
  // Revoke trust while the tab is still open: next call must ask again instead of silently reusing.
  trustedOrigins.delete('http://hp-server.tail1234.ts.net:5173')
  const newTab = front.newTab.bind(front)
  front.newTab = () => {
    const tab = newTab()
    tab.answer = false
    return tab
  }
  await expect(open({ url: 'http://hp-server.tail1234.ts.net:5173/next' })).rejects.toThrow(
    declined('http://hp-server.tail1234.ts.net:5173'),
  )
})
