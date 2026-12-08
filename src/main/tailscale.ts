import { isIP } from 'node:net'
import { join } from 'node:path'
import { tailscaleServeOffArgs } from '../shared/outside-setup'
import { IS_MAC, IS_WINDOWS } from '../shared/platform'
import { execFile, execFileSync } from './process'

/**
 * Tailscale detection and Serve management for "Allow over Tailscale" (outside-agents.ts).
 * Reads this machine's MagicDNS name and user login from `tailscale status --json`, validates
 * them strictly, manages `tailscale serve`, and never throws when Tailscale is absent or
 * signed out.
 */

const TAILSCALE_HOST =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/i
const MAX_HOST_LENGTH = 253
const MAX_USER_LOGIN_LENGTH = 256
const DEFAULT_TIMEOUT_MS = 3000
const SERVE_TIMEOUT_MS = 10_000

/** macOS app bundle CLI fallback when `tailscale` isn't on PATH. */
const MAC_TAILSCALE_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/** Windows default MSI install path fallback when `tailscale` isn't on PATH. */
function windowsTailscaleCli(env?: NodeJS.ProcessEnv): string {
  const programFiles = env?.ProgramFiles || process.env.ProgramFiles || 'C:\\Program Files'
  return join(programFiles, 'Tailscale', 'tailscale.exe')
}

export interface TailscaleInfo {
  host: string | null
  userLogin: string | null
  ips: string[]
}

export interface TailscaleCommandResult {
  ok: boolean
  error: string | null
}

/**
 * Validates a Tailscale MagicDNS name (stripping a single trailing `.` from FQDNs).
 * Returns the normalized lowercase `*.ts.net` hostname, or null if invalid.
 */
export function validateTailscaleHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed
  if (normalized.length > MAX_HOST_LENGTH) return null
  if (!TAILSCALE_HOST.test(normalized)) return null
  return normalized.toLowerCase()
}

/**
 * Validates a Tailscale user login (`User[Self.UserID].LoginName`).
 * Rejects empty strings, whitespace/control chars, overly long values, and tagged nodes.
 */
export function validateTailscaleUserLogin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_USER_LOGIN_LENGTH) return null
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return null
  }
  const normalized = trimmed.toLowerCase()
  if (normalized === 'tagged-devices' || normalized.startsWith('tag:')) return null
  return normalized
}

/** Extracts raw integer digits for `Self.UserID` so int64 IDs > 2^53 don't lose precision in JSON.parse. */
function rawSelfUserId(output: string): string | null {
  const selfIdx = output.indexOf('"Self"')
  if (selfIdx === -1) return null
  const slice = output.slice(selfIdx, selfIdx + 4096)
  const match = /"UserID"\s*:\s*(\d+)/.exec(slice)
  return match?.[1] ?? null
}

/**
 * Extracts and validates both `Self.DNSName` and `User[Self.UserID].LoginName` from
 * `tailscale status --json` output. Returns nulls if JSON is invalid or Tailscale isn't running.
 */
export function parseTailscaleInfo(output: string): TailscaleInfo {
  try {
    const parsed = JSON.parse(output) as {
      BackendState?: unknown
      Self?: {
        DNSName?: unknown
        UserID?: unknown
        Tags?: unknown
        TailscaleIPs?: unknown
      } | null
      User?: Record<string, { LoginName?: unknown } | null | undefined> | null
    }
    if (!parsed || typeof parsed !== 'object') return { host: null, userLogin: null, ips: [] }
    if (typeof parsed.BackendState === 'string' && parsed.BackendState !== 'Running') {
      return { host: null, userLogin: null, ips: [] }
    }
    const host = validateTailscaleHost(parsed.Self?.DNSName)
    const ips = Array.isArray(parsed.Self?.TailscaleIPs)
      ? parsed.Self.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string')
          .map((ip) => ip.trim().toLowerCase())
          .filter((ip) => isIP(ip) !== 0)
      : []
    let userLogin: string | null = null
    const isTagged = Array.isArray(parsed.Self?.Tags) && parsed.Self.Tags.length > 0
    const userId = parsed.Self?.UserID
    if (
      !isTagged &&
      parsed.User &&
      typeof parsed.User === 'object' &&
      ((typeof userId === 'number' && Number.isFinite(userId)) ||
        (typeof userId === 'string' && userId.trim().length > 0))
    ) {
      const candidates = [
        ...(typeof userId === 'number' ? [rawSelfUserId(output)] : []),
        String(userId).trim(),
      ].filter((key): key is string => Boolean(key))
      for (const key of candidates) {
        if (Object.hasOwn(parsed.User, key)) {
          userLogin = validateTailscaleUserLogin(parsed.User[key]?.LoginName)
          break
        }
      }
    }
    return { host, userLogin, ips }
  } catch {
    return { host: null, userLogin: null, ips: [] }
  }
}

/**
 * Extracts and validates `Self.DNSName` from `tailscale status --json` output.
 * Returns null if the JSON is invalid, Tailscale isn't running, or the hostname isn't `*.ts.net`.
 */
export function parseTailscaleStatus(output: string): string | null {
  return parseTailscaleInfo(output).host
}

export type TailscaleServeRoute = { kind: 'none' | 'manual' } | { kind: 'gui'; secret: string }

function secretFromProxy(proxy: unknown, port: number): string | null {
  if (typeof proxy !== 'string') return null
  const prefix = `http://127.0.0.1:${port}/ts/`
  if (!proxy.startsWith(prefix)) return null
  const secret = proxy.slice(prefix.length)
  return /^[a-zA-Z0-9_-]+$/.test(secret) ? secret : null
}

function isManualProxy(proxy: unknown, port: number): boolean {
  if (typeof proxy !== 'string') return false
  const trimmed = proxy.trim()
  if (!trimmed) return false
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const url = new URL(withScheme)
    const host = url.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost') return false
    const effectivePort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    return (
      effectivePort === port &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

/**
 * Finds a Gui-owned or manual proxy on this HTTPS port. Null means the probe is invalid,
 * distinct from a valid status with no matching route.
 */
export function parseTailscaleServeStatus(
  output: string,
  port: number,
): TailscaleServeRoute | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  try {
    const parsed = JSON.parse(output) as {
      TCP?: Record<string, { HTTP?: unknown; HTTPS?: unknown } | null | undefined> | null
      Web?: Record<
        string,
        | { Handlers?: Record<string, { Proxy?: unknown } | null | undefined> | null }
        | null
        | undefined
      > | null
    } | null
    // Tailscale serializes an unconfigured Serve as JSON null.
    if (parsed === null) return { kind: 'none' }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const transport = parsed.TCP?.[String(port)]
    if (transport?.HTTPS === false || transport?.HTTP === true) return { kind: 'none' }
    const web = parsed.Web
    if (web == null) return { kind: 'none' }
    if (typeof web !== 'object' || Array.isArray(web)) return null
    const suffix = `:${port}`
    let manual = false
    for (const [hostPort, entry] of Object.entries(web)) {
      const matchesPort = hostPort.endsWith(suffix) || (port === 443 && !hostPort.includes(':'))
      if (!matchesPort) continue
      const handlers = entry?.Handlers
      if (!handlers || typeof handlers !== 'object') continue
      for (const [mount, handler] of Object.entries(handlers)) {
        // Only a root mount preserves `/mcp` on the upstream request; `/mcp` strips the prefix.
        if (mount !== '/') continue
        const secret = secretFromProxy(handler?.Proxy, port)
        if (secret) return { kind: 'gui', secret }
        if (isManualProxy(handler?.Proxy, port)) manual = true
      }
    }
    return { kind: manual ? 'manual' : 'none' }
  } catch {
    return null
  }
}

export interface DetectTailscaleOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  commands?: readonly string[]
  signal?: AbortSignal
}

interface ExecTailscaleResult {
  ok: boolean
  stdout: string
  stderr: string
  missing: boolean
  errorMessage: string | null
}

function defaultCommands(options: DetectTailscaleOptions): readonly string[] {
  if (options.commands) return options.commands
  if (IS_MAC) return ['tailscale', MAC_TAILSCALE_CLI]
  if (IS_WINDOWS) return ['tailscale', windowsTailscaleCli(options.env)]
  return ['tailscale']
}

function execTailscaleOnce(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExecTailscaleResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          ...(env ? { env } : {}),
          ...(signal ? { signal } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code
            resolve({
              ok: false,
              stdout: stdout ?? '',
              stderr: stderr ?? '',
              missing: code === 'ENOENT',
              errorMessage: error.message || null,
            })
            return
          }
          resolve({
            ok: true,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            missing: false,
            errorMessage: null,
          })
        },
      )
    } catch (failure) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        missing: false,
        errorMessage: failure instanceof Error ? failure.message : String(failure),
      })
    }
  })
}

async function runTailscale(
  args: readonly string[],
  options: DetectTailscaleOptions,
  defaultTimeoutMs: number,
): Promise<ExecTailscaleResult> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  const commands = defaultCommands(options)
  let last: ExecTailscaleResult = {
    ok: false,
    stdout: '',
    stderr: '',
    missing: true,
    errorMessage: 'Tailscale CLI was not found.',
  }
  for (const command of commands) {
    last = await execTailscaleOnce(command, args, timeoutMs, options.env, options.signal)
    if (last.ok || !last.missing || options.signal?.aborted) return last
  }
  return last
}

function firstErrorLine(detail: string, fallback: string): string {
  const line = detail
    .split(/\r?\n/)
    .map((each) => each.trim())
    .find((each) => each.length > 0)
  return line ? line.slice(0, 240) : fallback
}

function formatServeStartError(result: ExecTailscaleResult, secret: string): string {
  if (result.missing) return 'Tailscale CLI was not found.'
  const detail = (result.stderr || result.stdout || result.errorMessage || '')
    .replaceAll(secret, '[redacted]')
    .trim()
  const enableUrl = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i.exec(detail)?.[0]
  if (
    (/\b(?:https|cert(?:ificate)?s?)\b/i.test(detail) &&
      /\b(?:enable|disabled|not enabled|admin|dns|tailnet|cert(?:ificate)?s?)\b/i.test(detail)) ||
    /serve is not enabled/i.test(detail)
  ) {
    return enableUrl
      ? `Enable HTTPS / Serve in Tailscale (${enableUrl}), then try again.`
      : 'Enable HTTPS certificates in your Tailscale admin DNS settings, then try again.'
  }
  return firstErrorLine(detail, 'Could not start Tailscale Serve.')
}

/**
 * Probes `tailscale status --json` for this machine's `*.ts.net` DNS name and user login.
 * Resolves to `{ host: null, userLogin: null }` cleanly if Tailscale isn't installed, logged out,
 * or times out.
 */
export async function detectTailscaleInfo(
  options: DetectTailscaleOptions = {},
): Promise<TailscaleInfo> {
  const result = await runTailscale(['status', '--json'], options, DEFAULT_TIMEOUT_MS)
  if (!result.ok) return { host: null, ips: [], userLogin: null }
  return parseTailscaleInfo(result.stdout)
}

/**
 * Probes `tailscale status --json` for this machine's `*.ts.net` DNS name.
 * Resolves to null cleanly if Tailscale isn't installed, logged out, or times out.
 */
export async function detectTailscaleHost(
  options: DetectTailscaleOptions = {},
): Promise<string | null> {
  return (await detectTailscaleInfo(options)).host
}

/**
 * Starts a persistent Tailscale Serve HTTPS proxy through Gui's private upstream path.
 * Never throws; returns a friendly error if HTTPS certificates aren't enabled in Tailscale DNS.
 */
export async function startTailscaleServe(
  port: number,
  secret: string,
  options: DetectTailscaleOptions = {},
): Promise<TailscaleCommandResult> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    return { ok: false, error: 'Invalid port.' }
  }
  const result = await runTailscale(
    ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${port}/ts/${secret}`],
    options,
    SERVE_TIMEOUT_MS,
  )
  if (result.ok) return { ok: true, error: null }
  return { ok: false, error: formatServeStartError(result, secret) }
}

/**
 * Stops the Tailscale Serve HTTPS proxy on `port`. Never throws.
 */
export async function stopTailscaleServe(
  port: number,
  options: DetectTailscaleOptions = {},
): Promise<TailscaleCommandResult> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    return { ok: false, error: 'Invalid port.' }
  }
  const result = await runTailscale(tailscaleServeOffArgs(port), options, SERVE_TIMEOUT_MS)
  if (result.ok) return { ok: true, error: null }
  if (result.missing) return { ok: false, error: 'Tailscale CLI was not found.' }
  const detail = (result.stderr || result.stdout || result.errorMessage || '').trim()
  return { ok: false, error: firstErrorLine(detail, 'Could not stop Tailscale Serve.') }
}

/**
 * Best-effort synchronous teardown on app quit so the Serve route isn't left exposing the port
 * after Gui closes. Never throws.
 */
export function stopTailscaleServeSync(
  port: number,
  options: DetectTailscaleOptions = {},
): boolean {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return false
  const timeout = options.timeoutMs ?? 1500
  const commands = defaultCommands(options)
  for (const command of commands) {
    try {
      execFileSync(command, tailscaleServeOffArgs(port), {
        timeout,
        stdio: 'ignore',
        ...(options.env ? { env: options.env } : {}),
      })
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') return false
    }
  }
  return false
}

/**
 * Checks which Serve proxy is on the port. Null means its status could not be determined.
 */
export async function checkTailscaleServe(
  port: number,
  options: DetectTailscaleOptions = {},
): Promise<TailscaleServeRoute | null> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  const result = await runTailscale(['serve', 'status', '--json'], options, DEFAULT_TIMEOUT_MS)
  if (!result.ok) return null
  return parseTailscaleServeStatus(result.stdout, port)
}
