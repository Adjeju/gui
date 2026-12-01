import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { SourceMapGenerator } from 'source-map-js'

/*
 * An Expo project's server as far as finding its app's views goes: the debugger, with an app
 * on it whose answers are the test's; source maps, and /symbolicate. No Expo runs.
 */

export const EXPO_GO = 'host.exp.Exponent'

/** The places of the code the app has (its lines; every column is 10), and what's written there. */
export type Places = Record<number, [file: string, line: number, column: number]>

/** Frames at those lines of the code the app started with. */
export const framesOf = (...lines: number[]) => ({
  at: lines.map((line) => [0, line, 10]),
  whole: true,
})

export interface FakeMetro {
  port: number
  /** When the app's code started, and which run of it that is */
  started: number
  run: number
  places: Places
  symbolicated: Places
  /** Its source map, said instead of one of `places` */
  map: string | null
  /** Other files its map names */
  sources: string[]
  /** What /symbolicate answers with */
  symbolicates: number
  /** The app's page, as the debugger lists it */
  page: number
  /** What's at any point: the fibers of each root */
  found: unknown[][]
  /** Said instead of all that */
  answer: string | null
  connections: number
  reloads: number
  maps: number
  asked: string[]
  onReload: () => void
  /** The app starts afresh */
  reload(): void
  kick(reason: string): void
  stop(): void
}

/** Sections, one for each module, are how Expo's server has it. */
function mapOf(places: Places, sources: string[]) {
  const map = new SourceMapGenerator()
  for (const [line, [source, originalLine, column]] of Object.entries(places))
    map.addMapping({
      source,
      generated: { line: Number(line), column: 9 },
      original: { line: originalLine, column: column - 1 },
    })
  const { sources: own, ...rest } = map.toJSON()
  const whole = { ...rest, sources: [...own, ...sources] }
  return { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: whole }] }
}

/** A frame of a WebSocket from a server, which masks nothing. */
function wsFrame(opcode: number, payload: Buffer) {
  const { length } = payload
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65_536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), Buffer.alloc(8)])
  if (length >= 65_536) head.writeBigUInt64BE(BigInt(length), 2)
  return Buffer.concat([head, payload])
}

/** Hears a client's messages, each a frame under 64 KB, until it closes. */
function listen(socket: Socket, heard: (text: string) => void) {
  let buffer = Buffer.alloc(0)
  socket.on('error', () => {})
  socket.on('data', (data: Buffer) => {
    buffer = Buffer.concat([buffer, data])
    while (buffer.length >= 2) {
      const long = (buffer[1] & 127) === 126
      const start = long ? 4 : 2
      if (buffer.length < start + 4) return
      const length = long ? buffer.readUInt16BE(2) : buffer[1] & 127
      const end = start + 4 + length
      if (buffer.length < end) return
      const mask = buffer.subarray(start, start + 4)
      const payload = Buffer.from(
        buffer.subarray(start + 4, end).map((byte, i) => byte ^ mask[i % 4]),
      )
      const opcode = buffer[0] & 15
      buffer = buffer.subarray(end)
      if (opcode === 8) return void socket.end(wsFrame(8, payload))
      if (opcode === 1) heard(payload.toString())
    }
  })
}

/** On the phone called `device`, as the app sees it at `port` (this server's own without one). */
export async function fakeMetro(device: string, appPort?: () => number): Promise<FakeMetro> {
  let socket: Socket | null = null
  const origin = () => `http://127.0.0.1:${appPort?.() ?? fake.port}`
  const bundle = () => `${origin()}/index.bundle//&platform=ios`
  const hot = () => `${origin()}/Card.bundle//&shallow=true`
  const answer = (expression: string) => {
    const { run, started, found } = fake
    if (!expression.startsWith('(() =>'))
      return fake.answer ?? JSON.stringify({ run, files: [bundle(), hot()], found })
    return JSON.stringify({ run, started, bundle: bundle() })
  }
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? '', origin())
    const json = (value: unknown) => response.end(JSON.stringify(value))
    if (pathname === '/json/list')
      return json([
        {
          appId: EXPO_GO,
          deviceName: device,
          webSocketDebuggerUrl: `${origin().replace('http', 'ws')}/inspector/debug?page=${fake.page}`,
        },
      ])
    if (pathname === '/index.map') {
      fake.maps++
      if (fake.map !== null) return response.end(fake.map)
      return json(mapOf(fake.places, fake.sources))
    }
    if (pathname === '/symbolicate') {
      let body = ''
      for await (const chunk of request) body += chunk
      response.statusCode = fake.symbolicates
      const { stack } = JSON.parse(body) as { stack: { lineNumber: number }[] }
      return json({
        stack: stack.map(({ lineNumber }) => {
          const [file, line, column] = fake.symbolicated[lineNumber] ?? []
          return { file, lineNumber: line, column: (column ?? 0) - 1 }
        }),
      })
    }
    response.statusCode = 404
    response.end()
  })
  server.on('upgrade', (request, opened: Socket) => {
    if (request.headers.origin !== origin()) return opened.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    const key = `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
    const accept = createHash('sha1').update(key).digest('base64')
    opened.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket = opened
    fake.connections++
    listen(opened, (text) => {
      const { id, method, params } = JSON.parse(text)
      let result: unknown = {}
      if (method === 'Runtime.evaluate') {
        fake.asked.push(params.expression)
        result = { result: { value: answer(params.expression) } }
      }
      opened.write(wsFrame(1, Buffer.from(JSON.stringify({ id, result }))))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const fake: FakeMetro = {
    port: (server.address() as AddressInfo).port,
    started: Date.now() + 5,
    run: 1,
    places: {},
    symbolicated: {},
    map: null,
    sources: [],
    symbolicates: 200,
    page: 1,
    found: [],
    answer: null,
    connections: 0,
    reloads: 0,
    maps: 0,
    asked: [],
    onReload: () => {},
    reload: () => {
      fake.reloads++
      fake.run++
      fake.started = Date.now() + 5
      fake.onReload()
      fake.kick('[CONNECTION_LOST] Connection lost to corresponding device')
    },
    kick: (reason) => {
      const code = Buffer.from([1000 >> 8, 1000 & 255])
      socket?.end(wsFrame(8, Buffer.concat([code, Buffer.from(reason)])))
    },
    stop: () => {
      socket?.destroy()
      server.closeAllConnections()
      server.close()
    },
  }
  return fake
}
