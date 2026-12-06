import type { SettingsState } from '../../../shared/types'
import { CliSection } from './cli-section'
import { GitHubSection } from './github-section'
import { OutsideAgentsSection } from './outside-agents-section'
import { SettingsGroup } from './settings-group'

/**
 * Settings → Connect: everything that connects Gui to outside agents, the terminal, and GitHub
 * (MCP + Tailscale Serve, `gui` CLI + agent skill, and GitHub repositories).
 */
export function ConnectSection({ settings }: { settings: SettingsState }) {
  return (
    <>
      <OutsideAgentsSection settings={settings} />
      <CliSection settings={settings} />
      <SettingsGroup heading="GitHub">
        <GitHubSection />
      </SettingsGroup>
    </>
  )
}
