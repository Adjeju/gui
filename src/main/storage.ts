import { lstat, readdir, realpath, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, session } from 'electron'
import type { StorageKind, StorageUsage } from '../shared/types'
import { shadowRepoName } from './checkpoints'
import { erasePhones } from './device/registry'
import { claimedHistoryFiles, historyFile } from './history'
import { recordingProjectKey } from './recordings'
import { parseRemotePreviewUrl } from './remote-url'

/** Session partition the previewed local apps run in; its cookies and storage persist. */
export const PREVIEW_PARTITION = 'persist:gui-preview'
/** Isolated session partition for remote dev servers (`gui_open_url`), separate from local apps. */
export const REMOTE_PREVIEW_PARTITION = 'persist:remote-preview'

const dirs: Record<StorageKind, () => string> = {
  chats: () => join(app.getPath('userData'), 'chats'),
  checkpoints: () => join(app.getPath('userData'), 'checkpoints'),
  previewData: () =>
    join(app.getPath('userData'), 'Partitions', PREVIEW_PARTITION.replace(/^persist:/, '')),
}

const remotePreviewDir = () =>
  join(app.getPath('userData'), 'Partitions', REMOTE_PREVIEW_PARTITION.replace(/^persist:/, ''))

async function sizeOf(path: string): Promise<number> {
  try {
    const stats = await lstat(path)
    if (!stats.isDirectory()) return stats.size
    const entries = await readdir(path)
    const sizes = await Promise.all(entries.map((entry) => sizeOf(join(path, entry))))
    return sizes.reduce((total, size) => total + size, 0)
  } catch {
    return 0
  }
}

export async function measureStorage(): Promise<StorageUsage> {
  const [chats, checkpoints, previewData, remotePreviewData, recordings] = await Promise.all([
    sizeOf(dirs.chats()),
    sizeOf(dirs.checkpoints()),
    sizeOf(dirs.previewData()),
    sizeOf(remotePreviewDir()),
    sizeOf(join(app.getPath('userData'), 'recordings')),
  ])
  return { chats: chats + recordings, checkpoints, previewData: previewData + remotePreviewData }
}

/** Removes everything in `dir` except the named entries. */
async function clearDir(dir: string, keep: Set<string>) {
  const entries = await readdir(dir).catch(() => [])
  await Promise.all(
    entries
      .filter((entry) => !keep.has(entry))
      .map((entry) => rm(join(dir, entry), { recursive: true, force: true })),
  )
}

/** Cookies, storage and service workers a revoked remote origin left in the remote preview. */
export async function clearRemoteOriginStorage(origin: string) {
  try {
    // Reject opaque or malformed strings before passing `origin` to Chromium's storage clearer.
    const parsed = parseRemotePreviewUrl(origin)
    if (parsed.origin !== origin) return
  } catch {
    return
  }
  try {
    await session.fromPartition(REMOTE_PREVIEW_PARTITION).clearStorageData({ origin })
  } catch (error) {
    console.error('[gui] could not clear storage of a revoked remote origin', error)
  }
}

/**
 * Clears one kind of stored data. Projects open in a window keep their chat history and
 * checkpoints, since their chats are live and still write to them.
 */
export async function clearStorage(kind: StorageKind, openRoots: string[]) {
  if (kind === 'previewData') {
    const preview = session.fromPartition(PREVIEW_PARTITION)
    const remotePreview = session.fromPartition(REMOTE_PREVIEW_PARTITION)
    const cleared = await Promise.allSettled([
      preview.clearStorageData(),
      preview.clearCache(),
      remotePreview.clearStorageData(),
      remotePreview.clearCache(),
      erasePhones(),
    ])
    for (const each of cleared) if (each.status === 'rejected') throw each.reason
    return
  }
  if (kind === 'chats') {
    await clearDir(
      join(app.getPath('userData'), 'recordings'),
      new Set(openRoots.map(recordingProjectKey)),
    )
    const keep = await Promise.all(openRoots.map(async (root) => basename(await historyFile(root))))
    await clearDir(
      dirs.chats(),
      new Set([...keep, ...claimedHistoryFiles().map((file) => basename(file))]),
    )
    return
  }
  const keep = await Promise.all(
    openRoots.map(async (root) => shadowRepoName(await realpath(root).catch(() => root))),
  )
  await clearDir(dirs.checkpoints(), new Set(keep))
}
