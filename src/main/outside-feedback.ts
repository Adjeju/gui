import { isRegion, type Picked } from '../shared/types'
import { describeSelection } from './prompt'
import { parseRemotePreviewUrl } from './remote-url'

/** Maximum time Gui waits for an outside agent's async feedback webhook to acknowledge a POST. */
export const FEEDBACK_CALLBACK_TIMEOUT_MS = 5000

/** Validated async webhook registered by an outside agent on `gui_open` / `gui_open_url`. */
export interface FeedbackCallback {
  url: string
  origin: string
  token?: string
}

export interface FeedbackCallbackValidationOptions {
  remoteRequest?: boolean
  tailscaleHost?: string | null
  tailscaleIps?: readonly string[]
  /** Gui's own outside MCP port (blocked on loopback/self to prevent self-callback loops). */
  ownPort?: number
}

export interface FeedbackDeliveryContext {
  tabId: string
  kind: 'canvas' | 'project' | 'remote'
  name: string
  url?: string
  root?: string
}

export interface FeedbackDeliveryResult {
  ok: boolean
  status?: number
  error?: string
}

/**
 * Validates an outside agent's optional `feedbackUrl` using the same origin boundary as
 * `gui_open_url`: only loopback (for local callers) or this tailnet's Tailscale addresses, never
 * public internet URLs, foreign tailnets, or Gui's own MCP listener.
 */
export function parseFeedbackCallbackUrl(
  rawUrl: string,
  options: FeedbackCallbackValidationOptions = {},
): FeedbackCallback {
  const parsed = parseRemotePreviewUrl(rawUrl, { tailscaleHost: options.tailscaleHost })
  const targetUrl = new URL(parsed.url)
  const targetHostname = targetUrl.hostname.toLowerCase()
  const bareHostname =
    targetHostname.startsWith('[') && targetHostname.endsWith(']')
      ? targetHostname.slice(1, -1)
      : targetHostname
  const selfTailscale = options.tailscaleHost?.trim().toLowerCase() || null
  const selfIps = (options.tailscaleIps ?? []).map((ip) => ip.toLowerCase())

  if (options.remoteRequest && !parsed.isTailscale) {
    throw new Error(
      'Remote Tailscale callers cannot register loopback feedbackUrl endpoints on Gui’s machine. Pass your machine’s Tailscale URL instead.',
    )
  }
  if (
    options.remoteRequest &&
    (targetHostname === selfTailscale || selfIps.includes(bareHostname))
  ) {
    throw new Error(
      'Remote Tailscale callers cannot register Gui’s own Tailscale address as feedbackUrl.',
    )
  }
  if (selfTailscale && targetHostname.endsWith('.ts.net')) {
    const dot = selfTailscale.indexOf('.')
    const tailnetSuffix = dot > 0 ? selfTailscale.slice(dot) : null
    if (tailnetSuffix && !targetHostname.endsWith(tailnetSuffix)) {
      throw new Error(`feedbackUrl on *.ts.net must belong to your tailnet (${tailnetSuffix}).`)
    }
  }
  const effectivePort = targetUrl.port
    ? Number(targetUrl.port)
    : targetUrl.protocol === 'https:'
      ? 443
      : 80
  const targetsGuiHost =
    !parsed.isTailscale || targetHostname === selfTailscale || selfIps.includes(bareHostname)
  if (options.ownPort && targetsGuiHost && effectivePort === options.ownPort) {
    throw new Error(`feedbackUrl cannot target Gui’s own MCP port (${options.ownPort}).`)
  }
  return { url: parsed.url, origin: parsed.origin }
}

/** Builds the JSON body POSTed to an outside agent's `feedbackUrl`. */
export function buildFeedbackPayload(context: FeedbackDeliveryContext, picks: readonly Picked[]) {
  const blocks = describeSelection([...picks], false, false)
  const text = blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
  const idHeader =
    picks.length === 1
      ? `Pick ID: ${picks[0].id}`
      : `Pick IDs: ${picks.map((pick, i) => `[Selection ${i + 1}] ${pick.id}`).join(', ')}`
  return {
    event: 'design-feedback' as const,
    tabId: context.tabId,
    kind: context.kind,
    name: context.name,
    ...(context.url ? { url: context.url } : {}),
    ...(context.root ? { root: context.root } : {}),
    submittedAt: new Date().toISOString(),
    picks: picks.map((pick, index) =>
      isRegion(pick)
        ? {
            number: index + 1,
            id: pick.id,
            kind: 'region' as const,
            ...(pick.note ? { note: pick.note } : {}),
            pageUrl: pick.url,
            rect: pick.rect,
            ...(pick.container
              ? {
                  container: {
                    tag: pick.container.tag,
                    selector: pick.container.selector,
                    source: pick.container.source,
                    componentStack: pick.container.componentStack,
                  },
                }
              : {}),
            ...(pick.screenshot ? { screenshot: pick.screenshot } : {}),
          }
        : {
            number: index + 1,
            id: pick.id,
            kind: 'element' as const,
            ...(pick.note ? { note: pick.note } : {}),
            pageUrl: pick.url,
            tag: pick.tag,
            selector: pick.selector,
            text: pick.text,
            rect: pick.rect,
            source: pick.source,
            componentStack: pick.componentStack,
            ...(pick.screenshot ? { screenshot: pick.screenshot } : {}),
          },
    ),
    text: text ? `${idHeader}\n\n${text}` : idHeader,
  }
}

/**
 * POSTs submitted Design-mode picks/notes to the tab's registered `feedbackUrl`.
 * Disallows HTTP redirects so a callback endpoint cannot bounce to an unauthorized host.
 */
export async function deliverFeedbackCallback(
  callback: FeedbackCallback,
  context: FeedbackDeliveryContext,
  picks: readonly Picked[],
  signal?: AbortSignal,
  timeoutMs = FEEDBACK_CALLBACK_TIMEOUT_MS,
): Promise<FeedbackDeliveryResult> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-gui-event': 'design-feedback',
  }
  if (callback.token) headers.authorization = `Bearer ${callback.token}`
  try {
    const response = await fetch(callback.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildFeedbackPayload(context, picks)),
      redirect: 'error',
      signal: combined,
    })
    if (response.ok) return { ok: true, status: response.status }
    return { ok: false, status: response.status, error: `HTTP ${response.status}` }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
