import {describe, expect, it, vi} from 'vitest'
import {type ArchiveSizeDependencies, cacheArchiveBytes} from '../src/archive-size.js'

const REQUEST = {paths: ['target'], key: 'k', restoreKeys: ['k-']}
const URL = 'https://example.blob.core.windows.net/entry?sig=secret'

function fakeDeps(overrides: Partial<ArchiveSizeDependencies> = {}): ArchiveSizeDependencies {
  return {
    serviceVersion: () => 'v2',
    downloadUrl: vi.fn(async () => URL),
    fetch: vi.fn(async () => new Response(null, {headers: {'content-length': '8600156574'}})),
    debug: vi.fn(),
    ...overrides
  }
}

describe('cache archive size', () => {
  it('asks for the size of the entry the restore would download', async () => {
    const deps = fakeDeps()
    expect(await cacheArchiveBytes(REQUEST, deps)).toBe(8_600_156_574)
    expect(deps.downloadUrl).toHaveBeenCalledWith(REQUEST)
    expect(deps.fetch).toHaveBeenCalledWith(URL, expect.objectContaining({method: 'HEAD'}))
  })

  it('is unknown on a miss and with the v1 service', async () => {
    const miss = fakeDeps({downloadUrl: async () => undefined})
    expect(await cacheArchiveBytes(REQUEST, miss)).toBeUndefined()
    expect(miss.fetch).not.toHaveBeenCalled()
    const v1 = fakeDeps({serviceVersion: () => 'v1'})
    expect(await cacheArchiveBytes(REQUEST, v1)).toBeUndefined()
    expect(v1.downloadUrl).not.toHaveBeenCalled()
  })

  it('is unknown when a request fails', async () => {
    const failing: Partial<ArchiveSizeDependencies>[] = [
      {
        downloadUrl: async () => {
          throw new Error('403')
        }
      },
      {
        fetch: async () => {
          throw new Error('timeout')
        }
      },
      {fetch: async () => new Response(null, {status: 403, headers: {'content-length': '12'}})},
      {fetch: async () => new Response(null)}
    ]
    for (const overrides of failing) {
      const deps = fakeDeps(overrides)
      expect(await cacheArchiveBytes(REQUEST, deps)).toBeUndefined()
      expect(deps.debug).toHaveBeenCalled()
    }
  })
})
