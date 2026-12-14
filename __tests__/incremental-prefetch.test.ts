import {describe, expect, it, vi} from 'vitest'
import {incrementalRestoreKeys} from '../src/incremental-entry.js'
import {
  type CacheEntry,
  discardPrefetch,
  type PrefetchDependencies,
  restoreFromPrefetch,
  startIncrementalPrefetch
} from '../src/incremental-prefetch.js'

const LARGE = {paths: ['target'], key: 'mbx-linux-deps-abc', restoreKeys: ['mbx-linux-deps-']}
const STATE = {paths: ['/cache/incremental'], revision: 'c0ffee'}
const MATCHED = 'mbx-linux-deps-abc'
const STATE_KEYS = incrementalRestoreKeys(MATCHED, STATE.revision)!

function fakeDeps(
  entries: (request: {key: string}) => CacheEntry | undefined,
  overrides: Partial<PrefetchDependencies> = {}
): PrefetchDependencies {
  return {
    readable: () => true,
    serviceVersion: () => 'v2',
    lookup: vi.fn(async request => entries(request)),
    makeDirectory: vi.fn(async () => '/runner/temp/mbx-incremental-1'),
    archiveName: async () => 'cache.tzst',
    download: vi.fn(async () => undefined),
    extract: vi.fn(async () => undefined),
    size: async () => 343_932_928,
    remove: vi.fn(async () => undefined),
    info: vi.fn(),
    debug: vi.fn(),
    ...overrides
  }
}

/** The large entry matches `MATCHED`; the state's entry is the newest under its prefix. */
const BOTH = (request: {key: string}): CacheEntry | undefined =>
  request.key === LARGE.key
    ? {matchedKey: MATCHED, url: 'https://blob/large'}
    : request.key === STATE_KEYS.key
      ? {matchedKey: `${MATCHED}-incremental-older`, url: 'https://blob/state'}
      : undefined

const ASKED = {largeKey: MATCHED, key: STATE_KEYS.key, restoreKeys: STATE_KEYS.restoreKeys}

describe('incremental state prefetch', () => {
  it('looks the state up under the key the large entry will restore as and downloads it', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(prefetch).toBeDefined()
    await prefetch!.fetched
    expect(deps.lookup).toHaveBeenNthCalledWith(1, LARGE)
    expect(deps.lookup).toHaveBeenNthCalledWith(2, {
      paths: STATE.paths,
      key: STATE_KEYS.key,
      restoreKeys: STATE_KEYS.restoreKeys
    })
    expect(deps.download).toHaveBeenCalledWith(
      'https://blob/state',
      '/runner/temp/mbx-incremental-1/cache.tzst'
    )
  })

  it('extracts the downloaded archive when the restore asks for the same entry', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBe(`${MATCHED}-incremental-older`)
    expect(deps.extract).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1/cache.tzst')
  })

  it('hands the archive out once, so a retry restores the ordinary way', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await restoreFromPrefetch(prefetch, ASKED, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.extract).toHaveBeenCalledTimes(1)
  })

  it('is not used when the large entry was restored under another key', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    const newer = 'mbx-linux-deps-abd'
    const keys = incrementalRestoreKeys(newer, STATE.revision)!
    expect(
      await restoreFromPrefetch(
        prefetch,
        {largeKey: newer, key: keys.key, restoreKeys: keys.restoreKeys},
        deps
      )
    ).toBeUndefined()
    expect(deps.extract).not.toHaveBeenCalled()
  })

  it('downloads nothing when there is no state beside the large entry, or no large entry', async () => {
    for (const entries of [
      (request: {key: string}) =>
        request.key === LARGE.key ? {matchedKey: MATCHED, url: 'https://blob/large'} : undefined,
      () => undefined
    ]) {
      const deps = fakeDeps(entries)
      const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
      expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
      expect(deps.download).not.toHaveBeenCalled()
      expect(deps.makeDirectory).not.toHaveBeenCalled()
    }
  })

  it('asks nothing when the job may not read the cache or the service cannot say which entry', () => {
    for (const overrides of [{readable: () => false}, {serviceVersion: () => 'v1'}]) {
      const deps = fakeDeps(BOTH, overrides)
      expect(startIncrementalPrefetch(LARGE, STATE, deps)).toBeUndefined()
      expect(deps.lookup).not.toHaveBeenCalled()
    }
  })

  it('falls back to the ordinary restore when the download fails, and leaves no archive', async () => {
    const deps = fakeDeps(BOTH, {
      download: vi.fn(async () => {
        throw new Error('connection reset')
      })
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.remove).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1')
    expect(deps.debug).toHaveBeenCalledWith(expect.stringContaining('connection reset'))
  })

  it('reports an extraction that failed, as a failed restore does', async () => {
    const deps = fakeDeps(BOTH, {
      extract: vi.fn(async () => {
        throw new Error('tar: unexpected EOF')
      })
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await expect(restoreFromPrefetch(prefetch, ASKED, deps)).rejects.toThrow('unexpected EOF')
  })

  it('removes the archive afterwards whether or not it was used', async () => {
    for (const use of [true, false]) {
      const deps = fakeDeps(BOTH)
      const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
      if (use) await restoreFromPrefetch(prefetch, ASKED, deps)
      await discardPrefetch(prefetch, deps)
      expect(deps.remove).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1')
      // Discarded, it is never handed out.
      expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    }
  })
})
