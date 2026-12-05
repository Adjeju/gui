import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('parseTailscaleInfo extracts host and userLogin from Self.UserID and rejects tagged nodes', () => {
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.', UserID: 12345 },
        User: {
          '12345': { LoginName: 'Bridger@Example.com' },
        },
      }),
    ),
  ).toEqual({
    host: 'bridger-mbp.tail9f8e.ts.net',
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
    userLogin: null,
  })

  // Not running returns both null.
  expect(
    parseTailscaleInfo(
      JSON.stringify({
        BackendState: 'NeedsLogin',
        Self: { DNSName: 'bridger-mbp.tail9f8e.ts.net.', UserID: 12345 },
        User: { '12345': { LoginName: 'bridger@example.com' } },
      }),
    ),
  ).toEqual({
    host: null,
    userLogin: null,
  })
})

test('parseTailscaleServeStatus detects active local proxy on the requested HTTPS port', () => {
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
  expect(parseTailscaleServeStatus(active, 29_417)).toBe(true)
  expect(parseTailscaleServeStatus(active, 29_418)).toBe(false)

  const localhostProxy = JSON.stringify({
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/mcp': { Proxy: 'http://localhost:29417/' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(localhostProxy, 29_417)).toBe(true)

  const wrongUpstream = JSON.stringify({
    Web: {
      'mac.tail1234.ts.net:29417': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:3000' },
        },
      },
    },
  })
  expect(parseTailscaleServeStatus(wrongUpstream, 29_417)).toBe(false)
  expect(parseTailscaleServeStatus('{}', 29_417)).toBe(false)
  expect(parseTailscaleServeStatus('not json', 29_417)).toBe(false)
})

test('detectTailscaleHost and Serve helpers fail cleanly when the CLI is missing', async () => {
  const options = {
    commands: ['nonexistent-tailscale-binary-for-gui-test'],
    timeoutMs: 500,
  }
  expect(await detectTailscaleHost(options)).toBeNull()
  expect(await detectTailscaleInfo(options)).toEqual({ host: null, userLogin: null })
  expect(await checkTailscaleServe(29_417, options)).toBe(false)
  expect(await startTailscaleServe(29_417, options)).toEqual({
    ok: false,
    error: 'Tailscale CLI was not found.',
  })
  expect(await stopTailscaleServe(29_417, options)).toEqual({
    ok: false,
    error: 'Tailscale CLI was not found.',
  })
})

test('detectTailscaleInfo, startTailscaleServe, checkTailscaleServe, and stopTailscaleServe drive the CLI cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gui-tailscale-test-'))
  try {
    const stateFile = join(dir, 'serve-active')
    const logFile = join(dir, 'calls.log')
    const fakeCli = join(dir, 'tailscale')
    writeFileSync(
      fakeCli,
      `#!/bin/sh
echo "$*" >> '${logFile}'
if [ "$1" = "status" ]; then
  printf '{"BackendState":"Running","Self":{"DNSName":"studio.tail1234.ts.net.","UserID":7},"User":{"7":{"LoginName":"Alice@Example.com"}}}'
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "status" ]; then
  if [ -f '${stateFile}' ]; then
    printf '{"TCP":{"29417":{"HTTPS":true}},"Web":{"studio.tail1234.ts.net:29417":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:29417"}}}}}'
  else
    printf '{}'
  fi
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "--bg" ]; then
  touch '${stateFile}'
  exit 0
fi
if [ "$1" = "serve" ] && [ "$3" = "off" ]; then
  rm -f '${stateFile}'
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    )

    const opts = { commands: [fakeCli], timeoutMs: 3000 }
    expect(await detectTailscaleInfo(opts)).toEqual({
      host: 'studio.tail1234.ts.net',
      userLogin: 'alice@example.com',
    })
    expect(await checkTailscaleServe(29_417, opts)).toBe(false)
    expect(await startTailscaleServe(29_417, opts)).toEqual({ ok: true, error: null })
    expect(await checkTailscaleServe(29_417, opts)).toBe(true)
    expect(await stopTailscaleServe(29_417, opts)).toEqual({ ok: true, error: null })
    expect(await checkTailscaleServe(29_417, opts)).toBe(false)

    const calls = readFileSync(logFile, 'utf8').trim().split('\n')
    expect(calls).toContain('serve --bg --https=29417 http://127.0.0.1:29417')
    expect(calls).toContain('serve --https=29417 off')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startTailscaleServe returns a friendly message when HTTPS certificates are not enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gui-tailscale-https-err-'))
  try {
    const fakeCli = join(dir, 'tailscale')
    writeFileSync(
      fakeCli,
      `#!/bin/sh
echo "HTTPS is not enabled in your tailnet. Visit https://login.tailscale.com/admin/dns to enable HTTPS certificates." >&2
exit 1
`,
      { mode: 0o755 },
    )
    const res = await startTailscaleServe(29_417, { commands: [fakeCli], timeoutMs: 3000 })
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
    userLogin: 'hugeid@example.com',
  })
})
