import { describe, expect, test } from 'bun:test'
import { isOutsideLocation, permissionQuestion } from '../src/renderer/src/chat/permission-labels'

describe('permission card path labeling', () => {
  test('recognizes POSIX, ~, Windows drive, and UNC paths as outside the project', () => {
    expect(isOutsideLocation('/etc/hosts')).toBe(true)
    expect(isOutsideLocation('~/notes.md')).toBe(true)
    expect(isOutsideLocation('C:\\outside\\secret.txt')).toBe(true)
    expect(isOutsideLocation('c:/outside/secret.txt')).toBe(true)
    expect(isOutsideLocation('\\\\server\\share\\secret.txt')).toBe(true)
    expect(isOutsideLocation('src/app.tsx')).toBe(false)
    expect(isOutsideLocation('src\\app.tsx')).toBe(false)
    expect(isOutsideLocation('package.json')).toBe(false)
  })

  test('permissionQuestion labels outside Windows paths and inside backslashed paths', () => {
    expect(permissionQuestion('edit', ['C:\\outside\\secret.txt'])).toBe(
      'Edit a file outside the project?',
    )
    expect(permissionQuestion('edit', ['\\\\server\\share\\secret.txt'])).toBe(
      'Edit a file outside the project?',
    )
    expect(permissionQuestion('search', ['D:\\other'])).toBe('Search outside the project?')
    expect(permissionQuestion('edit', ['src\\app.tsx:42'])).toBe('Edit app.tsx?')
    expect(permissionQuestion('read', ['src\\components\\Button.tsx'])).toBe('Read Button.tsx?')
  })
})
