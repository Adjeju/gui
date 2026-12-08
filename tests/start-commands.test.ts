import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { DevServer } from '../src/main/dev-server'
import { validateStartCommandUrl } from '../src/main/start-commands'

describe('validateStartCommandUrl', () => {
  test('accepts loopback addresses and normalizes missing schemes', () => {
    expect(validateStartCommandUrl('localhost:3000')).toEqual({ url: 'http://localhost:3000/' })
    expect(validateStartCommandUrl('http://127.0.0.1:4000/design-system')).toEqual({
      url: 'http://127.0.0.1:4000/design-system',
    })
    expect(validateStartCommandUrl('http://[::1]:5173/')).toEqual({ url: 'http://[::1]:5173/' })
  })

  test('rejects non-loopback addresses with a clear pointer to gui_open_url', () => {
    for (const remote of [
      'http://mbp-strive:4000/design-system',
      'http://mbp-strive.taile0f16.ts.net:4000',
      'https://example.com',
      '100.64.0.10:4000',
    ]) {
      const checked = validateStartCommandUrl(remote)
      expect('error' in checked).toBe(true)
      if ('error' in checked) {
        expect(checked.error).toContain('http://localhost:3000')
        expect(checked.error).toContain('gui_open_url')
      }
    }
  })
})

describe('DevServer.start with non-loopback custom URL', () => {
  test('fails immediately with an error instead of spawning or stopping silently', async () => {
    const server = new DevServer(tmpdir())
    try {
      await server.start('echo should-not-run', 'http://mbp-strive:4000/design-system')
      expect(server.state.status).toBe('exited')
      expect(server.state.url).toBeNull()
      expect(server.state.errorLine).toContain('gui_open_url')
      expect(server.state.lastLine).toContain('gui_open_url')
      expect(server.logs()).toContain('gui_open_url')
      expect(server.logs()).not.toContain('should-not-run')
    } finally {
      await server.dispose()
    }
  })
})
