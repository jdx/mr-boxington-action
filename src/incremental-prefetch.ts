/**
 * Downloads the incremental state's entry while the large entry restores.
 *
 * The state's key is derived from the key the large entry was restored as
 * (see `incremental-entry.ts`), so it used to be looked up only once the large
 * entry was down and extracted, and its download waited for that extraction.
 * The cache service names the entry a set of keys would restore before
 * anything is downloaded, so the state's entry can be found and downloaded
 * from the start. Only the download is moved: the state is extracted where it
 * always was, after the large entry, through the same `tar` and with the same
 * selective wrapper on `PATH`.
 *
 * A prefetched archive is used only when it is still the entry the ordinary
 * restore would pick: the large entry was restored as the key the early lookup
 * matched, the state is asked for with the keys it was fetched with, and
 * those keys, looked up again just before extraction, still find it. Anything
 * else, including a failed lookup or download, cancels the download and falls
 * back to the ordinary restore, so a prefetch can cost bandwidth but never
 * changes what is restored, and an unused one never holds the step up.
 */
// `restoreCache` takes no archive it did not download itself. These are the
// internals it looks entries up and extracts with; `@actions/cache` is pinned
// to an exact version, as for `archive-size.ts`. The download uses the Azure
// client `@actions/cache` downloads with, because its own download cannot be
// cancelled.
import {
  getCacheMode,
  getCacheServiceVersion,
  isCacheReadable
} from '../node_modules/@actions/cache/lib/internal/config.js'
import {
  getCacheFileName,
  getCacheVersion,
  getCompressionMethod
} from '../node_modules/@actions/cache/lib/internal/cacheUtils.js'
import {internalCacheTwirpClient} from '../node_modules/@actions/cache/lib/internal/shared/cacheTwirpClient.js'
import {extractTar} from '../node_modules/@actions/cache/lib/internal/tar.js'
import {BlockBlobClient} from '@azure/storage-blob'
import {mkdtemp, open, rm, stat} from 'node:fs/promises'
import path from 'node:path'
import type {CacheRequest} from './archive-size.js'
import {incrementalRestoreKeys} from './incremental-entry.js'

/** How long each lookup may take before the prefetch gives up. */
export const LOOKUP_TIMEOUT_MS = 10_000

/** The archive is downloaded in pieces of this size, as `@actions/cache` does. */
const SEGMENT_BYTES = 128 * 1024 * 1024

/** `@actions/cache`'s defaults for a download from Azure. */
const DOWNLOAD_CONCURRENCY = 8
const TRY_TIMEOUT_MS = 30_000
const SEGMENT_TIMEOUT_MS = 10 * 60_000

/** An entry the cache service would restore for a request. */
export interface CacheEntry {
  matchedKey: string
  url: string
}

export interface PrefetchDependencies {
  /** Whether this job may read the cache; `restoreCache` asks nothing when not. */
  readable: () => boolean
  serviceVersion: () => string
  /** The entry a restore with `request` would download, or undefined on a miss. */
  lookup: (request: CacheRequest) => Promise<CacheEntry | undefined>
  lookupTimeoutMs: number
  /** Makes a private directory below `RUNNER_TEMP` for the archive. */
  makeDirectory: () => Promise<string>
  /** The archive's file name, which says how it is compressed. */
  archiveName: () => Promise<string>
  /** Downloads `url` to `archivePath`; writes nothing more once `signal` is aborted. */
  download: (url: string, archivePath: string, signal: AbortSignal) => Promise<void>
  /** Extracts the archive as `restoreCache` would. */
  extract: (archivePath: string) => Promise<void>
  size: (archivePath: string) => Promise<number>
  remove: (directory: string) => Promise<void>
  info: (message: string) => void
  debug: (message: string) => void
}

/**
 * Downloads the blob at `url` to `archivePath` in segments, as `@actions/cache`
 * does, and stops at once when `signal` is aborted: no write follows the abort.
 */
export async function downloadBlob(
  url: string,
  archivePath: string,
  signal: AbortSignal
): Promise<void> {
  const client = new BlockBlobClient(url, undefined, {
    retryOptions: {tryTimeoutInMs: TRY_TIMEOUT_MS}
  })
  const {contentLength} = await client.getProperties({abortSignal: signal})
  if (contentLength === undefined) throw new Error('the archive has no length')
  const file = await open(archivePath, 'w')
  try {
    for (let offset = 0; offset < contentLength; offset += SEGMENT_BYTES) {
      const buffer = await client.downloadToBuffer(
        offset,
        Math.min(SEGMENT_BYTES, contentLength - offset),
        {
          abortSignal: AbortSignal.any([signal, AbortSignal.timeout(SEGMENT_TIMEOUT_MS)]),
          concurrency: DOWNLOAD_CONCURRENCY
        }
      )
      // A write can succeed with fewer bytes than it was given.
      for (let written = 0; written < buffer.length; ) {
        signal.throwIfAborted()
        const {bytesWritten} = await file.write(buffer, written, buffer.length - written)
        if (bytesWritten === 0) throw new Error('the archive could not be written')
        written += bytesWritten
      }
    }
    const {size} = await file.stat()
    if (size !== contentLength) {
      throw new Error(`wrote ${size} of the archive's ${contentLength} bytes`)
    }
  } finally {
    await file.close()
  }
}

export function defaultPrefetchDependencies(
  info: (message: string) => void,
  debug: (message: string) => void,
  tempDirectory: string
): PrefetchDependencies {
  return {
    readable: () => isCacheReadable(getCacheMode()),
    serviceVersion: getCacheServiceVersion,
    lookup: async ({paths, key, restoreKeys = []}) => {
      const response = await internalCacheTwirpClient({
        maxAttempts: 1
      }).GetCacheEntryDownloadURL({
        key,
        restoreKeys,
        version: getCacheVersion(paths, await getCompressionMethod(), false)
      })
      return response.ok
        ? {matchedKey: response.matchedKey, url: response.signedDownloadUrl}
        : undefined
    },
    lookupTimeoutMs: LOOKUP_TIMEOUT_MS,
    makeDirectory: () => mkdtemp(path.join(tempDirectory, 'mbx-incremental-')),
    archiveName: async () => getCacheFileName(await getCompressionMethod()),
    download: async (url, archivePath, signal) => {
      // The v2 service keeps entries in Azure; anything else is left to `restoreCache`.
      if (!new URL(url).hostname.endsWith('.blob.core.windows.net')) {
        throw new Error('the entry is not in Azure storage')
      }
      await downloadBlob(url, archivePath, signal)
    },
    extract: async archivePath => extractTar(archivePath, await getCompressionMethod()),
    size: async archivePath => (await stat(archivePath)).size,
    remove: directory => rm(directory, {recursive: true, force: true}),
    info,
    debug
  }
}

/** The state's entry the early lookup found. */
export interface Found {
  /** The key the large entry lookup matched; the state's keys follow from it. */
  largeKey: string
  /** The state's keys this was fetched with. */
  request: {paths: string[]; key: string; restoreKeys: string[]}
  /** The key of the state's entry that is being downloaded. */
  matchedKey: string
}

interface Fetched {
  directory: string
  archive: string
}

/** A download of the state's entry, started beside the large restore. */
export interface IncrementalPrefetch {
  /** Settles once both lookups are answered. Never rejects. */
  readonly found: Promise<Found | undefined>
  /** Settles once the download has finished, failed or been cancelled. Never rejects. */
  readonly fetched: Promise<Fetched | undefined>
  /** Stops the download; nothing is written after this. */
  cancel: () => void
  /** Whether `restoreFromPrefetch` has run, or the prefetch was discarded. */
  used: boolean
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `promise`, or a rejection once `ms` have passed or `signal` is aborted. */
async function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let stop: (() => void) | undefined
  try {
    signal?.throwIfAborted()
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)
        stop = () => reject(new Error('cancelled'))
        signal?.addEventListener('abort', stop, {once: true})
      })
    ])
  } finally {
    clearTimeout(timer)
    if (stop) signal?.removeEventListener('abort', stop)
  }
}

/**
 * Starts downloading the state's entry for the large entry `large` would
 * restore, or returns undefined when the cache service cannot say which that
 * is: a job that may not read the cache, or the v1 service.
 */
export function startIncrementalPrefetch(
  large: CacheRequest,
  state: {paths: string[]; revision: string},
  deps: PrefetchDependencies
): IncrementalPrefetch | undefined {
  if (!deps.readable() || deps.serviceVersion() !== 'v2') return undefined
  const abort = new AbortController()
  const locate = async (): Promise<{found: Found; url: string} | undefined> => {
    try {
      const largeEntry = await within(deps.lookup(large), deps.lookupTimeoutMs, abort.signal)
      if (!largeEntry) return undefined
      const keys = incrementalRestoreKeys(largeEntry.matchedKey, state.revision)
      if (!keys) return undefined
      const request = {paths: state.paths, key: keys.key, restoreKeys: keys.restoreKeys}
      abort.signal.throwIfAborted()
      const entry = await within(deps.lookup(request), deps.lookupTimeoutMs, abort.signal)
      if (!entry) return undefined
      return {
        found: {largeKey: largeEntry.matchedKey, request, matchedKey: entry.matchedKey},
        url: entry.url
      }
    } catch (error) {
      if (abort.signal.aborted) return undefined
      deps.debug(`Did not look the incremental state up ahead: ${message(error)}`)
      return undefined
    }
  }
  const located = locate()
  const fetch = async (): Promise<Fetched | undefined> => {
    const entry = await located
    if (!entry || abort.signal.aborted) return undefined
    let directory: string | undefined
    try {
      directory = await deps.makeDirectory()
      const archive = path.join(directory, await deps.archiveName())
      abort.signal.throwIfAborted()
      deps.info(`Downloading the incremental state ${entry.found.matchedKey} beside the cache`)
      await deps.download(entry.url, archive, abort.signal)
      abort.signal.throwIfAborted()
      return {directory, archive}
    } catch (error) {
      if (!abort.signal.aborted) {
        deps.debug(`Did not download the incremental state ahead: ${message(error)}`)
      }
      if (directory) await deps.remove(directory).catch(() => undefined)
      return undefined
    }
  }
  return {
    found: located.then(entry => entry?.found),
    fetched: fetch(),
    cancel: () => abort.abort(),
    used: false
  }
}

/**
 * Restores the state from the prefetched archive when it is the entry the
 * ordinary restore would restore now: the large entry was restored as the key
 * the prefetch matched, the state is asked for with the same keys, and those
 * keys still find the same entry. Returns the state entry's key, or undefined,
 * having cancelled the download, to have the caller restore it the ordinary
 * way. Hands the archive out once; a second call always returns undefined.
 * Throws when the archive was the right one but could not be extracted, as a
 * failed `restoreCache` extraction is a failure too.
 */
export async function restoreFromPrefetch(
  prefetch: IncrementalPrefetch | undefined,
  request: {largeKey: string; key: string; restoreKeys: string[]},
  deps: Pick<
    PrefetchDependencies,
    'lookup' | 'lookupTimeoutMs' | 'extract' | 'size' | 'info' | 'debug'
  >
): Promise<string | undefined> {
  if (!prefetch || prefetch.used) return undefined
  prefetch.used = true
  const skip = (reason: string): undefined => {
    prefetch.cancel()
    deps.debug(`Not using the incremental state downloaded ahead: ${reason}`)
    return undefined
  }
  const found = await prefetch.found
  if (!found) return skip('nothing was found')
  if (
    found.largeKey !== request.largeKey ||
    found.request.key !== request.key ||
    found.request.restoreKeys.join('\n') !== request.restoreKeys.join('\n')
  ) {
    return skip(`it was looked up beside ${found.largeKey}, not ${request.largeKey}`)
  }
  // A newer state entry may have been saved under the same keys since.
  let current: CacheEntry | undefined
  try {
    current = await within(deps.lookup(found.request), deps.lookupTimeoutMs)
  } catch (error) {
    return skip(`could not look it up again (${message(error)})`)
  }
  if (current?.matchedKey !== found.matchedKey) {
    return skip(`the keys now find ${current?.matchedKey ?? 'nothing'}, not ${found.matchedKey}`)
  }
  const fetched = await prefetch.fetched
  if (!fetched) return undefined
  const bytes = await deps.size(fetched.archive)
  deps.info(`Cache Size: ~${Math.round(bytes / 1048576)} MB (${bytes} B)`)
  await deps.extract(fetched.archive)
  deps.info(`Restored the incremental state ${found.matchedKey}, downloaded ahead`)
  return found.matchedKey
}

/**
 * Cancels the download if it is still running, waits for it to stop, and
 * removes its archive, whether or not it was used. Never rejects.
 */
export async function discardPrefetch(
  prefetch: IncrementalPrefetch | undefined,
  deps: Pick<PrefetchDependencies, 'remove' | 'debug'>
): Promise<void> {
  if (!prefetch) return
  prefetch.used = true
  prefetch.cancel()
  const fetched = await prefetch.fetched
  if (!fetched) return
  try {
    await deps.remove(fetched.directory)
  } catch (error) {
    deps.debug(`Could not remove ${fetched.directory}: ${message(error)}`)
  }
}
