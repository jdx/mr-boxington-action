// The package exports only its entry point, and `restoreCache` reports the
// archive's size only once it is downloading it. These are the internals it
// looks an entry up with; `@actions/cache` is pinned to an exact version.
import {
  getCacheMode,
  getCacheServiceVersion,
  isCacheReadable
} from '../node_modules/@actions/cache/lib/internal/config.js'
import {
  getCacheVersion,
  getCompressionMethod
} from '../node_modules/@actions/cache/lib/internal/cacheUtils.js'
import {internalCacheTwirpClient} from '../node_modules/@actions/cache/lib/internal/shared/cacheTwirpClient.js'

/** How long the size may take to arrive before the restore goes on without it. */
export const SIZE_TIMEOUT_MS = 10_000

/** The arguments of a `restoreCache` call. */
export interface CacheRequest {
  paths: string[]
  key: string
  restoreKeys?: string[]
}

export interface ArchiveSizeDependencies {
  /** Whether this job may read the cache; `restoreCache` asks nothing when not. */
  readable: () => boolean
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
    readable: () => isCacheReadable(getCacheMode()),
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

/** Asks for the entry's download URL and then for the length of what is there. */
async function requestArchiveBytes(
  request: CacheRequest,
  deps: ArchiveSizeDependencies,
  signal: AbortSignal
): Promise<number | undefined> {
  const url = await deps.downloadUrl(request)
  if (!url) return undefined
  const response = await deps.fetch(url, {method: 'HEAD', signal})
  const length = response.headers.get('content-length')
  if (!response.ok || !length || !/^\d+$/.test(length)) {
    deps.debug(`Could not get the cache archive's size: HTTP ${response.status}`)
    return undefined
  }
  return Number(length)
}

/**
 * The size in bytes of the archive `restoreCache` would download, or undefined
 * when it cannot be told: a miss, a job that may not read the cache, the v1
 * cache service, a failed request or one slower than `SIZE_TIMEOUT_MS`.
 * Never rejects.
 */
export async function cacheArchiveBytes(
  request: CacheRequest,
  deps: ArchiveSizeDependencies
): Promise<number | undefined> {
  // The cache client takes no signal, so the deadline is a race with both
  // requests; its own socket timeout is three minutes.
  const abort = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    if (!deps.readable() || deps.serviceVersion() !== 'v2') return undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort()
        reject(new Error(`no answer in ${SIZE_TIMEOUT_MS} ms`))
      }, SIZE_TIMEOUT_MS)
    })
    return await Promise.race([requestArchiveBytes(request, deps, abort.signal), deadline])
  } catch (error) {
    deps.debug(`Could not get the cache archive's size: ${String(error)}`)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
