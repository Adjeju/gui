import { expect, mock, spyOn, test } from 'bun:test'

const cleared: string[] = []
mock.module('electron', () => ({
  session: {
    fromPartition: (name: string) => ({
      clearStorageData: async () => {
        cleared.push(`${name}:data`)
      },
      clearCache: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        cleared.push(`${name}:cache`)
      },
    }),
  },
}))

const registry = await import('../src/main/device/registry')
const { clearStorage, PREVIEW_PARTITION, REMOTE_PREVIEW_PARTITION } = await import(
  '../src/main/storage'
)

test('a phone that can’t be erased is said once the web’s data is cleared', async () => {
  const phones = spyOn(registry, 'erasePhones').mockRejectedValue(new Error('No phone'))
  await expect(clearStorage('previewData', [])).rejects.toThrow('No phone')
  phones.mockRestore()
  expect(cleared).toEqual([
    `${PREVIEW_PARTITION}:data`,
    `${REMOTE_PREVIEW_PARTITION}:data`,
    `${PREVIEW_PARTITION}:cache`,
    `${REMOTE_PREVIEW_PARTITION}:cache`,
  ])
})
