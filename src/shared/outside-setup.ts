import type { OutsideClient } from './types'

/** The agents Settings shows how to connect, in its order. */
export const OUTSIDE_CLIENTS: readonly OutsideClient[] = ['claude', 'codex', 'cursor', 't3']

/** The name other agents know Gui's tools by, as Gui's own agents do (mcp-server.ts). */
const NAME = 'gui'

/** The MCP endpoint URL: loopback by default, or HTTPS over Tailscale Serve. */
export function outsideMcpUrl(port: number, tailscaleHost?: string | null) {
  return tailscaleHost ? `https://${tailscaleHost}:${port}/mcp` : `http://127.0.0.1:${port}/mcp`
}

/** Manual Serve setup, with bearer-token auth at Gui's plain loopback MCP endpoint. */
export function tailscaleServeCommand(port: number) {
  return `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`
}

/** Stops the root route without removing other mounts on the same port. */
export function tailscaleServeOffArgs(port: number) {
  return ['serve', `--https=${port}`, '--set-path=/', 'off']
}

export function tailscaleServeOffCommand(port: number) {
  return ['tailscale', ...tailscaleServeOffArgs(port)].join(' ')
}

/**
 * What the user pastes to connect `client` to Gui (main/outside-mcp.ts). Settings shows it
 * with the token masked; main copies it with the real one. Passing `token: null` omits auth
 * headers (used when Tailscale same-account trust is enabled).
 */
export function outsideSetup(
  client: OutsideClient,
  port: number,
  token: string | null,
  tailscaleHost?: string | null,
) {
  const url = outsideMcpUrl(port, tailscaleHost)
  switch (client) {
    case 'claude':
      return token === null
        ? `claude mcp add --transport http ${NAME} ${url}`
        : `claude mcp add --transport http ${NAME} ${url} --header "Authorization: Bearer ${token}"`
    case 'codex':
      return token === null
        ? `[mcp_servers.${NAME}]\nurl = "${url}"`
        : `[mcp_servers.${NAME}]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${token}" }`
    case 'cursor':
      return JSON.stringify(
        {
          mcpServers: {
            [NAME]:
              token === null ? { url } : { url, headers: { Authorization: `Bearer ${token}` } },
          },
        },
        null,
        2,
      )
    case 't3':
      return token === null
        ? url
        : JSON.stringify({ url, headers: { Authorization: `Bearer ${token}` } }, null, 2)
  }
}
