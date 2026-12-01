import { deviceRect, pointsFromDevice } from '../shared/coords'
import {
  DEVICE_NAMES,
  type DeviceKind,
  type PreviewTarget,
  type RunningDevice,
} from '../shared/device'
import type { DeviceIdentity } from './device/driver'
import type { ProjectResources } from './project-resources'

const UDID_LIFETIME_NOTE =
  'This UDID belongs to this running phone session only — read it again after a restart, use only this UDID, and never erase, delete, or shut it down.'

/** Tab state and actions that `preview_device` reads and drives. */
export interface PreviewDeviceHost {
  readonly resources: ProjectResources
  /** True while this tab has an open project with a dev server (false on a canvas or closed tab). */
  hasProject(): boolean
  /** Current preview target ('web' or a phone kind). */
  currentTarget(): PreviewTarget
  /** Devices available on this machine. */
  availableDevices(): readonly DeviceKind[]
  /** Why `kind` is unavailable on this machine, when it isn't in `availableDevices()`. */
  unavailableReason(kind: DeviceKind): string | null
  /** Open third-party website's URL (or '' while loading), or null when no website is open. */
  openWebsiteUrl(): string | null
  /** Closes any open third-party website and clears its closed note. */
  closeWebsite(): void
  /** True when the phone's screen is shown on screen (running AND app URL is available). */
  phoneShown(): boolean
  /** True when the app currently has a URL to show on the phone (`phoneUrl() !== null`). */
  hasPhoneUrl(): boolean
  /** True when the project is an Expo app running in Expo Go on the phone. */
  isExpo?(): boolean
  /** Switches the preview target; `remember = false` avoids overwriting the saved project pref. */
  setTarget(target: PreviewTarget, remember: boolean): void
}

/**
 * Agent-callable preview device switch/query (`preview_device`), respecting project lifetime,
 * website state, dev-server visibility, and a bounded wait for simulator boot + first page open.
 */
export async function switchPreviewDevice(
  host: PreviewDeviceHost,
  target: PreviewTarget | undefined,
  waitMs: number,
): Promise<string> {
  const { resources } = host
  const { generation } = resources
  if (!resources.stillCurrent(generation)) throw new Error('The project was closed.')
  if (!host.hasProject()) {
    throw new Error('A phone preview is only available in a project.')
  }
  if (target === undefined) {
    const currentTarget = host.currentTarget()
    if (currentTarget === 'web') {
      const websiteUrl = host.openWebsiteUrl()
      if (websiteUrl !== null) return describeWebsite(websiteUrl, false)
      return 'The preview is on the web page.'
    }
    const { device } = resources
    const expo = Boolean(host.isExpo?.())
    if (device && !device.over && device.state.status === 'running') {
      return describeRunningPhone(currentTarget, device.state, device.identity, {
        switched: false,
        shown: host.phoneShown(),
        openingPage: device.openingPage,
        expo,
      })
    }
    if (device && (device.state.status === 'checking' || device.state.status === 'starting')) {
      const doing =
        device.state.status === 'starting' && device.state.doing ? ` — ${device.state.doing}` : ''
      const serverNote = host.hasPhoneUrl()
        ? ''
        : " Its screen won't be shown until the app's dev server is running (check dev_server_logs)."
      return `The preview is on ${DEVICE_NAMES[currentTarget]} (${device.state.status}${doing}).${serverNote}`
    }
    if (device && (device.state.status === 'failed' || device.state.status === 'needs_setup')) {
      return `The preview is on ${DEVICE_NAMES[currentTarget]} (${device.state.status}): ${device.state.message}`
    }
    return `The preview is set to ${DEVICE_NAMES[currentTarget]}, which isn't running yet.`
  }
  if (target === 'web') {
    if (host.currentTarget() === 'web') {
      const websiteUrl = host.openWebsiteUrl()
      if (websiteUrl !== null) return describeWebsite(websiteUrl, true)
      return 'The preview is already on the web page.'
    }
    host.setTarget('web', false)
    return 'Switched the preview back to the web page.'
  }
  if (!host.availableDevices().includes(target)) {
    throw new Error(host.unavailableReason(target) ?? 'That device is not available here.')
  }
  host.closeWebsite()
  const expo = Boolean(host.isExpo?.())
  const alreadyOnTarget = host.currentTarget() === target
  const existing = resources.device
  if (
    alreadyOnTarget &&
    existing?.kind === target &&
    !existing.over &&
    existing.state.status === 'running' &&
    !existing.openingPage
  ) {
    return describeRunningPhone(target, existing.state, existing.identity, {
      switched: false,
      shown: host.phoneShown(),
      openingPage: false,
      expo,
    })
  }
  host.setTarget(target, false)
  const { device } = resources
  if (!device) {
    return `Preview target set to ${DEVICE_NAMES[target]}. It will boot once the app's dev server is running (check dev_server_logs).`
  }
  const late = AbortSignal.timeout(waitMs)
  const state = await device.whenReady(AbortSignal.any([resources.signal, late]))
  if (!resources.stillCurrent(generation)) {
    throw new Error('The project was closed while switching the preview device.')
  }
  if (resources.device !== device) {
    throw new Error('The preview switched away while the device was starting.')
  }
  if (late.aborted && !device.over) {
    if (device.state.status === 'running') {
      return describeRunningPhone(target, device.state, device.identity, {
        switched: !alreadyOnTarget,
        shown: host.phoneShown(),
        openingPage: true,
        expo,
      })
    }
    const doing =
      device.state.status === 'starting' && device.state.doing ? ` (${device.state.doing})` : ''
    const serverNote = host.hasPhoneUrl()
      ? ''
      : " Its screen won't be shown until the app's dev server is running (check dev_server_logs)."
    return `The ${DEVICE_NAMES[target]} is still starting${doing}.${serverNote} Call preview_device again without a target to check.`
  }
  if (state.status === 'failed' || state.status === 'needs_setup') {
    const current = device.state
    const message =
      current.status === 'failed' || current.status === 'needs_setup'
        ? current.message
        : state.message
    throw new Error(message)
  }
  if (state.status === 'running') {
    return describeRunningPhone(target, state, device.identity, {
      switched: !alreadyOnTarget,
      shown: host.phoneShown(),
      openingPage: device.openingPage,
      expo,
    })
  }
  throw new Error('The device did not finish starting.')
}

function describeWebsite(url: string, alreadyWeb: boolean) {
  const site = url ? ` (${url})` : ''
  const lead = alreadyWeb
    ? `The preview is already on the web view, currently showing a website${site} instead of the user's app.`
    : `The preview is showing a website${site} instead of the user's app.`
  return `${lead} Call preview_navigate with \`/\` to go back to the app.`
}

export function describeRunningPhone(
  kind: DeviceKind,
  state: RunningDevice,
  identity: DeviceIdentity | null,
  options: { switched: boolean; shown: boolean; openingPage: boolean; expo?: boolean },
) {
  const { width, height } = pointsFromDevice(
    deviceRect(0, 0, state.screen.width, state.screen.height),
    state.scale,
  )
  const size = `${Math.round(width)}×${Math.round(height)} points`
  const lead = options.switched
    ? `Switched the preview to ${DEVICE_NAMES[kind]} (${state.name}, ${size}).`
    : `The preview is on ${DEVICE_NAMES[kind]} (${state.name}, ${size}).`
  const sim = identity ? ` Simulator: "${identity.name}" (UDID: ${identity.udid}).` : ''
  const udidNote = identity ? ` ${UDID_LIFETIME_NOTE}` : ''
  const appHost = options.expo ? 'Expo Go' : 'Safari'
  const appKind = options.expo ? 'the Expo app in Expo Go' : 'the web app in Safari'
  if (!options.shown) {
    return `${lead}${sim} The ${DEVICE_NAMES[kind]} is running, but its screen isn't shown until the app's dev server is running (check dev_server_logs).${udidNote}`
  }
  if (options.openingPage) {
    return `${lead}${sim} Gui is still opening the app in ${appHost} — check with preview_screenshot or preview_device shortly.${udidNote}`
  }
  const expoNote = options.expo ? ' The Expo app is running in Expo Go.' : ''
  if (!identity) {
    return `${lead}${expoNote} A dev-server restart or preview_reload reopens ${appKind}.`
  }
  return `${lead}${sim}${expoNote} You can install and launch a native iOS app on this simulator with xcrun simctl and Gui will stream its screen; a dev-server restart or preview_reload reopens ${appKind} over it.${udidNote}`
}
