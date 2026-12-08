import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// `gui skill setup` / `gui skill remove` (bin/gui) write into the user's home folder. Each
// test runs the real script against an empty temp HOME.
const script = resolve(import.meta.dirname, '..', 'bin', 'gui')
const MARKER = '<!-- Installed by Gui.'

let home: string
let skillDir: string
let skillFile: string
let skillLink: string

const gui = (args: string[], extraEnv: Record<string, string> = {}) =>
  execFileSync('/bin/sh', [script, ...args], {
    env: { PATH: '/usr/bin:/bin', HOME: home, ...extraEnv },
    encoding: 'utf8',
  })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gui-skill-'))
  skillDir = join(home, '.agents', 'skills', 'open-in-gui')
  skillFile = join(skillDir, 'SKILL.md')
  skillLink = join(home, '.claude', 'skills', 'open-in-gui')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

// bin/gui is a POSIX shell script; the gui command isn't on Windows yet (index.ts installCli).
describe.skipIf(process.platform === 'win32')('gui skill', () => {
  test('prints the skill with its name, trigger, marker, and remote preview guidance', () => {
    const text = gui(['skill'])
    expect(text).toStartWith('---\nname: open-in-gui\n')
    expect(text).toContain('open it in Gui')
    expect(text).toContain(MARKER)
    expect(text).toContain('open -b dev.gui.app')
    expect(text).toContain('gui_open_url')
    expect(text).toContain('gui mcp')
    expect(text).toContain('preview_screenshot')
    expect(text).not.toContain('Only folders work, not single files or URLs.')
  })

  test('setup installs into an empty home, creating the parent folders', () => {
    const out = gui(['skill', 'setup'])
    expect(readFileSync(skillFile, 'utf8')).toBe(gui(['skill']))
    expect(lstatSync(skillLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(skillLink)).toBe('../../.agents/skills/open-in-gui')
    expect(realpathSync(join(skillLink, 'SKILL.md'))).toBe(realpathSync(skillFile))
    expect(out).toContain('Installed the open-in-gui skill')
    expect(out).toContain('gui skill remove')
  })

  test('setup is idempotent and updates a copy that carries the marker', () => {
    gui(['skill', 'setup'])
    writeFileSync(skillFile, `---\nname: open-in-gui\n---\n${MARKER} old -->\nold steps\n`)
    const out = gui(['skill', 'setup'])
    expect(readFileSync(skillFile, 'utf8')).toBe(gui(['skill']))
    expect(out).toContain('Updated')
    expect(readlinkSync(skillLink)).toBe('../../.agents/skills/open-in-gui')
  })

  test("setup leaves the user's own skill folder alone and makes no link to it", () => {
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(skillFile, 'my own skill\n')
    const out = gui(['skill', 'setup'])
    expect(readFileSync(skillFile, 'utf8')).toBe('my own skill\n')
    expect(existsSync(skillLink)).toBe(false)
    expect(out).toContain('Left ~/.agents/skills/open-in-gui alone')
  })

  test('setup leaves an existing non-link ~/.claude/skills/open-in-gui alone', () => {
    mkdirSync(skillLink, { recursive: true })
    writeFileSync(join(skillLink, 'SKILL.md'), 'claude copy\n')
    const out = gui(['skill', 'setup'])
    expect(readFileSync(skillFile, 'utf8')).toBe(gui(['skill']))
    expect(lstatSync(skillLink).isDirectory()).toBe(true)
    expect(readFileSync(join(skillLink, 'SKILL.md'), 'utf8')).toBe('claude copy\n')
    expect(out).toContain('Left ~/.claude/skills/open-in-gui alone')
  })

  test('remove takes out what setup installed', () => {
    gui(['skill', 'setup'])
    const out = gui(['skill', 'remove'])
    expect(existsSync(skillDir)).toBe(false)
    expect(lstatExists(skillLink)).toBe(false)
    expect(existsSync(join(home, '.agents', 'skills'))).toBe(true)
    expect(out).toContain('Removed ~/.agents/skills/open-in-gui.')
    expect(out).toContain('Removed ~/.claude/skills/open-in-gui.')
  })

  test('remove keeps files the user added to the skill folder', () => {
    gui(['skill', 'setup'])
    writeFileSync(join(skillDir, 'notes.md'), 'mine\n')
    gui(['skill', 'remove'])
    expect(existsSync(skillFile)).toBe(false)
    expect(readFileSync(join(skillDir, 'notes.md'), 'utf8')).toBe('mine\n')
  })

  test("remove leaves the user's own skill and its Claude link alone", () => {
    // The shape of a hand-made skill: the same folder and link, without Gui's marker.
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(skillFile, 'my own skill\n')
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
    symlinkSync('../../.agents/skills/open-in-gui', skillLink)
    const out = gui(['skill', 'remove'])
    expect(readFileSync(skillFile, 'utf8')).toBe('my own skill\n')
    expect(readlinkSync(skillLink)).toBe('../../.agents/skills/open-in-gui')
    expect(out).toContain('Left ~/.agents/skills/open-in-gui alone')
  })

  test('remove leaves a Claude link that points somewhere else', () => {
    gui(['skill', 'setup'])
    rmSync(skillLink)
    symlinkSync('/somewhere/else', skillLink)
    gui(['skill', 'remove'])
    expect(existsSync(skillDir)).toBe(false)
    expect(readlinkSync(skillLink)).toBe('/somewhere/else')
  })

  test('remove with nothing installed says so and changes nothing', () => {
    expect(gui(['skill', 'remove'])).toContain("isn't installed")
    expect(existsSync(join(home, '.agents'))).toBe(false)
    expect(existsSync(join(home, '.claude'))).toBe(false)
  })

  test('--help and URL arguments point to gui mcp and gui_open_url', () => {
    const help = gui(['--help'])
    expect(help).toContain('gui mcp')
    expect(help).toContain('gui_open_url')

    let stderr = ''
    try {
      gui(['http://mbp-strive:4000/design-system'])
    } catch (error) {
      stderr = String((error as { stderr?: string }).stderr ?? '')
    }
    expect(stderr).toContain('gui mcp')
    expect(stderr).toContain('gui_open_url')
  })

  test('gui mcp prints local and Tailscale endpoints without ever revealing the token', () => {
    const userData = join(home, 'userData')
    mkdirSync(userData, { recursive: true })
    const secretToken = 'f'.repeat(64)
    writeFileSync(join(userData, 'outside-agents-token'), secretToken)

    // Default / off state
    const offOut = gui(['mcp'], { GUI_USER_DATA: userData })
    expect(offOut).toContain('Gui MCP server: off')
    expect(offOut).toContain('http://127.0.0.1:29417/mcp')
    expect(offOut).toContain('gui_open_url')
    expect(offOut).not.toContain(secretToken)

    // Enabled + Tailscale + same-account trust
    writeFileSync(
      join(userData, 'prefs.json'),
      JSON.stringify(
        {
          outsideAgents: true,
          outsideAgentsTailscale: true,
          outsideAgentsTailscaleTrustSelf: true,
        },
        null,
        2,
      ),
    )
    const fakeTs = join(home, 'fake-tailscale')
    writeFileSync(
      fakeTs,
      `#!/bin/sh
printf '{"BackendState":"Running","Self":{"HostName":"studio","DNSName":"Studio.Tail1234.ts.net."},"Peer":{"a":{"DNSName":"other.tail1234.ts.net."}}}'
`,
      { mode: 0o755 },
    )
    const onOut = gui(['mcp'], { GUI_USER_DATA: userData, GUI_TAILSCALE_CLI: fakeTs })
    expect(onOut).toContain('Gui MCP server: enabled')
    expect(onOut).toContain('https://studio.tail1234.ts.net:29417/mcp')
    expect(onOut).toContain(
      'claude mcp add --transport http gui https://studio.tail1234.ts.net:29417/mcp',
    )
    expect(onOut).toContain('same-account trust enabled')
    expect(onOut).not.toContain('other.tail1234.ts.net')
    expect(onOut).not.toContain(secretToken)
  })
})

function lstatExists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}
