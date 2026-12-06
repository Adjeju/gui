import { lstat, mkdir, readFile, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { app, dialog } from 'electron'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import type { CliActionResult, CliInstallState } from '../shared/types'
import { installLinuxLauncher, isGuiLauncher } from './linux-cli'
import { execFile } from './process'
import { getShellEnv } from './shell-env'

const execFileAsync = promisify(execFile)
const SKILL_MARKER = '<!-- Installed by Gui.'

/** Where the `gui` command lives: on PATH for zsh and bash on every Mac. */
const cliHome = () => (!app.isPackaged && process.env.GUI_E2E_CLI_HOME) || app.getPath('home')
const cliTarget = () =>
  (!app.isPackaged && process.env.GUI_E2E_CLI_LINK) ||
  (IS_MAC ? '/usr/local/bin/gui' : join(cliHome(), '.local', 'bin', 'gui'))

/** The `gui` script inside this copy of Gui. */
const cliScript = () =>
  app.isPackaged ? join(process.resourcesPath, 'bin', 'gui') : join(app.getAppPath(), 'bin', 'gui')

/**
 * Whether `target` is a symlink Gui made: to this copy's script, or into a Gui bundle's own
 * Contents/Resources/bin/gui (a copy that has since moved or been replaced). Any other
 * `/bin/gui` link, or a plain file, is somebody else's.
 */
export async function isGuiCliLink(target: string, script: string): Promise<boolean> {
  const info = await lstat(target).catch(() => null)
  if (!info?.isSymbolicLink()) return false
  const rawLink = await readlink(target).catch(() => '')
  if (rawLink.endsWith('/Contents/Resources/bin/gui')) return true
  const [realTarget, realScript] = await Promise.all([
    realpath(target).catch(() => null),
    realpath(script).catch(() => null),
  ])
  return realTarget !== null && realScript !== null && realTarget === realScript
}

/** Pure filesystem check for whether Gui's `gui` command and agent skill are installed. */
export async function detectCliStatus({
  target,
  script,
  home,
  isMac,
  isWindows,
  isPackaged,
}: {
  target: string
  script: string
  home: string
  isMac: boolean
  isWindows: boolean
  isPackaged: boolean
}): Promise<CliInstallState> {
  if (isWindows) {
    return { supported: false, path: target, installed: false, skillInstalled: false }
  }
  const supported = isMac || isPackaged
  let installed = false
  if (isMac) {
    const targetExists = await stat(target).catch(() => null)
    installed = targetExists?.isFile() === true && (await isGuiCliLink(target, script))
  } else {
    installed = (await isGuiLauncher(target)) === true
  }

  const skillDir = join(home, '.agents', 'skills', 'open-in-gui')
  const skillFile = join(skillDir, 'SKILL.md')
  let skillInstalled = false
  const dirInfo = await lstat(skillDir).catch(() => null)
  if (dirInfo?.isDirectory() && !dirInfo.isSymbolicLink()) {
    const fileInfo = await lstat(skillFile).catch(() => null)
    if (fileInfo?.isFile() && !fileInfo.isSymbolicLink()) {
      const content = await readFile(skillFile, 'utf8').catch(() => '')
      skillInstalled = content.includes(SKILL_MARKER)
    }
  }

  return { supported, path: target, installed, skillInstalled }
}

/** Current install status of the `gui` command and agent skill for Settings. */
export function cliInstallState(): Promise<CliInstallState> {
  return detectCliStatus({
    target: cliTarget(),
    script: cliScript(),
    home: cliHome(),
    isMac: IS_MAC,
    isWindows: IS_WINDOWS,
    isPackaged: app.isPackaged,
  })
}

/**
 * Runs `gui skill setup` or `gui skill remove`, which install or remove the skill that
 * teaches coding agents to open projects in Gui (bin/gui), and returns what it says it did.
 * The script only touches a copy carrying Gui's marker, so the user's own skill stays.
 */
function runSkillCommand(action: 'setup' | 'remove') {
  return new Promise<string>((resolve, reject) => {
    execFile(
      '/bin/sh',
      [cliScript(), 'skill', action],
      { env: { ...process.env, HOME: cliHome() } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr).trim() || error.message))
        else resolve(String(stdout).trim())
      },
    )
  })
}

/** Asks before a `gui` command that Gui didn't install is deleted for its own. */
async function confirmReplace(target: string) {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: `Replace ${target}?`,
    detail: "A gui command that Gui didn't install is already there. Replacing it deletes it.",
    buttons: ['Replace', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
}

function installLinuxCli(target: string, script: string) {
  return installLinuxLauncher({
    target,
    executable: process.env.APPIMAGE || process.execPath,
    script,
    confirmReplace: () => confirmReplace(target),
  })
}

async function linuxPathHint(target: string) {
  const dir = dirname(target)
  const path = (await getShellEnv()).PATH?.split(delimiter) ?? []
  if (path.includes(dir)) return []
  return [
    `${dir} isn't on your PATH yet. Add it in your shell's profile, for example: export PATH="$HOME/.local/bin:$PATH"`,
  ]
}

async function installCliCore(): Promise<CliActionResult> {
  if (IS_WINDOWS) {
    throw new Error("The gui command isn't available on Windows yet.")
  }
  if (!IS_MAC && !app.isPackaged) {
    throw new Error(
      'Install a packaged build of Gui, such as the AppImage, to use the gui command.',
    )
  }
  const target = cliTarget()
  const script = cliScript()
  try {
    if (!IS_MAC) {
      if (!(await installLinuxCli(target, script))) return { cancelled: true }
    } else {
      // Whatever is there that isn't Gui's own link is somebody else's: ask first.
      const existing = await lstat(target).catch(() => null)
      if (existing?.isDirectory()) throw new Error(`${target} is a folder, not a gui command.`)
      const replacing = existing !== null
      if (replacing && !(await isGuiCliLink(target, script)) && !(await confirmReplace(target))) {
        return { cancelled: true }
      }
      try {
        await mkdir(dirname(target), { recursive: true })
        if (replacing) {
          const current = await lstat(target).catch(() => null)
          if (current?.isDirectory()) throw new Error(`${target} is a folder, not a gui command.`)
          await rm(target, { force: true })
        }
        await symlink(script, target)
      } catch (directError) {
        if (
          !replacing &&
          directError instanceof Error &&
          (directError as NodeJS.ErrnoException).code === 'EEXIST'
        ) {
          throw new Error(`${target} appeared while installing. Try again to confirm replacing it.`)
        }
        const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
        const qTarget = quote(target)
        const qScript = quote(script)
        const qDir = quote(dirname(target))
        const guard = replacing
          ? `if [ -d ${qTarget} ] && [ ! -L ${qTarget} ]; then echo "Target is a folder" >&2; exit 1; fi`
          : `if [ -e ${qTarget} ] || [ -L ${qTarget} ]; then echo "Target already exists" >&2; exit 1; fi`
        const command = `mkdir -p ${qDir} && ${guard} && ln -sfh ${qScript} ${qTarget}`
        const appleScript = `do shell script "${command.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}" with administrator privileges`
        await execFileAsync('/usr/bin/osascript', ['-e', appleScript])
      }
    }
  } catch (error) {
    // Cancelling the password prompt is the user's choice, not a failure.
    if (error instanceof Error && error.message.includes('User canceled')) {
      return { cancelled: true }
    }
    throw error
  }
  const skill = await runSkillCommand('setup').catch(
    (error: unknown) =>
      `Couldn't install the agent skill: ${error instanceof Error ? error.message : String(error)}`,
  )
  const message = [
    'In a new terminal window, run gui in a project folder to open it here and start its dev server.',
    ...(IS_MAC ? [] : await linuxPathHint(target)),
    skill,
  ].join('\n\n')
  return { message }
}

/** Installs the `gui` command and agent skill directly from Settings (inline feedback, no alert box). */
export function installCliFromSettings(): Promise<CliActionResult> {
  return installCliCore()
}

/** Removes Gui's open-in-gui agent skill from Settings (inline feedback, no alert box). */
export async function removeAgentSkillFromSettings(): Promise<CliActionResult> {
  if (IS_WINDOWS) {
    return { message: "The agent skill isn't available on Windows yet." }
  }
  const message = await runSkillCommand('remove')
  return { message }
}

/**
 * Links `gui` into /usr/local/bin, asking for an administrator password if it must, then
 * installs the open-in-gui agent skill so coding agents know the command is there. Says so,
 * skill included, before it does either.
 */
export async function installCliFromMenu(onChanged?: () => void) {
  if (IS_WINDOWS) {
    dialog.showErrorBox(
      "Couldn't install the gui command",
      "The gui command isn't available on Windows yet.",
    )
    return
  }
  if (!IS_MAC && !app.isPackaged) {
    dialog.showErrorBox(
      "Couldn't install the gui command",
      'Install a packaged build of Gui, such as the AppImage, to use the gui command.',
    )
    return
  }
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: "Install the 'gui' command?",
    detail:
      'Run gui in a project folder to open it here and start its dev server. It also adds an open-in-gui skill for your agents to ~/.agents/skills and ~/.claude/skills.',
    buttons: ['Install', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response !== 0) return
  try {
    const result = await installCliCore()
    if (result.cancelled) return
    onChanged?.()
    await dialog.showMessageBox({
      message: "Installed the 'gui' command",
      detail: result.message,
    })
  } catch (error) {
    dialog.showErrorBox(
      "Couldn't install the gui command",
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** Removes the open-in-gui agent skill from the app menu, if Gui installed it. */
export async function removeAgentSkillFromMenu(onChanged?: () => void) {
  if (IS_WINDOWS) {
    await dialog.showMessageBox({
      message: 'The open-in-gui agent skill',
      detail: "The agent skill isn't available on Windows yet.",
    })
    return
  }
  try {
    const detail = await runSkillCommand('remove')
    onChanged?.()
    await dialog.showMessageBox({ message: 'The open-in-gui agent skill', detail })
  } catch (error) {
    dialog.showErrorBox(
      "Couldn't remove the agent skill",
      error instanceof Error ? error.message : String(error),
    )
  }
}
