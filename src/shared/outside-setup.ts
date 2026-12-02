import type { OutsideClient } from './types'

/** The agents Settings shows how to connect, in its order. */
export const OUTSIDE_CLIENTS: readonly OutsideClient[] = ['claude', 'codex', 'cursor']

/** The name other agents know Gui's tools by, as Gui's own agents do (mcp-server.ts). */
const NAME = 'gui'

/** The MCP endpoint URL: loopback by default, or HTTPS over Tailscale Serve. */
export function outsideMcpUrl(port: number, tailscaleHost?: string | null) {
  return tailscaleHost ? `https://${tailscaleHost}:${port}/mcp` : `http://127.0.0.1:${port}/mcp`
}

/** One-line Tailscale Serve command exposing Gui's loopback MCP server over HTTPS on the tailnet. */
export function tailscaleServeCommand(port: number) {
  return `tailscale serve --bg --https=${port} http://127.0.0.1:${port}`
}

/** Stops the persistent Tailscale Serve route for Gui's loopback MCP port. */
export function tailscaleServeOffCommand(port: number) {
  return `tailscale serve --https=${port} off`
}

/**
 * What the user pastes to connect `client` to Gui (main/outside-mcp.ts). Settings shows it
 * with the token masked; main copies it with the real one.
 */
export function outsideSetup(
  client: OutsideClient,
  port: number,
  token: string,
  tailscaleHost?: string | null,
) {
  const url = outsideMcpUrl(port, tailscaleHost)
  switch (client) {
    case 'claude':
      return `claude mcp add --transport http ${NAME} ${url} --header "Authorization: Bearer ${token}"`
    case 'codex':
      return `[mcp_servers.${NAME}]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${token}" }`
    case 'cursor':
      return JSON.stringify(
        { mcpServers: { [NAME]: { url, headers: { Authorization: `Bearer ${token}` } } } },
        null,
        2,
      )
  }
}
