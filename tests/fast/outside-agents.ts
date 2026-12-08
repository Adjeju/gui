// Isolated because Outside Agents and its terminal shutdown are singletons in Electron main.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OutsideTarget } from '../../src/main/outside-mcp'
import * as tailscale from '../../src/main/tailscale'
import { deferred } from '../deferred'

const userData = await mkdtemp(join(tmpdir(), 'gui-outside-agents-test-'))
const HOST = 'studio.tail1234.ts.net'
const USER = 'alice@example.com'
const OLD_SECRET = '0'.repeat(32)
const FOREIGN_SECRET = 'f'.repeat(32)
const prefs = {
  outsideAgents: false,
  outsideAgentsTailscale: false,
  outsideAgentsTailscaleTrustSelf: false,
}
const success = { ok: true, error: null }
let route: tailscale.TailscaleServeRoute = { kind: 'none' }
let statusAvailable = true
let failStop = false
let holdStart: ((signal?: AbortSignal) => Promise<void>) | undefined
let target: OutsideTarget | null = null
let copied = ''
const calls: string[] = []

mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => userData },
  clipboard: {
    writeText: (value: string) => {
      copied = value
    },
  },
}))
mock.module('../../src/main/account', () => ({ mustSignIn: () => false }))
mock.module('../../src/main/prefs', () => ({
  getPrefs: () => prefs,
  setPrefs: (patch: Partial<typeof prefs>) => Object.assign(prefs, patch),
}))
mock.module('../../src/main/shell-env', () => ({ getShellEnv: async () => ({}) }))
mock.module('../../src/main/window', () => ({
  allTabs: () => [],
  allWindows: () => [],
  lastFocusedWindow: () => ({ activeTab: { outsideTarget: () => target } }),
}))
mock.module('../../src/main/tailscale', () => ({
  ...tailscale,
  checkTailscaleServe: async () => {
    calls.push('probe')
    return statusAvailable ? route : null
  },
  detectTailscaleInfo: async () => ({ host: HOST, ips: ['100.64.0.1'], userLogin: USER }),
  startTailscaleServe: async (
    _port: number,
    secret: string,
    options: tailscale.DetectTailscaleOptions,
  ) => {
    calls.push('start')
    route = { kind: 'gui', secret }
    await holdStart?.(options.signal)
    return success
  },
  stopTailscaleServe: async () => {
    calls.push('stop')
    if (failStop) return { ok: false, error: 'Fake stop failure' }
    route = { kind: 'none' }
    return success
  },
  stopTailscaleServeSync: () => {
    calls.push('stop-sync')
    route = { kind: 'none' }
    return true
  },
}))

const outside = await import('../../src/main/outside-agents')
const probe = createServer()
await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
const { port } = probe.address() as AddressInfo
process.env.GUI_E2E_OUTSIDE_MCP_PORT = String(port)
const scenario = process.argv[2]
if (scenario !== 'bind-failure') await new Promise<void>((resolve) => probe.close(() => resolve()))

const state = outside.outsideAgentsState
const tokenFile = join(userData, 'outside-agents-token')
const serveSecretFile = join(userData, 'outside-agents-serve-secret')
const opener = {
  list: async () => [],
  open: async () => {
    throw new Error('Unexpected open')
  },
}

function post(token: string, name?: string) {
  const method = name
    ? { method: 'tools/call', params: { name, arguments: { timeoutSeconds: 300 } } }
    : { method: 'tools/list' }
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...method }),
    signal: AbortSignal.timeout(4000),
  })
}

try {
  switch (scenario) {
    case 'bind-failure': {
      prefs.outsideAgentsTailscale = true
      await writeFile(serveSecretFile, OLD_SECRET)
      route = { kind: 'gui', secret: OLD_SECRET }
      await outside.setOutsideAgents(true)
      assert.match(state().error ?? '', /Another app is using port/)
      assert.equal(state().tailscaleServeActive, false)
      assert.deepEqual(calls, ['probe', 'stop'])
      assert.deepEqual(route, { kind: 'none' })

      route = { kind: 'manual' }
      await outside.setOutsideAgents(true)
      assert.equal(state().tailscaleServeActive, false)
      outside.stopOutsideAgents()
      // No saved secret remains and listener failed to bind, so the second call skips probing.
      assert.deepEqual(calls, ['probe', 'stop'])
      assert.deepEqual(route, { kind: 'manual' })
      break
    }
    case 'manual': {
      await writeFile(serveSecretFile, OLD_SECRET)
      route = { kind: 'gui', secret: OLD_SECRET }
      const changed = deferred<void>()
      outside.startOutsideAgents(changed.resolve, opener)
      await changed.promise
      assert.deepEqual(calls, ['probe', 'stop'])
      assert.deepEqual(route, { kind: 'none' })

      // A foreign Gui instance's route is never torn down or claimed.
      route = { kind: 'gui', secret: FOREIGN_SECRET }
      prefs.outsideAgentsTailscale = true
      prefs.outsideAgentsTailscaleTrustSelf = true
      await outside.setOutsideAgents(true)
      assert.equal(state().tailscaleServeActive, false)
      assert.equal(state().tailscaleTrustSelfAvailable, false)
      assert.match(state().tailscaleServeError ?? '', /Another Gui instance/)
      assert.deepEqual(route, { kind: 'gui', secret: FOREIGN_SECRET })
      await outside.setOutsideAgentsTailscale(false)
      assert.deepEqual(route, { kind: 'gui', secret: FOREIGN_SECRET })

      route = { kind: 'manual' }
      await outside.setOutsideAgentsTailscale(true)
      assert.equal(state().tailscaleServeActive, true)
      assert.equal(state().tailscaleTrustSelfAvailable, false)
      await outside.copyOutsideSetup('t3', true)
      assert.deepEqual(JSON.parse(copied), {
        url: `https://${HOST}:${port}/mcp`,
        headers: { Authorization: `Bearer ${await readFile(tokenFile, 'utf8')}` },
      })
      await outside.setOutsideAgentsTailscale(false)
      assert.deepEqual(route, { kind: 'manual' })
      await outside.setOutsideAgentsTailscale(true)
      assert.equal(state().tailscaleServeActive, true)
      outside.stopOutsideAgents()
      assert.deepEqual(calls, ['probe', 'stop', 'probe', 'probe', 'probe'])
      assert.deepEqual(route, { kind: 'manual' })
      break
    }
    case 'mid-flight': {
      prefs.outsideAgentsTailscale = true
      const applied = deferred<AbortSignal>()
      holdStart = (signal) =>
        new Promise((resolve) => {
          assert.ok(signal)
          applied.resolve(signal)
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      let changes = 0
      outside.startOutsideAgents(() => changes++, opener)
      const starting = outside.setOutsideAgents(true)
      const signal = await applied.promise
      const queued = outside.setOutsideAgentsTailscale(true)
      assert.equal(state().tailscaleServeActive, false)
      outside.stopOutsideAgents()
      assert.equal(signal.aborted, true)
      assert.deepEqual(route, { kind: 'none' })
      await Promise.all([starting, queued, outside.setOutsideAgents(true)])
      assert.deepEqual(calls, ['probe', 'start', 'stop-sync'])
      assert.equal(changes, 0)
      await assert.rejects(post(await readFile(tokenFile, 'utf8')))
      break
    }
    case 'failed-cleanup': {
      prefs.outsideAgentsTailscale = true
      await writeFile(serveSecretFile, OLD_SECRET)
      route = { kind: 'gui', secret: OLD_SECRET }
      await outside.setOutsideAgents(true)
      assert.equal(state().tailscaleServeActive, true)
      assert.equal(state().tailscaleTrustSelfAvailable, true)
      const started = route as tailscale.TailscaleServeRoute
      assert.equal(started.kind, 'gui')
      assert.match(started.secret, /^[0-9a-f]{32}$/)
      await outside.setOutsideAgentsTailscale(true)
      assert.deepEqual(calls, ['probe', 'start', 'probe'])
      assert.deepEqual(route, started)

      statusAvailable = false
      failStop = true
      await outside.setOutsideAgentsTailscale(false)
      assert.equal(state().tailscaleServeActive, false)
      assert.equal(state().tailscaleServeError, 'Fake stop failure')
      assert.deepEqual(route, started)
      outside.stopOutsideAgents()
      assert.deepEqual(calls, ['probe', 'start', 'probe', 'probe', 'stop', 'stop-sync'])
      break
    }
    case 'revoke': {
      prefs.outsideAgentsTailscale = true
      await outside.setOutsideAgents(true)
      let token = await readFile(tokenFile, 'utf8')
      const opening = new AbortController()
      let waiting = deferred<AbortSignal>()
      target = {
        tabId: 'front',
        kind: 'project',
        name: 'Test project',
        root: '/tmp/project',
        preview: () => '',
        live: () => true,
        closed: opening.signal,
        selection: () => [],
        backends: { tools: {} as never, recordings: {} as never, board: null },
        waitForFeedback: (signal) =>
          new Promise((resolve) => {
            waiting.resolve(signal)
            signal.addEventListener('abort', () => resolve({ status: 'timeout' }), { once: true })
          }),
      }
      await outside.setOutsideAgentsTailscaleTrustSelf(true)
      for (const revoke of [
        () => outside.setOutsideAgentsTailscaleTrustSelf(false),
        () => outside.setOutsideAgentsTailscale(false),
        outside.newOutsideToken,
        () => outside.setOutsideAgents(false),
      ]) {
        waiting = deferred<AbortSignal>()
        const request = post(token, 'gui_wait_for_feedback').then(
          () => {
            throw new Error('Revoked HTTP call received a response')
          },
          (error: Error) => assert.notEqual(error.name, 'TimeoutError'),
        )
        const signal = await waiting.promise
        assert.equal(signal.aborted, false)
        const revoking = revoke()
        assert.equal(signal.aborted, true)
        await Promise.all([revoking, request])
        const current = await readFile(tokenFile, 'utf8')
        if (current !== token) {
          assert.equal((await post(token)).status, 401)
          token = current
        }
      }
      assert.equal(state().on, false)
      await assert.rejects(post(token))
      break
    }
    default:
      throw new Error(`Unknown scenario: ${scenario}`)
  }
} finally {
  outside.stopOutsideAgents()
  if (probe.listening) await new Promise<void>((resolve) => probe.close(() => resolve()))
  await rm(userData, { recursive: true, force: true })
}
