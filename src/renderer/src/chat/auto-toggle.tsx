import { useId } from 'react'
import { ariaShortcut, withShortcut } from '../../../shared/shortcuts'
import type { ChatMeta } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { HIT_AREA, PRESS } from '../lib/ui'

const HELP =
  'Auto: the agent edits files, runs commands and reads anywhere without asking. It still asks you its own questions.'

/**
 * Auto mode, on or off: whether Gui approves this project's permission requests itself. Plain
 * text in the message box's footer, with what it does in its tooltip. Off, it's a quiet ghost
 * label ("Ask"); on, a warm tinted pill with a status dot ("Auto") so a safety setting reads
 * at a glance without competing with the primary send button.
 */
export function AutoToggle({ meta }: { meta: ChatMeta }) {
  const on = meta.autoApprove
  const helpId = useId()
  if (meta.ownPermissions) return <OwnSetting agentName={meta.agentName} />
  return (
    <>
      <button
        type="button"
        aria-label="Auto mode"
        aria-pressed={on}
        aria-describedby={helpId}
        aria-keyshortcuts={ariaShortcut('autoMode')}
        title={`${withShortcut(on ? 'Auto is on' : 'Auto is off', 'autoMode')}\n\n${HELP}`}
        // Only from the user's own click (or Agent → Auto Mode): agents never get to turn this on.
        onClick={() => gui.setAutoApprove(!on)}
        className={cn(
          'no-drag inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-full border text-small font-medium transition-[color,background-color,border-color,opacity]',
          PRESS,
          HIT_AREA,
          on
            ? 'gap-1.5 border-warning/25 bg-warning-soft pr-2.5 pl-2 text-warning hover:tint'
            : 'border-transparent px-2 text-subtle hover:bg-hover hover:text-fg',
        )}
      >
        {on && (
          <span
            aria-hidden="true"
            data-auto-dot=""
            className="pointer-events-none size-1.5 shrink-0 rounded-full bg-warning"
          />
        )}
        <span>{on ? 'Auto' : 'Ask'}</span>
      </button>
      <span id={helpId} hidden>
        {HELP}
      </span>
    </>
  )
}

/**
 * In Auto's place for an agent Gui can't make ask first (ChatMeta.ownPermissions): its own
 * settings decide, so there's nothing to switch. Plain words where the Auto pill would be, in
 * a ghost button's size and quiet color, so Ask never shows when it wouldn't hold.
 */
function OwnSetting({ agentName }: { agentName: string }) {
  return (
    // Gives way before the model name does (shrink-[4]).
    <span
      className="inline-flex h-7 min-w-0 shrink-[4] items-center px-2 text-small text-subtle"
      title={`Uses ${agentName}'s own setting. Gui can't switch it to a mode that asks first, so ${agentName}'s settings decide what it asks about. When it does ask, Auto answers for you; Ask leaves it to you.`}
    >
      <span className="truncate">{agentName}'s own setting</span>
    </span>
  )
}
