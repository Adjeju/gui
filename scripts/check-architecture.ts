import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'

const root = resolve(import.meta.dirname, '..')
const source = join(root, 'src')
const files: string[] = []
function collect(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) collect(path)
    else if (/\.tsx?$/.test(entry.name)) files.push(path)
  }
}
collect(source)
const graph = new Map<string, Set<string>>()
const failures: string[] = []
const name = (path: string) => relative(root, path)

function resolveLocal(from: string, specifier: string) {
  if (!specifier.startsWith('.')) return null
  const base = resolve(dirname(from), specifier)
  return (
    [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')].find(
      (path) => /\.tsx?$/.test(path) && existsSync(path),
    ) ?? null
  )
}
function layer(path: string) {
  return relative(source, path).split(sep)[0]
}
function edge(from: string, specifier: string, runtime: boolean) {
  const target = resolveLocal(from, specifier)
  const owner = layer(from)
  if (owner === 'shared' && /^(electron|react)(\/|$)/.test(specifier))
    failures.push(`${name(from)} imports platform/UI package ${specifier}`)
  if (!target) return
  const destination = layer(target)
  if (
    (owner === 'shared' && destination !== 'shared') ||
    (owner === 'renderer' && ['main', 'preload'].includes(destination)) ||
    (owner === 'main' && ['renderer', 'preload'].includes(destination)) ||
    (owner === 'preload' && ['main', 'renderer'].includes(destination))
  )
    failures.push(`${name(from)} crosses the ${owner} → ${destination} boundary: ${name(target)}`)
  if (runtime) graph.get(from)?.add(target)
  if (runtime && /\/chat\/(store|versions-state)\.ts$/.test(from) && target.endsWith('.tsx'))
    failures.push(`${name(from)} loads a UI component module: ${name(target)}`)
}

// Parse TypeScript syntax rather than matching import text: `import type`, mixed named
// imports, reexports, dynamic imports, and import() types have different runtime effects.
function inspect(from: string, value: unknown) {
  if (!value || typeof value !== 'object') return
  const node = value as Record<string, unknown>
  const type = node.type
  const literal = (value: unknown): string | null => {
    if (!value || typeof value !== 'object') return null
    const text = (value as { value?: unknown }).value
    return typeof text === 'string' ? text : null
  }
  if (
    type === 'ImportDeclaration' ||
    type === 'ExportNamedDeclaration' ||
    type === 'ExportAllDeclaration'
  ) {
    const specifier = literal(node.source)
    if (specifier) {
      const items = node.specifiers as
        | Array<{ importKind?: string; exportKind?: string }>
        | undefined
      const allTypes =
        Boolean(items?.length) &&
        items?.every((item) => item.importKind === 'type' || item.exportKind === 'type')
      edge(from, specifier, node.importKind !== 'type' && node.exportKind !== 'type' && !allTypes)
    }
  } else if (type === 'ImportExpression') {
    const specifier = literal(node.source)
    if (specifier) edge(from, specifier, true)
  } else if (type === 'TSImportType') {
    const specifier = literal(node.argument)
    if (specifier) edge(from, specifier, false)
  } else if (type === 'CallExpression') {
    const callee = node.callee as { type?: string; name?: string } | undefined
    if (callee?.type === 'Import' || (callee?.type === 'Identifier' && callee.name === 'require')) {
      const specifier = literal((node.arguments as unknown[] | undefined)?.[0])
      if (specifier) edge(from, specifier, true)
    }
  }
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue
    if (Array.isArray(child)) for (const item of child) inspect(from, item)
    else if (typeof child === 'object') inspect(from, child)
  }
}
function browserClipboard(file: string, node: unknown): void {
  if (!node || typeof node !== 'object') return
  const ast = node as {
    type?: string
    computed?: boolean
    name?: string
    property?: { type?: string; name?: string }
    object?: unknown
    expression?: unknown
    loc?: { start: { line: number } }
  }
  const peeled =
    ast.type === 'ChainExpression' ||
    ast.type === 'ParenthesizedExpression' ||
    ast.type === 'TSAsExpression' ||
    ast.type === 'TSNonNullExpression' ||
    ast.type === 'TSSatisfiesExpression'
      ? ast.expression
      : node
  const member = peeled as typeof ast
  const property =
    (member.type === 'MemberExpression' || member.type === 'OptionalMemberExpression') &&
    !member.computed &&
    member.property?.type === 'Identifier'
      ? member.property.name
      : null
  if (property === 'clipboard' && reachesNavigator(member.object))
    failures.push(
      `${name(file)}:${member.loc?.start.line ?? '?'} uses navigator.clipboard; copy from the main process with Electron's clipboard, so the text does not have to enter the renderer`,
    )
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue
    if (Array.isArray(child)) for (const item of child) browserClipboard(file, item)
    else browserClipboard(file, child)
  }
}

function reachesNavigator(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const ast = node as {
    type?: string
    name?: string
    computed?: boolean
    property?: { type?: string; name?: string }
    expression?: unknown
  }
  if (
    ast.type === 'ChainExpression' ||
    ast.type === 'ParenthesizedExpression' ||
    ast.type === 'TSAsExpression' ||
    ast.type === 'TSNonNullExpression' ||
    ast.type === 'TSSatisfiesExpression'
  )
    return reachesNavigator(ast.expression)
  if (ast.type === 'Identifier') return ast.name === 'navigator'
  return (
    (ast.type === 'MemberExpression' || ast.type === 'OptionalMemberExpression') &&
    !ast.computed &&
    ast.property?.type === 'Identifier' &&
    ast.property.name === 'navigator'
  )
}

const processFile = join(source, 'main', 'process.ts')

function memberName(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null
  const ast = node as {
    type?: string
    computed?: boolean
    property?: { type?: string; name?: string }
  }
  if (
    (ast.type !== 'MemberExpression' && ast.type !== 'OptionalMemberExpression') ||
    ast.computed ||
    ast.property?.type !== 'Identifier'
  )
    return null
  return ast.property.name ?? null
}

function expressionOf(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node
  const ast = node as { type?: string; expression?: unknown }
  if (
    ast.type === 'ChainExpression' ||
    ast.type === 'ParenthesizedExpression' ||
    ast.type === 'TSAsExpression' ||
    ast.type === 'TSNonNullExpression' ||
    ast.type === 'TSSatisfiesExpression'
  )
    return expressionOf(ast.expression)
  return node
}

function closesChildStdin(callee: unknown): boolean {
  const call = expressionOf(callee)
  const method = memberName(call)
  if (method !== 'end' && method !== 'write') return false
  return memberName(expressionOf((call as { object?: unknown }).object)) === 'stdin'
}

function childStdin(file: string, node: unknown): void {
  if (file === processFile || !node || typeof node !== 'object') return
  const ast = node as { type?: string; callee?: unknown; loc?: { start: { line: number } } }
  if (
    (ast.type === 'CallExpression' || ast.type === 'OptionalCallExpression') &&
    closesChildStdin(ast.callee)
  )
    failures.push(
      `${name(file)}:${ast.loc?.start.line ?? '?'} closes or writes a child's stdin itself; use endInput in src/main/process.ts so an early exit is not an uncaught EPIPE`,
    )
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue
    if (Array.isArray(child)) for (const item of child) childStdin(file, item)
    else childStdin(file, child)
  }
}

const MAC_WORDING = /\b(?:this|your|the) Mac\b|Reveal in Finder/i
const MAC_KEYS = /[⌘⌥⌃⇧↵↩⌫⌦⇥]/
const platformFile = join(source, 'shared', 'platform.ts')
const shortcutsFile = join(source, 'shared', 'shortcuts.ts')

function copyText(node: { type?: string; value?: unknown }): string | null {
  if ((node.type === 'StringLiteral' || node.type === 'JSXText') && typeof node.value === 'string')
    return node.value
  if (node.type === 'TemplateElement' && node.value && typeof node.value === 'object') {
    const cooked = (node.value as { cooked?: unknown }).cooked
    return typeof cooked === 'string' ? cooked : null
  }
  return null
}

function macCopy(file: string, node: unknown): void {
  if (!node || typeof node !== 'object') return
  const ast = node as { type?: string; value?: unknown; loc?: { start: { line: number } } }
  const text = copyText(ast)
  if (text) {
    const at = `${name(file)}:${ast.loc?.start.line ?? '?'}`
    if (file !== platformFile && MAC_WORDING.test(text))
      failures.push(
        `${at} says "Mac" or "Finder" to the user; use THIS_COMPUTER, YOUR_COMPUTER, or REVEAL_IN_FILES from src/shared/platform.ts`,
      )
    if (file !== shortcutsFile && MAC_KEYS.test(text))
      failures.push(
        `${at} draws a Mac key glyph; use acceleratorKeys or shortcutText from src/shared/shortcuts.ts`,
      )
  }
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue
    if (Array.isArray(child)) for (const item of child) macCopy(file, item)
    else macCopy(file, child)
  }
}

for (const file of files) graph.set(file, new Set())
const atomicFile = join(source, 'main', 'atomic-file.ts')
const fsModule = /^(?:node:)?fs(?:\/promises)?$/

// `rename` / `renameSync` throw EPERM, EACCES, or EBUSY on Windows while a reader or scanner
// holds the file. replaceFile and replaceFileSync retry those; every other module goes through them.
function ownRenames(file: string, node: unknown) {
  if (file === atomicFile || !node || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (record.type === 'ImportDeclaration') {
    const specifier = (record.source as { value?: unknown } | undefined)?.value
    const items = record.specifiers as Array<Record<string, unknown>> | undefined
    if (typeof specifier === 'string' && fsModule.test(specifier)) {
      for (const item of items ?? []) {
        if (item.type !== 'ImportSpecifier' || item.importKind === 'type') continue
        const imported = item.imported as { type?: string; name?: string; value?: unknown }
        const importedName = imported?.type === 'Identifier' ? imported.name : imported?.value
        if (importedName !== 'rename' && importedName !== 'renameSync') continue
        const line = (record.loc as { start?: { line?: number } } | undefined)?.start?.line ?? '?'
        failures.push(
          `${name(file)}:${line} imports ${importedName} from '${specifier}'; move files with replaceFile or replaceFileSync in src/main/atomic-file.ts (pass sync: true when the rename must not yield)`,
        )
      }
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue
    if (Array.isArray(child)) for (const item of child) ownRenames(file, item)
    else if (typeof child === 'object') ownRenames(file, child)
  }
}

for (const file of files) {
  const tree = parse(readFileSync(file, 'utf8'), {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  })
  inspect(file, tree.program)
  browserClipboard(file, tree.program)
  childStdin(file, tree.program)
  macCopy(file, tree.program)
  ownRenames(file, tree.program)
}

const visited = new Set<string>()
const active = new Set<string>()
const stack: string[] = []
function visit(file: string) {
  if (active.has(file)) {
    failures.push(
      `Runtime import cycle: ${[...stack.slice(stack.indexOf(file)), file].map(name).join(' → ')}`,
    )
    return
  }
  if (visited.has(file)) return
  visited.add(file)
  active.add(file)
  stack.push(file)
  for (const dependency of graph.get(file) ?? []) visit(dependency)
  stack.pop()
  active.delete(file)
}
for (const file of files) visit(file)

const processModule = processFile
for (const file of files) {
  if (file === processModule) continue
  const contents = readFileSync(file, 'utf8')
  if (
    /from ['"]node:child_process['"]/.test(contents) ||
    /from ['"]child_process['"]/.test(contents)
  )
    failures.push(
      `${name(file)} imports child_process; spawn and exec go through src/main/process.ts`,
    )
  if (/^import (?!type )[^'"]*from ['"]node-pty['"]/m.test(contents))
    failures.push(
      `${name(file)} starts PTYs itself; they go through spawnPty in src/main/process.ts`,
    )
  if (/shell\.open(External|Path)\(/.test(contents) && !file.endsWith(`${sep}desktop-open.ts`))
    failures.push(
      `${name(file)} opens a link or file with Electron's shell; use src/main/desktop-open.ts, which keeps the AppImage's env out on Linux`,
    )
  if (contents.includes('DOM.getNodeForLocation') && !file.endsWith(`${sep}inspector.ts`))
    failures.push(`${name(file)} looks up nodes by location; that stays in inspector.ts`)
}

const specs: string[] = []
function collectSpecs(directory: string) {
  if (!existsSync(directory)) return
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'fixtures' || entry.name === 'node_modules') continue
      collectSpecs(path)
    } else if (entry.name.endsWith('.spec.ts')) specs.push(path)
  }
}
collectSpecs(join(root, 'e2e'))
for (const file of specs) {
  const contents = readFileSync(file, 'utf8')
  if (contents.includes('waitForTimeout'))
    failures.push(
      `${name(file)} uses waitForTimeout; wait for a condition (e2e/helpers/env.ts waitFor) or see .cursor/skills/e2e-motion`,
    )
}

if (failures.length) {
  for (const failure of new Set(failures)) console.error(failure)
  process.exitCode = 1
} else
  console.log(
    `Architecture boundaries, spawn, renderer clipboard, child stdin, Mac wording, file renames, e2e waits, and runtime import cycles checked across ${files.length} TypeScript modules and ${specs.length} e2e specs.`,
  )
