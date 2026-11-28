export interface MessageBox {
  message: string
  detail: string
  buttons?: string[]
  defaultId?: number
  cancelId?: number
}

export interface MoveToApplicationsOptions {
  /** A Mac official build run from somewhere other than the Applications folder */
  outside(): boolean
  /** The user said Not Now before (prefs.ts) */
  declined(): boolean
  decline(): void
  /** A Gui window has the keyboard, so a dialog goes with what the user is looking at. */
  focused(): boolean
  dialog: { showMessageBox(box: MessageBox): Promise<{ response: number }> }
  /**
   * Moves Gui to the Applications folder (`app.moveToApplicationsFolder`), which then quits
   * and opens the moved copy. False when it didn't move; throws when it failed.
   */
  move(): boolean
}

/** What an update needs, everywhere Gui says it (update-prompts.ts too) */
export const NOT_IN_APPLICATIONS =
  'To update, Gui needs to be in your Applications folder. Moving it there restarts Gui.'

const LAUNCH: MessageBox = {
  message: 'Move Gui to your Applications folder?',
  detail: 'Gui can update itself only from there. Moving it restarts Gui.',
}

/**
 * When Gui offers to move itself to the Applications folder: Squirrel.Mac can't install an
 * update into a copy run from the disk image or from Downloads. `updates.ts` wires it up.
 *
 * - Once the first window is showing and has the keyboard, never before; not again after the
 *   user says Not Now.
 * - Again when an update is found, even after Not Now, since that's when it matters.
 * - Asked on its own at most once a launch, and only while a Gui window has the keyboard, so
 *   it never pops up over another app. By hand (`offer`: Check for Updates…, Restart to
 *   Update) it's always asked.
 */
export function moveToApplications(options: MoveToApplicationsOptions) {
  const { dialog } = options
  /** It has been asked this launch. */
  let asked = false
  /** What to ask once a Gui window has the keyboard */
  let pending: MessageBox | null = null

  async function ask(box: MessageBox) {
    asked = true
    pending = null
    const { response } = await dialog.showMessageBox({
      ...box,
      buttons: ['Move', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response !== 0) {
      options.decline()
      return
    }
    let failure: Error | null = null
    try {
      if (options.move()) return
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    const todo = 'Drag Gui into your Applications folder in Finder, then open it from there.'
    await dialog.showMessageBox({
      message: 'Gui couldn’t move to your Applications folder',
      detail: failure ? `${todo}\n\n${failure.message}` : todo,
    })
  }

  /** Asks once a Gui window has the keyboard, unless it has been asked this launch. */
  function soon(box: MessageBox) {
    if (asked || !options.outside()) return
    pending = box
    windowFocused()
  }

  function windowFocused() {
    if (!pending || asked || !options.focused()) return
    void ask(pending)
  }

  return {
    /** The first window is showing. */
    firstWindow() {
      if (options.declined()) return
      soon(LAUNCH)
    },

    /** A check found a version that can't be installed from here. */
    updateFound(version: string) {
      soon({ message: `Gui ${version} is available`, detail: NOT_IN_APPLICATIONS })
    },

    /** A Gui window got the keyboard. */
    windowFocused,

    /** The user asked for the update by hand: says why it can't install, and offers the move. */
    async offer(message: string) {
      if (!options.outside()) return
      await ask({ message, detail: NOT_IN_APPLICATIONS })
    },
  }
}
