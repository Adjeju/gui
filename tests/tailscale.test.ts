import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from '../src/main/process'
import {
  checkTailscaleServe,
  detectTailscaleHost,
  detectTailscaleInfo,
  parseTailscaleInfo,
  parseTailscaleServeStatus,
  parseTailscaleStatus,
  startTailscaleServe,
  stopTailscaleServe,
  validateTailscaleHost,
  validateTailscaleUserLogin,
} from '../src/main/tailscale'
import { IS_WINDOWS } from '../src/shared/platform'

const SECRET = 'a'.repeat(32)

test('validateTailscaleHost accepts valid *.ts.net MagicDNS names and normalizes them', () => {
  expect(validateTailscaleHost('macbook.tail1234.ts.net.')).toBe('macbook.tail1234.ts.net')
  expect(validateTailscaleHost('macbook.tail1234.ts.net')).toBe('macbook.tail1234.ts.net')
  expect(validateTailscaleHost('  My-Mac-16.Tail-ABCD.TS.NET.  ')).toBe(
    'my-mac-16.tail-abcd.ts.net',
  )
  expect(validateTailscaleHost('a.b.ts.net')).toBe('a.b.ts.net')
  expect(validateTailscaleHost('studio.ts.net')).toBe('studio.ts.net')
})

test('validateTailscaleHost rejects non-ts.net hosts, ports, paths, spaces, and malformed labels', () => {
  for (const bad of [
    null,
    undefined,
    '',
    '   ',
    '.ts.net',
    'ts.net',
    'evil.com',
    'mac.ts.net.evil.com',
    'mac.tail.ts.net:29417',
    'mac.tail.ts.net/mcp',
    'https://mac.tail.ts.net',
    'mac book.tail.ts.net',
    'mac\n.tail.ts.net',
    '-mac.tail.ts.net',
    'mac-.tail.ts.net',
    'mac.-tail.ts.net',
    'mac..tail.ts.net',
    'mac.tail.ts.net..',
    `${'a'.repeat(250)}.ts.net`,
  ]) {
    expect(validateTailscaleHost(bad)).toBeNull()
  }
})

test('validateTailscaleUserLogin normalizes valid logins and rejects invalid or tagged values', () => {
  expect(validateTailscaleUserLogin('Alice@Example.com')).toBe('alice@example.com')
  expect(validateTailscaleUserLogin('  brijr@github  ')).toBe('brijr@github')
  for (const bad of [
    null,
    undefined,
    '',
    '   ',
    'alice bob@example.com',
    'alice\n@example.com',
    'alice\x00@example.com',
    'tagged-devices',
    'TAGGED-DEVICES',
    'tag:server',
    `${'a'.repeat(250)}@example.com`,
  ]) {
    expect(validateTailscaleUserLogin(bad)).toBeNull()
  }
})

test('parseTailscaleStatus reads Self.DNSName only while Tailscale is running', () => {
  expect(
    parseTailscaleStatus(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.' },
      }),
    ),
  ).toBe('bridger-mbp.tail9f8e.ts.net')

  expect(
    parseTailscaleStatus(
      JSON.stringify({
        BackendState: 'NeedsLogin',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.' },
      }),
    ),
  ).toBeNull()

  expect(
    parseTailscaleStatus(
      JSON.stringify({
        BackendState: 'Stopped',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.' },
      }),
    ),
  ).toBeNull()

  expect(parseTailscaleStatus(JSON.stringify({ BackendState: 'Running', Self: {} }))).toBeNull()
  expect(parseTailscaleStatus('not json')).toBeNull()
})

test('parseTailscaleInfo extracts host, ips, and userLogin from Self and rejects tagged nodes', () => {
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'Running',
        Self: {
          DNSName: 'bridger-mbp.tail9f8e.ts.net.',
          TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1', 'not-an-ip'],
          UserID: 12345,
        },
        User: {
          '12345': { LoginName: 'Bridger@Example.com' },
        },
      }),
    ),
  ).toEqual({
    host: 'bridger-mbp.tail9f8e.ts.net',
    ips: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
    userLogin: 'bridger@example.com',
  })

  // Tagged node with tagged-devices login returns null userLogin while still keeping host.
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'server.tail9f8e.ts.net.', UserID: 99, Tags: ['tag:prod'] },
        User: { '99': { LoginName: 'tagged-devices' } },
      }),
    ),
  ).toEqual({
    host: 'server.tail9f8e.ts.net',
    ips: [],
    userLogin: null,
  })

  // Tagged node even if LoginName looks like an email still returns null userLogin.
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'server.tail9f8e.ts.net.', UserID: 99, Tags: ['tag:dev'] },
        User: { '99': { LoginName: 'alice@example.com' } },
      }),
    ),
  ).toEqual({
    host: 'server.tail9f8e.ts.net',
    ips: [],
    userLogin: null,
  })

  // Absent User entry returns null userLogin.
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.', UserID: 12345 },
        User: {},
      }),
    ),
  ).toEqual({
    host: 'bridger-mbp.tail9f8e.ts.net',
    ips: [],
    userLogin: null,
  })

  // Not running returns empty/null.
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'NeedsLogin',
        Self: {
          DNSName: 'bridger-mbp.tail9f8e.ts.net.',
          TailscaleIPs: ['100.64.0.1'],
          UserID: 12345,
        },
        User: { '12345': { LoginName: 'bridger@example.com' } },
      }),
    ),
  ).toEqual({
    host: null,
    ips: [],
    userLogin: null,
  })
})

test('parseTailscaleServeStatus distinguishes manual, Gui-owned, and absent routes', () => {
  const active = JSON.stringify({
    TCP: { '29417': { HTTPS: true } },
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:29417' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(active, 29_417)).toEqual({ kind: 'manual' })
  expect(parseTailscaleServeStatus(active, 29_418)).toEqual({ kind: 'none' })
  expect(
    parseTailscaleServeStatus(
      active.replace('127.0.0.1:29417', `127.0.0.1:29417/ts/${SECRET}`),
      29_417,
    ),
  ).toEqual({ kind: 'gui', secret: SECRET })
  expect(
    parseTailscaleServeStatus(active.replace('127.0.0.1:29417', '127.0.0.1:29417/other'), 29_417),
  ).toEqual({ kind: 'none' })
  expect(parseTailscaleServeStatus(active.replace('true', 'false'), 29_417)).toEqual({
    kind: 'none',
  })

  // A mount at /mcp strips /mcp before proxying to http://localhost:29417/, so it cannot reach Gui's /mcp endpoint.
  const strippedMount = JSON.stringify({
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/mcp': { Proxy: 'http://localhost:29417/' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(strippedMount, 29_417)).toEqual({ kind: 'none' })

  const localhostRootProxy = JSON.stringify({
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/': { Proxy: 'http://localhost:29417/' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(localhostRootProxy, 29_417)).toEqual({ kind: 'manual' })

  const wrongUpstream = JSON.stringify({
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:3000' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(wrongUpstream, 29_417)).toEqual({ kind: 'none' })
  expect(parseTailscaleServeStatus('{}', 29_417)).toEqual({ kind: 'none' })
  expect(parseTailscaleServeStatus('null', 29_417)).toEqual({ kind: 'none' })
  expect(parseTailscaleServeStatus('not json', 29_417)).toBeNull()
})

test('detectTailscaleHost and Serve helpers fail cleanly when the CLI is missing', async () => {
  const options = {
    commands: ['nonexistent-tailscale-binary-for-gui-test'],
    timeoutMs: 500,
  }
  expect(await detectTailscaleHost(options)).toBeNull()
  expect(await detectTailscaleInfo(options)).toEqual({ host: null, ips: [], userLogin: null })
  expect(await checkTailscaleServe(29_417, options)).toBeNull()
  expect(await startTailscaleServe(29_417, SECRET, options)).toEqual({
    ok: false,
    error: 'Tailscale CLI was not found.',
  })
  expect(await stopTailscaleServe(29_417, options)).toEqual({
    ok: false,
    error: 'Tailscale CLI was not found.',
  })
})

/** Writes a cross-platform fake CLI executable backed by the current Bun runtime. */
function writeFakeCli(dir: string, name: string, scriptBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`)
  writeFileSync(scriptPath, scriptBody, 'utf8')
  if (IS_WINDOWS) {
    const cmdPath = join(dir, `${name}.cmd`)
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const shPath = join(dir, name)
  writeFileSync(
    shPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  )
  return shPath
}

test('detectTailscaleInfo, startTailscaleServe, checkTailscaleServe, and stopTailscaleServe drive the CLI cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gui-tailscale-test-'))
  try {
    const stateFile = join(dir, 'serve-active')
    const logFile = join(dir, 'calls.log')
    const fakeCli = writeFakeCli(
      dir,
      'tailscale',
      `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stateFile = ${JSON.stringify(stateFile)}
const logFile = ${JSON.stringify(logFile)}
appendFileSync(logFile, args.join(' ') + '\\n')
if (args[0] === 'status') {
  process.stdout.write(JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: 'studio.tail1234.ts.net.', UserID: 7 },
    User: { '7': { LoginName: 'Alice@Example.com' } },
  }))
  process.exit(0)
}
if (args[0] === 'serve' && args[1] === 'status') {
  if (existsSync(stateFile)) {
    const proxy = readFileSync(stateFile, 'utf8')
    process.stdout.write(JSON.stringify({
      TCP: { '29417': { HTTPS: true } },
      Web: { 'studio.tail1234.ts.net:29417': { Handlers: { '/': { Proxy: proxy } } } },
    }))
  } else {
    process.stdout.write('null')
  }
  process.exit(0)
}
if (args[0] === 'serve' && args[1] === '--bg') {
  writeFileSync(stateFile, args[3] ?? '')
  process.exit(0)
}
if (args[0] === 'serve' && args[2] === '--set-path=/' && args[3] === 'off') {
  rmSync(stateFile, { force: true })
  process.exit(0)
}
process.exit(1)
`,
    )

    const opts = { commands: [fakeCli], timeoutMs: 3000 }
    expect(await detectTailscaleInfo(opts)).toEqual({
      host: 'studio.tail1234.ts.net',
      ips: [],
      userLogin: 'alice@example.com',
    })
    expect(await checkTailscaleServe(29_417, opts)).toEqual({ kind: 'none' })
    expect(await startTailscaleServe(29_417, SECRET, opts)).toEqual({ ok: true, error: null })
    expect(await checkTailscaleServe(29_417, opts)).toEqual({ kind: 'gui', secret: SECRET })
    expect(await stopTailscaleServe(29_417, opts)).toEqual({ ok: true, error: null })
    expect(await checkTailscaleServe(29_417, opts)).toEqual({ kind: 'none' })

    const calls = readFileSync(logFile, 'utf8').trim().split(/\r?\n/)
    expect(calls).toContain(`serve --bg --https=29417 http://127.0.0.1:29417/ts/${SECRET}`)
    expect(calls).toContain('serve --https=29417 --set-path=/ off')

    const failingCli = writeFakeCli(
      dir,
      'tailscale-fail',
      `process.stderr.write((process.argv[5] ?? '') + '\\n')\nprocess.exit(1)\n`,
    )
    const failed = await startTailscaleServe(29_417, SECRET, {
      commands: [failingCli],
      timeoutMs: 3000,
    })
    expect(failed).toEqual({
      ok: false,
      error: 'http://127.0.0.1:29417/ts/[redacted]',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startTailscaleServe returns a friendly message when HTTPS certificates are not enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gui-tailscale-https-err-'))
  try {
    const fakeCli = writeFakeCli(
      dir,
      'tailscale',
      `process.stderr.write('HTTPS is not enabled in your tailnet. Visit https://login.tailscale.com/admin/dns to enable HTTPS certificates.\\n')\nprocess.exit(1)\n`,
    )
    const res = await startTailscaleServe(29_417, SECRET, { commands: [fakeCli], timeoutMs: 3000 })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('Enable HTTPS')
    expect(res.error).toContain('https://login.tailscale.com/admin/dns')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseTailscaleInfo preserves int64 UserIDs above Number.MAX_SAFE_INTEGER', () => {
  const hugeId = '99007199254740993'
  const raw = `{"BackendState":"Running","Self":{"DNSName":"studio.tail1234.ts.net.","UserID":${hugeId}},"User":{"${hugeId}":{"LoginName":"HugeId@Example.com"}}}`
  expect(parseTailscaleInfo(raw)).toEqual({
    host: 'studio.tail1234.ts.net',
    ips: [],
    userLogin: 'hugeid@example.com',
  })
})

test.each([
  { scenario: 'bind-failure', description: 'a failed listener bind removes only Gui-owned Serve' },
  { scenario: 'manual', description: 'startup cleans stale Serve and preserves manual routes' },
  {
    scenario: 'mid-flight',
    description: 'quit tears down a mid-flight Serve and fences queued work',
  },
  { scenario: 'failed-cleanup', description: 'a failed probe and stop retain ownership for quit' },
  {
    scenario: 'revoke',
    description: 'all four revocations drop parked feedback calls immediately',
  },
])(
  '$description',
  async ({ scenario }) => {
    await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, 'fast', 'outside-agents.ts'), scenario],
      { timeout: 8000 },
    )
  },
  10_000,
)
