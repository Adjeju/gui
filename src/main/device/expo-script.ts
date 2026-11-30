/**
 * What Gui runs in an Expo app, and all it ever runs there: it reads what's under a point and
 * changes nothing. Its answers come from the app, so they're data to check (expo-answer.ts).
 */

/** When this run of the app's code began, as the app's clock has it, and where its code is from. */
export const RUN_SCRIPT = String.raw`(() => {
  const began = globalThis.__BUNDLE_START_TIME__
  const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__
  if (typeof began !== 'number' || !hook || !hook.renderers) return '{}'
  const started = globalThis.nativePerformanceNow ? Date.now() - (nativePerformanceNow() - began) : began
  for (const [id] of hook.renderers) for (const root of hook.getFiberRoots(id)) {
    let fiber = root.current
    for (let n = 0; fiber && n < 200 && !fiber._debugStack; n++) fiber = fiber.child
    const found = fiber && /\(?(http[^\s()]+):\d+:\d+\)?/.exec(String(fiber._debugStack.stack))
    if (found) return JSON.stringify({ run: began, started, bundle: found[1].slice(0, 2000) })
  }
  return '{}'
})()`

const VIEW_SCRIPT = String.raw`(x, y) => {
  const FIBERS = 60, FRAMES = 20, FILES = 60, TEXT = 300
  const HOST = 5, HOST_TEXT = 6
  const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__
  if (!hook || !hook.renderers) return '{}'
  const files = []
  const nameOf = ({ type }) => {
    if (!type) return null
    const name = typeof type === 'string' ? type
      : type.displayName || type.name
        || (type.render && (type.render.displayName || type.render.name))
        || (type.type && (type.type.displayName || type.type.name))
    return typeof name === 'string' ? name.slice(0, 100) : null
  }
  // Where an element was written: the call sites, innermost first. 'whole' is down to React's own.
  const framesOf = (error) => {
    const at = []
    let whole = false
    for (const line of String((error && error.stack) || '').split('\n')) {
      if (/react[-_]stack[-_]bottom[-_]frame/.test(line)) { whole = true; break }
      const m = /^\s*at (?:.*? \()?(http[^\s()]+):(\d+):(\d+)\)?$/.exec(line)
      if (!m || at.length >= FRAMES) continue
      let file = files.indexOf(m[1])
      if (file < 0 && files.length < FILES && m[1].length < 2000) file = files.push(m[1]) - 1
      at.push([file, +m[2], +m[3]])
    }
    return { at, whole }
  }
  const each = (value, found, depth) => {
    if (!value || typeof value !== 'object' || depth > 4) return null
    if (value._debugStack && found(value)) return value
    if (!Array.isArray(value)) return null
    for (let i = 0; i < value.length && i < 500; i++) {
      const got = each(value[i], found, depth + 1)
      if (got) return got
    }
    return null
  }
  // React keeps a reused fiber's first stack. The element it was last rendered from has the
  // current one, and shares its props with the fiber.
  const elementOf = (fiber) => {
    const parent = fiber.return
    if (!parent) return null
    const same = (element) => element.props === fiber.memoizedProps
    const { memoizedProps, updateQueue } = parent
    const child = each(memoizedProps && memoizedProps.children, same, 0)
    const cache = updateQueue && updateQueue.memoCache && updateQueue.memoCache.data
    return child || (cache ? each(cache, same, 0) : null)
  }
  const childOf = (fiber) => {
    const owner = fiber._debugOwner
    if (!owner || !fiber.memoizedProps) return null
    const same = (element) => element._owner === owner || element._owner === owner.alternate
    return each(fiber.memoizedProps.children, same, 0)
  }
  const boxOf = (fiber) => {
    let box = null
    const add = (host) => {
      const { node, canonical } = host.stateNode || {}
      let at = null
      if (node && globalThis.nativeFabricUIManager) at = nativeFabricUIManager.getBoundingClientRect(node, true)
      else if (canonical && canonical.publicInstance && canonical.publicInstance.getBoundingClientRect) {
        const b = canonical.publicInstance.getBoundingClientRect()
        at = [b.x, b.y, b.width, b.height]
      }
      if (!at || !(at[2] > 0) || !(at[3] > 0)) return
      box = box
        ? [Math.min(box[0], at[0]), Math.min(box[1], at[1]), Math.max(box[2], at[0] + at[2]), Math.max(box[3], at[1] + at[3])]
        : [at[0], at[1], at[0] + at[2], at[1] + at[3]]
    }
    let seen = 0
    const walk = (node) => {
      for (let n = node; n && seen < 300; n = n.sibling) {
        seen++
        if (n.tag === HOST) add(n)
        else walk(n.child)
      }
    }
    if (fiber.tag === HOST) add(fiber)
    else walk(fiber.child)
    return box && [box[0], box[1], box[2] - box[0], box[3] - box[1]]
  }
  const textOf = (fiber) => {
    let text = '', seen = 0
    const walk = (node) => {
      for (let n = node; n && seen < 300 && text.length < TEXT; n = n.sibling) {
        seen++
        if (n.tag === HOST_TEXT) text += (text ? ' ' : '') + String(n.memoizedProps)
        else walk(n.child)
      }
    }
    walk(fiber.child)
    return text.slice(0, TEXT)
  }
  const found = []
  for (const [id, renderer] of hook.renderers) {
    const at = renderer.rendererConfig && renderer.rendererConfig.getInspectorDataForViewAtPoint
    if (!at) continue
    for (const root of hook.getFiberRoots(id)) {
      let host = null
      const todo = [root.current]
      for (let n = 0; todo.length && n < 2000 && !host; n++) {
        const fiber = todo.pop()
        if (fiber.tag === HOST) host = fiber
        if (fiber.sibling) todo.push(fiber.sibling)
        if (fiber.child) todo.push(fiber.child)
      }
      const view = host && host.stateNode && host.stateNode.canonical && host.stateNode.canonical.publicInstance
      if (!view) continue
      let data = null
      at(view, x, y, (got) => { data = got })
      if (!data || !data.closestInstance) continue
      const fibers = []
      for (let fiber = data.closestInstance, n = 0; fiber && n < FIBERS; fiber = fiber.return, n++) {
        if (!fiber._debugStack) continue
        const element = elementOf(fiber)
        const child = element ? null : childOf(fiber)
        fibers.push({
          name: nameOf(fiber),
          owner: fiber._debugOwner ? nameOf(fiber._debugOwner) : null,
          current: !!element,
          frames: framesOf((element || fiber)._debugStack),
          child: child && framesOf(child._debugStack),
          box: boxOf(fiber),
          text: textOf(fiber),
        })
      }
      found.push(fibers)
    }
  }
  return JSON.stringify({ run: globalThis.__BUNDLE_START_TIME__, files, found: found.slice(0, 8) })
}`

/** Asks what's at a point of the screen, in points. */
export const viewScript = ({ x, y }: { x: number; y: number }) =>
  `(${VIEW_SCRIPT})(${Number(x)}, ${Number(y)})`
