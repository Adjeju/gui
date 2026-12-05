import { useEffect, useState } from 'react'
import {
  outsideMcpUrl,
  outsideSetup,
  tailscaleServeCommand,
  tailscaleServeOffCommand,
} from '../../../shared/outside-setup'
import type { OutsideClient, SettingsState } from '../../../shared/types'
import { gui } from '../lib/api'
import { InlineError } from '../lib/field'
import { Card, List, ListItem } from '../lib/surface'
import { Button, Code, SegmentedControl, Switch } from '../lib/ui'
import { GroupAction, SettingsGroup } from './settings-group'
import { useAction } from './use-action'

const CLIENTS: { value: OutsideClient; label: string; where: string }[] = [
  { value: 'claude', label: 'Claude Code', where: 'Run this in Terminal.' },
  { value: 'codex', label: 'Codex', where: 'Add this to ~/.codex/config.toml.' },
  { value: 'cursor', label: 'Cursor', where: 'Add this to ~/.cursor/mcp.json.' },
]

type SetupTarget = 'local' | 'tailscale'

const TARGETS: { value: SetupTarget; label: string }[] = [
  { value: 'local', label: 'This machine' },
  { value: 'tailscale', label: 'Over Tailscale' },
]

/** Where the token goes in the setup shown; Copy puts the real one in. */
const HIDDEN_TOKEN = '••••••••'

/**
 * Settings → Agents: agents the user runs outside Gui may use its tools (main/outside-agents.ts),
 * with the setup to paste into each. The token stays in main; Copy puts it on the clipboard.
 */
export function OutsideAgentsSection({ settings }: { settings: SettingsState }) {
  const { on, port, error, tailscale, tailscaleHost } = settings.outsideAgents
  const toggle = useAction()
  const tailscaleToggle = useAction()
  const renew = useAction()
  // Nothing on the page shows the token, so say it changed.
  const [renewed, setRenewed] = useState(false)
  // Remember if Tailscale was just switched off so we remind the user how to remove the route.
  const [tailscaleTurnedOff, setTailscaleTurnedOff] = useState(false)
  return (
    <SettingsGroup
      heading="Other agents"
      action={
        on && (
          <GroupAction
            loading={renew.pending}
            onClick={() =>
              void renew.run(async () => {
                await gui.newOutsideToken()
                setRenewed(true)
              })
            }
          >
            New token
          </GroupAction>
        )
      }
    >
      <List>
        <ListItem
          heading={<label htmlFor="outside-agents">Let other agents use Gui</label>}
          detail="Claude Code, Codex, or Cursor running outside Gui can see and edit what’s open in Gui’s front window."
          trailing={
            <Switch
              checked={on}
              disabled={toggle.pending}
              onCheckedChange={(value) =>
                void toggle.run(async () => {
                  if (!value && tailscale) setTailscaleTurnedOff(true)
                  await gui.setOutsideAgents(value)
                })
              }
              id="outside-agents"
              label="Let other agents use Gui"
            />
          }
        />
        {on && (
          <ListItem
            heading={<label htmlFor="outside-agents-tailscale">Allow over Tailscale</label>}
            detail="Accept requests routed from another machine on your tailnet via Tailscale Serve. Gui still listens only on 127.0.0.1."
            trailing={
              <Switch
                checked={tailscale}
                disabled={tailscaleToggle.pending}
                onCheckedChange={(value) =>
                  void tailscaleToggle.run(async () => {
                    setTailscaleTurnedOff(!value)
                    await gui.setOutsideAgentsTailscale(value)
                  })
                }
                id="outside-agents-tailscale"
                label="Allow over Tailscale"
              />
            }
          />
        )}
      </List>
      {error && <InlineError>{error}</InlineError>}
      {toggle.error && <InlineError>{toggle.error}</InlineError>}
      {tailscaleToggle.error && <InlineError>{tailscaleToggle.error}</InlineError>}
      {renew.error && <InlineError>{renew.error}</InlineError>}
      {on && renewed && (
        <p role="status" className="text-pretty text-small text-muted">
          New token made. Agents set up before need the setup copied again.
        </p>
      )}
      {on && tailscale && <TailscaleDetails port={port} tailscaleHost={tailscaleHost} />}
      {tailscaleTurnedOff && (!on || !tailscale) && <TailscaleTeardownNote port={port} />}
      {on && <Setup port={port} tailscale={tailscale} tailscaleHost={tailscaleHost} />}
    </SettingsGroup>
  )
}

function TailscaleTeardownNote({ port }: { port: number }) {
  const [copied, setCopied] = useState(false)
  const copy = useAction()
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const stopCommand = tailscaleServeOffCommand(port)
  return (
    <Card tone="inset" className="flex flex-col gap-1.5">
      <p className="text-pretty text-small text-muted">
        Gui no longer accepts Tailscale requests, but a <Code>tailscale serve --bg</Code> route
        keeps running until you remove it:
      </p>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 select-text overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg">
          {stopCommand}
        </pre>
        <Button
          aria-label="Copy remove route command"
          loading={copy.pending}
          onClick={() =>
            void copy.run(async () => {
              await gui.copyOutsideTailscaleCommand('off')
              setCopied(true)
            })
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {copy.error && <InlineError>{copy.error}</InlineError>}
    </Card>
  )
}

function TailscaleDetails({ port, tailscaleHost }: { port: number; tailscaleHost: string | null }) {
  const [copiedCommand, setCopiedCommand] = useState(false)
  const [copiedStop, setCopiedStop] = useState(false)
  const copyServe = useAction()
  const copyStop = useAction()
  useEffect(() => {
    if (!copiedCommand) return
    const timer = setTimeout(() => setCopiedCommand(false), 1500)
    return () => clearTimeout(timer)
  }, [copiedCommand])
  useEffect(() => {
    if (!copiedStop) return
    const timer = setTimeout(() => setCopiedStop(false), 1500)
    return () => clearTimeout(timer)
  }, [copiedStop])

  if (!tailscaleHost) {
    return (
      <p className="text-pretty text-small text-muted">
        Tailscale wasn’t detected on this machine. Install and sign in to Tailscale, then toggle
        this off and on again.
      </p>
    )
  }

  const address = outsideMcpUrl(port, tailscaleHost)
  const serveCommand = tailscaleServeCommand(port)
  const stopCommand = tailscaleServeOffCommand(port)

  return (
    <Card tone="inset" className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <p className="text-small font-medium">Tailscale address</p>
        <p className="select-text text-small text-muted">
          <Code>{address}</Code>
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="text-pretty text-small text-muted">
          Run this once on this machine (with Tailscale HTTPS certificates enabled) to proxy tailnet
          HTTPS traffic to Gui. The route stays active across restarts until you stop it:
        </p>
        <div className="flex items-start gap-2">
          <pre className="min-w-0 flex-1 select-text overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg">
            {serveCommand}
          </pre>
          <Button
            aria-label="Copy Tailscale Serve command"
            loading={copyServe.pending}
            onClick={() =>
              void copyServe.run(async () => {
                await gui.copyOutsideTailscaleCommand('serve')
                setCopiedCommand(true)
              })
            }
          >
            {copiedCommand ? 'Copied' : 'Copy'}
          </Button>
        </div>
        {copyServe.error && <InlineError>{copyServe.error}</InlineError>}
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="text-pretty text-small text-muted">To remove the route later:</p>
        <div className="flex items-start gap-2">
          <pre className="min-w-0 flex-1 select-text overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg">
            {stopCommand}
          </pre>
          <Button
            aria-label="Copy remove route command"
            loading={copyStop.pending}
            onClick={() =>
              void copyStop.run(async () => {
                await gui.copyOutsideTailscaleCommand('off')
                setCopiedStop(true)
              })
            }
          >
            {copiedStop ? 'Copied' : 'Copy'}
          </Button>
        </div>
        {copyStop.error && <InlineError>{copyStop.error}</InlineError>}
      </div>
    </Card>
  )
}

function Setup({
  port,
  tailscale,
  tailscaleHost,
}: {
  port: number
  tailscale: boolean
  tailscaleHost: string | null
}) {
  const [client, setClient] = useState<OutsideClient>('claude')
  const [target, setTarget] = useState<SetupTarget>('local')
  const [copied, setCopied] = useState(false)
  const [copiedToken, setCopiedToken] = useState(false)
  const copy = useAction()
  const copyToken = useAction()
  const remoteAvailable = tailscale && tailscaleHost !== null
  const remote = remoteAvailable && target === 'tailscale'
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  useEffect(() => {
    if (!copiedToken) return
    const timer = setTimeout(() => setCopiedToken(false), 1500)
    return () => clearTimeout(timer)
  }, [copiedToken])
  const { where } = CLIENTS.find((item) => item.value === client) ?? CLIENTS[0]

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          label="Agent"
          value={client}
          segments={CLIENTS}
          onChange={(value) => {
            setClient(value)
            setCopied(false)
          }}
        />
        {remoteAvailable && (
          <SegmentedControl
            label="Connection"
            value={remote ? 'tailscale' : 'local'}
            segments={TARGETS}
            onChange={(value) => {
              setTarget(value)
              setCopied(false)
            }}
          />
        )}
      </div>
      <p className="text-pretty text-small text-muted">
        {where} Copy includes your token; anyone with it can use Gui while it’s open.
      </p>
      <pre className="select-text overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg">
        {outsideSetup(client, port, HIDDEN_TOKEN, remote ? tailscaleHost : null)}
      </pre>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          loading={copy.pending}
          onClick={() =>
            void copy.run(async () => {
              await gui.copyOutsideSetup(client, remote)
              setCopied(true)
            })
          }
        >
          {copied ? 'Copied' : remote ? 'Copy Tailscale setup' : 'Copy'}
        </Button>
        <Button
          loading={copyToken.pending}
          onClick={() =>
            void copyToken.run(async () => {
              await gui.copyOutsideToken()
              setCopiedToken(true)
            })
          }
        >
          {copiedToken ? 'Token copied' : 'Copy token'}
        </Button>
      </div>
      {copy.error && <InlineError>{copy.error}</InlineError>}
      {copyToken.error && <InlineError>{copyToken.error}</InlineError>}
    </div>
  )
}
