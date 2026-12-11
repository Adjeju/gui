import { YOUR_COMPUTER_SENTENCE } from '../../../shared/platform'
import { shortcutText } from '../../../shared/shortcuts'
import type { KeepAwakeMode, SettingsState, WhileWorking } from '../../../shared/types'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { List, ListItem } from '../lib/surface'
import { SettingsGroup } from './settings-group'

const NOTIFY_LABEL = 'Notify me when an agent is waiting for me'

const KEEP_AWAKE_SEGMENTS: readonly { value: KeepAwakeMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'working', label: 'While agents work' },
  { value: 'always', label: 'Always' },
]

const KEEP_AWAKE_DETAIL = `${YOUR_COMPUTER_SENTENCE} stays on while agents work, or the whole time Gui is open. The screen still turns off, and closing the lid still sleeps it.`

const CHAT_POSITIONS = [
  { value: 'floating', label: 'Floating' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
] as const

const WHILE_WORKING_OPTIONS: readonly { value: WhileWorking; label: string }[] = [
  { value: 'queue', label: 'Queue' },
  { value: 'steer', label: 'Steer' },
]

/** Settings → General: app-wide chat layout, message queuing, notifications, and power behavior. */
export function GeneralSection({ settings }: { settings: SettingsState }) {
  const position = settings.chatSidebar ? settings.chatSidebarSide : 'floating'

  return (
    <>
      <SettingsGroup heading="Chat">
        <List>
          <ListItem
            heading="Chat position"
            trailing={
              <SegmentedControl
                aria-label="Chat position"
                value={position}
                onValueChange={(next) => {
                  if (!next) return
                  if (next === 'floating') gui.setChatDocked(false)
                  else {
                    gui.setChatSidebarSide(next)
                    gui.setChatDocked(true)
                  }
                }}
              >
                {CHAT_POSITIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
          <ListItem
            heading="Sending while the agent works"
            detail={`Queue holds your message until the agent finishes. Steer adds it to the reply under way. ${shortcutText('sendOther')} does the other for one message.`}
            trailing={
              <SegmentedControl
                aria-label="Sending while the agent works"
                value={settings.whileWorking}
                onValueChange={(next) => {
                  if (next) gui.setWhileWorking(next)
                }}
              >
                {WHILE_WORKING_OPTIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
          <ListItem
            heading={<label htmlFor="notify-when-waiting">{NOTIFY_LABEL}</label>}
            detail="When you’re not looking at its chat."
            trailing={
              <Switch
                id="notify-when-waiting"
                aria-label={NOTIFY_LABEL}
                checked={settings.notifyWhenWaiting}
                onCheckedChange={(on) => gui.setNotifyWhenWaiting(on)}
              />
            }
          />
        </List>
      </SettingsGroup>

      <SettingsGroup heading="Power">
        <List>
          <ListItem
            heading="Keep awake"
            detail={KEEP_AWAKE_DETAIL}
            trailing={
              <SegmentedControl
                aria-label="Keep awake"
                value={settings.keepAwakeMode}
                onValueChange={(next) => {
                  if (next) gui.setKeepAwakeMode(next)
                }}
              >
                {KEEP_AWAKE_SEGMENTS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </List>
      </SettingsGroup>
    </>
  )
}
