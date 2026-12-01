import { app } from 'electron'
import type { DeviceKind } from '../../shared/device'
import { type DeviceDriver, DeviceError } from './driver'
import { FakeDevice, type FakeStage } from './fake'
import { eraseIPhones, IPhone } from './iphone'

/** A phone with no driver yet. */
const missing = (): DeviceDriver => ({
  check: async () => ({
    status: 'needs_setup',
    reason: 'helper_missing',
    message: 'This version of Gui can’t show this phone yet.',
  }),
  start: () => Promise.reject(new DeviceError('helper_missing', 'There’s nothing to start.')),
  named: () => null,
  open: async () => {},
  launch: async () => {},
  input: () => {},
  settled: async () => {},
  untypeable: () => [],
  screenshot: () => Promise.reject(new DeviceError('helper_missing', 'There’s no screen.')),
  refresh: () => {},
  dispose: async () => {},
})

const drivers: Record<DeviceKind, () => DeviceDriver> = {
  iphone: () => new IPhone(),
  android: missing,
}

/**
 * Tests only: an unpackaged build with GUI_E2E_DEVICE=1 shows FakeDevice for every phone, the
 * last one made in globalThis.guiFakeDevice; GUI_E2E_DEVICE=<stage> fails there (FakeStage).
 */
const fake = app.isPackaged ? undefined : process.env.GUI_E2E_DEVICE

export function createDriver(kind: DeviceKind): DeviceDriver {
  if (!fake) return drivers[kind]()
  const device = new FakeDevice({ fail: fake === '1' ? undefined : (fake as FakeStage) })
  Object.assign(globalThis, { guiFakeDevice: device })
  return device
}

/** Erases what Gui's phones that aren't in use keep: Safari's cookies and storage. */
export async function erasePhones() {
  if (!fake) await eraseIPhones()
}

/** Why this machine can't show that phone, whatever is installed on it; null when it can. */
export function deviceUnavailable(kind: DeviceKind): string | null {
  if (fake && kind === 'iphone') return null
  if (kind === 'android') return 'Gui can’t show an Android phone yet.'
  if (process.platform === 'darwin') return null
  return 'iPhone previews need macOS.'
}
