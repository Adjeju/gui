import type { ScheduledCheck } from './update-schedule'

/** Where every installed copy's update feeds are (electron-builder.yml `publish.url`) */
export const FEED_BASE = 'https://usegui.com/releases'
/** Where a .deb install gets the new version: it can't install one itself. */
export const DOWNLOAD_PAGE = 'https://usegui.com/download'

interface Version {
  core: [number, number, number]
  pre: string[]
}

/** A semver version (`0.1.0-alpha.32`, optionally with a leading v); null otherwise. */
export function parseVersion(text: string): Version | null {
  const match = text
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Semver precedence, as electron-updater's `semver.gt` decides it: below zero when `a` is
 * older than `b`, zero when they're the same, above when newer. A pre-release comes before its
 * release, and its parts compare as numbers where they are numbers (alpha.9 < alpha.32).
 * Null when either isn't a version.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i]
  }
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) - Number(q)
    if (pn) return -1
    if (qn) return 1
    return p < q ? -1 : 1
  }
  return 0
}

/**
 * The feed a Linux copy of `version` reads on this architecture, named the way electron-updater
 * names it (Provider.js `getChannelFilePrefix`): the channel is the version's pre-release tag
 * (alpha for 0.1.0-alpha.N) or latest, then -linux, then -<arch> for anything but x64.
 */
export function feedUrl(version: string, arch: string): string {
  const tag = parseVersion(version)?.pre[0]
  const channel = tag && !/^\d+$/.test(tag) ? tag : 'latest'
  return `${FEED_BASE}/${channel}-linux${arch === 'x64' ? '' : `-${arch}`}.yml`
}

/** The version a feed (electron-builder's latest-linux.yml) names; null when it names none. */
export function feedVersion(feed: string): string | null {
  const line = feed.match(/^version:[ \t]*(['"]?)([^'"\s#]+)\1[ \t]*(?:#.*)?$/m)
  return line && parseVersion(line[2]) ? line[2] : null
}

export interface DebCheckOptions {
  /** The feed's text; rejects when it can't be had (offline, an error status). */
  fetchFeed(url: string): Promise<string>
  /** The version that's running */
  version: string
  arch: string
}

/**
 * One check for a .deb install, which can't update itself: reads the feed and says whether
 * it names a newer version. Downloads nothing, so the schedule never waits on a download.
 * Rejects when the feed can't be read or names no version.
 */
export async function debCheck({
  fetchFeed,
  version,
  arch,
}: DebCheckOptions): Promise<ScheduledCheck> {
  const feed = await fetchFeed(feedUrl(version, arch))
  const latest = feedVersion(feed)
  if (!latest) throw new Error('The update feed doesn’t say which version is the latest.')
  return {
    isUpdateAvailable: (compareVersions(latest, version) ?? 0) > 0,
    updateInfo: { version: latest },
  }
}

export interface DebPromptsOptions {
  /** One check, joining one already running; null when it failed, which `failed` was told. */
  check(): Promise<ScheduledCheck | null>
  dialog: {
    showMessageBox(options: {
      message: string
      detail: string
      buttons?: string[]
      defaultId?: number
      cancelId?: number
    }): Promise<{ response: number }>
    showErrorBox(title: string, content: string): void
  }
  /** The version that's running */
  version(): string
  /** Opens the download page in the browser. */
  openDownload(): void
}

/**
 * Check for Updates… on a .deb install: says what the feed says, as the toolbar's button does.
 * Gui can't install a .deb itself, so a newer version offers the download page.
 */
export function debPrompts(options: DebPromptsOptions) {
  const { dialog } = options
  let checkingByHand = false

  return {
    /** A check failed. Only a check by hand says so. */
    failed(error: Error) {
      if (!checkingByHand) return
      checkingByHand = false
      dialog.showErrorBox('Couldn’t check for updates', error.message)
    },

    async checkByHand() {
      checkingByHand = true
      const result = await options.check()
      // `failed` has said why.
      if (!checkingByHand) return
      checkingByHand = false
      if (!result?.isUpdateAvailable) {
        await dialog.showMessageBox({
          message: 'Gui is up to date',
          detail: `You have the latest version, ${options.version()}.`,
        })
        return
      }
      const { response } = await dialog.showMessageBox({
        message: `Gui ${result.updateInfo.version} is available`,
        detail:
          'Gui installed from a .deb doesn’t update itself. Download the new version and install it.',
        buttons: ['Download', 'Not Now'],
        defaultId: 0,
        cancelId: 1,
      })
      if (response === 0) options.openDownload()
    },
  }
}
