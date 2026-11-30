import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FixtureCopy } from './fixtures'

/** Makes a fixture's copy another project: its folder stays, trusted and in the recent ones. */
export function emptyProject({ root }: FixtureCopy) {
  for (const name of readdirSync(root))
    if (name !== '.git') rmSync(join(root, name), { recursive: true, force: true })
}

/**
 * A server as `expo start` is one to Gui: it answers /status (late), serves a page, and says
 * what it was started with.
 */
const CLI = `#!/usr/bin/env node
const { createServer } = require('node:http')
const args = process.argv.slice(2)
const { APP_VARIANT, CI, BROWSER, EXPO_UNSTABLE_HEADLESS, EXPO_NO_TELEMETRY, NODE_OPTIONS } = process.env
const env = { APP_VARIANT, CI, BROWSER, EXPO_UNSTABLE_HEADLESS, EXPO_NO_TELEMETRY, NODE_OPTIONS }
const since = Date.now()
createServer((request, response) => {
  if (request.url === '/status') {
    response.setHeader('X-React-Native-Project-Root', process.cwd())
    return response.end(Date.now() - since > 1000 ? 'packager-status:running' : 'starting')
  }
  if (request.url === '/started') return response.end(JSON.stringify({ args, env, tty: process.stdout.isTTY }))
  response.setHeader('content-type', 'text/html')
  response.end('<!doctype html><title>Expo</title><h1>On the web</h1>')
}).listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1')
`

/** A project with that server as its Expo, and that start script, in a fixture's copy. */
export function writeFakeExpo(copy: FixtureCopy, start = 'expo start --ios') {
  emptyProject(copy)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'mobile',
      main: 'expo-router/entry',
      scripts: { prestart: 'node pre.js', start },
      dependencies: { expo: '~58.1.0' },
    }),
    'pre.js': "require('node:fs').writeFileSync('pre-ran', '')",
    'node_modules/expo/package.json': JSON.stringify({ name: 'expo', version: '58.1.0' }),
    'node_modules/.bin/expo': CLI,
  }
  for (const [name, text] of Object.entries(files)) {
    const file = join(copy.root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  chmodSync(join(copy.root, 'node_modules/.bin/expo'), 0o755)
}
