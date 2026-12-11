import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  replaceFile,
  replaceFileSync,
  writeFileAtomic,
  writeFileAtomicSync,
} from '../src/main/atomic-file'

const root = mkdtempSync(join(tmpdir(), 'gui-atomic-file-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`rename failed: ${code}`), { code })
}

describe('replaceFile', () => {
  test.each(['EPERM', 'EACCES', 'EBUSY'])(
    'retries transient %s on win32 and succeeds when a later attempt works',
    async (code) => {
      let attempts = 0
      const committed = await replaceFile('from', 'to', {
        platform: 'win32',
        delays: [1, 1, 1],
        rename: async () => {
          attempts++
          if (attempts < 4) throw errno(code)
        },
      })
      expect(committed).toBe(true)
      expect(attempts).toBe(4)
    },
  )

  test('stops at the retry cap, throws, and writeFileAtomic cleans up its temp file', async () => {
    const dir = join(root, 'async-cap')
    const target = join(dir, 'state.json')
    let attempts = 0
    await expect(
      writeFileAtomic(target, 'hello', {
        platform: 'win32',
        delays: [1, 1, 1, 1, 1],
        rename: async () => {
          attempts++
          throw errno('EPERM')
        },
      }),
    ).rejects.toMatchObject({ code: 'EPERM' })
    expect(attempts).toBe(6)
    expect(readdirSync(dir)).toEqual([])
  })

  test('uses the built-in retry cap (1 initial + 5 retries) when delays are not overridden', async () => {
    let attempts = 0
    await expect(
      replaceFile('from', 'to', {
        platform: 'win32',
        rename: async () => {
          attempts++
          throw errno('EBUSY')
        },
      }),
    ).rejects.toMatchObject({ code: 'EBUSY' })
    expect(attempts).toBe(6)
  })

  test('immediately rethrows non-retryable errors on win32', async () => {
    let attempts = 0
    await expect(
      replaceFile('from', 'to', {
        platform: 'win32',
        delays: [1, 1, 1],
        rename: async () => {
          attempts++
          throw errno('ENOENT')
        },
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(attempts).toBe(1)
  })

  test.each(['darwin', 'linux'] as const)(
    'immediately rethrows EPERM without retrying on %s',
    async (platform) => {
      let attempts = 0
      await expect(
        replaceFile('from', 'to', {
          platform,
          delays: [1, 1, 1],
          rename: async () => {
            attempts++
            throw errno('EPERM')
          },
        }),
      ).rejects.toMatchObject({ code: 'EPERM' })
      expect(attempts).toBe(1)
    },
  )

  test('sync: true renames before the call yields', async () => {
    const dir = join(root, 'sync-flag')
    mkdirSync(dir)
    const from = join(dir, 'from')
    const to = join(dir, 'to')
    writeFileSync(from, 'hi')
    let yielded = false
    const pending = replaceFile(from, to, { sync: true }).then(() => {
      yielded = true
    })
    expect(readFileSync(to, 'utf8')).toBe('hi')
    expect(yielded).toBe(false)
    await pending
  })

  test('re-checks shouldCommit before retrying and cleans up temp file when stale', async () => {
    const dir = join(root, 'async-stale')
    const target = join(dir, 'state.json')
    let current = true
    let attempts = 0
    await writeFileAtomic(target, 'stale', {
      platform: 'win32',
      delays: [1, 1, 1],
      shouldCommit: () => current,
      rename: async () => {
        attempts++
        current = false
        throw errno('EACCES')
      },
    })
    expect(attempts).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('replaceFileSync', () => {
  test.each(['EPERM', 'EACCES', 'EBUSY'])(
    'retries transient %s on win32 and succeeds when a later attempt works',
    (code) => {
      let attempts = 0
      replaceFileSync('from', 'to', {
        platform: 'win32',
        delays: [1, 1, 1],
        rename: () => {
          attempts++
          if (attempts < 4) throw errno(code)
        },
      })
      expect(attempts).toBe(4)
    },
  )

  test('stops at the retry cap, throws, and writeFileAtomicSync cleans up its temp file', () => {
    const dir = join(root, 'sync-cap')
    const target = join(dir, 'state.json')
    let attempts = 0
    expect(() =>
      writeFileAtomicSync(target, 'hello', {
        platform: 'win32',
        delays: [1, 1, 1, 1, 1],
        rename: () => {
          attempts++
          throw errno('EPERM')
        },
      }),
    ).toThrow(/EPERM/)
    expect(attempts).toBe(6)
    expect(readdirSync(dir)).toEqual([])
  })

  test('writes and renames normally when a retry succeeds on disk', () => {
    const dir = join(root, 'sync-ok')
    const target = join(dir, 'state.json')
    let attempts = 0
    writeFileAtomicSync(target, 'saved', {
      platform: 'win32',
      delays: [1, 1],
      rename: (from, to) => {
        attempts++
        if (attempts === 1) throw errno('EBUSY')
        replaceFileSync(from, to)
      },
    })
    expect(attempts).toBe(2)
    expect(readFileSync(target, 'utf8')).toBe('saved')
    expect(readdirSync(dir)).toEqual(['state.json'])
  })

  test('immediately rethrows non-retryable errors on win32', () => {
    let attempts = 0
    expect(() =>
      replaceFileSync('from', 'to', {
        platform: 'win32',
        delays: [1, 1, 1],
        rename: () => {
          attempts++
          throw errno('ENOENT')
        },
      }),
    ).toThrow(/ENOENT/)
    expect(attempts).toBe(1)
  })

  test.each(['darwin', 'linux'] as const)(
    'immediately rethrows EPERM without retrying on %s',
    (platform) => {
      let attempts = 0
      expect(() =>
        replaceFileSync('from', 'to', {
          platform,
          delays: [1, 1, 1],
          rename: () => {
            attempts++
            throw errno('EPERM')
          },
        }),
      ).toThrow(/EPERM/)
      expect(attempts).toBe(1)
    },
  )
})
