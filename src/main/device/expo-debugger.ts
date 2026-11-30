import { MAX_EXPO_ANSWER } from '../../shared/bounded'
import { readCapped } from '../capped-body'

/**
 * The connection to an Expo app's runtime, through its server's debugger. An app has room for
 * one debugger: whoever connects ends the one before. So Gui connects once, as the app starts,
 * and stays connected, rather than at each use: whoever connects after it, the user's own
 * debugger, isn't disturbed, and Gui hears that it has been replaced (`taken`).
 */

const EXPO_GO = 'host.exp.Exponent'
const LIST_MS = 3000
const MAX_LIST = 256 * 1024
const CONNECT_MS = 3000
const ANSWER_MS = 5000
/** Ends of the app's doing, or the server's: connecting again takes nothing from anyone. */
const ENDED = /CONNECTION_LOST|RECREATING_DEVICE|PAGE_NOT_FOUND/
/** A connection that just broke off */
const BROKEN = 1006

interface Target {
  appId?: unknown
  deviceName?: unknown
  webSocketDebuggerUrl?: unknown
}

/**
 * The debugger's address of the app that `device` runs, at `port`; null when it runs none. Expo
 * Go's own home screen can be in the list too, before the app it opened.
 */
export function debuggerUrl(list: unknown, port: number, device: string): string | null {
  const targets: Target[] = Array.isArray(list) ? list : []
  const target = targets.findLast((each) => each?.appId === EXPO_GO && each.deviceName === device)
  const address = target?.webSocketDebuggerUrl
  if (typeof address !== 'string' || !URL.canParse(address)) return null
  const { protocol, pathname, search } = new URL(address)
  if (protocol !== 'ws:' || !pathname.startsWith('/inspector/')) return null
  // Only ever to the project's own server, whatever host it calls itself.
  return `ws://127.0.0.1:${port}${pathname}${search}`
}

/** As Node's WebSocket is made, which takes headers. */
const connect = (url: string, origin: string) =>
  new WebSocket(url, { headers: { Origin: origin } } as unknown as string[])

export class ExpoDebugger {
  private socket: WebSocket | null = null
  private url = ''
  private connecting: Promise<boolean> | null = null
  private closed = false
  private asked = 0
  private readonly answers = new Map<number, (answer: unknown) => void>()
  /** Another debugger is connected to the app. */
  taken = false

  constructor(
    readonly port: number,
    readonly device: string,
  ) {}

  /** Whether the app is connected, once that has been tried. */
  connected(): Promise<boolean> {
    if (this.closed || this.taken) return Promise.resolve(false)
    if (this.socket) return Promise.resolve(true)
    this.connecting ??= this.open()
      .catch(() => false)
      .finally(() => {
        this.connecting = null
      })
    return this.connecting
  }

  /** Leaves what it's connected to if the app is another by now: Expo Go's home screen, say. */
  async follow() {
    const url = await this.find().catch(() => null)
    if (url && url !== this.url) this.drop()
  }

  /** What `script`, one of Gui's own, answers; null when it doesn't. */
  async evaluate(script: string): Promise<unknown> {
    const answer = (await this.ask('Runtime.evaluate', {
      expression: script,
      returnByValue: true,
    })) as { result?: { result?: { value?: unknown } } } | null
    const value = answer?.result?.result?.value
    if (typeof value !== 'string') return null
    try {
      return JSON.parse(value)
    } catch {
      return null
    }
  }

  close() {
    this.closed = true
    this.drop()
  }

  private get origin() {
    return `http://127.0.0.1:${this.port}`
  }

  private async find(): Promise<string | null> {
    const response = await fetch(`${this.origin}/json/list`, {
      signal: AbortSignal.timeout(LIST_MS),
      redirect: 'error',
    })
    const text = response.ok && response.body ? await readCapped(response.body, MAX_LIST) : null
    return text === null ? null : debuggerUrl(JSON.parse(text), this.port, this.device)
  }

  private async open(): Promise<boolean> {
    const url = await this.find()
    if (!url || this.closed) return false
    // Without its own origin the server refuses, and says so in the user's terminal.
    const socket = connect(url, this.origin)
    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), CONNECT_MS)
      const done = (ok: boolean) => {
        clearTimeout(timer)
        resolve(ok)
      }
      socket.onopen = () => done(true)
      socket.onerror = () => done(false)
      socket.onclose = () => done(false)
    })
    if (!opened || this.closed) {
      socket.close()
      return false
    }
    socket.onmessage = ({ data }) => this.heard(socket, data)
    socket.onerror = null
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return
      this.taken = code !== BROKEN && !ENDED.test(reason)
      this.drop()
    }
    this.socket = socket
    this.url = url
    return true
  }

  private ask(method: string, params: object): Promise<unknown> {
    const { socket } = this
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.resolve(null)
    const id = ++this.asked
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(null), ANSWER_MS)
      const done = (answer: unknown) => {
        clearTimeout(timer)
        this.answers.delete(id)
        resolve(answer)
      }
      this.answers.set(id, done)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  private heard(socket: WebSocket, data: unknown) {
    if (this.socket !== socket) return
    if (typeof data !== 'string' || data.length > MAX_EXPO_ANSWER) return this.drop()
    try {
      const answer = JSON.parse(data) as { id?: unknown }
      if (typeof answer?.id === 'number') this.answers.get(answer.id)?.(answer)
    } catch {
      // Not an answer.
    }
  }

  private drop() {
    const { socket } = this
    this.socket = null
    socket?.close()
    for (const done of [...this.answers.values()]) done(null)
  }
}
