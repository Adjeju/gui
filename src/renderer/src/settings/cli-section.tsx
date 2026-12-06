import { useState } from 'react'
import { IS_WINDOWS } from '../../../shared/platform'
import type { SettingsState } from '../../../shared/types'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { gui } from '../lib/api'
import { InlineError } from '../lib/field'
import { StatusDot } from '../lib/status'
import { List, ListItem } from '../lib/surface'
import { Code } from '../lib/ui'
import { SettingsGroup } from './settings-group'
import { useAction } from './use-action'

function formatPath(path: string, home: string) {
  if (!home) return path
  const prefix = home.endsWith('/') ? home : `${home}/`
  return path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path
}

/**
 * Settings → Agents: installs the `gui` shell command and the `open-in-gui` agent skill so
 * coding agents (and the user in Terminal) can open any project folder straight into Gui.
 */
export function CliSection({ settings }: { settings: SettingsState }) {
  const { cli, home } = settings
  const install = useAction()
  const removeSkill = useAction()
  const [status, setStatus] = useState<string | null>(null)

  if (IS_WINDOWS) return null

  const displayPath = formatPath(cli.path, home)

  return (
    <SettingsGroup heading="CLI">
      <List>
        <ListItem
          heading={
            <span className="inline-flex items-center gap-1.5">
              <span>
                <Code>gui</Code> command
              </span>
              {cli.installed && (
                <Badge variant="success">
                  <StatusDot status="ready" />
                  Installed
                </Badge>
              )}
            </span>
          }
          detail={
            !cli.supported ? (
              'Install a packaged build of Gui, such as the AppImage, to use the gui command.'
            ) : cli.installed ? (
              <>
                Run <Code>gui</Code> in a project folder to open it here and start its dev server.
                Installed at <Code>{displayPath}</Code>.
              </>
            ) : (
              <>
                Run <Code>gui</Code> in a project folder to open it here and start its dev server.
                Also adds an <Code>open-in-gui</Code> skill for your agents to{' '}
                <Code>~/.agents/skills</Code> and <Code>~/.claude/skills</Code>.
              </>
            )
          }
          trailing={
            <Button
              disabled={!cli.supported || removeSkill.pending}
              loading={install.pending}
              onClick={() =>
                void install.run(async () => {
                  setStatus(null)
                  const result = await gui.installCli()
                  if (!result.cancelled && result.message) setStatus(result.message)
                })
              }
            >
              {cli.installed ? 'Reinstall' : 'Install'}
            </Button>
          }
        />
        {cli.skillInstalled && (
          <ListItem
            heading="Agent skill"
            detail={
              <>
                Teaches Claude Code, Codex, and other agents to run <Code>gui</Code> when you ask to
                open a project in Gui.
              </>
            }
            trailing={
              <Button
                disabled={install.pending}
                loading={removeSkill.pending}
                onClick={() =>
                  void removeSkill.run(async () => {
                    setStatus(null)
                    const result = await gui.removeAgentSkill()
                    if (result.message) setStatus(result.message)
                  })
                }
              >
                Uninstall
              </Button>
            }
          />
        )}
      </List>
      {install.error && <InlineError>{install.error}</InlineError>}
      {removeSkill.error && <InlineError>{removeSkill.error}</InlineError>}
      {status && (
        <p role="status" className="whitespace-pre-line text-pretty text-small text-muted">
          {status}
        </p>
      )}
    </SettingsGroup>
  )
}
