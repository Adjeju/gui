import { afterAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ariaShortcut } from '../src/shared/shortcuts'
import type { ChatMeta } from '../src/shared/types'

// The renderer's modules reach for `window.gui` as they load; provide a minimal stand-in.
const realWindow = globalThis.window
globalThis.window = {
  gui: { setAutoApprove: () => {}, getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})

const { AutoToggle } = await import('../src/renderer/src/chat/auto-toggle')

function meta(overrides: Partial<ChatMeta>): ChatMeta {
  return {
    agentId: 'claude',
    agentName: 'Claude',
    autoApprove: true,
    ownPermissions: false,
    ...overrides,
  } as ChatMeta
}

test('Auto mode on renders a tinted pill with a status dot, Auto text, and no icon', () => {
  const html = renderToStaticMarkup(<AutoToggle meta={meta({ autoApprove: true })} />)
  expect(html).not.toContain('aria-label=')
  expect(html).toContain('aria-pressed="true"')
  expect(html).toContain(`aria-keyshortcuts="${ariaShortcut('autoMode')}"`)
  expect(html).toContain('aria-describedby=')
  expect(html).toContain('Auto is on')
  expect(html).toContain('rounded-full')
  expect(html).toContain('bg-warning-soft')
  expect(html).toContain('border-warning/25')
  expect(html).toContain('text-warning')
  expect(html).toContain('data-auto-dot=""')
  expect(html).toContain('bg-warning"')
  expect(html).toContain('<span>Auto</span>')
  expect(html).not.toContain('<span>Ask</span>')
  expect(html).not.toContain('<svg')
  expect(html).not.toContain('sf-symbol')
})

test('Auto mode off renders a quiet Ask control with no tint, no dot, and no icon', () => {
  const html = renderToStaticMarkup(<AutoToggle meta={meta({ autoApprove: false })} />)
  expect(html).not.toContain('aria-label=')
  expect(html).toContain('aria-pressed="false"')
  expect(html).toContain(`aria-keyshortcuts="${ariaShortcut('autoMode')}"`)
  expect(html).toContain('Auto is off')
  expect(html).toContain('text-subtle')
  expect(html).toContain('border-transparent')
  expect(html).not.toContain('bg-warning-soft')
  expect(html).not.toContain('data-auto-dot')
  expect(html).toContain('<span>Ask</span>')
  expect(html).not.toContain('<span>Auto</span>')
  expect(html).not.toContain('<svg')
  expect(html).not.toContain('sf-symbol')
})

test('ownPermissions renders plain text without a toggle button or shield icon', () => {
  const html = renderToStaticMarkup(
    <AutoToggle meta={meta({ agentName: 'Amp', ownPermissions: true })} />,
  )
  expect(html).toContain('Amp&#x27;s own setting')
  expect(html).not.toContain('<button')
  expect(html).not.toContain('data-auto-dot')
  expect(html).not.toContain('<svg')
  expect(html).not.toContain('sf-symbol')
})
