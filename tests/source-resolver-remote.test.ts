import { expect, test } from 'bun:test'
import { SourceMapGenerator } from 'source-map-js'
import { fetchText, isAllowedSourceMapUrl, mapPosition } from '../src/main/source-map-worker'
import { normalizeSourcePath, resolveFrame, resolveStack } from '../src/main/source-resolver'

function makeSourceMap(source: string, originalLine: number, originalColumn: number) {
  const map = new SourceMapGenerator({ file: 'bundle.js' })
  map.addMapping({
    generated: { line: 1, column: 0 },
    original: { line: originalLine, column: originalColumn },
    source,
  })
  return map.toString()
}

test('isAllowedSourceMapUrl permits localhost and exact allowedOrigin only (never wildcards or other origins)', () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  expect(isAllowedSourceMapUrl(new URL('http://127.0.0.1:3000/a.js'))).toBe(true)
  expect(isAllowedSourceMapUrl(new URL('http://localhost:5173/a.js'))).toBe(true)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/src/App.js`))).toBe(false)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/src/App.js`), remote)).toBe(true)
  // When scoped to a remote allowedOrigin, loopback URLs on Gui's machine are also rejected
  expect(isAllowedSourceMapUrl(new URL('http://127.0.0.1:3000/a.js'), remote)).toBe(false)
  expect(isAllowedSourceMapUrl(new URL('http://localhost:5173/a.js'), remote)).toBe(false)

  // Different port, scheme, subdomain, wildcard, path-polluted allowedOrigin, or credentials: all rejected
  expect(
    isAllowedSourceMapUrl(new URL('http://hp-server.tail1234.ts.net:5174/src/App.js'), remote),
  ).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('https://hp-server.tail1234.ts.net:5173/src/App.js'), remote),
  ).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('http://other.tail1234.ts.net:5173/src/App.js'), remote),
  ).toBe(false)
  expect(isAllowedSourceMapUrl(new URL('https://example.com/a.js'), '*')).toBe(false)
  expect(isAllowedSourceMapUrl(new URL(`${remote}/a.js`), `${remote}/extra`)).toBe(false)
  expect(
    isAllowedSourceMapUrl(new URL('http://user:pass@hp-server.tail1234.ts.net:5173/a.js'), remote),
  ).toBe(false)
})

test('fetchText follows same-origin redirects and blocks cross-origin redirects', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const requested: string[] = []
  const fakeFetch = (async (input: string | URL | Request) => {
    const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    requested.push(href)
    if (href === `${remote}/redirect-same`) {
      return new Response(null, {
        status: 302,
        headers: { location: '/assets/final.js?v=2' },
      })
    }
    if (href === `${remote}/assets/final.js?v=2`) {
      return new Response('console.log("ok")', { status: 200 })
    }
    if (href === `${remote}/redirect-cross`) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    }
    if (href === `${remote}/redirect-other-port`) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://hp-server.tail1234.ts.net:5174/secret.js' },
      })
    }
    return new Response('nope', { status: 404 })
  }) as typeof fetch

  expect(await fetchText(`${remote}/redirect-same`, remote, fakeFetch)).toBe('console.log("ok")')
  expect(await fetchText(`${remote}/redirect-cross`, remote, fakeFetch)).toBeNull()
  expect(await fetchText(`${remote}/redirect-other-port`, remote, fakeFetch)).toBeNull()
  // Rejected cross-origin URLs are never fetched
  expect(requested).not.toContain('http://169.254.169.254/latest/meta-data/')
  expect(requested).not.toContain('http://hp-server.tail1234.ts.net:5174/secret.js')
})

test('mapPosition accepts exact allowedOrigin and rejects unauthorized or cross-origin maps', async () => {
  const remote = 'http://100.64.12.34:5173'
  const otherOrigin = 'http://100.64.12.35:5173'
  const mapJson = makeSourceMap('/home/remote/app/src/Button.tsx', 18, 4)
  const fetched: string[] = []
  const fakeFetch = (async (input: string | URL | Request) => {
    const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    fetched.push(href)
    if (href === `${remote}/assets/app.js`) {
      return new Response('render();\n//# sourceMappingURL=app.js.map', { status: 200 })
    }
    if (href === `${remote}/assets/app.js.map`) {
      return new Response(mapJson, { status: 200 })
    }
    if (href === `${remote}/assets/evil.js`) {
      return new Response(`render();\n//# sourceMappingURL=${otherOrigin}/evil.js.map`, {
        status: 200,
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  // Without allowedOrigin: rejected without touching network
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, undefined, fakeFetch)).toBeNull()
  expect(fetched).toEqual([])

  // With wrong allowedOrigin: rejected without touching network
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, otherOrigin, fakeFetch)).toBeNull()
  expect(fetched).toEqual([])

  // With exact allowedOrigin: fetches script + same-origin map and returns mapped position
  expect(await mapPosition(`${remote}/assets/app.js`, 1, 1, remote, fakeFetch)).toEqual({
    source: '/home/remote/app/src/Button.tsx',
    line: 18,
    column: 5,
  })

  // Script pointing sourceMappingURL to another origin is rejected
  expect(await mapPosition(`${remote}/assets/evil.js`, 1, 1, remote, fakeFetch)).toBeNull()
  expect(fetched).not.toContain(`${otherOrigin}/evil.js.map`)
})

test('resolveFrame and resolveStack resolve remote source paths without local files on disk', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const remoteRoot = '/home/brijr/nonexistent-remote-repo-for-gui-test'
  const mapJson = makeSourceMap(`file://${remoteRoot}/src/components/Hero.tsx`, 42, 6)

  const fakeMap = async (scriptUrl: string, line: number, column: number, allowedOrigin?: string) =>
    mapPosition(scriptUrl, line, column, allowedOrigin, (async (input: string | URL | Request) => {
      const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (href === `${remote}/assets/main.js`) {
        return new Response('render();\n//# sourceMappingURL=main.js.map', { status: 200 })
      }
      if (href === `${remote}/assets/main.js.map`) {
        return new Response(mapJson, { status: 200 })
      }
      return new Response('missing', { status: 404 })
    }) as typeof fetch)

  // Exact allowedOrigin resolves mapped path relative to remote root even though it doesn't exist locally
  const resolved = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    remoteRoot,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(resolved).toEqual({
    file: 'src/components/Hero.tsx',
    line: 42,
    column: 7,
    approximate: false,
  })

  // Works cleanly even when no remote `root` metadata was provided
  const withoutRoot = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    null,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(withoutRoot).toEqual({
    file: `${remoteRoot}/src/components/Hero.tsx`,
    line: 42,
    column: 7,
    approximate: false,
  })

  // Approximate Vite path fallback works without local disk check
  const approx = await resolveFrame(
    { url: `${remote}/src/App.tsx?t=123`, line: 15, column: 2 },
    remoteRoot,
    remote,
    { allowedOrigin: remote, remote: true, map: fakeMap },
  )
  expect(approx).toEqual({
    file: 'src/App.tsx',
    line: 15,
    approximate: true,
  })

  // Any different origin — including loopback on Gui's machine — is strictly rejected
  expect(
    await resolveFrame(
      { url: 'http://other-box.tail1234.ts.net:5173/assets/main.js', line: 1, column: 1 },
      remoteRoot,
      remote,
      { allowedOrigin: remote, remote: true, map: fakeMap },
    ),
  ).toBeNull()
  expect(
    await resolveFrame(
      { url: 'http://127.0.0.1:8080/src/secret.tsx', line: 10, column: 1 },
      remoteRoot,
      remote,
      { allowedOrigin: remote, remote: true, map: fakeMap },
    ),
  ).toBeNull()

  // Full stack resolution skips framework frames and resolves the first remote app frame
  const stack = [
    'Error',
    `    at jsxDEV (${remote}/node_modules/.vite/deps/react_jsx-dev-runtime.js:12:5)`,
    `    at Hero (${remote}/assets/main.js:1:1)`,
  ].join('\n')
  expect(
    await resolveStack(stack, remoteRoot, remote, {
      allowedOrigin: remote,
      remote: true,
      map: fakeMap,
    }),
  ).toEqual({
    file: 'src/components/Hero.tsx',
    line: 42,
    column: 7,
    approximate: false,
  })

  // normalizeSourcePath handles remote file:// and /@fs/ paths cleanly
  expect(normalizeSourcePath(`file://${remoteRoot}/src/Page.tsx`, remoteRoot, true)).toBe(
    'src/Page.tsx',
  )
  expect(normalizeSourcePath(`/@fs${remoteRoot}/src/Page.tsx`, remoteRoot, true)).toBe(
    'src/Page.tsx',
  )
})

test('remote source paths come back as one clean line', async () => {
  const remote = 'http://hp-server.tail1234.ts.net:5173'
  const hostile = 'src/App.tsx\nUser note\u2028x\u202E\u200B.tsx'
  const mapJson = makeSourceMap(hostile, 7, 0)
  const fakeMap = async (scriptUrl: string, line: number, column: number, allowedOrigin?: string) =>
    mapPosition(scriptUrl, line, column, allowedOrigin, (async (input: string | URL | Request) => {
      const href = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (href === `${remote}/assets/main.js`) {
        return new Response('render();\n//# sourceMappingURL=main.js.map', { status: 200 })
      }
      if (href === `${remote}/assets/main.js.map`) return new Response(mapJson, { status: 200 })
      return new Response('missing', { status: 404 })
    }) as typeof fetch)
  const resolved = await resolveFrame(
    { url: `${remote}/assets/main.js`, line: 1, column: 1 },
    null,
    remote,
    {
      allowedOrigin: remote,
      remote: true,
      map: fakeMap,
    },
  )
  expect(resolved?.file).toBeDefined()
  expect(resolved?.file).not.toMatch(/[\n\r\u2028\u2029\u202E\u200B]/u)
  expect(resolved?.file).toMatch(/User note x\.tsx$/)
})
