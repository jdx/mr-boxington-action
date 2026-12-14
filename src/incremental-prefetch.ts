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
 * A prefetched archive is used only when the large restore matched the key
 * this lookup did and the state is asked for with the keys it was fetched
 * with. Anything else, including a failed lookup or download, falls back to
 * the ordinary restore, so a prefetch can cost bandwidth but never changes what
 * is restored.
 */
// `restoreCache` takes no archive it did not download itself. These are the
// internals it downloads and extracts with; `@actions/cache` is pinned to an
// exact version, as for `archive-size.ts`.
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
import {downloadCache} from '../node_modules/@actions/cache/lib/internal/cacheHttpClient.js'
import {internalCacheTwirpClient} from '../node_modules/@actions/cache/lib/internal/shared/cacheTwirpClient.js'
import {extractTar} from '../node_modules/@actions/cache/lib/internal/tar.js'
import {mkdtemp, rm, stat} from 'node:fs/promises'
import path from 'node:path'
import type {CacheRequest} from './archive-size.js'
import {incrementalRestoreKeys} from './incremental-entry.js'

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
  /** Makes a private directory below `RUNNER_TEMP` for the archive. */
  makeDirectory: () => Promise<string>
  /** The archive's file name, which says how it is compressed. */
  archiveName: () => Promise<string>
  download: (url: string, archivePath: string) => Promise<void>
  /** Extracts the archive as `restoreCache` would. */
  extract: (archivePath: string) => Promise<void>
  size: (archivePath: string) => Promise<number>
  remove: (directory: string) => Promise<void>
  info: (message: string) => void
  debug: (message: string) => void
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
      const response = await internalCacheTwirpClient().GetCacheEntryDownloadURL({
        key,
        restoreKeys,
        version: getCacheVersion(paths, await getCompressionMethod(), false)
      })
      return response.ok
        ? {matchedKey: response.matchedKey, url: response.signedDownloadUrl}
        : undefined
    },
    makeDirectory: () => mkdtemp(path.join(tempDirectory, 'mbx-incremental-')),
    archiveName: async () => getCacheFileName(await getCompressionMethod()),
    // As `restoreCache` downloads on the v2 service.
    download: (url, archivePath) => downloadCache(url, archivePath, {useAzureSdk: true}),
    extract: async archivePath => extractTar(archivePath, await getCompressionMethod()),
    size: async archivePath => (await stat(archivePath)).size,
    remove: directory => rm(directory, {recursive: true, force: true}),
    info,
    debug
  }
}

/** A download of the state's entry, started beside the large restore. */
export interface IncrementalPrefetch {
  /**
   * Settles once the download has finished or failed, with what was fetched.
   * Never rejects.
   */
  readonly fetched: Promise<Fetched | undefined>
  /** Whether `take` has handed the archive out, or the prefetch was dropped. */
  used: boolean
}

interface Fetched {
  /** The key the large entry lookup matched; the state's keys follow from it. */
  largeKey: string
  /** The state's keys this was fetched with. */
  stateKey: string
  stateRestoreKeys: string[]
  /** The key of the state's entry that was downloaded. */
  matchedKey: string
  directory: string
  archive: string
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  const fetch = async (): Promise<Fetched | undefined> => {
    let directory: string | undefined
    try {
      const largeEntry = await deps.lookup(large)
      if (!largeEntry) return undefined
      const keys = incrementalRestoreKeys(largeEntry.matchedKey, state.revision)
      if (!keys) return undefined
      const entry = await deps.lookup({
        paths: state.paths,
        key: keys.key,
        restoreKeys: keys.restoreKeys
      })
      if (!entry) return undefined
      directory = await deps.makeDirectory()
      const archive = path.join(directory, await deps.archiveName())
      deps.info(`Downloading the incremental state ${entry.matchedKey} beside the cache`)
      await deps.download(entry.url, archive)
      return {
        largeKey: largeEntry.matchedKey,
        stateKey: keys.key,
        stateRestoreKeys: keys.restoreKeys,
        matchedKey: entry.matchedKey,
        directory,
        archive
      }
    } catch (error) {
      deps.debug(`Did not download the incremental state ahead: ${message(error)}`)
      if (directory) await deps.remove(directory).catch(() => undefined)
      return undefined
    }
  }
  return {fetched: fetch(), used: false}
}

/**
 * Restores the state from the prefetched archive when it is the entry the
 * ordinary restore would look for: the large entry was restored as the key the
 * prefetch matched, and the state is asked for with the same keys. Returns the
 * state entry's key, or undefined to have the caller restore it the ordinary
 * way. Hands the archive out once; a second call always returns undefined.
 * Throws when the archive was the right one but could not be extracted,
 * as a failed `restoreCache` extraction is a failure too.
 */
export async function restoreFromPrefetch(
  prefetch: IncrementalPrefetch | undefined,
  request: {largeKey: string; key: string; restoreKeys: string[]},
  deps: Pick<PrefetchDependencies, 'extract' | 'size' | 'info' | 'debug'>
): Promise<string | undefined> {
  if (!prefetch || prefetch.used) return undefined
  prefetch.used = true
  const fetched = await prefetch.fetched
  if (!fetched) return undefined
  if (
    fetched.largeKey !== request.largeKey ||
    fetched.stateKey !== request.key ||
    fetched.stateRestoreKeys.join('\n') !== request.restoreKeys.join('\n')
  ) {
    deps.debug(
      `The incremental state downloaded ahead was for ${fetched.largeKey}, ` +
        `not ${request.largeKey}; restoring it again`
    )
    return undefined
  }
  const bytes = await deps.size(fetched.archive)
  deps.info(`Cache Size: ~${Math.round(bytes / 1048576)} MB (${bytes} B)`)
  await deps.extract(fetched.archive)
  deps.info(`Restored the incremental state downloaded ahead`)
  return fetched.matchedKey
}

/**
 * Waits for the download to end and removes its archive, whether or not it
 * was used. Never rejects.
 */
export async function discardPrefetch(
  prefetch: IncrementalPrefetch | undefined,
  deps: Pick<PrefetchDependencies, 'remove' | 'debug'>
): Promise<void> {
  if (!prefetch) return
  prefetch.used = true
  const fetched = await prefetch.fetched
  if (!fetched) return
  try {
    await deps.remove(fetched.directory)
  } catch (error) {
    deps.debug(`Could not remove ${fetched.directory}: ${message(error)}`)
  }
}
