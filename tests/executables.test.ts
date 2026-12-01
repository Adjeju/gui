import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findAgentCommand } from '../src/main/executables'
import { CAN_SYMLINK_FILES, linkDirSync } from './symlinks'

const root = mkdtempSync(join(tmpdir(), 'gui-executables-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Windows finds a command by its extension (`agent` → `agent.exe`). */
const EXE = process.platform === 'win32' ? '.exe' : ''

/** Writes a runnable placeholder command in `dir`. */
function putCommand(dir: string, command: string) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${command}${EXE}`)
  writeFileSync(file, '#!/bin/sh\n')
  chmodSync(file, 0o755)
  return file
}

/** A bin directory containing plain executable files. */
function plainBin(name: string, commands: string[]) {
  const dir = join(root, name, 'bin')
  for (const command of commands) putCommand(dir, command)
  return dir
}

/**
 * A bin directory linked (directory symlink on POSIX, NTFS junction on Windows) to a target
 * folder so `realpath` resolves through the link on non-elevated Windows too.
 */
function linkedBin(name: string, targetDir: string, commands: string[]) {
  const target = join(root, name, targetDir)
  for (const command of commands) putCommand(target, command)
  const dir = join(root, name, 'bin')
  mkdirSync(join(root, name), { recursive: true })
  linkDirSync(target, dir)
  return dir
}

/** A bin directory whose commands are file symlinks to programs at the given relative paths. */
function symlinkedBin(name: string, links: Record<string, string>) {
  const dir = join(root, name, 'bin')
  mkdirSync(dir, { recursive: true })
  for (const [command, target] of Object.entries(links)) {
    const program = join(root, name, target)
    mkdirSync(join(program, '..'), { recursive: true })
    writeFileSync(program, '#!/bin/sh\n')
    chmodSync(program, 0o755)
    symlinkSync(program, join(dir, `${command}${EXE}`))
  }
  return dir
}

// Cursor's versioned install layout, and the fallback rule for its `agent` command.
const CURSOR_DIR = 'share/cursor-agent/versions/2026.11.05'
const CURSOR_BIN = `${CURSOR_DIR}/cursor-agent`
const cursor = { command: 'agent', owner: /cursor/i }

describe('findAgentCommand', () => {
  test('prefers cursor-agent, which only Cursor installs', async () => {
    const dir = plainBin('both', ['agent', 'cursor-agent'])
    expect(await findAgentCommand('cursor-agent', cursor, dir)).toEqual({
      command: 'cursor-agent',
      path: join(dir, `cursor-agent${EXE}`),
    })
  })

  test('falls back to agent when it is Cursor’s', async () => {
    const dir = linkedBin('agent-only', CURSOR_DIR, ['agent'])
    expect(await findAgentCommand('cursor-agent', cursor, dir)).toEqual({
      command: 'agent',
      path: join(dir, `agent${EXE}`),
    })
  })

  test.skipIf(!CAN_SYMLINK_FILES)(
    'falls back to agent for Cursor’s file-symlink layout (bin/agent → …/cursor-agent)',
    async () => {
      const dir = symlinkedBin('cursor-file-symlink', { agent: CURSOR_BIN })
      expect(await findAgentCommand('cursor-agent', cursor, dir)).toEqual({
        command: 'agent',
        path: join(dir, `agent${EXE}`),
      })
      const grok = symlinkedBin('grok-file-symlink', {
        agent: 'downloads/grok-1.0.50-macos-aarch64',
      })
      expect(await findAgentCommand('cursor-agent', cursor, grok)).toBeNull()
    },
  )

  test('another CLI’s agent is not Cursor', async () => {
    const dir = plainBin('grok', ['agent'])
    expect(await findAgentCommand('cursor-agent', cursor, dir)).toBeNull()
    expect(await findAgentCommand('cursor-agent', undefined, dir)).toBeNull()
  })
})
