import { EventEmitter } from 'node:events'
import { app, BrowserWindow, dialog, net, powerMonitor, autoUpdater as squirrel } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import type { UpdateOffer } from '../shared/types'
import { signingIn } from './account'
import { track } from './analytics'
import { updateFailure } from './analytics-queue'
import { appEnding } from './crash-reports'
import { DOWNLOAD_PAGE, debCheck, debPrompts } from './deb-updates'
import { openExternal } from './desktop-open'
import { downloading } from './download'
import { idleInstall, keepsAwakeAlways, stillTried } from './idle-install'
import { keepAwake } from './keep-awake'
import { moveToApplications } from './move-to-applications'
import { officialBuild } from './official-build'
import { getPrefs, setPrefs } from './prefs'
import { runningChildren, stoppingAgents } from './process'
import { endingProcesses } from './process-groups'
import { projectsClosing } from './project-handoff'
import { updateButton } from './update-button'
import { updatePrompts } from './update-prompts'
import { updateSchedule } from './update-schedule'

/** How long a restart the user chose may take before Gui says it didn't happen. */
const RESTART_WAIT = 60 * 1000

let updater: Promise<AppUpdater> | null = null

/**
 * Whether this copy can replace itself with a new version: the Mac app (Squirrel.Mac installs
 * it) and the Linux AppImage (electron-updater swaps the file; the AppImage runtime sets
 * APPIMAGE). A .deb is updated by installing the new one: it only reads the feed (`isDeb`).
 * Gui for Windows doesn't update itself yet either.
 */
const updatesItself = IS_MAC || Boolean(process.env.APPIMAGE)
/** A .deb install: it only reads the feed, and says when there's a newer version to download. */
const isDeb = process.platform === 'linux' && !updatesItself

/** The downloaded version a restart installs, once there is one. */
let ready: string | null = null
/** What the toolbar's update button shows; 'change' when that changes. */
export const updateOffer = new EventEmitter<{ change: [offer: UpdateOffer] }>()

/** The version Restart to Update installs, or null with none downloaded. */
export const readyUpdate = () => ready

/** Runs `run` after `ms` without keeping a quitting Gui alive; the result cancels it. */
function setTimer(run: () => void, ms: number) {
  const timer = setTimeout(run, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

/** The toolbar's update button, the same in every window (update-button.ts) */
const button = updateButton({
  now: Date.now,
  setTimer,
  change: (offer) => updateOffer.emit('change', offer),
})

/** What the toolbar's update button shows; null with nothing to offer. */
export const currentOffer = () => button.current()

/** Squirrel.Mac can't replace a Gui run from its disk image or from Downloads. True on Linux. */
const inApplications = () => !IS_MAC || app.isInApplicationsFolder()

/** A dialog that goes with the focused Gui window as a sheet, or on its own with none. */
function showMessageBox(box: Parameters<typeof dialog.showMessageBox>[0]) {
  const win = BrowserWindow.getFocusedWindow()
  return win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box)
}

/** Offers to move Gui to the Applications folder, where it can update (move-to-applications.ts) */
const move = moveToApplications({
  outside: () => officialBuild && !inApplications(),
  declined: () => getPrefs().moveDeclined,
  decline: () => setPrefs({ moveDeclined: true }),
  focused: () => BrowserWindow.getFocusedWindow() !== null,
  dialog: { showMessageBox },
  // An older copy already there goes to the Trash; one that's running takes over and this one
  // quits (Electron's default for each conflict). The move then quits and opens the moved copy.
  move: () => app.moveToApplicationsFolder(),
})

/** When Gui checks, and the failures usage data counts (see update-schedule.ts) */
const schedule = updateSchedule({
  check,
  handsOff: IS_MAC,
  now: Date.now,
  setTimer,
  // Why, as a name from a fixed list; never the error itself.
  countFailed: (stage, error) => track('update_failed', { stage, reason: updateFailure(error) }),
})

const prompts = updatePrompts({
  updater: {
    check: () => schedule.checkByHand(),
    downloading: () => schedule.downloading(),
    quitAndInstall: async () => (await loadUpdater()).quitAndInstall(),
  },
  dialog: { showMessageBox, showErrorBox: (title, content) => dialog.showErrorBox(title, content) },
  version: () => app.getVersion(),
  inApplications,
  offerMove: (message) => move.offer(message),
  // Only ever says the restart didn't happen; unref'd so it can't hold a quitting Gui open.
  afterRestartWait: (run) => void setTimeout(run, RESTART_WAIT).unref(),
  offer: (version) => {
    ready = version
    button.restart(version)
  },
})

/** Gui is the active app. macOS says when that changes (never what it is), from launch on. */
let frontmost = false
/** An agent outside Gui is in the middle of a call (outside-agents.ts, given to `startUpdates`) */
let outsideCall = () => false

/** Quits into a ready update while nobody is using Gui (idle-install.ts); Macs only. */
const idle = idleInstall({
  windowOpen: () => BrowserWindow.getAllWindows().some((win) => !win.isDestroyed()),
  frontmost: () => frontmost,
  busy: {
    agentWorking: () => keepAwake.busy,
    processes: () => runningChildren() > 0,
    stopping: () => endingProcesses() || stoppingAgents(),
    projectsClosing,
    downloading,
    signingIn,
    outsideCall: () => outsideCall(),
    // A check, its dialog, a restart the user chose, or a download still on its way to Squirrel.Mac
    updatePrompt: () => prompts.busy() || schedule.downloading() !== null,
    quitting: appEnding,
    keepAwakeAlways: () => keepsAwakeAlways(getPrefs().keepAwakeMode),
    outsideTools: () => getPrefs().outsideAgents,
  },
  quit: quitWhileIdle,
  setTimer,
  tried: () => getPrefs().idleQuitFor,
})

if (IS_MAC) {
  // Registered as Gui loads, before it has finished launching, so the first one isn't missed.
  app.on('did-become-active', () => {
    frontmost = true
    idle.changed()
  })
  app.on('did-resign-active', () => {
    frontmost = false
    idle.changed()
  })
  app.on('browser-window-created', (_event, win) => {
    idle.changed()
    // Once it's gone from the list of windows.
    win.once('closed', () => setImmediate(() => idle.changed()))
  })
}

/**
 * Nobody is using Gui and an update is ready: quits, and Squirrel.Mac installs the update as Gui
 * exits (`autoInstallOnAppQuit`; electron-updater's own install without a relaunch is the same
 * `app.quit()`, MacUpdater.js `handleUpdateDownloaded`). Gui stays closed until the user opens
 * it, on the new version. Remembers the version, so a quit that didn't install it isn't
 * repeated (`forgetIdleQuit`).
 */
function quitWhileIdle(version: string) {
  console.log(`[gui] nobody is using Gui: quitting to install ${version}`)
  setPrefs({ idleQuitFor: version })
  app.quit()
}

/**
 * Forgets the version the last idle quit went for once that no longer applies: Gui is on it,
 * or a different version is ready (idle-install.ts `stillTried`).
 */
function forgetIdleQuit() {
  const { idleQuitFor } = getPrefs()
  if (!idleQuitFor) return
  const still = stillTried(idleQuitFor, { running: app.getVersion(), ready })
  if (still !== idleQuitFor) setPrefs({ idleQuitFor: still })
}

/** How long a .deb install waits for its feed before the check counts as failed */
const FEED_TIMEOUT = 30 * 1000

/** Check for Updates… on a .deb install (deb-updates.ts) */
const deb = debPrompts({
  check: () => debSchedule.checkByHand(),
  dialog: { showMessageBox, showErrorBox: (title, content) => dialog.showErrorBox(title, content) },
  version: () => app.getVersion(),
  openDownload: () => void openExternal(DOWNLOAD_PAGE),
})

/** When a .deb install reads its feed: as often as any other install (update-schedule.ts) */
const debSchedule = updateSchedule({
  check: checkDeb,
  handsOff: false,
  now: Date.now,
  setTimer,
  // Nothing downloads, so no stage can fail.
  countFailed: () => undefined,
})

/** One read of the .deb's feed; a newer version shows on the toolbar's button. */
async function checkDeb() {
  try {
    const result = await debCheck({
      fetchFeed: async (url) => {
        const response = await net.fetch(url, {
          // So usegui.com counts this update check as it counts the others (www/worker.js).
          headers: { 'User-Agent': `Gui/${app.getVersion()}` },
          cache: 'no-store',
          signal: AbortSignal.timeout(FEED_TIMEOUT),
        })
        if (!response.ok) throw new Error(`The update feed answered ${response.status}.`)
        return response.text()
      },
      version: app.getVersion(),
      arch: process.arch,
    })
    if (result.isUpdateAvailable) button.download(result.updateInfo.version)
    return result
  } catch (error) {
    const reason = error instanceof Error ? error : new Error(String(error))
    console.error('Update check failed:', reason)
    deb.failed(reason)
    throw reason
  }
}

/**
 * The toolbar's update button and the app menu's Restart to Update: restarts into the
 * downloaded version, or for a .deb opens the download page.
 */
export function restartToUpdate() {
  if (button.current()?.action === 'download') {
    void openExternal(DOWNLOAD_PAGE)
    return
  }
  void prompts.restartToUpdate()
}

/**
 * electron-updater, loaded the first time it's needed rather than before the first window:
 * it takes tens of milliseconds to load.
 */
function loadUpdater() {
  updater ??= import('electron-updater').then((module) => {
    // CommonJS: its named exports are on the default export.
    const { autoUpdater } = module.default
    // Squirrel.Mac would refuse it: a check only says a version exists (`move.updateFound`).
    autoUpdater.autoDownload = inApplications()
    autoUpdater.autoInstallOnAppQuit = true
    // So usegui.com can count update checks by version (www/worker.js); nothing else about the user.
    autoUpdater.requestHeaders = { 'User-Agent': `Gui/${app.getVersion()}` }
    // Also on every later check while the downloaded file is still good (AppUpdater.js:604).
    autoUpdater.on('update-downloaded', (info) => {
      schedule.downloaded(info.version)
      prompts.downloaded(info.version)
      offerIdleInstall()
    })
    // A failed check or download; the schedule counts the downloads that failed.
    autoUpdater.on('error', failed)
    // On a Mac, electron-updater hands each download to Squirrel.Mac, Electron's own updater,
    // which installs it. Only Squirrel.Mac's events say whether a restart can happen. On Linux
    // they never fire: electron-updater replaces the AppImage itself when Gui restarts.
    squirrel.on('update-downloaded', () => {
      schedule.installReady()
      prompts.installReady()
      installable = true
      offerIdleInstall()
    })
    squirrel.on('error', (error) => {
      schedule.installFailed(error)
      prompts.installFailed(error)
    })
    return autoUpdater
  })
  return updater
}

/** Squirrel.Mac has said it has an update: a restart installs one. */
let installable = false

/** Once Squirrel.Mac has the update and Gui knows which version it is. */
function offerIdleInstall() {
  if (!IS_MAC || !officialBuild || !installable || !ready || !app.isInApplicationsFolder()) return
  forgetIdleQuit()
  idle.ready(ready)
}

function failed(error: Error) {
  console.error('Update failed:', error)
  prompts.failed(error)
}

/**
 * Keeps an installed Gui up to date from the feed in electron-builder.yml (`publish`). New
 * versions download in the background; once one is ready Gui offers Restart to Update, quietly
 * in the app menu and the toolbar, and otherwise installs it when the user next quits.
 * Squirrel.Mac only applies an update signed by the same Developer ID, so only official
 * releases check; builds from source never do. A .deb install can't replace itself, so it only
 * reads its feed on the same schedule and offers the download page for a newer version.
 */
export function startUpdates({ outsideAgentsBusy }: { outsideAgentsBusy: () => boolean }) {
  if (!officialBuild) return
  if (isDeb) {
    debSchedule.start()
    powerMonitor.on('resume', () => debSchedule.resumed())
    app.on('before-quit', () => debSchedule.stop())
    return
  }
  if (!updatesItself) return
  outsideCall = outsideAgentsBusy
  forgetIdleQuit()
  schedule.start()
  // Timers don't count sleep, and a laptop often wakes onto another network. Electron's main
  // process has no event for coming back online; a check that fails offline tries again soon.
  powerMonitor.on('resume', () => {
    schedule.resumed()
    button.resumed()
  })
  app.on('before-quit', () => {
    schedule.stop()
    idle.stop()
  })
}

/** Gui → Check for Updates…: says what it found, unlike the quiet background checks. */
export async function checkForUpdatesByHand() {
  if (!officialBuild) {
    await dialog.showMessageBox({
      message: 'Updates are off in builds from source',
      detail: 'Pull the latest main and rebuild instead.',
    })
    return
  }
  if (isDeb) {
    await deb.checkByHand()
    return
  }
  if (!updatesItself && IS_WINDOWS) {
    await dialog.showMessageBox({
      message: 'Gui for Windows doesn’t update itself yet',
      detail: 'Install the newest version over this one to update it.',
    })
    return
  }
  if (!updatesItself) return
  await prompts.checkByHand()
}

/** One check; rejects when it fails, which `failed` has been told. */
async function check() {
  let autoUpdater: AppUpdater
  try {
    autoUpdater = await loadUpdater()
  } catch (error) {
    updater = null
    const reason = error instanceof Error ? error : new Error(String(error))
    failed(reason)
    throw reason
  }
  // Fails through the 'error' event too (AppUpdater.js:271). The download it starts
  // (`autoDownload`) is the schedule's to wait for.
  const result = await autoUpdater.checkForUpdates()
  // Outside the Applications folder nothing downloads; Check for Updates… says so itself.
  if (result?.isUpdateAvailable && !inApplications() && !prompts.busy()) {
    move.updateFound(result.updateInfo.version)
  }
  return result
}

/**
 * Once the first window shows: offers to move a Gui run from outside the Applications folder
 * there, when that window (or a later one) has the keyboard.
 */
export function offerMoveToApplications() {
  if (!officialBuild || inApplications()) return
  app.on('browser-window-focus', () => move.windowFocused())
  move.firstWindow()
}
