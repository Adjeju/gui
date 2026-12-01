import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolated process, run by tests/signed-in.test.ts with `bun test`: account.ts's Electron,
// browser, usage data and account service are stand-ins here, and a run keeps the first
// stand-ins it loads. Nothing leaves the machine: the service is a fake `fetch`, and the
// browser coming back is a request to Gui's own loopback port.
//
// `signed_in` is sent once each time a Gui sign-in the user started ends, and never for
// connecting GitHub or for using the saved session.

const userData = mkdtempSync(join(tmpdir(), 'gui-signed-in-'))
const tracked: { event: string; props: unknown }[] = []
const opened: string[] = []
let onOpened: (() => void) | null = null
let onEncrypt: (() => void) | null = null
let beforeReplace: (() => Promise<void>) | null = null
let encryption = true

const waitOpened = (count: number) =>
  new Promise<void>((resolve, reject) => {
    if (opened.length >= count) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      onOpened = null
      reject(new Error(`Browser was not opened (${opened.length}/${count})`))
    }, 2000)
    onOpened = () => {
      if (opened.length < count) return
      clearTimeout(timer)
      onOpened = null
      resolve()
    }
  })

mock.module('electron', () => ({
  app: { isPackaged: false, getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => encryption,
    getSelectedStorageBackend: () => (encryption ? 'gnome_libsecret' : 'unknown'),
    encryptString: (value: string) => {
      onEncrypt?.()
      return Buffer.from(`sealed:${value}`)
    },
    decryptString: (value: Buffer) => value.toString().replace(/^sealed:/, ''),
  },
}))
mock.module('../../src/main/analytics', () => ({
  track: (event: string, props: unknown) => tracked.push({ event, props }),
}))
mock.module('../../src/main/desktop-open', () => ({
  openExternal: async (url: string) => {
    opened.push(url)
    onOpened?.()
  },
}))
mock.module('../../src/main/official-build', () => ({ officialBuild: false }))
const realAtomicFile = await import('../../src/main/atomic-file')
const realReplaceFile = realAtomicFile.replaceFile
mock.module('../../src/main/atomic-file', () => ({
  ...realAtomicFile,
  replaceFile: async (
    ...args: Parameters<typeof realReplaceFile>
  ): ReturnType<typeof realReplaceFile> => {
    await beforeReplace?.()
    return realReplaceFile(...args)
  },
}))

const SERVICE = 'http://127.0.0.1:9'
process.env.GUI_ACCOUNTS_URL = SERVICE

/** How the fake service answers: per path, a status and body. */
let answers: Record<string, () => { status: number; body: unknown }> = {}
/** The loopback port Gui asked the service to send the browser back to */
let port = 0
/** How long the next attempt lasts */
let lasts = 60_000
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.origin !== SERVICE) return realFetch(input, init)
  const body = init?.body ? JSON.parse(String(init.body)) : {}
  if (url.pathname === '/auth/start') port = body.port
  const answer = answers[url.pathname]?.() ?? { status: 404, body: { error: 'Not found' } }
  return new Response(JSON.stringify(answer.body), { status: answer.status })
}) as typeof fetch

const account = await import('../../src/main/account')

/** The browser comes back to Gui's loopback port with a code. */
const comeBack = () => realFetch(`http://127.0.0.1:${port}/callback?code=one-time`)
const results = () =>
  tracked.map(({ event, props }) => {
    expect(event).toBe('signed_in')
    return (props as { result: string }).result
  })

beforeEach(async () => {
  await account.cancelSignIn()
  rmSync(join(userData, 'github-session'), { force: true })
  tracked.length = 0
  opened.length = 0
  onOpened = null
  onEncrypt = null
  beforeReplace = null
  port = 0
  encryption = true
  lasts = 60_000
  answers = {
    '/auth/start': () => ({
      status: 200,
      body: { attempt: 'attempt-token', id: 'attempt-id', expiresAt: Date.now() + lasts },
    }),
    '/auth/token': () => ({ status: 200, body: { session: 'session-token' } }),
    '/auth/cancel': () => ({ status: 200, body: {} }),
    '/account': () => ({ status: 200, body: { account: { id: 'a', email: 'a@b.c' } } }),
  }
})

afterAll(() => rmSync(userData, { recursive: true, force: true }))

test('signing in sends done once, even when the browser is opened again', async () => {
  const first = account.signIn()
  await waitOpened(1)
  const again = account.signIn()
  await waitOpened(2)
  expect(opened).toHaveLength(2)
  expect((await comeBack()).status).toBe(200)
  await Promise.all([first, again])
  expect(results()).toEqual(['done'])
  expect(account.accountState().signedIn).toBe(true)
})

test('Cancel sends cancelled once; a second Cancel and a late callback send nothing', async () => {
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  await account.cancelSignIn()
  expect(await signing).toBe(account.CANCELLED)
  await account.cancelSignIn()
  expect((await comeBack().catch(() => null))?.status ?? 'closed').not.toBe(200)
  expect(results()).toEqual(['cancelled'])
})

test('no answer before the attempt runs out sends expired once', async () => {
  lasts = 30
  const signing = account.signIn().catch((error: Error) => error.message)
  expect(await signing).toBe('Sign-in expired. Try again.')
  await account.cancelSignIn()
  expect(results()).toEqual(['expired'])
})

test('the service refusing to start sends failed', async () => {
  answers['/auth/start'] = () => ({ status: 503, body: { error: 'Down for a moment.' } })
  await expect(account.signIn()).rejects.toThrow('Down for a moment.')
  expect(results()).toEqual(['failed'])
})

test('the code exchange failing sends failed once', async () => {
  answers['/auth/token'] = () => ({ status: 401, body: { error: 'Sign-in did not finish.' } })
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  expect((await comeBack()).status).toBe(400)
  expect(await signing).toBe('Sign-in did not finish.')
  expect(results()).toEqual(['failed'])
  expect(account.accountState().signedIn).toBe(false)
})

test('no keyring sends no_keyring, before the browser opens', async () => {
  encryption = false
  await expect(account.signIn()).rejects.toThrow()
  expect(opened).toEqual([])
  expect(results()).toEqual(['no_keyring'])
})

test('connecting GitHub and using the saved session send nothing', async () => {
  const signing = account.signIn()
  await waitOpened(1)
  await comeBack()
  await signing
  tracked.length = 0

  answers['/auth/token'] = () => ({ status: 200, body: { session: null } })
  const linking = account.connectGitHub()
  await waitOpened(2)
  expect((await comeBack()).status).toBe(200)
  await linking
  const cancelled = account.connectGitHub().catch((error: Error) => error.message)
  await waitOpened(3)
  await account.cancelSignIn()
  expect(await cancelled).toBe(account.CANCELLED)
  answers['/auth/start'] = () => ({ status: 503, body: { error: 'Down for a moment.' } })
  await expect(account.connectGitHub()).rejects.toThrow()
  encryption = false
  await expect(account.connectGitHub()).rejects.toThrow()
  encryption = true

  expect(await account.getAccount()).toMatchObject({ id: 'a' })
  expect(tracked).toEqual([])
})

test('cancelling or signing out while saving the session never leaves the user signed in', async () => {
  const signing = account.signIn().catch((error: Error) => error.message)
  await waitOpened(1)
  let signOutTask: Promise<void> | null = null
  onEncrypt = () => {
    onEncrypt = null
    signOutTask = account.signOut()
  }
  const response = await comeBack()
  expect(response.status).toBe(400)
  await signOutTask
  expect(await signing).toBe(account.CANCELLED)
  expect(account.accountState().signedIn).toBe(false)
  expect(await account.savedSession()).toBeNull()
})

test('a duplicate callback arriving while saving the session does not drop the valid session', async () => {
  let tokenCalls = 0
  answers['/auth/token'] = () => {
    tokenCalls++
    if (tokenCalls === 1) return { status: 200, body: { session: 'session-token' } }
    return { status: 401, body: { error: 'Code already used.' } }
  }
  const signing = account.signIn()
  await waitOpened(1)
  let duplicateStatus = 0
  beforeReplace = async () => {
    beforeReplace = null
    duplicateStatus = (await comeBack()).status
  }
  const first = await comeBack()
  await signing
  expect(duplicateStatus).toBe(410)
  expect(first.status).toBe(200)
  expect(tokenCalls).toBe(1)
  expect(results()).toEqual(['done'])
  expect(account.accountState().signedIn).toBe(true)
  expect(await account.savedSession()).toBe('session-token')
})
