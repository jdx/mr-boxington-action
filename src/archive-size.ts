// The package exports only its entry point, and `restoreCache` reports the
// archive's size only once it is downloading it. These are the internals it
// looks an entry up with; `@actions/cache` is pinned to an exact version.
import {getCacheServiceVersion} from '../node_modules/@actions/cache/lib/internal/config.js'
import {
  getCacheVersion,
  getCompressionMethod
} from '../node_modules/@actions/cache/lib/internal/cacheUtils.js'
import {internalCacheTwirpClient} from '../node_modules/@actions/cache/lib/internal/shared/cacheTwirpClient.js'

/** How long the size may take to arrive before the restore goes on without it. */
const SIZE_TIMEOUT_MS = 10_000

/** The arguments of a `restoreCache` call. */
export interface CacheRequest {
  paths: string[]
  key: string
  restoreKeys?: string[]
}

export interface ArchiveSizeDependencies {
  serviceVersion: () => string
  /** The signed URL of the entry a restore would download, or undefined on a miss. */
  downloadUrl: (request: CacheRequest) => Promise<string | undefined>
  fetch: typeof fetch
  debug: (message: string) => void
}

export function defaultArchiveSizeDependencies(
  debug: (message: string) => void
): ArchiveSizeDependencies {
  return {
    serviceVersion: getCacheServiceVersion,
    downloadUrl: async ({paths, key, restoreKeys = []}) => {
      const response = await internalCacheTwirpClient({
        maxAttempts: 1
      }).GetCacheEntryDownloadURL({
        key,
        restoreKeys,
        version: getCacheVersion(paths, await getCompressionMethod(), false)
      })
      return response.ok ? response.signedDownloadUrl : undefined
    },
    fetch: (input, init) => fetch(input, init),
    debug
  }
}

/**
 * The size in bytes of the archive `restoreCache` would download, or undefined
 * when it cannot be told: a miss, the v1 cache service, or a failed request.
 * Never rejects.
 */
export async function cacheArchiveBytes(
  request: CacheRequest,
  deps: ArchiveSizeDependencies
): Promise<number | undefined> {
  try {
    if (deps.serviceVersion() !== 'v2') return undefined
    const url = await deps.downloadUrl(request)
    if (!url) return undefined
    const response = await deps.fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(SIZE_TIMEOUT_MS)
    })
    const length = response.headers.get('content-length')
    if (!response.ok || !length || !/^\d+$/.test(length)) {
      deps.debug(`Could not get the cache archive's size: HTTP ${response.status}`)
      return undefined
    }
    return Number(length)
  } catch (error) {
    deps.debug(`Could not get the cache archive's size: ${String(error)}`)
    return undefined
  }
}
