import { expect, test } from '@playwright/test'

test.describe('Compare versions', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('flips all 5 versions with buttons and arrow keys without changing height', async ({
    page,
  }) => {
    const root = page.locator('[data-versions]')
    const stage = root.locator('.v-stage')
    const activeLabel = () => root.locator('[data-v-label][data-active="true"]')

    await expect(activeLabel()).toHaveText('3 of 5 · Tighter hierarchy')
    const initial = await stage.boundingBox()
    if (!initial) throw new Error('missing versions stage')

    const next = root.getByRole('button', { name: 'Next version' })
    const prev = root.getByRole('button', { name: 'Previous version' })

    const expected = [
      '4 of 5 · Compact row',
      '5 of 5 · Split layout',
      '1 of 5 · Original',
      '2 of 5 · Editorial',
      '3 of 5 · Tighter hierarchy',
    ]

    for (const label of expected) {
      await next.click()
      await expect(activeLabel()).toHaveText(label)
      const box = await stage.boundingBox()
      if (!box) throw new Error('missing stage box')
      expect(Math.abs(box.height - initial.height)).toBeLessThan(0.5)
    }

    await prev.focus()
    await page.keyboard.press('ArrowLeft')
    await expect(activeLabel()).toHaveText('2 of 5 · Editorial')
    await page.keyboard.press('ArrowRight')
    await expect(activeLabel()).toHaveText('3 of 5 · Tighter hierarchy')
  })

  test('Use this collapses to 1 file changed with Undo, and Discard / Esc resets cleanly', async ({
    page,
  }) => {
    const root = page.locator('[data-versions]')
    const activeLabel = () => root.locator('[data-v-label][data-active="true"]')
    const initial = await root.boundingBox()
    if (!initial) throw new Error('missing versions root')

    await root.getByRole('button', { name: 'Next version' }).click()
    await expect(activeLabel()).toHaveText('4 of 5 · Compact row')

    await root.getByRole('button', { name: 'Use this' }).click()
    await expect(root).toHaveAttribute('data-state', 'kept')
    await expect(root.locator('[data-v-kept]')).toContainText('1 file changed')
    await expect(root.getByRole('button', { name: 'Undo' })).toBeFocused()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    await root.getByRole('button', { name: 'Undo' }).click()
    await expect(root).toHaveAttribute('data-state', 'compare')
    await expect(activeLabel()).toHaveText('4 of 5 · Compact row')
    await expect(root.getByRole('button', { name: 'Use this' })).toBeFocused()

    await root.getByRole('button', { name: 'Discard versions' }).click()
    await expect(root).toHaveAttribute('data-state', 'discarded')
    await expect(root.locator('[data-v-discarded]')).toContainText('Original restored')
    await expect(root.getByRole('button', { name: 'Compare again' })).toBeFocused()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    await root.getByRole('button', { name: 'Compare again' }).click()
    await expect(root).toHaveAttribute('data-state', 'compare')
    await expect(activeLabel()).toHaveText('1 of 5 · Original')
    await expect(root.getByRole('button', { name: 'Next version' })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(root).toHaveAttribute('data-state', 'discarded')
  })

  test('is inert while the page demo is active', async ({ page }) => {
    const root = page.locator('[data-versions]')
    const barWrap = root.locator('[data-v-bar-wrap]')

    await expect(barWrap).not.toHaveAttribute('inert', '')
    await page.getByRole('button', { name: 'Try it now' }).click()
    await expect(page.locator('[data-page]')).toHaveClass(/is-demo/)
    await expect(barWrap).toHaveAttribute('inert', '')

    await page.keyboard.press('Escape')
    await expect(page.locator('[data-demo]')).toHaveAttribute('data-state', 'closed')
    await expect(barWrap).not.toHaveAttribute('inert', '')
  })

  test('stays stable with zero horizontal overflow at 390px mobile across all bar states', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 390, height: 844 })
    const root = page.locator('[data-versions]')
    const initial = await root.boundingBox()
    if (!initial) throw new Error('missing versions root')

    const next = root.getByRole('button', { name: 'Next version' })
    for (let i = 0; i < 5; i++) {
      await next.click()
      const box = await root.boundingBox()
      if (!box) throw new Error('missing root box')
      expect(Math.abs(box.height - initial.height)).toBeLessThan(0.5)
    }

    await root.getByRole('button', { name: 'Use this' }).click()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    await root.getByRole('button', { name: 'Undo' }).click()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    await root.getByRole('button', { name: 'Discard versions' }).click()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    await root.getByRole('button', { name: 'Compare again' }).click()
    expect(Math.abs(((await root.boundingBox())?.height ?? 0) - initial.height)).toBeLessThan(0.5)

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  })
})

test.describe('v1 sections, stages, and docs anchors', () => {
  test('renders the 10 section headings in order and all StepUI stages fit at 390px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')

    const headings = await page.locator('main > section > h2').allInnerTexts()
    expect(headings).toEqual([
      'How it works',
      'Compare versions',
      'On the iPhone',
      'The agent examines its work',
      'Show the agent how it moves',
      'Design on a canvas',
      'You decide what it does',
      'Bring your own agent',
      'Questions',
      'Tell us what to fix',
    ])

    for (const kind of ['check', 'ask', 'undo', 'terminal']) {
      const fits = await page.locator(`.stage[data-kind="${kind}"]`).evaluate((stage) => {
        const outer = stage.getBoundingClientRect()
        const inner = (
          stage.querySelector('.check-scene, .panel, .term') as HTMLElement
        ).getBoundingClientRect()
        return (
          inner.top >= outer.top - 0.5 &&
          inner.left >= outer.left - 0.5 &&
          inner.right <= outer.right + 0.5 &&
          inner.bottom <= outer.bottom + 0.5
        )
      })
      expect(fits, kind).toBe(true)
    }

    // Auto/Ask text pills replace the old shield icon
    await expect(page.locator('[data-kind="describe"] .mode.is-auto')).toHaveText('Auto')
    await expect(page.locator('[data-kind="ask"] .mode')).toHaveText('Ask')
    await expect(page.locator('[data-kind="check"] .presence')).toContainText('Checked Mobile')
    await expect(page.locator('[data-kind="undo"] .badge')).toHaveText('Undone')
    await expect(page.locator('[data-kind="terminal"]')).toContainText('gui_selection')
  })

  test('links from the home page to #iphone and #other-agents resolve in /docs', async ({
    page,
  }) => {
    await page.goto('/')
    await expect(page.locator('a[href="/docs#iphone"]')).toBeVisible()
    await expect(page.locator('a[href="/docs#other-agents"]')).toBeVisible()

    await page.goto('/docs')
    await expect(page.locator('h2#iphone')).toBeVisible()
    await expect(page.locator('h2#other-agents')).toBeVisible()
    await expect(page.locator('main')).toContainText('turn design mode on, double-click')
    await expect(page.locator('main')).toContainText('Auto/Ask pill')
    await expect(page.locator('main')).not.toContainText('shield button')
  })
})
