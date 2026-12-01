import { afterEach, describe, expect, test } from 'bun:test'
import type { DeviceDriver } from '../src/main/device/driver'
import { FakeDevice, type FakeStage } from '../src/main/device/fake'
import { type OpenApp, showDevice } from '../src/main/device/session'
import { type PreviewDeviceHost, switchPreviewDevice } from '../src/main/preview-device'
import { ProjectResources } from '../src/main/project-resources'
import type { DeviceKind, PreviewTarget } from '../src/shared/device'

const opened: ProjectResources[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((resources) => resources.dispose()))
})

const draw = () => ({ jpeg: () => new Uint8Array([1]), png: () => new Uint8Array([2]) })
const fake = (fail?: FakeStage) => new FakeDevice({ fail, fps: 200, draw })

async function until(done: () => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Never happened')
}

interface HarnessOptions {
  hasProject?: boolean
  available?: DeviceKind[]
  unavailable?: (kind: DeviceKind) => string | null
  phoneUrl?: string | null
  websiteUrl?: string | null
  isExpo?: boolean
  open?: OpenApp
  makeDriver?: () => DeviceDriver
}

/** In-memory tab harness running real ProjectResources + DeviceSession + FakeDevice. */
function harness(options: HarnessOptions = {}) {
  const resources = new ProjectResources({ release: () => {}, retire: () => {} })
  opened.push(resources)
  let target: PreviewTarget = 'web'
  let phoneUrl: string | null =
    options.phoneUrl === undefined ? 'http://localhost:5173/' : options.phoneUrl
  let websiteUrl: string | null = options.websiteUrl ?? null
  let websiteClosedNote: string | null = websiteUrl ? 'The user went back.' : null
  let hasProject = options.hasProject ?? true
  const available = options.available ?? ['iphone']
  const setTargetCalls: { target: PreviewTarget; remember: boolean }[] = []
  let driversCreated = 0

  const makeDriver =
    options.makeDriver ??
    (() => {
      driversCreated++
      return fake()
    })

  const host: PreviewDeviceHost = {
    resources,
    hasProject: () => hasProject,
    currentTarget: () => target,
    availableDevices: () => available,
    unavailableReason: (kind) =>
      options.unavailable ? options.unavailable(kind) : `${kind} is unavailable`,
    openWebsiteUrl: () => websiteUrl,
    closeWebsite: () => {
      websiteUrl = null
      websiteClosedNote = null
    },
    phoneShown: () =>
      target !== 'web' && resources.device?.state.status === 'running' && phoneUrl !== null,
    hasPhoneUrl: () => phoneUrl !== null,
    isExpo: () => Boolean(options.isExpo),
    setTarget: (next, remember) => {
      setTargetCalls.push({ target: next, remember })
      if (next === 'web') {
        resources.closeDevice()
        target = 'web'
        return
      }
      if (resources.device?.kind === next && !resources.device.over) return
      resources.closeDevice()
      target = next
      if (phoneUrl !== null) {
        const session = showDevice(
          resources,
          next,
          makeDriver(),
          () => {},
          () => {},
          options.open,
        )
        session.setUrl(phoneUrl)
      }
    },
  }

  return {
    resources,
    host,
    setTargetCalls,
    get target() {
      return target
    },
    get websiteUrl() {
      return websiteUrl
    },
    get websiteClosedNote() {
      return websiteClosedNote
    },
    get driversCreated() {
      return driversCreated
    },
    setPhoneUrl(url: string | null) {
      phoneUrl = url
      resources.device?.setUrl(url)
    },
    setWebsite(url: string | null, note: string | null = null) {
      websiteUrl = url
      websiteClosedNote = note
    },
    setHasProject(value: boolean) {
      hasProject = value
    },
  }
}

describe('switchPreviewDevice', () => {
  test('waits for first openPage(), warns about Safari reload and UDID lifetime, and never persists prefs', async () => {
    const driver = fake()
    let finishOpen!: () => void
    driver.open = (url) =>
      new Promise<void>((resolve) => {
        finishOpen = () => {
          driver.opened.push(url)
          resolve()
        }
      })
    const h = harness({ makeDriver: () => driver })

    let settled = false
    const switching = switchPreviewDevice(h.host, 'iphone', 5_000).then((msg) => {
      settled = true
      return msg
    })

    await until(() => finishOpen !== undefined)
    // Running, but still opening Safari: switchPreviewDevice has not returned yet.
    expect(h.resources.device?.state.status).toBe('running')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)

    // Query while opening reports that Safari is still opening.
    const duringOpen = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(duringOpen).toContain('FAKE-UDID')
    expect(duringOpen).toContain('still opening the app in Safari')

    finishOpen()
    const reply = await switching
    expect(reply).toContain('Switched the preview to iPhone')
    expect(reply).toContain('Fake iPhone')
    expect(reply).toContain('FAKE-UDID')
    expect(reply).toContain('390×844 points')
    expect(reply).toContain('xcrun simctl')
    expect(reply).toContain('preview_reload')
    expect(reply).toContain('Safari')
    expect(reply).toContain('running phone session only')
    expect(reply).toContain('never erase, delete, or shut it down')

    // m1: remember is false so agent switches never overwrite previewTargets.
    expect(h.setTargetCalls).toEqual([{ target: 'iphone', remember: false }])

    // Switching back to web also passes remember = false.
    const back = await switchPreviewDevice(h.host, 'web', 5_000)
    expect(back).toBe('Switched the preview back to the web page.')
    expect(h.setTargetCalls).toEqual([
      { target: 'iphone', remember: false },
      { target: 'web', remember: false },
    ])
  })

  test('throws when first openPage() fails with open_failed', async () => {
    const h = harness({ makeDriver: () => fake('open') })
    await expect(switchPreviewDevice(h.host, 'iphone', 5_000)).rejects.toThrow(
      'The fake phone failed (open).',
    )
    expect(h.resources.device?.state).toMatchObject({ status: 'failed', reason: 'open_failed' })
    const queried = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(queried).toContain('failed')
    expect(queried).toContain('The fake phone failed (open).')
  })

  test('M1: timeout while booting returns still-starting message instead of throwing closed', async () => {
    const slow = fake()
    slow.check = () => new Promise(() => {})
    const h = harness({ makeDriver: () => slow })

    const reply = await switchPreviewDevice(h.host, 'iphone', 25)
    expect(reply).toBe(
      'The iPhone is still starting. Call preview_device again without a target to check.',
    )
    expect(h.resources.device?.over).toBe(false)
  })

  test('M1: timeout while booted and still opening Safari returns running status + UDID + note', async () => {
    const slowOpen = fake()
    slowOpen.open = () => new Promise(() => {})
    const h = harness({ makeDriver: () => slowOpen })

    const reply = await switchPreviewDevice(h.host, 'iphone', 25)
    expect(reply).toContain('Switched the preview to iPhone')
    expect(reply).toContain('Fake iPhone')
    expect(reply).toContain('FAKE-UDID')
    expect(reply).toContain('still opening the app in Safari')
    expect(reply).toContain('preview_screenshot')
    expect(reply).toContain('preview_device')
    expect(h.resources.device?.over).toBe(false)
  })

  test('M2: stopped server (!phoneShown) while booted never claims streaming or screenshot readiness', async () => {
    const h = harness()
    await switchPreviewDevice(h.host, 'iphone', 5_000)
    h.setPhoneUrl(null)

    const queried = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(queried).toContain('iPhone')
    expect(queried).toContain('Simulator: "Fake iPhone" (UDID: FAKE-UDID)')
    expect(queried).toContain('dev_server_logs')
    expect(queried).not.toContain('will stream its screen')
    expect(queried).not.toContain('preview_screenshot')

    const switched = await switchPreviewDevice(h.host, 'iphone', 5_000)
    expect(switched).toContain('Simulator: "Fake iPhone" (UDID: FAKE-UDID)')
    expect(switched).toContain('dev_server_logs')
    expect(switched).not.toContain('will stream its screen')
    expect(switched).not.toContain('preview_screenshot')
  })

  test('M2: stopped server mid-boot reports that screen waits for dev server', async () => {
    const slow = fake()
    let finishCheck!: () => void
    slow.check = () =>
      new Promise((resolve) => {
        finishCheck = () => resolve({ status: 'off' })
      })
    const h = harness({ makeDriver: () => slow })

    const switching = switchPreviewDevice(h.host, 'iphone', 40)
    await until(() => finishCheck !== undefined)
    // Dev server stops mid-boot.
    h.setPhoneUrl(null)

    const queried = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(queried).toContain('checking')
    expect(queried).toContain('dev_server_logs')

    const timedOut = await switching
    expect(timedOut).toContain('still starting')
    expect(timedOut).toContain('dev_server_logs')

    // When boot completes while server is still stopped, query still refuses streaming claim.
    finishCheck()
    await until(() => h.resources.device?.state.status === 'running')
    const afterBoot = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(afterBoot).toContain('dev_server_logs')
    expect(afterBoot).not.toContain('will stream its screen')
  })

  test('M2: switching to iphone with no running dev server sets target and waits for server', async () => {
    const h = harness({ phoneUrl: null })
    const reply = await switchPreviewDevice(h.host, 'iphone', 5_000)
    expect(reply).toContain('once the app')
    expect(reply).toContain('dev_server_logs')
    expect(h.setTargetCalls).toEqual([{ target: 'iphone', remember: false }])
    expect(await switchPreviewDevice(h.host, undefined, 5_000)).toContain("isn't running yet")
  })

  test('m2: reports open third-party website on query/web, and clears websiteClosedNote on switch to iphone', async () => {
    const h = harness({ websiteUrl: 'https://linear.app/pricing' })
    expect(h.websiteClosedNote).toBe('The user went back.')

    const query = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(query).toContain('https://linear.app/pricing')
    expect(query).toContain('preview_navigate')
    expect(query).toContain('`/`')
    expect(query).not.toBe('The preview is on the web page.')

    const stayWeb = await switchPreviewDevice(h.host, 'web', 5_000)
    expect(stayWeb).toContain('https://linear.app/pricing')
    expect(stayWeb).toContain('preview_navigate')
    expect(stayWeb).toContain('`/`')

    const toPhone = await switchPreviewDevice(h.host, 'iphone', 5_000)
    expect(toPhone).toContain('Switched the preview to iPhone')
    expect(h.websiteUrl).toBeNull()
    expect(h.websiteClosedNote).toBeNull()
  })

  test('switching to web mid-boot rejects the in-flight iphone call', async () => {
    const slow = fake()
    slow.check = () => new Promise(() => {})
    const h = harness({ makeDriver: () => slow })

    const booting = switchPreviewDevice(h.host, 'iphone', 5_000)
    await until(() => h.resources.device !== null)
    expect(await switchPreviewDevice(h.host, 'web', 5_000)).toBe(
      'Switched the preview back to the web page.',
    )
    await expect(booting).rejects.toThrow(
      'The preview switched away while the device was starting.',
    )
  })

  test('closing the project mid-boot rejects the in-flight iphone call', async () => {
    const slow = fake()
    slow.check = () => new Promise(() => {})
    const h = harness({ makeDriver: () => slow })

    const booting = switchPreviewDevice(h.host, 'iphone', 5_000)
    await until(() => h.resources.device !== null)
    await h.resources.dispose()
    await expect(booting).rejects.toThrow(
      'The project was closed while switching the preview device.',
    )
  })

  test('concurrent iphone calls share one session and both resolve cleanly', async () => {
    const driver = fake()
    let finishCheck!: () => void
    driver.check = () =>
      new Promise((resolve) => {
        finishCheck = () => resolve({ status: 'off' })
      })
    let created = 0
    const h = harness({
      makeDriver: () => {
        created++
        return driver
      },
    })

    const first = switchPreviewDevice(h.host, 'iphone', 5_000)
    await until(() => finishCheck !== undefined)
    const second = switchPreviewDevice(h.host, 'iphone', 5_000)
    finishCheck()

    const [a, b] = await Promise.all([first, second])
    expect(created).toBe(1)
    expect(a).toContain('Switched the preview to iPhone')
    expect(b).toContain('The preview is on iPhone')
    expect(a).toContain('FAKE-UDID')
    expect(b).toContain('FAKE-UDID')
  })

  test('surfaces failed and needs_setup errors on switch and query', async () => {
    const failed = harness({ makeDriver: () => fake('start') })
    await expect(switchPreviewDevice(failed.host, 'iphone', 5_000)).rejects.toThrow(
      'The fake phone failed (start).',
    )
    expect(await switchPreviewDevice(failed.host, undefined, 5_000)).toContain(
      'The preview is on iPhone (failed): The fake phone failed (start).',
    )

    const setup = harness({ makeDriver: () => fake('check') })
    await expect(switchPreviewDevice(setup.host, 'iphone', 5_000)).rejects.toThrow(
      'The fake phone needs setting up.',
    )
    expect(await switchPreviewDevice(setup.host, undefined, 5_000)).toContain(
      'The preview is on iPhone (needs_setup): The fake phone needs setting up.',
    )
  })

  test('rejects unavailable target (e.g. Linux / Android) and non-project (canvas)', async () => {
    const linux = harness({
      available: [],
      unavailable: () => 'The iPhone preview needs a Mac.',
      websiteUrl: 'https://example.com',
    })
    await expect(switchPreviewDevice(linux.host, 'iphone', 5_000)).rejects.toThrow(
      'The iPhone preview needs a Mac.',
    )
    // Should not close website or touch target when unavailable.
    expect(linux.websiteUrl).toBe('https://example.com')
    expect(linux.setTargetCalls).toEqual([])

    const android = harness({
      available: ['iphone'],
      unavailable: () => 'Android is not yet supported.',
    })
    await expect(switchPreviewDevice(android.host, 'android', 5_000)).rejects.toThrow(
      'Android is not yet supported.',
    )

    const canvas = harness({ hasProject: false })
    await expect(switchPreviewDevice(canvas.host, 'iphone', 5_000)).rejects.toThrow(
      'A phone preview is only available in a project.',
    )
  })

  test('Expo project: waits through Expo Go download and launch, reports status/UDID, and switches to web cleanly', async () => {
    const driver = fake()
    let finishDownload!: () => void
    let finishLaunch!: () => void
    let startedDownload = false
    let startedLaunch = false
    const app = { id: 'host.exp.Exponent', version: '58.0.7', path: '/tmp/Expo.app', refused: '' }
    const open: OpenApp = async (url, phone) => {
      phone.busy('Getting Expo Go… 50%')
      startedDownload = true
      await new Promise<void>((resolve) => {
        finishDownload = resolve
      })
      const ready = await phone.ready()
      if (!ready) return
      startedLaunch = true
      await new Promise<void>((resolve) => {
        finishLaunch = resolve
      })
      await ready.launch(app, ['--initialUrl', url])
    }

    const h = harness({ isExpo: true, open, makeDriver: () => driver })
    let settled = false
    const switching = switchPreviewDevice(h.host, 'iphone', 5_000).then((msg) => {
      settled = true
      return msg
    })

    await until(() => startedDownload)
    // Query while downloading reports the Expo Go progress without cancelling startup.
    const duringDownload = await switchPreviewDevice(h.host, undefined, 5_000)
    expect(duringDownload).toContain('starting')
    expect(duringDownload).toContain('Getting Expo Go… 50%')

    // Timeout during download also reports progress and keeps the session alive.
    const timedOut = await switchPreviewDevice(h.host, 'iphone', 20)
    expect(timedOut).toContain('still starting')
    expect(timedOut).toContain('Getting Expo Go… 50%')
    expect(h.resources.device?.over).toBe(false)

    finishDownload()
    await until(() => startedLaunch)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)

    finishLaunch()
    const reply = await switching
    expect(reply).toContain('Switched the preview to iPhone')
    expect(reply).toContain('Fake iPhone')
    expect(reply).toContain('FAKE-UDID')
    expect(reply).toContain('Expo Go')
    expect(reply).not.toContain('Safari')
    expect(driver.launched).toHaveLength(1)

    // Switching to web works cleanly without overwriting prefs.
    const toWeb = await switchPreviewDevice(h.host, 'web', 5_000)
    expect(toWeb).toBe('Switched the preview back to the web page.')
    expect(h.target).toBe('web')
    expect(h.setTargetCalls.every((call) => call.remember === false)).toBe(true)
  })
})
