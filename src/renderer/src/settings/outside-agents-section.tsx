import { useEffect, useState } from 'react'
import {
  outsideMcpUrl,
  outsideSetup,
  tailscaleServeCommand,
  tailscaleServeOffCommand,
} from '../../../shared/outside-setup'
import type { OutsideClient, SettingsState } from '../../../shared/types'
import { Button } from '../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { InlineError } from '../lib/field'
import { ChevronRight } from '../lib/icons'
import { StatusDot } from '../lib/status'
import { Card, List, ListItem } from '../lib/surface'
import { Code } from '../lib/ui'
import { GroupAction, SettingsGroup } from './settings-group'
import { useAction } from './use-action'

const CLIENTS: { value: OutsideClient; label: string; where: string }[] = [
  { value: 'claude', label: 'Claude Code', where: 'Run this in Terminal.' },
  { value: 'codex', label: 'Codex', where: 'Add this to ~/.codex/config.toml.' },
  { value: 'cursor', label: 'Cursor', where: 'Add this to ~/.cursor/mcp.json.' },
  { value: 't3', label: 'T3 Code', where: 'Add as an HTTP MCP server in T3 Code.' },
]

type SetupTarget = 'local' | 'tailscale'

const TARGETS: { value: SetupTarget; label: string }[] = [
  { value: 'local', label: 'This machine' },
  { value: 'tailscale', label: 'Over Tailscale' },
]

/** Where the token goes in the setup shown; Copy puts the real one in. */
const HIDDEN_TOKEN = '••••••••'

/** Stacks idle and active button labels in one grid cell so toggling Copy → Copied never shifts layout. */
function SwapLabel({
  active,
  idle,
  activeText,
}: {
  active: boolean
  idle: string
  activeText: string
}) {
  return (
    <span className="inline-grid place-items-center">
      <span
        aria-hidden={active || undefined}
        className={active ? 'invisible col-start-1 row-start-1' : 'col-start-1 row-start-1'}
      >
        {idle}
      </span>
      <span
        aria-hidden={!active || undefined}
        className={active ? 'col-start-1 row-start-1' : 'invisible col-start-1 row-start-1'}
      >
        {activeText}
      </span>
    </span>
  )
}

/**
 * Settings → Agents: agents the user runs outside Gui may use its tools (main/outside-agents.ts),
 * with the setup to paste into each. The token stays in main; Copy puts it on the clipboard.
 */
export function OutsideAgentsSection({ settings }: { settings: SettingsState }) {
  const {
    on,
    port,
    error,
    tailscale,
    tailscaleHost,
    tailscaleUserLogin,
    tailscaleTrustSelf,
    tailscaleTrustSelfAvailable,
    tailscaleServeActive,
    tailscaleServeError,
  } = settings.outsideAgents
  const toggle = useAction()
  const tailscaleToggle = useAction()
  const trustSelfToggle = useAction()
  const renew = useAction()
  // Nothing on the page shows the token, so say it changed.
  const [renewed, setRenewed] = useState(false)
  const [target, setTarget] = useState<SetupTarget>(
    tailscale && tailscaleHost ? 'tailscale' : 'local',
  )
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
          detail="Claude Code, Codex, Cursor, or T3 Code running outside Gui can see and edit what’s open in Gui’s front window."
          trailing={
            <Switch
              checked={on}
              disabled={toggle.pending}
              onCheckedChange={(value) =>
                void toggle.run(async () => {
                  await gui.setOutsideAgents(value)
                })
              }
              id="outside-agents"
              aria-label="Let other agents use Gui"
            />
          }
        />
        {on && (
          <ListItem
            heading={<label htmlFor="outside-agents-tailscale">Allow over Tailscale</label>}
            detail="Expose Gui on your tailnet via Tailscale Serve. Gui listens on 127.0.0.1 and removes routes it starts when you quit or switch this off."
            trailing={
              <Switch
                checked={tailscale}
                disabled={tailscaleToggle.pending}
                onCheckedChange={(value) =>
                  void tailscaleToggle.run(async () => {
                    setTarget(value ? 'tailscale' : 'local')
                    await gui.setOutsideAgentsTailscale(value)
                  })
                }
                id="outside-agents-tailscale"
                aria-label="Allow over Tailscale"
              />
            }
          />
        )}
        {tailscaleTrustSelfAvailable && tailscaleUserLogin && (
          <ListItem
            heading={
              <label className="wrap-anywhere" htmlFor="outside-agents-tailscale-trust-self">
                Trust my Tailscale account ({tailscaleUserLogin})
              </label>
            }
            detail={`Devices signed in as ${tailscaleUserLogin}, and any app or user on this computer, can use Gui without a token. Turn on only if you trust everything running here.`}
            trailing={
              <Switch
                checked={tailscaleTrustSelf}
                disabled={trustSelfToggle.pending}
                onCheckedChange={(value) =>
                  void trustSelfToggle.run(() => gui.setOutsideAgentsTailscaleTrustSelf(value))
                }
                id="outside-agents-tailscale-trust-self"
                aria-label={`Trust my Tailscale account (${tailscaleUserLogin})`}
              />
            }
          />
        )}
      </List>
      {error && <InlineError>{error}</InlineError>}
      {toggle.error && <InlineError>{toggle.error}</InlineError>}
      {tailscaleToggle.error && <InlineError>{tailscaleToggle.error}</InlineError>}
      {trustSelfToggle.error && <InlineError>{trustSelfToggle.error}</InlineError>}
      {renew.error && <InlineError>{renew.error}</InlineError>}
      {on && renewed && (
        <p role="status" className="text-pretty text-small text-muted">
          New token made. Agents set up before need the setup copied again.
        </p>
      )}
      {on && tailscale && !error && (
        <TailscaleDetails
          port={port}
          tailscaleHost={tailscaleHost}
          tailscaleServeActive={tailscaleServeActive}
          tailscaleServeError={tailscaleServeError}
        />
      )}
      {(!on || !tailscale || error) && tailscaleServeError && (
        <TailscaleTeardownNote port={port} error={tailscaleServeError} />
      )}
      {on && (
        <Setup
          port={port}
          tailscale={tailscale}
          tailscaleHost={tailscaleHost}
          tailscaleUserLogin={tailscaleUserLogin}
          tailscaleTrustSelf={tailscaleTrustSelfAvailable && tailscaleTrustSelf}
          target={target}
          onTargetChange={setTarget}
        />
      )}
    </SettingsGroup>
  )
}

function TailscaleTeardownNote({ port, error }: { port: number; error: string }) {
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
      <InlineError>{error}</InlineError>
      <p className="text-pretty text-small text-muted">
        Gui couldn’t stop the <Code>tailscale serve</Code> route automatically. Run this to remove
        it:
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
          <SwapLabel active={copied} idle="Copy" activeText="Copied" />
        </Button>
      </div>
      {copy.error && <InlineError>{copy.error}</InlineError>}
    </Card>
  )
}

function TailscaleDetails({
  port,
  tailscaleHost,
  tailscaleServeActive,
  tailscaleServeError,
}: {
  port: number
  tailscaleHost: string | null
  tailscaleServeActive: boolean
  tailscaleServeError: string | null
}) {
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

  const commands = (
    <div className="flex flex-col gap-2 pt-1.5">
      <div className="flex flex-col gap-1">
        <p className="text-pretty text-small text-muted">Start route:</p>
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
            <SwapLabel active={copiedCommand} idle="Copy" activeText="Copied" />
          </Button>
        </div>
        {copyServe.error && <InlineError>{copyServe.error}</InlineError>}
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-pretty text-small text-muted">Remove route:</p>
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
            <SwapLabel active={copiedStop} idle="Copy" activeText="Copied" />
          </Button>
        </div>
        {copyStop.error && <InlineError>{copyStop.error}</InlineError>}
      </div>
    </div>
  )

  const manualCommands = (
    <Collapsible className="flex flex-col">
      <CollapsibleTrigger className="group/trigger no-drag inline-flex w-fit items-center gap-1 rounded-sm text-small text-muted transition-colors outline-none select-none hover:text-fg focus-visible:ring-3 focus-visible:ring-line-strong">
        <ChevronRight
          className="size-3 shrink-0 transition-transform duration-(--duration-state) ease-(--easing-state) group-data-open/trigger:rotate-90 motion-reduce:transition-none"
          aria-hidden="true"
        />
        <span>Manual command</span>
      </CollapsibleTrigger>
      <CollapsibleContent>{commands}</CollapsibleContent>
    </Collapsible>
  )

  if (tailscaleServeActive) {
    return (
      <Card tone="inset" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2 text-small">
          <StatusDot status="ready" />
          <span className="font-medium text-fg">Live on your tailnet</span>
          <span className="min-w-0 wrap-anywhere select-text text-muted">
            <Code>{address}</Code>
          </span>
        </div>
        {manualCommands}
      </Card>
    )
  }

  return (
    <Card tone="inset" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-small">
        <StatusDot status={tailscaleServeError ? 'error' : 'busy'} />
        <span className="font-medium text-fg">
          {tailscaleServeError ? 'Tailscale Serve didn’t start' : 'Starting Tailscale Serve…'}
        </span>
        <span className="min-w-0 wrap-anywhere select-text text-muted">
          <Code>{address}</Code>
        </span>
      </div>
      {tailscaleServeError && <InlineError>{tailscaleServeError}</InlineError>}
      {tailscaleServeError ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-pretty text-small text-muted">
            You can also run this manually on this machine once HTTPS certificates are enabled:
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
              <SwapLabel active={copiedCommand} idle="Copy" activeText="Copied" />
            </Button>
          </div>
          {copyServe.error && <InlineError>{copyServe.error}</InlineError>}
        </div>
      ) : (
        manualCommands
      )}
    </Card>
  )
}

function Setup({
  port,
  tailscale,
  tailscaleHost,
  tailscaleUserLogin,
  tailscaleTrustSelf,
  target,
  onTargetChange,
}: {
  port: number
  tailscale: boolean
  tailscaleHost: string | null
  tailscaleUserLogin: string | null
  tailscaleTrustSelf: boolean
  target: SetupTarget
  onTargetChange: (next: SetupTarget) => void
}) {
  const [client, setClient] = useState<OutsideClient>('claude')
  const [copied, setCopied] = useState(false)
  const [copiedToken, setCopiedToken] = useState(false)
  const copy = useAction()
  const copyToken = useAction()
  const remoteAvailable = tailscale && tailscaleHost !== null
  const remote = remoteAvailable && target === 'tailscale'
  const tokenless = remote && tailscaleTrustSelf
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
  const trustedAs = tailscaleUserLogin ?? 'your Tailscale account'
  const note = tokenless
    ? client === 't3'
      ? `Add as an HTTP MCP server in T3 Code (no token needed from devices signed in as ${trustedAs}).`
      : `${where} No token needed from devices signed in as ${trustedAs}.`
    : `${where} Copy includes your token; anyone with it can use Gui while it’s open.`

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label="Agent"
          value={client}
          onValueChange={(value) => {
            if (!value) return
            setClient(value)
            setCopied(false)
          }}
        >
          {CLIENTS.map((item) => (
            <SegmentedControlItem key={item.value} value={item.value}>
              {item.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {remoteAvailable && (
          <SegmentedControl
            aria-label="Connection"
            value={remote ? 'tailscale' : 'local'}
            onValueChange={(value) => {
              if (!value) return
              onTargetChange(value)
              setCopied(false)
            }}
          >
            {TARGETS.map((item) => (
              <SegmentedControlItem key={item.value} value={item.value}>
                {item.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        )}
      </div>
      <p className="text-pretty text-small text-muted">{note}</p>
      <pre className="select-text overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-fill px-2 py-1.5 font-mono text-small text-fg">
        {outsideSetup(client, port, tokenless ? null : HIDDEN_TOKEN, remote ? tailscaleHost : null)}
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
          <SwapLabel
            active={copied}
            idle={remote ? 'Copy Tailscale setup' : 'Copy'}
            activeText="Copied"
          />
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
          <SwapLabel active={copiedToken} idle="Copy token" activeText="Token copied" />
        </Button>
      </div>
      {copy.error && <InlineError>{copy.error}</InlineError>}
      {copyToken.error && <InlineError>{copyToken.error}</InlineError>}
    </div>
  )
}
