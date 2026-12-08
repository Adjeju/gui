import { expect, test } from 'bun:test'
import { isAllowedAppUrl, parseRemotePreviewUrl } from '../src/main/remote-url'

test('parseRemotePreviewUrl accepts loopback http(s) URLs with isTailscale: false', () => {
  expect(parseRemotePreviewUrl('http://localhost:5173')).toEqual({
    url: 'http://localhost:5173/',
    origin: 'http://localhost:5173',
    host: 'localhost:5173',
    isTailscale: false,
  })
  expect(parseRemotePreviewUrl('https://LOCALHOST:3000/dashboard?tab=1#top')).toEqual({
    url: 'https://localhost:3000/dashboard?tab=1#top',
    origin: 'https://localhost:3000',
    host: 'localhost:3000',
    isTailscale: false,
  })
  expect(parseRemotePreviewUrl('http://127.0.0.1:4173/app')).toEqual({
    url: 'http://127.0.0.1:4173/app',
    origin: 'http://127.0.0.1:4173',
    host: '127.0.0.1:4173',
    isTailscale: false,
  })
  expect(parseRemotePreviewUrl('http://[::1]:8080/preview')).toEqual({
    url: 'http://[::1]:8080/preview',
    origin: 'http://[::1]:8080',
    host: '[::1]:8080',
    isTailscale: false,
  })
})

test('parseRemotePreviewUrl accepts valid *.ts.net MagicDNS URLs with isTailscale: true', () => {
  expect(parseRemotePreviewUrl('https://hp-server.tail1234.ts.net:5173/settings')).toEqual({
    url: 'https://hp-server.tail1234.ts.net:5173/settings',
    origin: 'https://hp-server.tail1234.ts.net:5173',
    host: 'hp-server.tail1234.ts.net:5173',
    isTailscale: true,
  })
  expect(parseRemotePreviewUrl('http://Studio.Tail-ABCD.TS.NET./demo')).toEqual({
    url: 'http://studio.tail-abcd.ts.net/demo',
    origin: 'http://studio.tail-abcd.ts.net',
    host: 'studio.tail-abcd.ts.net',
    isTailscale: true,
  })
})

test('parseRemotePreviewUrl expands bare MagicDNS short names only when tailscaleHost is known', () => {
  expect(() => parseRemotePreviewUrl('http://mbp-strive:4000/design-system')).toThrow()
  expect(
    parseRemotePreviewUrl('http://mbp-strive:4000/design-system', {
      tailscaleHost: 'mac-studio.taile0f16.ts.net',
    }),
  ).toEqual({
    url: 'http://mbp-strive.taile0f16.ts.net:4000/design-system',
    origin: 'http://mbp-strive.taile0f16.ts.net:4000',
    host: 'mbp-strive.taile0f16.ts.net:4000',
    isTailscale: true,
  })
  // Never expand numeric/hex IP tricks or dotted public hosts into *.ts.net.
  for (const bad of [
    'http://2130706433:3000/',
    'http://0x64400001:3000/',
    'https://example.com/app',
    'http://mbp-strive.local:4000/',
  ]) {
    expect(() =>
      parseRemotePreviewUrl(bad, { tailscaleHost: 'mac-studio.taile0f16.ts.net' }),
    ).toThrow()
  }
})

test('parseRemotePreviewUrl enforces exact 100.64.0.0/10 Tailscale CGNAT boundaries', () => {
  for (const ok of [
    'http://100.64.0.0:3000/',
    'http://100.64.0.1:5173/login',
    'https://100.100.100.100:8443/app',
    'http://100.127.255.254:3000/',
    'http://100.127.255.255:3000/',
  ]) {
    const parsed = parseRemotePreviewUrl(ok)
    expect(parsed.isTailscale).toBe(true)
    expect(parsed.url).toBe(ok)
  }

  // Just outside 100.64.0.0/10 boundaries
  for (const outside of [
    'http://100.63.255.255:3000/',
    'http://100.63.0.1:3000/',
    'http://100.128.0.0:3000/',
    'http://100.128.0.1:3000/',
    'http://99.64.0.1:3000/',
    'http://101.64.0.1:3000/',
    'http://100.64.0.256:3000/',
  ]) {
    expect(() => parseRemotePreviewUrl(outside)).toThrow()
  }
})

test('parseRemotePreviewUrl accepts Tailscale ULA IPv6 fd7a:115c:a1e0::/48 and rejects other IPv6', () => {
  expect(parseRemotePreviewUrl('http://[fd7a:115c:a1e0::1]:5173/')).toEqual({
    url: 'http://[fd7a:115c:a1e0::1]:5173/',
    origin: 'http://[fd7a:115c:a1e0::1]:5173',
    host: '[fd7a:115c:a1e0::1]:5173',
    isTailscale: true,
  })
  expect(parseRemotePreviewUrl('https://[FD7A:115C:A1E0:0000:0000:0000:0000:0042]:3000')).toEqual({
    url: 'https://[fd7a:115c:a1e0::42]:3000/',
    origin: 'https://[fd7a:115c:a1e0::42]:3000',
    host: '[fd7a:115c:a1e0::42]:3000',
    isTailscale: true,
  })
  expect(parseRemotePreviewUrl('http://[fd7a:115c:a1e0:ab12::cdef]:4000/a').isTailscale).toBe(true)

  for (const badV6 of [
    'http://[fd7a:115c:a1e1::1]:3000/',
    'http://[fd7a:115c:a1df::1]:3000/',
    'http://[fc00::1]:3000/',
    'http://[fe80::1]:3000/',
    'http://[2001:db8::1]:3000/',
    'http://[::]:3000/',
    'http://[::ffff:127.0.0.1]:3000/',
    'http://[::ffff:100.64.0.1]:3000/',
    'http://[fd7a:115c:a1e0::1%25en0]:3000/',
    'http://[0:0:0:0:0:0:0:1]:3000/',
  ]) {
    expect(() => parseRemotePreviewUrl(badV6)).toThrow()
  }
})

test('parseRemotePreviewUrl rejects public hosts, RFC1918 LAN, link-local, 0.0.0.0, creds, non-http schemes, and IP encoding tricks', () => {
  const rejected = [
    // Empty / non-URL
    '',
    '   ',
    'localhost:5173',
    'hp-server.tail1234.ts.net:5173',
    // Public domains and public IPs
    'https://example.com',
    'https://google.com:443',
    'http://1.1.1.1:80',
    'http://8.8.8.8:3000',
    'https://mac.ts.net.evil.com:3000',
    'https://ts.net:3000',
    'https://.ts.net:3000',
    // Unspecified / link-local / cloud metadata / RFC1918 LAN / multicast
    'http://0.0.0.0:3000',
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.1.1:3000',
    'http://10.0.0.1:3000',
    'http://172.16.0.1:3000',
    'http://172.31.255.254:3000',
    'http://192.168.1.10:3000',
    'http://127.0.0.2:3000',
    'http://sub.localhost:3000',
    // Embedded credentials
    'http://user:pass@localhost:3000',
    'http://user@100.64.0.1:3000',
    'https://token:@hp.tail1234.ts.net:5173',
    'http://100.64.0.1@evil.com:3000',
    // Non-http(s) schemes
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'ws://100.64.0.1:5173',
    'wss://hp.tail1234.ts.net:5173',
    'ftp://100.64.0.1/file',
    'chrome://settings',
    // Octal, hex, shorthand, and single-integer IP normalization tricks
    'http://0144.0100.0.1:3000',
    'http://100.064.0.1:3000',
    'http://100.64.00.1:3000',
    'http://0x64.0x40.0x00.0x01:3000',
    'http://0x64400001:3000',
    'http://1681915905:3000',
    'http://100.64.1:3000',
    'http://100.4194305:3000',
    'http://127.1:3000',
    'http://0177.0.0.1:3000',
    'http://2130706433:3000',
    // Backslash authority confusion & control chars
    'http://evil.com\\@100.64.0.1:3000',
    'http://100.64.0.1:3000\n/foo',
    'http://100.64.0.1:99999/',
  ]

  for (const bad of rejected) {
    expect(() => parseRemotePreviewUrl(bad)).toThrow()
  }
})

test('isAllowedAppUrl locks remote tabs to exact origin and keeps local projects strictly loopback', () => {
  const remoteOrigin = 'http://hp-server.tail1234.ts.net:5173'
  expect(isAllowedAppUrl('http://hp-server.tail1234.ts.net:5173/', remoteOrigin)).toBe(true)
  expect(isAllowedAppUrl('http://hp-server.tail1234.ts.net:5173/settings?a=1', remoteOrigin)).toBe(
    true,
  )
  // Remote tab MUST reject different port, different scheme, other Tailscale host, public host, AND local loopback!
  expect(isAllowedAppUrl('http://hp-server.tail1234.ts.net:5174/', remoteOrigin)).toBe(false)
  expect(isAllowedAppUrl('https://hp-server.tail1234.ts.net:5173/', remoteOrigin)).toBe(false)
  expect(isAllowedAppUrl('http://other.tail1234.ts.net:5173/', remoteOrigin)).toBe(false)
  expect(isAllowedAppUrl('https://example.com/', remoteOrigin)).toBe(false)
  expect(isAllowedAppUrl('http://127.0.0.1:5173/', remoteOrigin)).toBe(false)
  expect(isAllowedAppUrl('http://localhost:5173/', remoteOrigin)).toBe(false)

  // Local project (remoteOrigin null/undefined): strictly loopback only
  expect(isAllowedAppUrl('http://localhost:5173/', null)).toBe(true)
  expect(isAllowedAppUrl('http://127.0.0.1:3000/app', undefined)).toBe(true)
  expect(isAllowedAppUrl('http://hp-server.tail1234.ts.net:5173/', null)).toBe(false)
  expect(isAllowedAppUrl('http://100.64.0.1:5173/', null)).toBe(false)
  expect(isAllowedAppUrl('https://example.com/', null)).toBe(false)
})
