import { expect, mock, spyOn, test } from 'bun:test'

const cleared: string[] = []
const partition = {
  clearStorageData: async () => {
    cleared.push('data')
  },
  clearCache: async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    cleared.push('cache')
  },
}
mock.module('electron', () => ({ session: { fromPartition: () => partition } }))

const registry = await import('../src/main/device/registry')
const { clearStorage } = await import('../src/main/storage')

test('a phone that can’t be erased is said once the web’s data is cleared', async () => {
  const phones = spyOn(registry, 'erasePhones').mockRejectedValue(new Error('No phone'))
  await expect(clearStorage('previewData', [])).rejects.toThrow('No phone')
  phones.mockRestore()
  expect(cleared).toEqual(['data', 'cache'])
})
