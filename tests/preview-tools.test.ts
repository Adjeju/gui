import { describe, expect, test } from 'bun:test'
import type { EncodableImage } from '../src/main/agent-image'

// The agent's page tools against a stand-in page: what they refuse and what they return.
// docs/architecture.md ("Preview tools for the agent") is the specification.

/** A stand-in image whose encodings shrink with it: PNG 4 bytes a pixel, JPEG by quality. */
class FakeImage implements EncodableImage {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getSize() {
    return { width: this.width, height: this.height }
  }
  toPNG() {
    return Buffer.alloc(this.width * this.height * 4)
  }
  toJPEG(quality: number) {
    return Buffer.alloc(Math.round((this.width * this.height * quality) / 100))
  }
  resize({ width, height }: { width: number; height: number }) {
    return new FakeImage(width, height) as this
  }
  isEmpty() {
    return false
  }
}

const { encodeWithin, MAX_AGENT_IMAGE_BYTES } = await import('../src/main/agent-image')
const { changedStyles, PreviewTools, VITE_ALLOWED_HOSTS_HINT, viteAllowedHostsHint, withinBytes } =
  await import('../src/main/preview-tools')
const { describeClip } = await import('../src/main/mcp-preview-tools')
const { logTail, LOG_LINE_MAX, LOG_TAIL_MAX } = await import('../src/main/startup')
type Deps = ConstructorParameters<typeof PreviewTools>[0]

const TARGET = { x: 10, y: 20, disabled: false, editable: true, submits: false }

/** A page at `url`, scrolled `scroll` px down, answering the protocol commands the tools send. */
function page(options: {
  url?: string
  origins?: string[]
  live?: () => boolean
  scroll?: number
  onGlide?: () => void
  /** The user watches the page: typing and the wheel take their time */
  paced?: boolean
  /** Each protocol command, as it's sent */
  onCommand?: (method: string) => void
  loading?: boolean
  /** What the page says to preview_wait's check, call by call */
  present?: () => unknown
  /** How large the page is drawn in its device frame */
  viewScale?: number
  /** Custom DOM.getBoxModel border quad for screenshot/inspect tests */
  border?: number[]
  /** Whether CLIPPED_BY_SCROLLER reports the element as clipped by a nested scroller */
  clipped?: boolean
  /** What Runtime.evaluate returns when evaluating FOCUSED_CENTER */
  focusedCenter?: { x: number; y: number }
  /** What Runtime.evaluate returns when evaluating snapshot */
  snapshotValue?: unknown
  /** Approved remote origin when previewing a remote dev server */
  remoteOrigin?: string | null
}) {
  const sent: { method: string; params?: Record<string, unknown> }[] = []
  let withoutHighlightCalls = 0
  const captures: Record<string, unknown>[] = []
  const pointerMoves: { at: { x: number; y: number }; options?: Record<string, unknown> }[] = []
  const pointerScrolls: (number | undefined)[] = []
  const pointerShowAts: { x: number; y: number }[] = []
  const pointerKeys: string[] = []
  const answers: Record<string, (params?: Record<string, unknown>) => unknown> = {
    'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
    'DOM.querySelectorAll': () => ({ nodeIds: [2] }),
    'DOM.describeNode': () => ({ node: { backendNodeId: 7, localName: 'button' } }),
    'DOM.scrollIntoViewIfNeeded': () => ({}),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main' } } }),
    'Page.createIsolatedWorld': () => ({ executionContextId: 3 }),
    'DOM.resolveNode': () => ({ object: { objectId: 'node' } }),
    'Runtime.callFunctionOn': (params) => {
      const fn = String(params?.functionDeclaration ?? '')
      if (fn.includes('overflowX')) return { result: { value: options.clipped ?? false } }
      if (fn.includes('const saved = []')) return { result: { objectId: 'restore-scroll' } }
      return { result: { value: TARGET } }
    },
    'Runtime.releaseObject': () => ({}),
    'Input.dispatchMouseEvent': () => ({}),
    'Input.dispatchKeyEvent': () => ({}),
    'Runtime.evaluate': (params) => {
      const expr = String(params?.expression ?? '')
      if (expr === 'devicePixelRatio') return { result: { value: 1 } }
      if (expr.includes('document.activeElement') && options.focusedCenter)
        return { result: { value: options.focusedCenter } }
      if (expr.includes('Main document only') && options.snapshotValue !== undefined)
        return { result: { value: options.snapshotValue } }
      return { result: { value: options.present?.() } }
    },
    'DOM.getBoxModel': () => ({
      model: { border: options.border ?? [40, 100, 140, 100, 140, 150, 40, 150] },
    }),
    'Page.getLayoutMetrics': () => ({
      cssLayoutViewport: {
        pageX: 0,
        pageY: options.scroll ?? 0,
        clientWidth: 800,
        clientHeight: 600,
      },
      cssVisualViewport: {
        pageX: 0,
        pageY: options.scroll ?? 0,
        clientWidth: 800,
        clientHeight: 600,
      },
      cssContentSize: { width: 800, height: 2400 },
    }),
  }
  const inspector = {
    exclusive: <T>(fn: (session: unknown) => Promise<T>) =>
      fn({
        querySelector: async () => 7,
        withoutHighlight: <R>(run: () => Promise<R>) => {
          withoutHighlightCalls++
          return run()
        },
      }),
    command: async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params })
      options.onCommand?.(method)
      return answers[method]?.(params) ?? {}
    },
    captureScreenshot: async (params: Record<string, unknown>) => {
      captures.push(params)
      return { data: Buffer.from('img').toString('base64') }
    },
    querySelector: async () => 7,
  }
  let loading = options.loading ?? false
  const wc = {
    isDestroyed: () => false,
    getURL: () => options.url ?? 'http://localhost:5173/',
    getTitle: () => 'App',
    isLoading: () => loading,
    reload: () => undefined,
    // A redirect: one load stops, and the next is already under way.
    on: (_event: string, listener: () => void) => setTimeout(listener, 10),
    off: () => undefined,
  }
  const deps = {
    wc,
    inspector,
    live: options.live ?? (() => true),
    origins: () => options.origins ?? ['http://localhost:5173'],
    ...(options.remoteOrigin !== undefined
      ? { remoteOrigin: () => options.remoteOrigin ?? null }
      : {}),
    elsewhere: "The preview is not showing the user's app.",
    inspectNode: async () => ({
      id: 'random',
      url: 'http://localhost:5173/',
      viewport: { width: 800, height: 600 },
      tag: 'button',
      selector: 'button',
      text: 'Buy',
      attributes: {},
      outerHTML: '<button>Buy</button>',
      rect: { x: 40, y: 100, width: 100, height: 50 },
      styles: {},
      componentStack: [],
      source: null,
      screenshot: null,
      crop: null,
    }),
    viewScale: () => options.viewScale ?? 1,
    restoreViewport: async () => undefined,
    guide: () => true,
    pointer: {
      paced: () => options.paced ?? false,
      move: async (at: { x: number; y: number }, moveOptions?: Record<string, unknown>) => {
        pointerMoves.push({ at, options: moveOptions })
        options.onGlide?.()
      },
      scroll: (ms?: number) => {
        pointerScrolls.push(ms)
      },
      showAt: (at: { x: number; y: number }) => {
        pointerShowAts.push(at)
      },
      key: (label: string) => {
        pointerKeys.push(label)
      },
    },
    website: { shown: () => null, takeClosedNote: () => null, close: () => undefined },
  } as unknown as Deps
  return {
    tools: new PreviewTools(deps),
    sent,
    captures,
    withoutHighlightCalls: () => withoutHighlightCalls,
    pointerMoves,
    pointerScrolls,
    pointerShowAts,
    pointerKeys,
    clicked: () =>
      sent.some(
        (c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed',
      ),
    /** What was typed, piece by piece */
    typed: () =>
      sent.filter((c) => c.method === 'Input.insertText').map((c) => String(c.params?.text)),
    /** Each mouse event's type and where it was sent */
    mice: () =>
      sent
        .filter((c) => c.method === 'Input.dispatchMouseEvent')
        .map((c) => ({ type: c.params?.type, x: c.params?.x, y: c.params?.y })),
    /** The wheel's deltas, event by event */
    wheeled: () =>
      sent
        .filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseWheel')
        .map((c) => Number(c.params?.deltaY)),
    stillLoading: (value: boolean) => {
      loading = value
    },
  }
}

describe('a project switch while a tool runs', () => {
  test("a click whose pointer was still gliding when the project closed doesn't land", async () => {
    let live = true
    const { tools, clicked } = page({ live: () => live, onGlide: () => (live = false) })
    const app = tools.shown()
    await expect(app.input((interactions) => interactions.click('#buy'))).rejects.toThrow(
      /project was closed/,
    )
    expect(clicked()).toBe(false)
  })

  test('with the project still open, the same click lands', async () => {
    const { tools, clicked } = page({})
    await tools.shown().input((interactions) => interactions.click('#buy'))
    expect(clicked()).toBe(true)
  })

  test('typing the user watches stops at the piece it was on when the project closed', async () => {
    let live = true
    const { tools, typed } = page({
      paced: true,
      live: () => live,
      onCommand: (method) => {
        if (method === 'Input.insertText') live = false
      },
    })
    await expect(
      tools.shown().input((interactions) => interactions.type('#name', 'Ada Lovelace')),
    ).rejects.toThrow(/project was closed/)
    expect(typed()).toEqual(['A'])
  })

  test('a call that starts after the project closed does nothing', () => {
    const { tools } = page({ live: () => false })
    expect(() => tools.shown()).toThrow(/project was closed/)
  })
})

describe('input the user watches goes at a pace they can follow', () => {
  test('typing goes in a few characters at a time, adding up to the text', async () => {
    const { tools, typed } = page({ paced: true })
    await tools.shown().input((interactions) => interactions.type('#name', 'Ada 👩🏽‍💻'))
    expect(typed().length).toBeGreaterThan(1)
    expect(typed().join('')).toBe('Ada 👩🏽‍💻')
    // The emoji goes in whole.
    expect(typed()).toContain('👩🏽‍💻')
  })

  test('unwatched, it types all at once', async () => {
    const { tools, typed } = page({})
    await tools.shown().input((interactions) => interactions.type('#name', 'Ada Lovelace'))
    expect(typed()).toEqual(['Ada Lovelace'])
  })

  test('the wheel scrolls in steps that slow down and add up to the whole', async () => {
    const { tools, wheeled } = page({ paced: true })
    await tools.shown().input((interactions) => interactions.scroll(600))
    const deltas = wheeled()
    expect(deltas.length).toBeGreaterThan(5)
    expect(deltas.reduce((sum, delta) => sum + delta, 0)).toBeCloseTo(600, 6)
    expect(deltas[0]).toBeGreaterThan(deltas[deltas.length - 1])
  })

  test('preview_motion scrolls at once, so its film starts as the scroll lands', async () => {
    const { tools, wheeled } = page({ paced: true })
    await tools.shown().input((interactions) => interactions.scroll(600), { atOnce: true })
    expect(wheeled()).toEqual([600])
  })
})

describe('input in a device frame drawn smaller', () => {
  // Under the frame's emulation, Chromium takes mouse input in the drawn view's pixels.
  test('clicks, hovers and the wheel are sent where the target is drawn', async () => {
    const { tools, mice, wheeled } = page({ viewScale: 0.5 })
    await tools.shown().input((interactions) => interactions.click('#buy'))
    await tools.shown().input((interactions) => interactions.hover('#buy'))
    await tools.shown().input((interactions) => interactions.scroll(300, 0, '#buy'))
    await tools.shown().input((interactions) => interactions.scroll(300))
    const at = { x: TARGET.x * 0.5, y: TARGET.y * 0.5 }
    expect(mice()).toEqual([
      { type: 'mouseMoved', ...at },
      { type: 'mousePressed', ...at },
      { type: 'mouseReleased', ...at },
      { type: 'mouseMoved', ...at },
      { type: 'mouseWheel', ...at },
      // The viewport's middle (800 × 600 CSS px)
      { type: 'mouseWheel', x: 200, y: 150 },
    ])
    // How far to scroll stays the page's CSS pixels.
    expect(wheeled()).toEqual([300, 300])
  })
})

describe("the app's tools act only on the app's own origin", () => {
  test('another server on this machine, which the app linked to, is refused', async () => {
    const { tools, clicked } = page({ url: 'http://localhost:8888/tree' })
    await expect(tools.shown().interactions.snapshot()).rejects.toThrow(
      /not showing the user's app/,
    )
    await expect(tools.shown().input((interactions) => interactions.click('#buy'))).rejects.toThrow(
      /not showing the user's app/,
    )
    expect(clicked()).toBe(false)
  })

  test('another address the dev server printed itself is the app too', async () => {
    const { tools, clicked } = page({
      url: 'http://localhost:3001/',
      origins: ['http://localhost:5173', 'http://localhost:3001'],
    })
    await tools.shown().input((interactions) => interactions.click('#buy'))
    expect(clicked()).toBe(true)
  })
})

test("inspect gives the element's box in page pixels, labelled, and nothing it can't use", async () => {
  const { tools } = page({ scroll: 500 })
  const element = await tools.inspect('button')
  // 100px down the viewport, 500px down the page.
  const { x, y, width, height } = element.pageBox
  expect({ x, y, width, height }).toEqual({ x: 40, y: 600, width: 100, height: 50 })
  expect(element).not.toHaveProperty('rect')
  expect(element).not.toHaveProperty('id')
  expect(element).not.toHaveProperty('crop')
  // A selector that only repeats the tag says nothing.
  expect(element).not.toHaveProperty('selector')
})

test("reload says when the page hasn't finished loading", async () => {
  const { tools, stillLoading } = page({})
  stillLoading(true)
  const reloaded = await tools.reload()
  expect(reloaded).toEqual({ url: 'http://localhost:5173/', loading: true })
})

describe('screenshots fit what the agent takes in', () => {
  const shot = (bytes: number) => ({
    data: Buffer.alloc(bytes).toString('base64'),
    mimeType: 'image/png' as 'image/png' | 'image/jpeg',
    width: 1600,
    height: 1960,
    viewportWidth: 800,
    cutAt: null,
    fullHeight: 1960,
  })

  test('one under the cap stays as it was', async () => {
    const small = shot(1000)
    expect(await withinBytes(small)).toBe(small)
  })

  test('one over it comes back as a JPEG within it', async () => {
    const capped = await withinBytes(
      shot(MAX_AGENT_IMAGE_BYTES + 1),
      () => new FakeImage(1600, 1960),
    )
    expect(capped.mimeType).toBe('image/jpeg')
    expect(Buffer.from(capped.data, 'base64').length).toBeLessThanOrEqual(MAX_AGENT_IMAGE_BYTES)
  })

  test('an image too big even as a JPEG is made smaller until it fits', () => {
    const encoded = encodeWithin(new FakeImage(4000, 4000), { png: false })
    expect(encoded.data.length).toBeLessThanOrEqual(MAX_AGENT_IMAGE_BYTES)
    expect(encoded.width).toBeLessThan(4000)
    expect(encoded.mimeType).toBe('image/jpeg')
  })

  test('a PNG that fits stays a PNG', () => {
    const encoded = encodeWithin(new FakeImage(100, 100))
    expect(encoded.mimeType).toBe('image/png')
  })
})

describe('dev server output is cut to fit', () => {
  test('long lines are cut with a marker', () => {
    const tail = logTail(`short\n${'x'.repeat(LOG_LINE_MAX + 100)}`, 10)
    expect(tail).toContain('short')
    expect(tail).toContain('…[100 more characters]')
    expect(tail.split('\n')[1].length).toBeLessThan(LOG_LINE_MAX + 40)
  })

  test('past the character cap, the oldest lines go first and it says so', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `${i} ${'y'.repeat(200)}`)
    const tail = logTail(lines.join('\n'), 400)
    expect(tail.length).toBeLessThanOrEqual(LOG_TAIL_MAX + 40)
    expect(tail).toMatch(/^…\[\d+ earlier lines left out\]/)
    expect(tail.endsWith(lines[399])).toBe(true)
  })
})

describe('preview_wait', () => {
  test('returns once the page shows what it waits for', async () => {
    let checks = 0
    const { tools } = page({ present: () => ++checks >= 3 })
    expect(await tools.shown().wait({ selector: '#toast' })).toMatch(
      /^`#toast` showed after \d+ms\.$/,
    )
    expect(checks).toBe(3)
  })

  test('says so when it never shows, after at most the time asked', async () => {
    const { tools } = page({ present: () => false })
    const started = Date.now()
    expect(await tools.shown().wait({ text: 'Saved', ms: 300 })).toBe(
      '"Saved" didn\'t show after 300ms.',
    )
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test('waits for something to go away', async () => {
    let checks = 0
    const { tools } = page({ present: () => ++checks < 2 })
    expect(await tools.shown().wait({ selector: '.spinner', gone: true })).toContain('went away')
  })

  test('a selector that does not parse is an error, not a wait', async () => {
    const { tools } = page({ present: () => 'invalid' })
    await expect(tools.shown().wait({ selector: '##' })).rejects.toThrow(/Invalid selector/)
  })

  test('stops if the project closes while it waits', async () => {
    let live = true
    const present = () => {
      live = false
      return false
    }
    const { tools } = page({ live: () => live, present })
    await expect(tools.shown().wait({ selector: '#toast', ms: 2000 })).rejects.toThrow(
      /project was closed/,
    )
  })
})

test("a forced state's styles are what changed, and what went back to its default", () => {
  expect(
    changedStyles(
      { color: 'black', 'box-shadow': '0 0 1px red', cursor: 'pointer' },
      { color: 'red', cursor: 'pointer', outline: 'blue solid 2px' },
    ),
  ).toEqual({ color: 'red', 'box-shadow': 'initial', outline: 'blue solid 2px' })
})

describe("recording_timeline's header", () => {
  const clip = { id: 'c', width: 800, height: 600, durationMs: 1234.5, frameCount: 3 }
  test('a short clip lists every frame timestamp', () => {
    expect(describeClip({ ...clip, timestamps: [0, 33.4, 66.6] })).toBe(
      'Recording c: 800×600, 1235 ms, 3 frames (indexes 0–2).\nFrame timestamps (ms): 0, 33, 67',
    )
  })

  test('a long one gives the interval and its longest gaps instead', () => {
    const timestamps = Array.from({ length: 300 }, (_, i) => i * 100 + (i >= 150 ? 900 : 0))
    const header = describeClip({ ...clip, frameCount: 300, timestamps })
    expect(header).toContain('Frames come about every 100 ms.')
    expect(header).toContain('1000 ms after frame 149')
    expect(header).not.toContain('Frame timestamps')
  })
})

describe('preview polish: no highlight strobe, no off-screen screenshot scroll, and pointer cues', () => {
  test('preview_wait and preview_snapshot do not toggle withoutHighlight', async () => {
    let checks = 0
    const { tools, withoutHighlightCalls } = page({
      present: () => ++checks >= 2,
      snapshotValue: {
        title: 'App',
        viewport: { width: 800, height: 600 },
        scroll: { x: 0, y: 0 },
        text: 'Hello',
        elements: [],
        omitted: 0,
      },
    })
    await tools.shown().wait({ selector: '#toast' })
    await tools.shown().interactions.snapshot()
    expect(withoutHighlightCalls()).toBe(0)
  })

  test('off-screen selector screenshot skips scrollIntoViewIfNeeded and scrollTo when not clipped by a nested scroller', async () => {
    const { tools, sent, captures, withoutHighlightCalls } = page({
      // Element below the 600px viewport, at y = 1400..1500.
      border: [40, 1400, 240, 1400, 240, 1500, 40, 1500],
      clipped: false,
    })
    const shot = await tools.shown().screenshot({ selector: '#footer' })
    expect(withoutHighlightCalls()).toBe(1)
    expect(sent.some((c) => c.method === 'DOM.scrollIntoViewIfNeeded')).toBe(false)
    expect(
      sent.some(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          String(c.params?.expression ?? '').includes('scrollTo'),
      ),
    ).toBe(false)
    expect(captures).toHaveLength(1)
    expect(captures[0]?.captureBeyondViewport).toBe(true)
    expect(shot.area).toEqual({ x: 24, y: 1384, width: 232, height: 132 })
  })

  test('selector screenshot scrolls and restores when clipped by a nested scroller', async () => {
    const { tools, sent } = page({
      border: [40, 100, 140, 100, 140, 150, 40, 150],
      clipped: true,
    })
    await tools.shown().screenshot({ selector: '#nested-item' })
    expect(sent.some((c) => c.method === 'DOM.scrollIntoViewIfNeeded')).toBe(true)
    expect(
      sent.some(
        (c) =>
          c.method === 'Runtime.callFunctionOn' &&
          String(c.params?.functionDeclaration ?? '') === 'function () { this() }',
      ),
    ).toBe(true)
  })

  test('selector-less preview_scroll moves the pointer to viewport center and signals scroll tracking', async () => {
    const { tools, pointerMoves, pointerScrolls } = page({ paced: true })
    await tools.shown().input((interactions) => interactions.scroll(400))
    expect(pointerMoves).toEqual([{ at: { x: 400, y: 300 }, options: { passing: true } }])
    expect(pointerScrolls).toHaveLength(1)
    expect(pointerScrolls[0]).toBeGreaterThan(0)
  })

  test('selector-less preview_press ensures pointer visibility at the focused element and shows keycap', async () => {
    const { tools, pointerShowAts, pointerKeys } = page({
      focusedCenter: { x: 120, y: 240 },
    })
    await tools.shown().input((interactions) => interactions.press('Enter'))
    expect(pointerShowAts).toEqual([{ x: 120, y: 240 }])
    expect(pointerKeys).toEqual(['Enter'])
  })
})

describe('Vite allowedHosts hint on remote preview snapshots', () => {
  const blockedSnapshot = {
    title: '',
    text: 'Blocked request. This host ("hp-server.tail1234.ts.net") is not allowed. To allow this host, add "hp-server.tail1234.ts.net" to `server.allowedHosts` in vite.config.js.',
    elements: [],
  }

  test('appends hint when remoteOrigin is set and page text shows Vite host block', async () => {
    const { tools } = page({
      url: 'http://hp-server.tail1234.ts.net:5173/',
      origins: ['http://hp-server.tail1234.ts.net:5173'],
      remoteOrigin: 'http://hp-server.tail1234.ts.net:5173',
      snapshotValue: blockedSnapshot,
    })
    const result = await tools.shown().snapshot()
    expect(result.snapshot).toEqual(blockedSnapshot)
    expect(result.hint).toBe(VITE_ALLOWED_HOSTS_HINT)
  })

  test('omits hint on local previews and non-blocked remote pages', async () => {
    const local = page({
      url: 'http://localhost:5173/',
      origins: ['http://localhost:5173'],
      snapshotValue: blockedSnapshot,
    })
    expect((await local.tools.shown().snapshot()).hint).toBeNull()

    const healthyRemote = page({
      url: 'http://hp-server.tail1234.ts.net:5173/',
      origins: ['http://hp-server.tail1234.ts.net:5173'],
      remoteOrigin: 'http://hp-server.tail1234.ts.net:5173',
      snapshotValue: { title: 'Dashboard', text: 'Welcome home', elements: [] },
    })
    expect((await healthyRemote.tools.shown().snapshot()).hint).toBeNull()
    expect(viteAllowedHostsHint(blockedSnapshot, null)).toBeNull()
  })
})
