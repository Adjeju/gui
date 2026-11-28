import { describe, expect, test } from 'bun:test'
import {
  compareVersions,
  debCheck,
  debPrompts,
  feedUrl,
  feedVersion,
} from '../src/main/deb-updates'
import type { ScheduledCheck } from '../src/main/update-schedule'

const FEED = (version: string) => `version: ${version}
files:
  - url: Gui-${version}-amd64.deb
    sha512: abc==
    size: 123
path: Gui-${version}-amd64.deb
sha512: abc==
releaseDate: '2026-11-27T10:00:00.000Z'
`

describe('versions', () => {
  test('pre-releases compare as numbers where they are numbers', () => {
    expect(compareVersions('0.1.0-alpha.9', '0.1.0-alpha.32')).toBeLessThan(0)
    expect(compareVersions('0.1.0-alpha.32', '0.1.0-alpha.9')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0-alpha.32', '0.1.0-alpha.32')).toBe(0)
  })

  test('a release is newer than its pre-releases, older than the next', () => {
    expect(compareVersions('0.1.0', '0.1.0-alpha.32')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0-alpha.32', '0.1.0')).toBeLessThan(0)
    expect(compareVersions('0.1.0', '0.1.1-alpha.1')).toBeLessThan(0)
    expect(compareVersions('0.2.0', '0.10.0')).toBeLessThan(0)
  })

  test('semver’s own order of pre-release parts', () => {
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0)
    expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBeLessThan(0)
    expect(compareVersions('1.0.0-alpha.beta', '1.0.0-beta')).toBeLessThan(0)
    expect(compareVersions('1.0.0-beta.11', '1.0.0-rc.1')).toBeLessThan(0)
    expect(compareVersions('1.0.0+build.5', '1.0.0')).toBe(0)
  })

  test('something that isn’t a version compares as nothing', () => {
    expect(compareVersions('soon', '0.1.0')).toBeNull()
    expect(compareVersions('0.1', '0.1.0')).toBeNull()
  })
})

describe('the feed', () => {
  test('follows the running version’s channel and the machine’s architecture', () => {
    expect(feedUrl('0.1.0-alpha.32', 'x64')).toBe('https://usegui.com/releases/alpha-linux.yml')
    expect(feedUrl('0.1.0-alpha.32', 'arm64')).toBe(
      'https://usegui.com/releases/alpha-linux-arm64.yml',
    )
    expect(feedUrl('1.0.0', 'x64')).toBe('https://usegui.com/releases/latest-linux.yml')
  })

  test('says its version, quoted or not', () => {
    expect(feedVersion(FEED('0.1.0-alpha.33'))).toBe('0.1.0-alpha.33')
    expect(feedVersion("version: '0.1.0-alpha.33'\npath: x\n")).toBe('0.1.0-alpha.33')
    expect(feedVersion('version: "0.1.0"  # stable\n')).toBe('0.1.0')
  })

  test('a malformed one says none', () => {
    expect(feedVersion('')).toBeNull()
    expect(feedVersion('<html>Not found</html>')).toBeNull()
    expect(feedVersion('version: soon\n')).toBeNull()
    // Only the top-level key, not a file's.
    expect(feedVersion('files:\n  - version: 0.1.0\n')).toBeNull()
  })
})

describe('a check on a .deb install', () => {
  const check = (feed: string | Error, version = '0.1.0-alpha.32') => {
    const asked: string[] = []
    const result = debCheck({
      fetchFeed: async (url) => {
        asked.push(url)
        if (feed instanceof Error) throw feed
        return feed
      },
      version,
      arch: 'x64',
    })
    return { result, asked }
  }

  test('a newer version in the feed is an update, and nothing downloads', async () => {
    const { result, asked } = check(FEED('0.1.0-alpha.33'))
    const found = await result
    expect(found).toEqual({ isUpdateAvailable: true, updateInfo: { version: '0.1.0-alpha.33' } })
    expect(found.downloadPromise).toBeUndefined()
    expect(asked).toEqual(['https://usegui.com/releases/alpha-linux.yml'])
  })

  test('alpha.32 is newer than alpha.9', async () => {
    expect((await check(FEED('0.1.0-alpha.32'), '0.1.0-alpha.9').result).isUpdateAvailable).toBe(
      true,
    )
  })

  test('the same version is not', async () => {
    expect((await check(FEED('0.1.0-alpha.32')).result).isUpdateAvailable).toBe(false)
  })

  test('an older version is not', async () => {
    expect((await check(FEED('0.1.0-alpha.31')).result).isUpdateAvailable).toBe(false)
  })

  test('a malformed feed fails the check', async () => {
    await expect(check('<html>Not found</html>').result).rejects.toThrow(
      'The update feed doesn’t say which version is the latest.',
    )
  })

  test('offline fails the check', async () => {
    await expect(check(new Error('net::ERR_INTERNET_DISCONNECTED')).result).rejects.toThrow(
      'net::ERR_INTERNET_DISCONNECTED',
    )
  })
})

describe('Check for Updates… on a .deb install', () => {
  function setup(found: ScheduledCheck | Error, answer = 0) {
    const shown: Array<{
      message: string
      detail: string
      buttons?: string[]
      defaultId?: number
      cancelId?: number
    }> = []
    const errors: string[][] = []
    let downloads = 0
    const prompts = debPrompts({
      async check() {
        if (!(found instanceof Error)) return found
        prompts.failed(found)
        return null
      },
      dialog: {
        showMessageBox(box) {
          shown.push(box)
          return Promise.resolve({ response: box.buttons ? answer : 0 })
        },
        showErrorBox: (title, content) => errors.push([title, content]),
      },
      version: () => '0.1.0-alpha.32',
      openDownload: () => downloads++,
    })
    return { prompts, shown, errors, downloads: () => downloads }
  }

  test('a newer version offers the download page', async () => {
    const t = setup({ isUpdateAvailable: true, updateInfo: { version: '0.1.0-alpha.33' } })
    await t.prompts.checkByHand()
    expect(t.shown).toEqual([
      {
        message: 'Gui 0.1.0-alpha.33 is available',
        detail:
          'Gui installed from a .deb doesn’t update itself. Download the new version and install it.',
        buttons: ['Download', 'Not Now'],
        defaultId: 0,
        cancelId: 1,
      },
    ])
    expect(t.downloads()).toBe(1)
  })

  test('Not Now opens nothing', async () => {
    const t = setup({ isUpdateAvailable: true, updateInfo: { version: '0.1.0-alpha.33' } }, 1)
    await t.prompts.checkByHand()
    expect(t.downloads()).toBe(0)
  })

  test('nothing newer says Gui is up to date', async () => {
    const t = setup({ isUpdateAvailable: false, updateInfo: { version: '0.1.0-alpha.32' } })
    await t.prompts.checkByHand()
    expect(t.shown).toEqual([
      { message: 'Gui is up to date', detail: 'You have the latest version, 0.1.0-alpha.32.' },
    ])
  })

  test('a failed check says why, once', async () => {
    const t = setup(new Error('net::ERR_INTERNET_DISCONNECTED'))
    await t.prompts.checkByHand()
    t.prompts.failed(new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(t.errors).toEqual([['Couldn’t check for updates', 'net::ERR_INTERNET_DISCONNECTED']])
    expect(t.shown).toEqual([])
  })

  test('a failed check in the background stays quiet', () => {
    const t = setup(new Error('x'))
    t.prompts.failed(new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(t.errors).toEqual([])
  })
})
