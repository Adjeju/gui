import { describe, expect, test } from 'bun:test'
import {
  type MessageBox,
  moveToApplications,
  NOT_IN_APPLICATIONS,
} from '../src/main/move-to-applications'

const LAUNCH = 'Move Gui to your Applications folder?'
const COULD_NOT = 'Gui couldn’t move to your Applications folder'
const DRAG = 'Drag Gui into your Applications folder in Finder, then open it from there.'

/** Lets every promise callback that's ready run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The prompt over a fake dialog, prefs and move. `answer` is the button the user picks. */
function setup({ outside = true, declined = false, focused = true } = {}) {
  const shown: MessageBox[] = []
  const state = {
    outside,
    declined,
    focused,
    /** 0: Move, 1: Not Now */
    answer: 0,
    moves: 0,
    /** What the move does: true it moves, false it didn't, an Error it throws */
    moveResult: true as boolean | Error,
  }
  const prompt = moveToApplications({
    outside: () => state.outside,
    declined: () => state.declined,
    decline: () => {
      state.declined = true
    },
    focused: () => state.focused,
    dialog: {
      showMessageBox(box) {
        shown.push(box)
        return Promise.resolve({ response: box.buttons ? state.answer : 0 })
      },
    },
    move() {
      state.moves++
      if (state.moveResult instanceof Error) throw state.moveResult
      return state.moveResult
    },
  })
  const messages = () => shown.map((box) => box.message)
  return { prompt, shown, messages, state }
}

describe('at launch, outside the Applications folder', () => {
  test('asks once the first window shows, with Move and Not Now', async () => {
    const { prompt, shown } = setup()
    prompt.firstWindow()
    await settle()
    expect(shown).toEqual([
      {
        message: LAUNCH,
        detail: 'Gui can update itself only from there. Moving it restarts Gui.',
        buttons: ['Move', 'Not Now'],
        defaultId: 0,
        cancelId: 1,
      },
    ])
  })

  test('Move moves it', async () => {
    const { prompt, shown, state } = setup()
    prompt.firstWindow()
    await settle()
    expect(state.moves).toBe(1)
    expect(shown).toHaveLength(1)
  })

  test('Not Now is remembered, and the next launch doesn’t ask', async () => {
    const first = setup()
    first.state.answer = 1
    first.prompt.firstWindow()
    await settle()
    expect(first.state.declined).toBe(true)
    expect(first.state.moves).toBe(0)

    const next = setup({ declined: true })
    next.prompt.firstWindow()
    await settle()
    expect(next.shown).toEqual([])
  })

  test('waits for a Gui window to have the keyboard: never over another app', async () => {
    const { prompt, messages, state } = setup({ focused: false })
    prompt.firstWindow()
    await settle()
    expect(messages()).toEqual([])
    state.focused = true
    prompt.windowFocused()
    await settle()
    expect(messages()).toEqual([LAUNCH])
  })

  test('asks once a launch', async () => {
    const { prompt, messages, state } = setup()
    state.answer = 1
    prompt.firstWindow()
    prompt.firstWindow()
    prompt.windowFocused()
    await settle()
    prompt.windowFocused()
    await settle()
    expect(messages()).toEqual([LAUNCH])
  })
})

describe('when an update is found', () => {
  test('asks again after Not Now, saying what the update needs', async () => {
    const { prompt, shown, state } = setup({ declined: true })
    prompt.firstWindow()
    prompt.updateFound('1.1.0')
    await settle()
    expect(shown.map(({ message, detail }) => ({ message, detail }))).toEqual([
      { message: 'Gui 1.1.0 is available', detail: NOT_IN_APPLICATIONS },
    ])
    expect(state.moves).toBe(1)
  })

  test('not when it was already asked this launch', async () => {
    const { prompt, messages, state } = setup()
    state.answer = 1
    prompt.firstWindow()
    await settle()
    prompt.updateFound('1.1.0')
    prompt.updateFound('1.2.0')
    await settle()
    expect(messages()).toEqual([LAUNCH])
  })

  test('found before a window has the keyboard: the update’s words win', async () => {
    const { prompt, messages, state } = setup({ focused: false })
    prompt.firstWindow()
    prompt.updateFound('1.1.0')
    state.focused = true
    prompt.windowFocused()
    await settle()
    expect(messages()).toEqual(['Gui 1.1.0 is available'])
  })
})

describe('by hand (Check for Updates…, Restart to Update)', () => {
  test('always asks, even after Not Now and after asking this launch', async () => {
    const { prompt, messages, state } = setup({ declined: true })
    state.answer = 1
    prompt.updateFound('1.1.0')
    await settle()
    await prompt.offer('Gui 1.1.0 is available')
    expect(messages()).toEqual(['Gui 1.1.0 is available', 'Gui 1.1.0 is available'])
  })
})

describe('a move that fails', () => {
  test('says so plainly, with what the user can do', async () => {
    const { prompt, shown, state } = setup()
    state.moveResult = new Error('The operation couldn’t be completed.')
    await prompt.offer('Gui 1.1.0 is available')
    expect(shown.at(-1)).toEqual({
      message: COULD_NOT,
      detail: `${DRAG}\n\nThe operation couldn’t be completed.`,
    })
  })

  test('one that doesn’t happen says so too', async () => {
    const { prompt, shown, state } = setup()
    state.moveResult = false
    await prompt.offer('Gui 1.1.0 is available')
    expect(shown.at(-1)).toEqual({ message: COULD_NOT, detail: DRAG })
  })
})

describe('never', () => {
  test('in the Applications folder, or in a build from source (`outside` is false)', async () => {
    const { prompt, shown } = setup({ outside: false })
    prompt.firstWindow()
    prompt.updateFound('1.1.0')
    prompt.windowFocused()
    await prompt.offer('Gui 1.1.0 is available')
    await settle()
    expect(shown).toEqual([])
  })
})
