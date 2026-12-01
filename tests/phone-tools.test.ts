import { describe, expect, test } from 'bun:test'
import type { EncodableImage } from '../src/main/agent-image'
import { registerPreviewTools } from '../src/main/mcp-preview-tools'
import { PhoneTools, type ShownPhone } from '../src/main/phone-tools'
import { PreviewTools } from '../src/main/preview-tools'
import { describeRegion, describeViewport } from '../src/main/prompt'
import { MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { shotPoint } from '../src/shared/coords'
import type { DeviceInput, DeviceState } from '../src/shared/device'

// The agent's tools with a phone in the web page's place: which work there, and where a place
// in the screenshot it was shown is on the phone.

const SCREEN = { width: 1179, height: 2556 }

class Picture implements EncodableImage {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getSize() {
    return { width: this.width, height: this.height }
  }
  toPNG() {
    return Buffer.from('png')
  }
  toJPEG() {
    return Buffer.from('jpeg')
  }
  resize({ width, height }: { width: number; height: number }) {
    return new Picture(width, height) as this
  }
  isEmpty() {
    return false
  }
}

function phone() {
  const inputs: DeviceInput[] = []
  const urls: (string | null)[] = []
  /** What the next waits for the phone do */
  const settles: (() => Promise<void>)[] = []
  let state: DeviceState = {
    status: 'running',
    name: 'iPhone 17',
    screen: SCREEN,
    scale: 3,
  }
  const session = {
    id: 'one',
    get state() {
      return state
    },
    identity: { name: 'Gui iPhone', udid: 'SIM-UDID' },
    input: (input: DeviceInput) => void inputs.push(input),
    settled: () => settles.shift()?.() ?? Promise.resolve(),
    untypeable: () => on.without,
    screenshot: async () => new Uint8Array([1]),
    setUrl: (url: string | null) => void urls.push(url),
    reopen: () => void urls.push('again'),
  }
  const shown: ShownPhone = { name: 'iPhone', session, shown: true }
  let showing: ShownPhone | null = shown
  const on = {
    /** What it has no keys for */
    without: [] as string[],
    session,
    settles,
    host: () => showing,
    inputs,
    urls,
    /** The touches as short lines */
    touches: () =>
      inputs.map((input) =>
        input.kind === 'touch' ? `${input.phase} ${input.at.x},${input.at.y}` : input.kind,
      ),
    set: (next: Partial<ShownPhone> | null) => {
      showing = next && { ...shown, ...next }
    },
    become: (next: DeviceState) => {
      state = next
    },
  }
  return on
}

function phoneTools() {
  const on = phone()
  const tools = new PhoneTools(
    on.host,
    () => {},
    () => new Picture(SCREEN.width, SCREEN.height),
  )
  return { on, tools }
}

describe('places on the phone', () => {
  test('are in the pixels of the last screenshot, which fits the agent', async () => {
    const { on, tools } = phoneTools()
    await expect(tools.tap(shotPoint(1, 1))).rejects.toThrow('Take preview_screenshot first')
    const shot = await tools.screenshot()
    expect(shot).toMatchObject({ width: 904, height: 1960 })
    await tools.tap(shotPoint(452, 980))
    expect(on.touches()).toEqual(['down 590,1278', 'up 590,1278'])
    await expect(tools.tap(shotPoint(904, 10))).rejects.toThrow('outside the 904×1960')
    on.inputs.splice(0)
    await tools.tap(shotPoint(903.9, 1959.9))
    expect(on.touches()[0]).toBe('down 1178,2555')
  })

  test('a drag goes the other way, to the screen’s edge at most, and lifts where it ends', async () => {
    const { on, tools } = phoneTools()
    await tools.screenshot()
    await tools.scroll(shotPoint(452, 980), shotPoint(0, 5000))
    const touches = on.touches()
    expect(touches[0]).toBe('down 590,1278')
    expect(touches.at(-1)).toBe('up 590,0')
    expect(touches.slice(1, -1).every((line) => line.startsWith('move 590,'))).toBe(true)
    on.inputs.splice(0)
    await tools.scroll(null, shotPoint(-100, 0))
    expect(on.touches()[0]).toBe('down 590,1278')
    expect(on.touches().at(-1)).toBe('up 720,1278')
    await expect(tools.scroll(null, shotPoint(0, 0))).rejects.toThrow('nowhere')
  })

  test('gestures go one at a time', async () => {
    const { on, tools } = phoneTools()
    await tools.screenshot()
    await Promise.all([tools.tap(shotPoint(0, 0)), tools.tap(shotPoint(100, 0)), tools.type('a')])
    expect(on.touches()).toEqual(['down 0,0', 'up 0,0', 'down 130,0', 'up 130,0', 'text'])
  })

  test('another phone needs another screenshot', async () => {
    const { on, tools } = phoneTools()
    await tools.screenshot()
    on.set({ session: { ...on.session, id: 'two' } })
    await expect(tools.tap(shotPoint(1, 1))).rejects.toThrow('Take preview_screenshot first')
    expect(on.inputs).toEqual([])
  })

  test('they answer once the phone has taken it, and say when it may not have', async () => {
    const { on, tools } = phoneTools()
    await tools.screenshot()
    let taken!: () => void
    // The user's own input first, which may have failed; then the agent's.
    on.settles.push(
      () => Promise.reject(new Error('The user’s')),
      () =>
        new Promise((resolve) => {
          taken = resolve
        }),
    )
    let answered = false
    const typing = tools.type('abc').then(() => {
      answered = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(on.inputs).toEqual([{ kind: 'text', text: 'abc' }])
    expect(answered).toBe(false)
    const tapping = tools.tap(shotPoint(0, 0))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(on.touches()).toEqual(['text'])
    taken()
    await typing
    await tapping
    expect(on.touches()).toEqual(['text', 'down 0,0', 'up 0,0'])
    for (const act of [
      () => tools.type('a'),
      () => tools.press('Home'),
      () => tools.tap(shotPoint(0, 0)),
      () => tools.scroll(null, shotPoint(0, 100)),
    ]) {
      on.settles.push(
        async () => {},
        () => Promise.reject(new Error('Not taken')),
      )
      await expect(act()).rejects.toThrow('Not taken')
    }
  })

  test('a text with what no key types is refused whole, and says what', async () => {
    const { on, tools } = phoneTools()
    on.without = ['é', '–', '👍🏽', '\u00a0']
    await expect(tools.type('café')).rejects.toThrow(
      "Nothing was typed: the iPhone's keyboard here has no key for é – 👍🏽 U+00A0.",
    )
    expect(on.inputs).toEqual([])
    expect(() => tools.type('x'.repeat(MAX_DEVICE_TEXT + 1))).toThrow('1000 characters at most')
    on.without = []
    await tools.type('a\r\nb')
    expect(on.inputs).toEqual([{ kind: 'text', text: 'a\nb' }])
  })

  test('nothing reaches a phone that isn’t on screen', async () => {
    const { on, tools } = phoneTools()
    await tools.screenshot()
    on.set({ shown: false })
    await expect(tools.tap(shotPoint(1, 1))).rejects.toThrow("isn't on screen now")
    on.set({})
    on.become({ status: 'failed', reason: 'stream_failed', message: 'The phone stopped.' })
    await expect(tools.screenshot()).rejects.toThrow('The phone stopped.')
    expect(on.inputs).toEqual([])
  })

  test('typing and keys', async () => {
    const { on, tools } = phoneTools()
    await tools.type('hi')
    for (const key of ['Enter', 'Space', 'Backspace', 'Home'] as const) await tools.press(key)
    expect(on.inputs).toEqual([
      { kind: 'text', text: 'hi' },
      { kind: 'text', text: '\n' },
      { kind: 'text', text: ' ' },
      { kind: 'text', text: '\b' },
      { kind: 'key', key: 'home' },
    ])
    expect(() => tools.press('Tab')).toThrow('only Enter, Space, Backspace, Home')
  })
})

type Call = (args: Record<string, unknown>) => Promise<{
  isError?: boolean
  content: { type: string; text?: string }[]
}>

/** Every tool, registered on a preview whose page fails the test if anything touches it. */
function registered() {
  const on = phone()
  const deviceCalls: (string | undefined)[] = []
  const untouchable = new Proxy(
    {},
    {
      get() {
        throw new Error('The hidden page was touched')
      },
    },
  ) as never
  const tools = new PreviewTools({
    wc: untouchable,
    inspector: untouchable,
    problems: untouchable,
    website: untouchable,
    guides: untouchable,
    pointer: untouchable,
    viewScale: () => 1,
    devOrigin: () => 'http://localhost:5173',
    phone: on.host,
    device: async (target?: string) => {
      deviceCalls.push(target)
      return target ? `Switched to ${target}` : 'Current device'
    },
  } as unknown as ConstructorParameters<typeof PreviewTools>[0])
  const calls = new Map<string, Call>()
  const configs = new Map<
    string,
    { inputSchema?: Record<string, { safeParse(v: unknown): { success: boolean } }> }
  >()
  const server = {
    registerTool: (
      name: string,
      config: { inputSchema?: Record<string, { safeParse(v: unknown): { success: boolean } }> },
      call: Call,
    ) => {
      calls.set(name, call)
      configs.set(name, config)
    },
  }
  const activities: { label: string; silent?: boolean }[] = []
  registerPreviewTools(server as never, tools, {} as never, true, true, (options) => {
    activities.push(options)
    return () => {}
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await calls.get(name)?.(args)
    const said = result?.content.map((item) => item.text ?? '').join('\n') ?? ''
    return { error: result?.isError === true, said }
  }
  return { on, call, deviceCalls, configs, activities }
}

describe('the tools on a phone', () => {
  for (const [name, args] of [
    ['preview_snapshot', {}],
    ['preview_click', { selector: 'button' }],
    ['preview_hover', { selector: 'button' }],
    ['preview_type', { selector: 'input', text: 'hi' }],
    ['preview_press', { key: 'Enter', selector: 'input' }],
    ['preview_scroll', { deltaY: 100, selector: 'main' }],
    ['preview_wait', { text: 'Done' }],
    ['preview_point', { caption: 'Here' }],
    ['preview_variations', { set: 'hero', variants: [{ id: 'a', name: 'A' }] }],
    ['preview_guides', { add: [{ direction: 'vertical', at: 10 }] }],
    ['preview_screenshot', { selector: 'h1' }],
    ['preview_screenshot', { width: 390 }],
    ['preview_screenshot', { fullPage: true }],
    ['preview_motion', { play: 'watch' }],
    ['preview_inspect', { selector: 'h1' }],
    ['preview_console', {}],
    ['preview_open_website', { url: 'https://example.com' }],
    ['preview_back', {}],
  ] as const) {
    test(`${name} ${JSON.stringify(args)} says what works there`, async () => {
      const { on, call, activities } = registered()
      const { error, said } = await call(name, args)
      expect(error).toBe(true)
      expect(said).toStartWith("The preview is on an iPhone, where this doesn't work: use ")
      expect(on.inputs).toEqual([])
      expect(activities).toEqual([])
    })
  }

  test('the rest act on it', async () => {
    const { on, call, activities } = registered()
    expect(await call('preview_type', { text: 'hi' })).toEqual({
      error: false,
      said: 'Typed on the iPhone.',
    })
    expect((await call('preview_press', { key: 'Home' })).error).toBe(false)
    expect(on.inputs).toEqual([
      { kind: 'text', text: 'hi' },
      { kind: 'key', key: 'home' },
    ])
    expect((await call('preview_click', { x: 5 })).said).toContain('Pass `x` and `y`')
    expect((await call('preview_click', { x: 5, y: 5 })).said).toContain('preview_screenshot first')
    expect((await call('preview_wait', { ms: 1 })).said).toBe('Waited 1ms.')
    expect((await call('preview_navigate', { path: '/pricing' })).said).toContain(
      'http://localhost:5173/pricing',
    )
    expect((await call('preview_reload')).error).toBe(false)
    expect(on.urls).toEqual([null, 'http://localhost:5173/pricing', 'again'])
    expect(activities.map((a) => a.label)).toEqual([
      'Typing',
      'Pressing key',
      'Tapping',
      'Waiting on preview',
      'Opening page',
      'Reloading preview',
    ])
  })

  test('back on a page, places are refused', async () => {
    const { on, call } = registered()
    on.set(null)
    const { error, said } = await call('preview_type', { text: 'hi' })
    expect(error).toBe(true)
    expect(said).not.toContain('iPhone')
    expect(on.inputs).toEqual([])
  })

  test('preview_device works on both the phone and the web page', async () => {
    const { on, call, deviceCalls, configs, activities } = registered()
    const targetSchema = configs.get('preview_device')?.inputSchema?.target
    expect(targetSchema?.safeParse(undefined).success).toBe(true)
    expect(targetSchema?.safeParse('web').success).toBe(true)
    expect(targetSchema?.safeParse('iphone').success).toBe(true)
    expect(targetSchema?.safeParse('android').success).toBe(false)

    expect(await call('preview_device', {})).toEqual({ error: false, said: 'Current device' })
    expect(await call('preview_device', { target: 'web' })).toEqual({
      error: false,
      said: 'Switched to web',
    })
    on.set(null)
    expect(await call('preview_device', { target: 'iphone' })).toEqual({
      error: false,
      said: 'Switched to iphone',
    })
    expect(deviceCalls).toEqual([undefined, 'web', 'iphone'])
    expect(activities).toEqual([
      { label: 'Checking device', silent: true },
      { label: 'Switching to web', silent: false },
      { label: 'Switching to iPhone', silent: false },
    ])
  })
})

test('the prompt says the preview is a phone, and an area is of its screen', () => {
  const screen = { name: 'iPhone', width: 393, height: 852, fixed: true, phone: true } as const
  expect(describeViewport(screen)).toBe(
    'The user is viewing the preview on an iPhone (393×852 points), not as a web page.',
  )
  expect(describeViewport({ ...screen, simulator: { name: 'Gui iPhone', udid: 'ABC-123' } })).toBe(
    'The user is viewing the preview on an iPhone (393×852 points), not as a web page. Simulator: "Gui iPhone" (UDID ABC-123).',
  )
  expect(
    describeViewport({ ...screen, simulator: { name: 'Gui iPhone', udid: 'ABC-123' }, expo: true }),
  ).toBe(
    'The user is viewing the preview on an iPhone (393×852 points), not as a web page. Simulator: "Gui iPhone" (UDID ABC-123). It\'s their Expo app running natively in Expo Go, where the phone\'s preview tools work the same.',
  )
  expect(describeViewport({ ...screen, width: 0, height: 0 })).toContain("isn't up now")
  const area = describeRegion({
    kind: 'region',
    id: 'a',
    phone: 'iPhone',
    url: 'http://localhost:5173/',
    viewport: { width: 393, height: 852 },
    rect: { x: 10, y: 20, width: 100, height: 50 },
    screenshot: null,
    container: null,
  })
  expect(area).toContain("Area: 100×50 points at (10, 20) of the iPhone's screen")
  expect(area).toContain('http://localhost:5173/')
})
