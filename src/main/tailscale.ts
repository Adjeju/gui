import { IS_MAC } from '../shared/platform'
import { execFile } from './process'

/**
 * Tailscale detection for "Allow over Tailscale" (outside-agents.ts). Reads this machine's
 * MagicDNS name from `tailscale status --json`, validates it as a `*.ts.net` hostname, and
 * never throws when Tailscale is absent or signed out.
 */

const TAILSCALE_HOST =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/i
const MAX_HOST_LENGTH = 253
const DEFAULT_TIMEOUT_MS = 3000

/** macOS app bundle CLI fallback when `tailscale` isn't on PATH. */
const MAC_TAILSCALE_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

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
 * Extracts and validates `Self.DNSName` from `tailscale status --json` output.
 * Returns null if the JSON is invalid, Tailscale isn't running, or the hostname isn't `*.ts.net`.
 */
export function parseTailscaleStatus(output: string): string | null {
  try {
    const parsed = JSON.parse(output) as {
      BackendState?: unknown
      Self?: { DNSName?: unknown } | null
    }
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.BackendState === 'string' && parsed.BackendState !== 'Running') return null
    return validateTailscaleHost(parsed.Self?.DNSName)
  } catch {
    return null
  }
}

export interface DetectTailscaleOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  commands?: readonly string[]
}

function runTailscaleStatus(
  command: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string | null; missing: boolean }> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        ['status', '--json'],
        {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          ...(env ? { env } : {}),
        },
        (error, stdout) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code
            resolve({ stdout: null, missing: code === 'ENOENT' })
            return
          }
          resolve({ stdout, missing: false })
        },
      )
    } catch {
      resolve({ stdout: null, missing: false })
    }
  })
}

/**
 * Probes `tailscale status --json` for this machine's `*.ts.net` DNS name.
 * Resolves to null cleanly if Tailscale isn't installed, logged out, or times out.
 */
export async function detectTailscaleHost(
  options: DetectTailscaleOptions = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const commands = options.commands ?? (IS_MAC ? ['tailscale', MAC_TAILSCALE_CLI] : ['tailscale'])
  for (const command of commands) {
    const { stdout, missing } = await runTailscaleStatus(command, timeoutMs, options.env)
    if (stdout !== null) return parseTailscaleStatus(stdout)
    if (!missing) return null
  }
  return null
}
