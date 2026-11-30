import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { DeviceDriver, PhoneApp } from '../src/main/device/driver'
import {
  buildFor,
  ExpoGo,
  type ExpoGoTools,
  expoGoArgs,
  expoSdk,
  expoUrl,
  mayFetchExpoGo,
  openExpoApp,
  safeArchive,
  unzip,
} from '../src/main/device/expo'
import { RunError, run } from '../src/main/device/simulators'
import { download } from '../src/main/download'
import { EXPO_ENV, expoServerAt, takeExpoPort } from '../src/main/expo-server'
import { MAX_EXPO_GO_ARCHIVE, MAX_EXPO_GO_UNPACKED, MAX_EXPO_VERSIONS } from '../src/shared/bounded'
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

  test('Expo Go comes only from Expo’s releases, over https', () => {
    const may = (url: string, from: string | null = null) =>
      mayFetchExpoGo(new URL(url), from === null ? null : new URL(from))
    const release =
      'https://github.com/expo/expo-go-releases/releases/download/Expo-Go-58.0.7/Expo-Go-58.0.7.tar.gz'
    const asset = 'https://release-assets.githubusercontent.com/github-production/x?y=z'
    const old = 'https://dpq5q02fu5f55.cloudfront.net/Exponent-2.31.6.tar.gz'
    expect(may(release)).toBe(true)
    expect(may(old)).toBe(true)
    expect(may(asset, release)).toBe(true)
    const path = 'expo/expo-go-releases/releases/download'
    const refused = [
      asset,
      release.replace('https:', 'http:'),
      'https://github.com/expo/expo-go-releases/archive/refs/heads/main.tar.gz',
      'https://github.com/expo/expo-go-releases/a.tar.gz',
      'https://github.com/else/expo-go-releases/releases/download/1/a.tar.gz',
      `https://github.com/${path}/../../../../else/a.tar.gz`,
      `https://github.com/${path}/%2e%2e/%2E./../../else/a.tar.gz`,
      `https://github.com/${path}/..%2f..%2f..%2fa.tar.gz`,
      `https://github.com/${path}/a%2Fb.tar.gz`,
      `https://github.com/${path}/a%5cb.tar.gz`,
      `https://github.com/${path}/a%5Cb.tar.gz`,
      `https://github.com/${path}/a..b.tar.gz`,
      `https://github.com:8443/${path}/a.tar.gz`,
      `https://:p@github.com/${path}/a.tar.gz`,
      `https://u@github.com/${path}/a.tar.gz`,
      `https://u:p@github.com/${path}/a.tar.gz`,
      `https://github.com.evil.dev/${path}/a.tar.gz`,
      `https://github.com./${path}/a.tar.gz`,
      'https://other.cloudfront.net/Exponent-2.31.6.tar.gz',
      'https://objects.githubusercontent.com/github-production/x',
      'file:///etc/passwd',
    ]
    for (const url of refused) expect([url, may(url)]).toEqual([url, false])
    // No redirect leads anywhere else, nor anywhere from another address.
    for (const url of [release, old, ...refused.slice(1)])
      expect([url, may(url, release)]).toEqual([url, false])
    for (const from of [asset, old, ...refused])
      expect([from, may(asset, from)]).toEqual([from, false])
    for (const url of [
      asset.replace('https:', 'http:'),
      asset.replace('.com/', '.com:8443/'),
      asset.replace('//', '//:p@'),
      asset.replace('//', '//u@'),
    ])
      expect([url, may(url, release)]).toEqual([url, false])
  })

  test('the build for an SDK, as Expo’s API has it', () => {
    const build = (entry: unknown, sdk = 58) =>
      buildFor(sdk, { data: { sdkVersions: { '58.0.0': entry } } })
    const iosClientUrl = 'https://github.com/expo/expo-go-releases/a.tar.gz'
    expect(build({ iosClientUrl, iosClientVersion: '58.0.7' })).toEqual({
      url: new URL(iosClientUrl),
      version: '58.0.7',
    })
    const none = 'Expo Go has no version for Expo SDK'
    expect(() => build({ iosClientUrl, iosClientVersion: '58.0.7' }, 59)).toThrow(`${none} 59`)
    expect(() => build({ iosClientUrl: null })).toThrow(`${none} 58`)
    for (const entry of [
      { iosClientUrl, iosClientVersion: '../../58' },
      { iosClientUrl, iosClientVersion: 58 },
      { iosClientUrl: 'nowhere', iosClientVersion: '58.0.7' },
      { iosClientUrl: {}, iosClientVersion: '58.0.7' },
    ])
      expect(() => build(entry)).toThrow('wasn’t what Gui expected')
    for (const answer of [null, {}, { data: [] }, 'x'])
      expect(() => buildFor(58, answer)).toThrow('wasn’t what Gui expected')
  })

  test('only an archive of files and folders inside its own is unpacked', () => {
    const bsd = (mode: string, name: string, size = 10) =>
      `${mode}  0 501    20 ${size} May 12  2026 ${name}`
    expect(
      safeArchive([bsd('drwxr-xr-x', './'), bsd('-rw-r--r--', './A b..c/Expo Go'), ''].join('\n')),
    ).toBe(true)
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
      bsd('d---------', './shut/'),
      bsd('dr-xr-xr-x', './kept/'),
      bsd('drw-r--r--', './kept/'),
      bsd('--w-------', './unread'),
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
  /** What's downloaded in the archive's place */
  archive: Buffer | null = null
  /** The answer that isn't the archive, if any */
  status = 200
  /** What Expo's API says, if not what it has */
  says: string | null = null
  folder = join(home, 'expo-go')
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
        if (this.offline) return void response.destroy()
        if (this.says !== null) return void response.end(this.says)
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
      await run('/usr/bin/tar', ['-czf', archive, '-C', app, '.'])
      const bytes = this.archive ?? (await readFile(archive))
      if (this.status !== 200) return void response.writeHead(this.status).end()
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

  test('when a newer one can’t be had, the newest that’s kept will do', async () => {
    const expo = new Expo()
    for (const version of ['58.0.10', '58.0.9'])
      await expo.app(join(expo.folder, `58-${version}.app`), version)
    const keeps = async (change: () => void) => {
      const one = new ExpoGo(await expo.open())
      change()
      expect((await one.get(58, expo.asker)).app.version).toBe('58.0.10')
    }
    expo.builds = { 58: '58.0.11' }
    await keeps(() => {
      expo.status = 404
    })
    expect(expo.said).toEqual(['Getting Expo Go…', 'Opening your app…'])
    await keeps(() => {
      expo.status = 200
      expo.archive = Buffer.from('not an archive')
    })
    await keeps(() => {
      expo.builds = { 59: '59.0.1' }
    })
    for (const says of ['{}', 'not JSON', '[]', ' '.repeat(MAX_EXPO_VERSIONS + 1)])
      await keeps(() => {
        expo.says = says
      })
  })

  test('a download that’s no good isn’t tried again at every open', async () => {
    const expo = new Expo()
    await expo.app(join(expo.folder, '58-58.0.6.app'), '58.0.6')
    expo.status = 404
    const go = new ExpoGo(await expo.open())
    for (let i = 0; i < 3; i++) expect((await go.get(58, expo.asker)).app.version).toBe('58.0.6')
    expect(expo.downloads()).toHaveLength(1)
    expect(expo.said).toHaveLength(2)
  })

  test('what’s wrong is said as it is, and nothing is kept', async () => {
    const expo = new Expo()
    const tools = await expo.open()
    const get = (more: Partial<ExpoGoTools> = {}) =>
      new ExpoGo({ ...tools, ...more }).get(58, expo.asker)
    const room = 'Gui couldn’t get Expo Go: free some disk space and try again.'
    const offline = 'Gui couldn’t get Expo Go: check your internet connection and try again.'
    const unexpected = 'Expo’s download of Expo Go wasn’t what Gui expected. Try again later.'

    const full = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
    await expect(get({ download: () => Promise.reject(full) })).rejects.toThrow(room)
    const tarFull = new RunError(1, 'tar: Write failed: No space left on device')
    const run: ExpoGoTools['run'] = (file, args, options) =>
      args.includes('-xf') ? Promise.reject(tarFull) : tools.run(file, args, options)
    await expect(get({ run })).rejects.toThrow(room)

    const gone: typeof download = (_url, file, options) =>
      download('http://127.0.0.1:1/', file, { ...options, mayFetch: () => true })
    await expect(get({ download: gone })).rejects.toThrow(offline)
    const cut = await serve((_request, response) => {
      response.setHeader('content-length', 1000)
      response.write('some', () => response.destroy())
    })
    const lost: typeof download = (_url, file, options) =>
      download(`http://127.0.0.1:${cut}/`, file, { ...options, mayFetch: () => true })
    await expect(get({ download: lost })).rejects.toThrow(offline)

    await expect(get({ mayFetch: () => false })).rejects.toThrow(unexpected)
    let cap = 0
    const large: typeof download = (url, file, options) => {
      cap = options.maxBytes ?? 0
      return download(url, file, { ...options, maxBytes: 20 })
    }
    await expect(get({ download: large })).rejects.toThrow(unexpected)
    expect(cap).toBe(MAX_EXPO_GO_ARCHIVE)
    expo.status = 404
    await expect(get()).rejects.toThrow(unexpected)
    expo.status = 200
    expo.archive = Buffer.from('not an archive')
    await expect(get()).rejects.toThrow(unexpected)
    expo.archive = null
    expo.id = 'com.example.other'
    await expect(get()).rejects.toThrow(unexpected)
    expo.says = 'not JSON'
    await expect(get()).rejects.toThrow(unexpected)
    expo.says = ' '.repeat(MAX_EXPO_VERSIONS + 1)
    await expect(get()).rejects.toThrow(unexpected)
    const elsewhere = await serve((_request, response) => {
      response.writeHead(302, { location: tools.versions }).end()
    })
    await expect(get({ versions: `http://127.0.0.1:${elsewhere}/` })).rejects.toThrow(unexpected)
    expect(await expo.kept()).toEqual([])
  })

  test('one SDK’s download holds up no other’s, and shows to all who wait for it', async () => {
    const expo = new Expo()
    expo.builds = { 57: '57.0.1', 58: '58.0.7' }
    const tools = await expo.open()
    let go58!: () => void
    const held = new Promise<void>((resolve) => {
      go58 = resolve
    })
    tools.download = async (url, ...more) => {
      if (url.includes('58.0.7')) await held
      return download(url, ...more)
    }
    const go = new ExpoGo(tools)
    const first = go.get(58, expo.asker)
    const heard: (string | undefined)[] = []
    const waits = (signal: AbortSignal) => ({
      signal,
      busy: (doing?: string) => void heard.push(doing),
    })
    const early = go.get(58, waits(expo.signal.signal))
    expect((await go.get(57, { ...waits(expo.signal.signal), busy() {} })).app.version).toBe(
      '57.0.1',
    )
    expect(heard).toEqual(['Getting Expo Go…'])
    const late = go.get(58, waits(expo.signal.signal))
    expect(heard).toEqual(['Getting Expo Go…', 'Getting Expo Go…'])
    go58()
    await Promise.all([first, early, late])
    expect(heard.slice(-2)).toEqual(['Opening your app…', 'Opening your app…'])
    expect(expo.downloads()).toEqual(['/Expo-Go-57.0.1.tar.gz', '/Expo-Go-58.0.7.tar.gz'])
  })

  test('closed while it downloads, one that waited gets it', async () => {
    const expo = new Expo()
    const tools = await expo.open()
    const real = tools.download
    let hangs = true
    tools.download = (url, file, options) => {
      if (!hangs) return real(url, file, options)
      hangs = false
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('Aborted')))
      })
    }
    const go = new ExpoGo(tools)
    const closed = new AbortController()
    const first = go.get(58, { signal: closed.signal, busy() {} })
    const second = go.get(58, expo.asker)
    while (!expo.said.length) await new Promise((resolve) => setTimeout(resolve, 5))
    closed.abort()
    await expect(first).rejects.toThrow()
    expect((await second).app.version).toBe('58.0.7')
  })

  test('an old copy that can’t be deleted stops nothing', async () => {
    const expo = new Expo()
    expo.builds = { 55: '55.0.1', 56: '56.0.1', 57: '57.0.1' }
    const stuck = join(expo.folder, '.part-1')
    await mkdir(join(stuck, 'in'), { recursive: true })
    await chmod(stuck, 0o500)
    const old = join(expo.folder, '55-55.0.1.app')
    const tools = await expo.open()
    const run: ExpoGoTools['run'] = (file, args, options) =>
      file === '/bin/chmod' ? Promise.reject(new Error('No')) : tools.run(file, args, options)
    const go = new ExpoGo({ ...tools, run })
    const get = async (sdk: number) => (await go.get(sdk, expo.asker)).done()
    try {
      await get(55)
      await chmod(old, 0o500)
      await get(56)
      await get(57)
      expect(await expo.kept()).toContain('55-55.0.1.app')
      expect(logged).toHaveBeenCalled()
    } finally {
      await chmod(stuck, 0o700)
      await chmod(old, 0o700)
    }
  })

  test('what’s in folders that aren’t writable is deleted all the same', async () => {
    const expo = new Expo()
    expo.builds = { 56: '56.0.1', 57: '57.0.1' }
    const old = join(expo.folder, '55-55.0.1.app')
    await expo.app(old, '55.0.1')
    for (const path of [join(old, 'shut'), join(expo.folder, '.part-1', 'shut')]) {
      await mkdir(join(path, 'in'), { recursive: true })
      await writeFile(join(path, 'in', 'file'), '')
      await chmod(join(path, 'in'), 0o500)
      await chmod(path, 0)
    }
    const go = new ExpoGo(await expo.open())
    for (const sdk of [56, 57, 56]) (await go.get(sdk, expo.asker)).done()
    expect(await expo.kept()).toEqual(['56-56.0.1.app', '57-57.0.1.app'])
    expect(logged).not.toHaveBeenCalled()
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

  test('an app is launched with it', async () => {
    const expo = new Expo()
    const copies = new ExpoGo(await expo.open())
    const folder = join(home, 'node_modules', 'expo')
    const launched: [PhoneApp, readonly string[]][] = []
    const driver = {
      launch: async (app: PhoneApp, args: readonly string[]) => void launched.push([app, args]),
    } as unknown as DeviceDriver
    const phone = { ...expo.asker, ready: async () => driver }
    const project = { root: home, appDir: null, custom: null } as ProjectInfo
    const open = () => openExpoApp('http://localhost:8081/', phone, project, copies)
    await expect(open()).rejects.toThrow('which Expo version')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'package.json'), '{"version":"58.1.0"}')
    await open()
    expect(launched[0]?.[0].version).toBe('58.0.7')
    expect(launched[0]?.[1]).toEqual(expoGoArgs('http://localhost:8081/'))
  })
})

// Built with the real tools, and unpacked by the real tar: macOS's.
const bsdtar = await run('/usr/bin/tar', ['--version']).then(
  (said) => said.includes('bsdtar'),
  () => false,
)
describe.skipIf(!bsdtar)('a hostile archive', () => {
  const tar = (...args: string[]) => run('/usr/bin/tar', args)

  async function refused(bytes: Buffer) {
    const expo = new Expo()
    expo.archive = bytes
    await expect(new ExpoGo(await expo.open()).get(58, expo.asker)).rejects.toThrow(
      'wasn’t what Gui expected',
    )
    expect(await expo.kept()).toEqual([])
  }

  /** A folder with Expo Go in it, and what `make` puts beside it, as its archive. */
  async function packed(make: (folder: string) => Promise<unknown>, ...more: string[]) {
    const folder = join(home, 'hostile')
    const archive = join(home, 'hostile.tar.gz')
    await new Expo().app(folder, '58.0.7')
    await make(folder)
    await tar('-czPf', archive, '-C', folder, ...(more.length ? more : ['.']))
    return readFile(archive)
  }

  const writeHole = async (path: string) => {
    await writeFile(path, '')
    await truncate(path, 3 * 1024 ** 3)
  }

  test('one that’s as it should be isn’t refused', async () => {
    const expo = new Expo()
    expo.archive = await packed(async () => {})
    expect((await new ExpoGo(await expo.open()).get(58, expo.asker)).app.version).toBe('58.0.7')
  })

  test('a folder or a file that isn’t its owner’s', async () => {
    const bytes = await packed(async (folder) => {
      await mkdir(join(folder, 'shut'))
      await writeFile(join(folder, 'shut', 'file'), 'in it')
    })
    for (const [name, mode] of [
      ['./shut/', 0],
      ['./shut/', 0o500],
      ['./shut/file', 0o200],
    ] as const) {
      const plain = gunzipSync(bytes)
      const at = plain.indexOf(`${name}\0`)
      expect(at % 512).toBe(0)
      plain.write(`${mode.toString(8).padStart(6, '0')} \0`, at + 100)
      plain.write('        ', at + 148)
      const sum = plain.subarray(at, at + 512).reduce((total, byte) => total + byte, 0)
      plain.write(`${sum.toString(8).padStart(6, '0')}\0 `, at + 148)
      await refused(gzipSync(plain))
    }
  })

  test('what’s hidden beside its files is left out, and it’s deleted like any other', async () => {
    const expo = new Expo()
    const shut = (folder: string) => join(folder, 'shut')
    expo.archive = await packed(async (folder) => {
      await mkdir(shut(folder))
      await writeFile(join(shut(folder), 'file'), '')
      for (const path of [join(shut(folder), 'file'), shut(folder)]) {
        await run('/usr/bin/xattr', ['-w', 'com.example.large', 'x'.repeat(50_000), path])
        await run('/bin/chmod', ['+a', 'everyone deny delete,delete_child', path])
      }
    })
    await run('/bin/chmod', ['-R', '-N', join(home, 'hostile')])
    const go = new ExpoGo(await expo.open())
    const { app, done } = await go.get(58, expo.asker)
    done()
    const said = await run('/bin/ls', ['-leR@', app.path])
    expect(said).toContain('file')
    expect(said).not.toMatch(/deny|com\.example/)
    expo.archive = null
    expo.builds = { 56: '56.0.1', 57: '57.0.1' }
    const more = new ExpoGo(await expo.open())
    for (const sdk of [56, 57, 56]) (await more.get(sdk, expo.asker)).done()
    expect(await expo.kept()).toEqual(['56-56.0.1.app', '57-57.0.1.app'])
    expect(logged).not.toHaveBeenCalled()
  })

  test('a refused one that has hidden things leaves nothing', async () => {
    const id = 'com.example.other'
    const bytes = await packed(async (folder) => {
      await new Expo().app(folder, '58.0.7', id)
      await mkdir(join(folder, 'shut'))
      await run('/bin/chmod', ['+a', 'everyone deny delete,delete_child', join(folder, 'shut')])
    })
    await run('/bin/chmod', ['-R', '-N', join(home, 'hostile')])
    await refused(bytes)
  })

  test('a zip that says its files are empty', async () => {
    const folder = join(home, 'zipped')
    await new Expo().app(folder, '58.0.7')
    await writeFile(join(folder, 'large'), Buffer.alloc(3 * 1024 * 1024))
    const zip = join(home, 'a.zip')
    // Through a pipe, as a stream: each size comes after its file.
    await run('/bin/sh', [
      '-c',
      `cd '${folder}' && /usr/bin/zip -q - Info.plist 'Expo Go' large | cat > '${zip}'`,
    ])
    const bytes = gzipSync(await readFile(zip))
    await writeFile(join(home, 'zip.gz'), bytes)
    expect(safeArchive(await tar('--numeric-owner', '-tvf', join(home, 'zip.gz')))).toBe(true)
    await refused(bytes)
  })

  test('a tar that’s zipped twice, which its first bytes hide', async () => {
    const inner = gzipSync(gunzipSync(await packed(async () => {})))
    await refused(gzipSync(inner))
    // Its zip's own header, made to read as a tar's: the magic in it is no proof.
    const extra = Buffer.alloc(600)
    const header = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 8, 4]),
      inner.subarray(4, 10),
      Buffer.from([extra.length & 255, extra.length >> 8]),
      extra,
    ])
    header.write('ustar\x0000', 257)
    const twice = Buffer.concat([header, inner.subarray(10)])
    await writeFile(join(home, 'twice'), twice)
    expect(await tar('-tf', join(home, 'twice'))).toContain('Info.plist')
    await refused(gzipSync(twice))
  })

  test('one that unpacks to more than Expo Go is', async () => {
    const archive = join(home, 'large.gz')
    const out = join(home, 'large.tar')
    await writeFile(archive, gzipSync(Buffer.alloc(1024 * 1024)))
    const { signal } = new AbortController()
    await expect(unzip(archive, out, signal, 100_000)).rejects.toThrow('Larger than Expo Go')
    expect((await stat(out)).size).toBeLessThan(200_000)
    // A file with holes is as large as it says.
    const hole = await packed((folder) => writeHole(join(folder, 'hole')))
    expect(hole.length).toBeLessThan(10_000_000)
    await refused(hole)
  }, 30_000)

  test('a path that leaves its folder, or is whole', async () => {
    await writeFile(join(home, 'outside'), 'evil')
    await refused(await packed(async () => {}, '.', '../outside'))
    await refused(await packed(async () => {}, '.', join(home, 'outside')))
  })

  test('a symlink, or a hard link', async () => {
    await refused(await packed((folder) => symlink('/etc', join(folder, 'link'))))
    await rm(join(home, 'hostile'), { recursive: true })
    await refused(await packed((folder) => link(join(folder, 'Expo Go'), join(folder, 'again'))))
  })
})
