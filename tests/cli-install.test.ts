import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectCliStatus, isGuiCliLink } from '../src/main/cli-install'
import { LINUX_LAUNCHER_PREFIX } from '../src/main/linux-cli'

let root: string
let home: string
let script: string
let target: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gui-cli-status-'))
  home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(root, 'bin'), { recursive: true })
  script = join(root, 'bin', 'gui')
  writeFileSync(script, '#!/bin/sh\necho gui\n')
  target = join(root, 'usr-local-bin', 'gui')
  mkdirSync(join(root, 'usr-local-bin'), { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe.skipIf(process.platform === 'win32')('detectCliStatus', () => {
  test('reports uninstalled when neither link nor skill exists', async () => {
    const state = await detectCliStatus({
      target,
      script,
      home,
      isMac: true,
      isWindows: false,
      isPackaged: false,
    })
    expect(state).toEqual({
      supported: true,
      path: target,
      installed: false,
      skillInstalled: false,
    })
  })

  test('detects a valid macOS symlink to bin/gui and ignores broken or foreign files', async () => {
    symlinkSync(script, target)
    expect(
      (
        await detectCliStatus({
          target,
          script,
          home,
          isMac: true,
          isWindows: false,
          isPackaged: false,
        })
      ).installed,
    ).toBe(true)

    // Broken symlink is reported as not installed.
    rmSync(target)
    symlinkSync(join(root, 'missing', 'bin', 'gui'), target)
    expect(
      (
        await detectCliStatus({
          target,
          script,
          home,
          isMac: true,
          isWindows: false,
          isPackaged: false,
        })
      ).installed,
    ).toBe(false)

    // Regular file that isn't a Gui symlink is reported as not installed.
    rmSync(target)
    writeFileSync(target, '#!/bin/sh\necho other\n')
    expect(
      (
        await detectCliStatus({
          target,
          script,
          home,
          isMac: true,
          isWindows: false,
          isPackaged: false,
        })
      ).installed,
    ).toBe(false)
  })

  test('detects a Gui Linux launcher and checks packaged support', async () => {
    writeFileSync(target, `${LINUX_LAUNCHER_PREFIX}'/opt/Gui/gui'\nexport GUI_EXECUTABLE\n`)
    const packaged = await detectCliStatus({
      target,
      script,
      home,
      isMac: false,
      isWindows: false,
      isPackaged: true,
    })
    expect(packaged.supported).toBe(true)
    expect(packaged.installed).toBe(true)

    const dev = await detectCliStatus({
      target,
      script,
      home,
      isMac: false,
      isWindows: false,
      isPackaged: false,
    })
    expect(dev.supported).toBe(false)
  })

  test('detects only Gui-marked agent skills, leaving user-authored skills unmarked', async () => {
    const skillDir = join(home, '.agents', 'skills', 'open-in-gui')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), 'custom user skill\n')
    expect(
      (
        await detectCliStatus({
          target,
          script,
          home,
          isMac: true,
          isWindows: false,
          isPackaged: false,
        })
      ).skillInstalled,
    ).toBe(false)

    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: open-in-gui\n---\n<!-- Installed by Gui. -->\n',
    )
    expect(
      (
        await detectCliStatus({
          target,
          script,
          home,
          isMac: true,
          isWindows: false,
          isPackaged: false,
        })
      ).skillInstalled,
    ).toBe(true)
  })

  test('reports unsupported on Windows', async () => {
    const state = await detectCliStatus({
      target,
      script,
      home,
      isMac: false,
      isWindows: true,
      isPackaged: true,
    })
    expect(state).toEqual({
      supported: false,
      path: target,
      installed: false,
      skillInstalled: false,
    })
  })
})

describe.skipIf(process.platform === 'win32')('macOS ownership of the gui command', () => {
  const status = (installTarget = target) =>
    detectCliStatus({
      target: installTarget,
      script,
      home,
      isMac: true,
      isWindows: false,
      isPackaged: false,
    })

  test("a symlink to another program's bin/gui is not Gui's", async () => {
    const other = join(root, 'other', 'bin')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'gui'), '#!/bin/sh\necho other\n')
    symlinkSync(join(other, 'gui'), target)
    expect((await status()).installed).toBe(false)
    expect(await isGuiCliLink(target, script)).toBe(false)
  })

  test("a link into a Gui bundle's Contents/Resources/bin/gui counts as Gui's", async () => {
    const bundle = join(root, 'Old Gui.app', 'Contents', 'Resources', 'bin')
    mkdirSync(bundle, { recursive: true })
    writeFileSync(join(bundle, 'gui'), '#!/bin/sh\necho gui\n')
    symlinkSync(join(bundle, 'gui'), target)
    expect((await status()).installed).toBe(true)
    expect(await isGuiCliLink(target, script)).toBe(true)
  })

  test('a link to this copy is its own, and a missing, plain or foreign target is not', async () => {
    expect(await isGuiCliLink(target, script)).toBe(false)
    writeFileSync(target, '#!/bin/sh\necho other\n')
    expect(await isGuiCliLink(target, script)).toBe(false)
    rmSync(target)
    symlinkSync(script, target)
    expect(await isGuiCliLink(target, script)).toBe(true)
  })
})
