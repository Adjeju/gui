import { Fragment, useEffect, useRef } from 'react'
import { FOCUS_BAR_HEIGHT, TOOLBAR_HEIGHT } from '../../../shared/layout'
import type { WindowState } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Button } from '../lib/ui'
import { useWindowState } from '../lib/use-window-state'
import { Canvas, DeveloperToolsBanner, EnvBanner } from './canvas'
import { Drawer } from './drawer'
import { PreviewFind } from './find-bar'
import { useLayoutMorphs, useLayoutSlide, useSidebarSlides } from './layout-morph'
import { ShortcutsSheet } from './shortcuts-sheet'
import { TabStrip } from './tab-strip'
import { focusAddressBar, PreviewAgentPill, Toolbar } from './toolbar'

export function App() {
  const state = useWindowState()
  const focusMode = state?.focusMode ?? false
  const sheet = state?.shortcutsOpen ?? false
  const bars = useRef<HTMLDivElement>(null)
  const morphs = useRef<HTMLDivElement>(null)
  // Focus mode slides the tab strip and the toolbar up out of the window as the preview grows
  // into their room, fading; out of it they come back the same way.
  const leaving = useLayoutSlide(!focusMode, bars, {
    edge: 'top',
    keep: FOCUS_BAR_HEIGHT,
    fade: true,
  })
  useLayoutMorphs(morphs, state?.activeTab ?? null, {
    agentActive: state?.preview.agent !== null && state?.preview.agent !== undefined,
    agentViewport: state?.preview.agentViewport ?? false,
  })
  // The bars' content moves over with the chat sidebar as it slides in and out, where main
  // places it (useSidebarBar in the toolbar and the tab row).
  useSidebarSlides(state?.activeTab ?? null)
  // Here rather than in the toolbar, which may only be on its way.
  useEffect(
    () =>
      gui.onCommand((command) => {
        if (command === 'focusAddress') focusAddressBar()
      }),
    [],
  )
  // ⇧R shows or hides the rulers (app/rulers.tsx); in the page, its preload hears it. Never
  // from a field that takes typing: a capital R there types.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'R' || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey)
        return
      if (event.repeat || event.isComposing || event.defaultPrevented) return
      if (takesTyping(document.activeElement)) return
      event.preventDefault()
      gui.toggleRulers()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  // Esc ends focus mode here; on the page, main sees it first (tab.ts). The sheet's own Esc
  // only closes the sheet.
  useEffect(() => {
    if (!focusMode || sheet) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) gui.setFocusMode(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [focusMode, sheet])

  return (
    // Clipped, never scrolled: the drawer and the bars slide in from past the window's edges,
    // and focusing something in them on the way must not scroll the whole window to it.
    <div
      className="relative flex h-dvh flex-col overflow-clip bg-canvas"
      // The chat sidebar (its own view, from main) runs beside the chrome.
      style={{
        paddingLeft: state?.sidebarSide === 'left' ? state.sidebarWidth || undefined : undefined,
        paddingRight: state?.sidebarSide === 'right' ? state.sidebarWidth || undefined : undefined,
      }}
    >
      {/* The preview's layout morphs: over the canvas, under the bars and the drawer. It's the
          canvas's own content moving, not chrome, so it takes the layer below chrome's: the
          bars and the drawer slide over the snapshot as they would over the preview. */}
      <div ref={morphs} aria-hidden="true" className="pointer-events-none fixed inset-0 z-sticky" />
      {!state ? (
        <div className="drag h-dvh bg-surface" />
      ) : (
        <>
          {/* The page's title for a screen reader; the start screen has its own. */}
          {(state.project || state.board) && (
            <h1 className="sr-only">{state.project?.name ?? state.board?.name}</h1>
          )}
          {focusMode && <FocusBar state={state} />}
          {/* Focus mode hides the bars rather than unmounting them, so they come back as they were. */}
          <div
            ref={bars}
            className={cn(
              'z-chrome shrink-0',
              focusMode && leaving ? 'absolute inset-x-0 top-0' : 'relative',
              focusMode && !leaving && 'hidden',
            )}
          >
            <TabStrip state={state} />
            {/* Keyed by tab, so each tab's project gets its own toolbar, canvas and drawer. */}
            <Fragment key={state.activeTab}>
              {state.project && <Toolbar state={state} />}
              {/* Outside the canvas, so the preview is laid out below it. Keyed so a dismissal is per project. */}
              <DeveloperToolsBanner state={state} />
              <EnvBanner key={state.project?.root} state={state} />
              {/* Edit → Find in the preview (⌘F), above it as in Safari. */}
              {state.project && <PreviewFind state={state} />}
            </Fragment>
          </div>
          {!state.project && state.tabs.length === 1 && (
            <div
              aria-hidden="true"
              className="drag absolute inset-x-0 top-0 z-chrome"
              style={{ height: TOOLBAR_HEIGHT }}
            />
          )}
          <Fragment key={state.activeTab}>
            <Canvas state={state} />
            <Drawer state={state} />
          </Fragment>
          <ShortcutsSheet open={sheet} />
          {/* The bars run under the chat sidebar to slide with it, and they drag the window.
              macOS takes this page's drag areas as the window's, over the sidebar's own view,
              so its buttons would drag instead of click. This keeps that strip out of them.
              Last, so it's drawn after the bars and cuts its hole in their drag area. */}
          {state.sidebarWidth > 0 && (
            <div
              aria-hidden="true"
              className={cn(
                'no-drag absolute inset-y-0 z-chrome',
                state.sidebarSide === 'left' ? 'left-0' : 'right-0',
              )}
              style={{ width: state.sidebarWidth }}
            />
          )}
        </>
      )}
    </div>
  )
}

/**
 * Focus mode's title bar, all that shows above the preview: room for the traffic lights, a
 * place to drag the window by, the project's name, and the way out (also ⌘\ or Esc).
 */
function FocusBar({ state }: { state: WindowState }) {
  const { agent, frame, target } = state.preview
  const agentEdge = agent !== null && !frame && target === 'web'
  return (
    <header
      data-agent-active={agentEdge ? '' : undefined}
      className={cn(
        'drag relative z-chrome flex shrink-0 items-center gap-2 border-b-hairline border-line bg-surface pr-2 transition-colors duration-(--motion-pop)',
        agentEdge && 'preview-agent-bar',
        state.trafficLights ? 'pl-20' : 'pl-3',
      )}
      style={{ height: FOCUS_BAR_HEIGHT }}
    >
      {/* After the traffic lights, left-aligned like every other title in Gui */}
      <p className="pointer-events-none min-w-0 flex-1 truncate text-caption font-medium text-subtle">
        {state.project?.name}
      </p>
      {agent && <PreviewAgentPill agent={agent} />}
      <Button
        variant="ghost"
        size="sm"
        shortcut="focusMode"
        keys
        onClick={() => gui.setFocusMode(false)}
      >
        Exit focus mode
      </Button>
    </header>
  )
}

/** A text field, a select, or editable content: typing goes there, not to shortcuts. */
function takesTyping(el: Element | null) {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLSelectElement) return true
  return (
    el instanceof HTMLInputElement &&
    !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(el.type)
  )
}
