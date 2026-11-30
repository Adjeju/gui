import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeviceDriver, PhoneApp } from '../src/main/device/driver'
import {
  buildFor,
  ExpoGo,
  type ExpoGoTools,
  expoGoArgs,
  expoGoHost,
  expoSdk,
  expoUrl,
  openExpoApp,
  safeArchive,
} from '../src/main/device/expo'
import { RunError, run } from '../src/main/device/simulators'
import { download } from '../src/main/download'
import { EXPO_ENV, expoServerAt, takeExpoPort } from '../src/main/expo-server'
import { MAX_EXPO_GO_ARCHIVE, MAX_EXPO_GO_UNPACKED } from '../src/shared/bounded'
import type { ProjectInfo } from '../src/shared/types'

let home = ''
let logged: ReturnType<typeof spyOn>
const servers: Server[] = []
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'gui-expo-')))
  logged = spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  logged.mockRestore()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
  await rm(home, { recursive: true, force: true })
})

async function serve(answer: Parameters<typeof createServer>[1]) {
  const server = createServer(answer)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

describe('the Expo server', () => {
  test('is started so that it opens nothing, and hot reload works', () => {
    expect(EXPO_ENV).toEqual({
      CI: undefined,
      EXPO_UNSTABLE_HEADLESS: '1',
      EXPO_NO_TELEMETRY: '1',
      NODE_OPTIONS: '--dns-result-order=ipv4first',
    })
  })

  test('gets a port nothing has, on either loopback address, and that no other got', async () => {
    const busy = async (host: string, port: number) =>
      (host === '127.0.0.1' && port === 8081) || (host === '::1' && port === 8082)
    const first = await takeExpoPort(busy)
    const second = await takeExpoPort(busy)
    expect([first.port, second.port]).toEqual([8083, 8084])
    first.release()
    const again = await takeExpoPort(busy)
    expect(again.port).toBe(8083)
    again.release()
    second.release()
    await expect(takeExpoPort(async () => true)).rejects.toThrow('no free port')
  })

  test('is ready once it says so, for this project', async () => {
    const folder = join(home, 'ma projé')
    await mkdir(folder)
    let root = ''
    let body = 'packager-status:starting'
    const port = await serve((request, response) => {
      response.setHeader('X-React-Native-Project-Root', root)
      response.end(request.url === '/status' ? body : 'a page')
    })
    expect(await expoServerAt(port, folder)).toBe(false)
    body = 'packager-status:running'
    expect(await expoServerAt(port, folder)).toBe(false)
    expect(await expoServerAt(port)).toBe(true)
    root = encodeURI(folder)
    expect(await expoServerAt(port, folder)).toBe(true)
    root = home
    expect(await expoServerAt(port, folder)).toBe(false)
    expect(await expoServerAt(port, home)).toBe(true)
    const page = await serve((_request, response) => void response.end('<h1>Hello</h1>'))
    expect(await expoServerAt(page)).toBe(false)
    expect(await expoServerAt(1)).toBe(false)
  })
})

describe('opening an Expo app', () => {
  test('its address, and a page of it', () => {
    expect(expoUrl('http://localhost:8081/')).toBe('exp://127.0.0.1:8081')
    expect(expoUrl('http://localhost:8081/a/b?c=1')).toBe('exp://127.0.0.1:8081/--/a/b?c=1')
    expect(expoGoArgs('http://localhost:8081/').slice(0, 4)).toEqual([
      '--initialUrl',
      'exp://127.0.0.1:8081',
      '-EXDevMenuIsOnboardingFinished',
      'YES',
    ])
  })

  test('the SDK is the installed one, the app’s own before its monorepo’s', async () => {
    const app = join(home, 'apps', 'mobile')
    await mkdir(app, { recursive: true })
    expect(await expoSdk(home, app)).toBeNull()
    const install = async (at: string, version: string) => {
      const folder = join(at, 'node_modules', 'expo')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'expo', version }))
    }
    await install(home, '57.0.2')
    expect(await expoSdk(home, app)).toBe(57)
    await install(app, '58.1.0-canary.1')
    expect(await expoSdk(home, app)).toBe(58)
  })

  test('Expo Go comes only from Expo’s hosts, over https', () => {
    const may = (url: string) => expoGoHost(new URL(url))
    expect(
      may('https://github.com/expo/expo-go-releases/releases/download/Expo-Go-58.0.7/a.tar.gz'),
    ).toBe(true)
    expect(may('https://release-assets.githubusercontent.com/github-production/x?y=z')).toBe(true)
    expect(may('https://dpq5q02fu5f55.cloudfront.net/Exponent-2.31.6.tar.gz')).toBe(true)
    for (const url of [
      'http://github.com/expo/expo-go-releases/a.tar.gz',
      'https://github.com/else/expo-go-releases/a.tar.gz',
      'https://github.com/expo/expo-go-releases/../../else/a.tar.gz',
      'https://github.com:8443/expo/expo-go-releases/a.tar.gz',
      'https://github.com.evil.dev/expo/expo-go-releases/a.tar.gz',
      'https://other.cloudfront.net/Exponent-2.31.6.tar.gz',
      'file:///etc/passwd',
    ])
      expect([url, may(url)]).toEqual([url, false])
  })

  test('the build for an SDK, as Expo’s API has it', () => {
    const build = (entry: unknown, sdk = 58) =>
      buildFor(sdk, { data: { sdkVersions: { '58.0.0': entry } } })
    const iosClientUrl = 'https://github.com/expo/expo-go-releases/a.tar.gz'
    expect(build({ iosClientUrl, iosClientVersion: '58.0.7' })).toEqual({
      url: new URL(iosClientUrl),
      version: '58.0.7',
    })
    expect(build({ iosClientUrl, iosClientVersion: '58.0.7' }, 59)).toBeNull()
    expect(build({ iosClientUrl, iosClientVersion: '../../58' })).toBeNull()
    expect(build({ iosClientUrl: 'nowhere', iosClientVersion: '58.0.7' })).toBeNull()
    expect(build({})).toBeNull()
    expect(buildFor(58, null)).toBeNull()
  })

  test('only an archive of files and folders inside its own is unpacked', () => {
    const bsd = (mode: string, name: string, size = 10) =>
      `${mode}  0 501    20 ${size} May 12  2026 ${name}`
    expect(
      safeArchive([bsd('drwxr-xr-x', './'), bsd('-rw-r--r--', './A b..c/Expo Go'), ''].join('\n')),
    ).toBe(true)
    expect(safeArchive('-rw-r--r-- 501/20    10 2026-05-12 10:00 Info.plist\n')).toBe(true)
    for (const line of [
      bsd('-rw-r--r--', '../evil'),
      bsd('-rw-r--r--', './a/../../evil'),
      bsd('-rw-r--r--', 'a/..'),
      bsd('-rw-r--r--', '/etc/evil'),
      bsd('lrwxr-xr-x', './a -> /etc'),
      bsd('lrwxr-xr-x', './a -> b'),
      bsd('hrw-r--r--', './a link to b'),
      bsd('-rw-r--r--', './a link to b'),
      bsd('brw-r--r--', './disk'),
      bsd('-rw-r--r--', './large', MAX_EXPO_GO_UNPACKED + 1),
      'nonsense',
    ])
      expect([line, safeArchive(line)]).toEqual([line, false])
    expect(safeArchive('')).toBe(false)
  })
})

const plist = (id: string, version: string) =>
  JSON.stringify({ CFBundleIdentifier: id, CFBundleShortVersionString: version })

/** Expo's API and its downloads, and Gui's copies; `plutil` reads JSON. */
class Expo {
  builds: Record<number, string> = { 58: '58.0.7' }
  offline = false
  asked: string[] = []
  id = 'host.exp.Exponent'
  /** What's in the archive besides the app */
  more: string[] = []
  folder = join(home, 'expo-go')
  theirs = join(home, 'theirs')
  said: (string | undefined)[] = []
  signal = new AbortController()

  async app(folder: string, version: string, id = this.id) {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'Info.plist'), plist(id, version))
    await writeFile(join(folder, 'Expo Go'), 'binary')
  }

  async open() {
    const port = await serve(async (request, response) => {
      this.asked.push(request.url ?? '')
      if (request.url === '/versions') {
        if (this.offline) return void response.writeHead(503).end()
        const sdkVersions = Object.fromEntries(
          Object.entries(this.builds).map(([sdk, version]) => [
            `${sdk}.0.0`,
            {
              iosClientUrl: `http://127.0.0.1:${port}/Expo-Go-${version}.tar.gz`,
              iosClientVersion: version,
            },
          ]),
        )
        return void response.end(JSON.stringify({ data: { sdkVersions } }))
      }
      const version = /Expo-Go-([\d.]+)\.tar/.exec(request.url ?? '')?.[1] ?? ''
      const app = join(home, 'served')
      await rm(app, { recursive: true, force: true })
      await this.app(app, version)
      const archive = join(home, 'served.tar.gz')
      await run('/usr/bin/tar', ['-czPf', archive, '-C', app, '.', ...this.more])
      const bytes = await readFile(archive)
      response.setHeader('content-length', bytes.length)
      response.end(bytes)
    })
    const tools: ExpoGoTools = {
      run: async (file, args, options) => {
        if (!file.endsWith('plutil')) return run(file, args, options)
        const [, key = ''] = args
        if (key === 'CFBundleExecutable') return 'Expo Go\n'
        const info = JSON.parse(await readFile(args.at(-1) ?? '', 'utf8'))
        if (!info[key]) throw new RunError(1, 'No value')
        return `${info[key]}\n`
      },
      folder: this.folder,
      theirs: this.theirs,
      versions: `http://127.0.0.1:${port}/versions`,
      mayFetch: ({ port: at }) => at === String(port),
      download,
    }
    return tools
  }

  get asker() {
    return {
      signal: this.signal.signal,
      busy: (doing?: string) => void this.said.push(doing),
    }
  }

  downloads = () => this.asked.filter((path) => path !== '/versions')
  kept = async () => (await readdir(this.folder)).sort()
}

describe('Expo Go’s copies', () => {
  test('downloaded with its progress, kept, and not asked for again', async () => {
    const expo = new Expo()
    const go = new ExpoGo(await expo.open())
    const { app, done } = await go.get(58, expo.asker)
    expect(app).toMatchObject({ id: 'host.exp.Exponent', version: '58.0.7' })
    expect(app.path).toBe(join(expo.folder, '58-58.0.7.app'))
    expect(expo.said).toEqual(['Getting Expo Go…', 'Getting Expo Go… 100%', 'Opening your app…'])
    done()
    const again = await go.get(58, expo.asker)
    expect(again.app.path).toBe(app.path)
    expect(expo.asked).toEqual(['/versions', '/Expo-Go-58.0.7.tar.gz'])
    expect(await expo.kept()).toEqual(['58-58.0.7.app'])
  })

  test('two that want it at once download it once', async () => {
    const expo = new Expo()
    const go = new ExpoGo(await expo.open())
    await Promise.all([go.get(58, expo.asker), go.get(58, expo.asker)])
    expect(expo.downloads()).toHaveLength(1)
  })

  test('a newer one is downloaded once Expo names it', async () => {
    const expo = new Expo()
    await expo.app(join(expo.folder, '58-58.0.6.app'), '58.0.6')
    const { app } = await new ExpoGo(await expo.open()).get(58, expo.asker)
    expect(app.version).toBe('58.0.7')
  })

  test('the Expo CLI’s own is used when it’s the right one, and never written', async () => {
    const expo = new Expo()
    const right = join(expo.theirs, 'Expo-Go-58.0.7.tar.app')
    await expo.app(right, '58.0.7')
    const { app } = await new ExpoGo(await expo.open()).get(58, expo.asker)
    expect(app.path).toBe(right)
    expect(expo.downloads()).toEqual([])
    // Not the version it says, or part of one.
    await expo.app(right, '58.0.1')
    const other = await new ExpoGo(await expo.open()).get(58, expo.asker)
    expect(other.app.path).toStartWith(expo.folder)
    expect(await readdir(expo.theirs)).toEqual(['Expo-Go-58.0.7.tar.app'])
  })

  test('without a connection, one that’s kept will do; with none, it says so', async () => {
    const expo = new Expo()
    expo.offline = true
    const go = new ExpoGo(await expo.open())
    await expect(go.get(58, expo.asker)).rejects.toThrow('check your internet connection')
    await expo.app(join(expo.folder, '57-57.0.9.app'), '57.0.9')
    await expect(go.get(58, expo.asker)).rejects.toThrow('check your internet connection')
    await expo.app(join(expo.folder, '58-58.0.1.app'), '58.0.1')
    expect((await go.get(58, expo.asker)).app.version).toBe('58.0.1')
  })

  test('an SDK Expo Go has no version for says so', async () => {
    const expo = new Expo()
    const go = new ExpoGo(await expo.open())
    await expect(go.get(40, expo.asker)).rejects.toThrow(
      'Expo Go has no version for Expo SDK 40: update the project’s Expo version and try again.',
    )
  })

  test('what isn’t Expo Go, leaves its folder or comes from elsewhere isn’t kept', async () => {
    const expo = new Expo()
    expo.id = 'com.example.other'
    const tools = await expo.open()
    await expect(new ExpoGo(tools).get(58, expo.asker)).rejects.toThrow('unpack')
    expo.id = 'host.exp.Exponent'
    await writeFile(join(home, 'outside'), 'evil')
    expo.more = ['../outside']
    await expect(new ExpoGo(tools).get(58, expo.asker)).rejects.toThrow('unpack')
    expo.more = []
    const elsewhere = { ...tools, mayFetch: () => false }
    await expect(new ExpoGo(elsewhere).get(58, expo.asker)).rejects.toThrow('connection')
    expect(await expo.kept()).toEqual([])
  })

  test('a file larger than Expo Go can be is given up', async () => {
    const expo = new Expo()
    const tools = await expo.open()
    let cap = 0
    tools.download = (url, file, options) => {
      cap = options.maxBytes ?? 0
      return download(url, file, { ...options, maxBytes: 20 })
    }
    await expect(new ExpoGo(tools).get(58, expo.asker)).rejects.toThrow('connection')
    expect(cap).toBe(MAX_EXPO_GO_ARCHIVE)
    expect(await expo.kept()).toEqual([])
  })

  test('the two used last are kept, and one being installed', async () => {
    const expo = new Expo()
    expo.builds = { 55: '55.0.1', 56: '56.0.1', 57: '57.0.1', 58: '58.0.1' }
    const go = new ExpoGo(await expo.open())
    const first = await go.get(55, expo.asker)
    const get = async (sdk: number) => (await go.get(sdk, expo.asker)).done()
    await get(56)
    await get(57)
    await get(56)
    await get(58)
    expect(await expo.kept()).toEqual(['55-55.0.1.app', '56-56.0.1.app', '58-58.0.1.app'])
    first.done()
    await get(58)
    expect(await expo.kept()).toEqual(['56-56.0.1.app', '58-58.0.1.app'])
  })

  test('closed while it downloads, the download ends and leaves nothing', async () => {
    const expo = new Expo()
    const tools = await expo.open()
    const hung = await serve((_request, response) => {
      response.setHeader('content-length', 1000)
      response.write('some')
    })
    tools.download = (_url, file, options) =>
      download(`http://127.0.0.1:${hung}/`, file, { ...options, mayFetch: () => true })
    const getting = new ExpoGo(tools).get(58, expo.asker)
    getting.catch(() => undefined)
    while (expo.said.length < 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expo.signal.abort()
    await expect(getting).rejects.toThrow()
    expect(await expo.kept()).toEqual([])
  })

  test('what a crash left half downloaded goes', async () => {
    const expo = new Expo()
    await mkdir(join(expo.folder, '.part-1'), { recursive: true })
    await new ExpoGo(await expo.open()).get(58, expo.asker)
    expect(await expo.kept()).toEqual(['58-58.0.7.app'])
    expect((await stat(join(expo.folder, '58-58.0.7.app', 'Expo Go'))).isFile()).toBe(true)
  })

  test('an app is launched with it; a page of the user’s own command is opened as a page', async () => {
    const expo = new Expo()
    const copies = new ExpoGo(await expo.open())
    const folder = join(home, 'node_modules', 'expo')
    const launched: [PhoneApp, readonly string[]][] = []
    const opened: string[] = []
    const driver = {
      launch: async (app: PhoneApp, args: readonly string[]) => void launched.push([app, args]),
      open: async (url: string) => void opened.push(url),
    } as unknown as DeviceDriver
    const phone = { ...expo.asker, ready: async () => driver }
    const project = { root: home, appDir: null, custom: null } as ProjectInfo
    const open = (more: Partial<ProjectInfo> = {}, url = 'http://localhost:8081/') =>
      openExpoApp(url, phone, { ...project, ...more }, copies)
    await expect(open()).rejects.toThrow('which Expo version')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'package.json'), '{"version":"58.1.0"}')
    await open()
    expect(launched[0]?.[0].version).toBe('58.0.7')
    expect(launched[0]?.[1]).toEqual(expoGoArgs('http://localhost:8081/'))
    const page = await serve((_request, response) => void response.end('<h1>Hello</h1>'))
    const custom = { command: 'x', dir: null, url: null }
    await open({ custom }, `http://localhost:${page}/`)
    expect(opened).toEqual([`http://localhost:${page}/`])
    const metro = await serve((_request, response) => void response.end('packager-status:running'))
    await open({ custom }, `http://localhost:${metro}/`)
    expect(launched).toHaveLength(2)
  })
})
