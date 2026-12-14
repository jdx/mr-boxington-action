import {createServer, type Server} from 'node:http'
import {type FileHandle, mkdir, mkdtemp, open, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {incrementalRestoreKeys} from '../src/incremental-entry.js'
import {
  type CacheEntry,
  defaultPrefetchDependencies,
  discardPrefetch,
  downloadBlob,
  type PrefetchDependencies,
  restoreFromPrefetch,
  startIncrementalPrefetch,
  waitForArchive
} from '../src/incremental-prefetch.js'

const LARGE = {paths: ['target'], key: 'mbx-linux-deps-abc', restoreKeys: ['mbx-linux-deps-']}
const STATE = {paths: ['/cache/incremental'], revision: 'c0ffee'}
const MATCHED = 'mbx-linux-deps-abc'
const STATE_KEYS = incrementalRestoreKeys(MATCHED, STATE.revision)!
const OLDER = `${MATCHED}-incremental-older`
const LARGE_BYTES = 1_924_429_588
const STATE_BYTES = 343_932_928

function fakeDeps(
  entries: (request: {key: string}) => CacheEntry | undefined,
  overrides: Partial<PrefetchDependencies> = {}
): PrefetchDependencies {
  return {
    readable: () => true,
    serviceVersion: () => 'v2',
    lookup: vi.fn(async request => entries(request)),
    lookupTimeoutMs: 1000,
    entryBytes: vi.fn(async (url: string) =>
      url === 'https://blob/large' ? LARGE_BYTES : STATE_BYTES
    ),
    largeDownloaded: vi.fn(async () => undefined),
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
      ? {matchedKey: OLDER, url: 'https://blob/state'}
      : undefined

const ASKED = {largeKey: MATCHED, key: STATE_KEYS.key, restoreKeys: STATE_KEYS.restoreKeys}

/** A download that runs until it is cancelled, then rejects as the Azure client does. */
function hangingDownload(): PrefetchDependencies['download'] {
  return vi.fn(
    (_url: string, _archive: string, signal: AbortSignal) =>
      new Promise<void>((_, reject) => {
        const aborted = (): void => reject(new Error('The operation was aborted.'))
        if (signal.aborted) aborted()
        else signal.addEventListener('abort', aborted)
      })
  )
}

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
      '/runner/temp/mbx-incremental-1/cache.tzst',
      expect.any(AbortSignal)
    )
  })

  it('extracts the downloaded archive when the keys still find the same entry', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBe(OLDER)
    expect(deps.extract).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1/cache.tzst')
    // Looked up again just before the extraction.
    expect(deps.lookup).toHaveBeenCalledTimes(3)
  })

  it('restores the ordinary way when a newer state entry was saved in the meantime', async () => {
    let newer = false
    const deps = fakeDeps(request =>
      newer && request.key === STATE_KEYS.key
        ? {matchedKey: `${MATCHED}-incremental-newer`, url: 'https://blob/newer'}
        : BOTH(request)
    )
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await prefetch!.found
    newer = true
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.extract).not.toHaveBeenCalled()
  })

  it('hands the archive out once, so a retry restores the ordinary way', async () => {
    const deps = fakeDeps(BOTH)
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await restoreFromPrefetch(prefetch, ASKED, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.extract).toHaveBeenCalledTimes(1)
  })

  it('is not used, and stops downloading, when the large entry was restored under another key', async () => {
    const deps = fakeDeps(BOTH, {download: hangingDownload()})
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await vi.waitFor(() => expect(deps.download).toHaveBeenCalled())
    const newer = 'mbx-linux-deps-abd'
    const keys = incrementalRestoreKeys(newer, STATE.revision)!
    expect(
      await restoreFromPrefetch(
        prefetch,
        {largeKey: newer, key: keys.key, restoreKeys: keys.restoreKeys},
        deps
      )
    ).toBeUndefined()
    expect(await prefetch!.fetched).toBeUndefined()
    expect(deps.extract).not.toHaveBeenCalled()
    expect(deps.remove).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1')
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

  it('gives up on a lookup that does not answer in time', async () => {
    const deps = fakeDeps(BOTH, {
      lookup: vi.fn(() => new Promise<CacheEntry | undefined>(() => undefined)),
      lookupTimeoutMs: 10
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await prefetch!.found).toBeUndefined()
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.download).not.toHaveBeenCalled()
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
      // Unused, the download may have been stopped before it made a directory.
      expect(vi.mocked(deps.remove).mock.calls.length).toBe(
        vi.mocked(deps.makeDirectory).mock.calls.length
      )
      if (use) expect(deps.remove).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1')
      // Discarded, it is never handed out.
      expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    }
  })

  it('does not wait for an unanswered lookup when the prefetch is not used', async () => {
    for (const hangs of [LARGE.key, STATE_KEYS.key]) {
      const deps = fakeDeps(BOTH, {
        lookup: vi.fn(request =>
          request.key === hangs
            ? new Promise<CacheEntry | undefined>(() => undefined)
            : Promise.resolve(BOTH(request))
        ),
        lookupTimeoutMs: 60_000
      })
      const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
      await vi.waitFor(() =>
        expect(deps.lookup).toHaveBeenLastCalledWith(expect.objectContaining({key: hangs}))
      )
      const started = Date.now()
      await discardPrefetch(prefetch, deps)
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(await prefetch!.found).toBeUndefined()
      expect(deps.download).not.toHaveBeenCalled()
      expect(deps.debug).not.toHaveBeenCalled()
    }
  })

  it('does not look the state up once the prefetch is cancelled', async () => {
    let answer: (entry: CacheEntry | undefined) => void = () => undefined
    const deps = fakeDeps(BOTH, {
      lookup: vi.fn(request =>
        request.key === LARGE.key
          ? new Promise<CacheEntry | undefined>(resolve => (answer = resolve))
          : Promise.resolve(BOTH(request))
      )
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    prefetch!.cancel()
    answer(BOTH(LARGE))
    expect(await prefetch!.found).toBeUndefined()
    expect(deps.lookup).toHaveBeenCalledTimes(1)
  })

  it('does not wait for an unused download to finish before the step ends', async () => {
    const deps = fakeDeps(BOTH, {download: hangingDownload()})
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await vi.waitFor(() => expect(deps.download).toHaveBeenCalled())
    // As when the large entry carried the state and it was never asked for.
    await discardPrefetch(prefetch, deps)
    expect(deps.remove).toHaveBeenCalledWith('/runner/temp/mbx-incremental-1')
    expect(deps.debug).not.toHaveBeenCalledWith(expect.stringContaining('aborted'))
  })
})

describe('incremental state prefetch timing', () => {
  /** A watch for the large download that settles only when `done` is called. */
  function heldWatch(): {watch: PrefetchDependencies['largeDownloaded']; done: () => void} {
    let done: () => void = () => undefined
    const over = new Promise<void>(resolve => (done = resolve))
    const watch = vi.fn(
      (_bytes: number, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          void over.then(resolve)
          signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        })
    )
    return {watch, done: () => done()}
  }

  it("starts the download only once the large entry's archive is down", async () => {
    const {watch, done} = heldWatch()
    const deps = fakeDeps(BOTH, {largeDownloaded: watch})
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await prefetch!.found
    await vi.waitFor(() => expect(watch).toHaveBeenCalledWith(LARGE_BYTES, expect.any(AbortSignal)))
    expect(deps.makeDirectory).not.toHaveBeenCalled()
    expect(deps.download).not.toHaveBeenCalled()
    done()
    await prefetch!.fetched
    // The state's size decides whether its archive goes to memory.
    expect(deps.makeDirectory).toHaveBeenCalledWith(STATE_BYTES)
    expect(deps.download).toHaveBeenCalledTimes(1)
  })

  it('starts the download when the large entry is restored, if the watch never saw it', async () => {
    const {watch} = heldWatch()
    const deps = fakeDeps(BOTH, {largeDownloaded: watch})
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBe(OLDER)
    expect(deps.download).toHaveBeenCalledTimes(1)
    // The watch is stopped.
    expect(vi.mocked(watch).mock.calls[0]?.[1].aborted).toBe(true)
  })

  it('waits for the restore when the watch fails', async () => {
    const deps = fakeDeps(BOTH, {
      largeDownloaded: vi.fn(async () => {
        throw new Error('EACCES')
      })
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await prefetch!.found
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(deps.download).not.toHaveBeenCalled()
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBe(OLDER)
  })

  it("downloads nothing ahead when the large archive's size cannot be told", async () => {
    const deps = fakeDeps(BOTH, {
      entryBytes: vi.fn(async (url: string) => (url === 'https://blob/large' ? undefined : 1))
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await prefetch!.found).toBeUndefined()
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBeUndefined()
    expect(deps.download).not.toHaveBeenCalled()
  })

  it('goes ahead without the state archive\'s size', async () => {
    const deps = fakeDeps(BOTH, {
      entryBytes: vi.fn(async (url: string) => {
        if (url === 'https://blob/large') return LARGE_BYTES
        throw new Error('HTTP 403')
      })
    })
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    expect(await restoreFromPrefetch(prefetch, ASKED, deps)).toBe(OLDER)
    expect(deps.makeDirectory).toHaveBeenCalledWith(undefined)
  })

  it('does not wait for a held watch when the prefetch is discarded', async () => {
    const {watch} = heldWatch()
    const deps = fakeDeps(BOTH, {largeDownloaded: watch})
    const prefetch = startIncrementalPrefetch(LARGE, STATE, deps)
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    await discardPrefetch(prefetch, deps)
    expect(deps.download).not.toHaveBeenCalled()
    expect(deps.makeDirectory).not.toHaveBeenCalled()
  })
})

describe('state archive placement', () => {
  it('keeps an archive of unknown size on disk, even when memory looks free', async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'placement-'))
    try {
      const freeBytes = vi.fn(async () => 64 * 1024 ** 3)
      const deps = defaultPrefetchDependencies(vi.fn(), vi.fn(), {
        tempDirectory: temp,
        largeDirectories: [],
        memory: {
          platform: 'linux',
          env: {},
          readMeminfo: async () => 'MemAvailable: 67108864 kB\n',
          readFile: async () => {
            throw new Error('no cgroup')
          },
          mkdtemp: vi.fn(),
          readdir: async () => [],
          freeBytes,
          remove: async () => undefined,
          info: vi.fn(),
          debug: vi.fn()
        }
      })
      const directory = await deps.makeDirectory(undefined)
      expect(path.dirname(directory)).toBe(temp)
      expect(freeBytes).not.toHaveBeenCalled()
    } finally {
      await rm(temp, {recursive: true, force: true})
    }
  })
})

describe('large archive watch', () => {
  let root: string | undefined
  afterEach(async () => {
    if (root) await rm(root, {recursive: true, force: true})
    root = undefined
  })

  const UUID = '0b8c6f0e-6d3a-4a52-9a43-2f1d5c7e9b10'

  it("settles once an archive directory holds the whole archive, and not before", async () => {
    root = await mkdtemp(path.join(tmpdir(), 'watch-'))
    const other = await mkdtemp(path.join(tmpdir(), 'watch-other-'))
    try {
      // Our own state archive, full size, in a directory that is not one `@actions/cache` makes.
      await mkdir(path.join(root, 'mbx-incremental-x'))
      await writeFile(path.join(root, 'mbx-incremental-x', 'cache.tzst'), Buffer.alloc(100))
      await mkdir(path.join(root, UUID))
      await writeFile(path.join(root, UUID, 'cache.tzst'), Buffer.alloc(40))
      let settled = false
      const watching = waitForArchive(
        ['/nonexistent-watch-dir', other, root],
        'cache.tzst',
        100,
        new AbortController().signal,
        5
      ).then(() => (settled = true))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(settled).toBe(false)
      await writeFile(path.join(root, UUID, 'cache.tzst'), Buffer.alloc(100))
      await watching
      expect(settled).toBe(true)
    } finally {
      await rm(other, {recursive: true, force: true})
    }
  })

  it('stops when its signal is aborted', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'watch-'))
    const abort = new AbortController()
    const watching = waitForArchive([root], 'cache.tzst', 100, abort.signal, 5)
    abort.abort()
    await expect(watching).rejects.toThrow()
  })
})

describe('blob download', () => {
  let server: Server | undefined
  let directory: string | undefined
  afterEach(async () => {
    server?.closeAllConnections()
    await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
    if (directory) await rm(directory, {recursive: true, force: true})
    server = directory = undefined
  })

  /** Serves `body` as blob storage does, holding each range request for `delayMs`. */
  async function serve(body: Buffer, delayMs = 0): Promise<{url: string; ranges: string[]}> {
    const ranges: string[] = []
    server = createServer((request, response) => {
      const headers = {
        'content-type': 'application/octet-stream',
        'x-ms-blob-type': 'BlockBlob',
        etag: '"0x8DD0000000000"',
        'last-modified': new Date(0).toUTCString()
      }
      if (request.method === 'HEAD') {
        response.writeHead(200, {...headers, 'content-length': body.length})
        response.end()
        return
      }
      const range = String(request.headers['x-ms-range'] ?? request.headers.range ?? '')
      ranges.push(range)
      const [, start, end] = /bytes=(\d+)-(\d*)/.exec(range) ?? ['', '0', '']
      const slice = body.subarray(Number(start), end ? Number(end) + 1 : body.length)
      setTimeout(() => {
        response.writeHead(206, {
          ...headers,
          'content-length': slice.length,
          'content-range': `bytes ${start}-${Number(start) + slice.length - 1}/${body.length}`
        })
        response.end(slice)
      }, delayMs)
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    return {url: `http://127.0.0.1:${address.port}/cache/entry?sig=x`, ranges}
  }

  it('writes the whole archive', async () => {
    const body = Buffer.from(Array.from({length: 100_000}, (_, i) => i % 251))
    const {url} = await serve(body)
    directory = await mkdtemp(path.join(tmpdir(), 'prefetch-test-'))
    const archive = path.join(directory, 'cache.tzst')
    await downloadBlob(url, archive, new AbortController().signal)
    expect(Buffer.compare(await readFile(archive), body)).toBe(0)
  })

  it('finishes a write the file system took only part of, and fails one it took none of', async () => {
    const body = Buffer.from(Array.from({length: 10_000}, (_, i) => i % 251))
    const {url} = await serve(body)
    directory = await mkdtemp(path.join(tmpdir(), 'prefetch-test-'))
    const probe = await open(path.join(directory, 'probe'), 'w')
    const prototype = Object.getPrototypeOf(probe) as FileHandle
    await probe.close()
    const write = prototype.write
    type Write = (buffer: Buffer, offset: number, length: number) => Promise<{bytesWritten: number}>
    for (const [cap, outcome] of [
      [1_000, 'complete'],
      [0, 'fails']
    ] as const) {
      const spy = vi.spyOn(prototype, 'write').mockImplementation(function (
        this: FileHandle,
        buffer: Buffer,
        offset: number,
        length: number
      ) {
        if (cap === 0) return Promise.resolve({bytesWritten: 0, buffer})
        return (write as unknown as Write).call(this, buffer, offset, Math.min(length, cap))
      } as unknown as FileHandle['write'])
      const archive = path.join(directory, `cache-${cap}.tzst`)
      try {
        const download = downloadBlob(url, archive, new AbortController().signal)
        if (outcome === 'fails') {
          await expect(download).rejects.toThrow('could not be written')
        } else {
          await download
          expect(Buffer.compare(await readFile(archive), body)).toBe(0)
          expect(spy.mock.calls.length).toBeGreaterThanOrEqual(10)
        }
      } finally {
        spy.mockRestore()
      }
    }
  })

  it('stops when cancelled and writes nothing after', async () => {
    const body = Buffer.alloc(100_000, 7)
    const {url, ranges} = await serve(body, 5_000)
    directory = await mkdtemp(path.join(tmpdir(), 'prefetch-test-'))
    const archive = path.join(directory, 'cache.tzst')
    const abort = new AbortController()
    const download = downloadBlob(url, archive, abort.signal)
    await vi.waitFor(() => expect(ranges.length).toBeGreaterThan(0))
    const started = Date.now()
    abort.abort()
    await expect(download).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect((await readFile(archive)).length).toBe(0)
  })
})
