import type { UpdateOffer } from '../shared/types'

export interface UpdateButtonOptions {
  /** Wall-clock time in ms, which keeps counting while the computer sleeps. */
  now(): number
  /** Runs `run` after `ms`, without keeping Gui alive; the result cancels it. */
  setTimer(run: () => void, ms: number): () => void
  /** What the button shows now, for every window */
  change(offer: UpdateOffer): void
}

/** How long a version waits as an icon alone before the button says what it does. */
export const WORDS_AFTER = 24 * 60 * 60 * 1000
export const RESTART_LABEL = 'Restart to update'
export const DOWNLOAD_LABEL = 'New version: download'

/**
 * What the toolbar's update button shows, decided here so every window agrees.
 *
 * - A downloaded version shows as the icon alone. Once this running Gui has offered the same
 *   version for WORDS_AFTER, by the wall clock, the button says "Restart to update" too. A
 *   newer version starts the day over; so does a relaunch.
 * - A version a .deb install can't take itself always says "New version: download".
 */
export function updateButton(options: UpdateButtonOptions) {
  let offer: UpdateOffer | null = null
  /** When the restart offer first showed */
  let since = 0
  let cancelTimer: (() => void) | null = null

  function show(next: UpdateOffer) {
    offer = next
    options.change(next)
  }

  /** Words once the day is up, or a timer for when it will be. */
  function words() {
    cancelTimer?.()
    cancelTimer = null
    if (offer?.action !== 'restart' || offer.label) return
    const left = since + WORDS_AFTER - options.now()
    if (left <= 0) show({ ...offer, label: RESTART_LABEL })
    else cancelTimer = options.setTimer(words, left)
  }

  return {
    /** A downloaded version Restart to Update installs. */
    restart(version: string) {
      if (offer?.action === 'restart' && offer.version === version) return
      since = options.now()
      show({ version, action: 'restart', label: null })
      words()
    },

    /** A newer version a .deb install has to download and install itself. */
    download(version: string) {
      if (offer?.action === 'download' && offer.version === version) return
      cancelTimer?.()
      cancelTimer = null
      show({ version, action: 'download', label: DOWNLOAD_LABEL })
    },

    /** The computer woke: timers don't count sleep, so the day may be up already. */
    resumed: words,

    current: () => offer,
  }
}
