import { expect, test } from 'bun:test'
import { nextDevOrigin } from '../src/main/loopback'

test("a pinned preview's Next.js dev requests go as localhost", () => {
  const page = 'http://127.0.0.1:3000'
  expect(nextDevOrigin('ws://127.0.0.1:3000/_next/hmr?id=1', page)).toBe('http://localhost:3000')
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/static/chunks/a.js', page)).toBe(
    'http://localhost:3000',
  )
  expect(nextDevOrigin('http://127.0.0.1:3000/__nextjs_original-stack-frames', page)).toBe(
    'http://localhost:3000',
  )
  expect(nextDevOrigin('http://[::1]:3000/docs/_next/hmr', 'http://[::1]:3000')).toBe(
    'http://localhost:3000',
  )
})

test('other requests keep their Origin', () => {
  // Server actions compare Origin with Host.
  expect(nextDevOrigin('http://127.0.0.1:3000/', 'http://127.0.0.1:3000')).toBeNull()
  // Never another site's page, or another port.
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'https://example.com')).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'http://127.0.0.1:4000')).toBeNull()
  // localhost needs nothing.
  expect(nextDevOrigin('http://localhost:3000/_next/hmr', 'http://localhost:3000')).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', undefined)).toBeNull()
  expect(nextDevOrigin('http://127.0.0.1:3000/_next/hmr', 'null')).toBeNull()
})
