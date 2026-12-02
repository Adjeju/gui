import { expect, test } from 'bun:test'
import {
  detectTailscaleHost,
  parseTailscaleStatus,
  validateTailscaleHost,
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

test('detectTailscaleHost returns null cleanly when the CLI is missing', async () => {
  const host = await detectTailscaleHost({
    commands: ['nonexistent-tailscale-binary-for-gui-test'],
    timeoutMs: 500,
  })
  expect(host).toBeNull()
})
