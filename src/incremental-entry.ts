/**
 * mbx's carried incremental state has a cache entry of its own.
 *
 * It is a large part of what the `target` payload carries, and a job that
 * compiles no workspace crate never opens it. Saved inside the large entry it
 * is downloaded by every job, whether or not it is then extracted. Saved on its
 * own, under the large entry's key followed by `-incremental`, a job that only
 * restores can leave it where it is.
 *
 * The large entry keeps the paths it always had: the post step moves the state
 * out of the way while that entry is saved. A cache's paths are part of what
 * identifies it, so entries saved by earlier versions of the action are still
 * found, with the state inside them.
 *
 * Losing this entry costs time and nothing else: rustc compiles a crate with no
 * incremental state from scratch.
 */
import {randomUUID} from 'node:crypto'
import {rename, rm} from 'node:fs/promises'
import path from 'node:path'
import {MAX_CACHE_KEY_LENGTH} from './lib.js'
import {restoredTreeMatchesPlan, type SelectiveRestore} from './restore-plan.js'
import {directoryHasEntries} from './source-times.js'

/** The carried incremental state below mbx's cache directory: the entry's only path. */
export function incrementalDirectory(mbxCache: string): string {
  return path.join(mbxCache, 'incremental')
}

/** The key of the cache entry that holds the incremental state of the entry saved as `key`. */
export function incrementalEntryKey(key: string): string {
  return `${key}-incremental`
}

/** Whether `key` is short enough to have a state entry; if not, its large entry carries the state. */
function hasIncrementalEntry(key: string): boolean {
  return incrementalEntryKey(key).length <= MAX_CACHE_KEY_LENGTH
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs `save`, which saves the large entry, with the incremental state moved to
 * `parent`, outside the saved paths, and puts it back afterwards. `apart` says
 * whether the state was left out and is in place to be saved on its own. When
 * it cannot be moved, or `key` is too long to have a second entry, the large
 * entry carries it as it used to.
 */
export async function saveWithoutIncremental<T>(deps: {
  mbxCache: string
  /** The key of the large entry. */
  key: string
  parent: string
  save: () => Promise<T>
  warn: (message: string) => void
}): Promise<{saved: T; apart: boolean}> {
  const directory = incrementalDirectory(deps.mbxCache)
  if (!directoryHasEntries(directory) || !hasIncrementalEntry(deps.key)) {
    return {saved: await deps.save(), apart: false}
  }
  const aside = path.join(deps.parent, `mbx-incremental-aside-${randomUUID()}`)
  try {
    await rename(directory, aside)
  } catch (error) {
    deps.warn(
      `Could not set the incremental state aside (${message(error)}); saving it inside the cache`
    )
    return {saved: await deps.save(), apart: false}
  }
  let saved: T
  let apart = true
  try {
    saved = await deps.save()
  } finally {
    try {
      // Anything written there meanwhile is not worth more than what was moved.
      await rm(directory, {recursive: true, force: true})
      await rename(aside, directory)
    } catch (error) {
      apart = false
      deps.warn(`Could not put the incremental state back (${message(error)}); not saving it`)
    }
  }
  return {saved, apart}
}

/**
 * Saves the incremental state as the entry that belongs to `key`. Never throws:
 * without it, a later job compiles from scratch.
 */
export async function saveIncrementalEntry(deps: {
  mbxCache: string
  key: string
  save: (paths: string[], key: string) => Promise<number>
  info: (message: string) => void
  now?: () => number
}): Promise<void> {
  const now = deps.now ?? Date.now
  const started = now()
  const entry = incrementalEntryKey(deps.key)
  try {
    const cacheId = await deps.save([incrementalDirectory(deps.mbxCache)], entry)
    if (cacheId !== -1) {
      deps.info(
        `Saved the incremental state as ${entry} in ${((now() - started) / 1000).toFixed(2)} s`
      )
    }
  } catch (error) {
    deps.info(`Did not save the incremental state: ${message(error)}`)
  }
}

export type IncrementalRestore =
  /** The restored cache holds the state itself, as earlier versions saved it. */
  | 'carried'
  /** The build will compile no workspace crate, so nothing reads the state. */
  | 'not-needed'
  | 'restored'
  /** No state: whatever is compiled is compiled from scratch. */
  | 'missing'

/**
 * Restores the incremental state of the cache restored as `restoredKey`, unless
 * that cache holds it already, or this job's restore plan says no workspace
 * unit will be rebuilt. A job that saves the cache has no plan and always
 * restores it. Never throws.
 */
export async function restoreIncrementalEntry(deps: {
  mbxCache: string
  restoredKey: string
  targetDirectory: string
  /** The plan the large entry was restored with, if it was restored selectively. */
  selective: SelectiveRestore | undefined
  env: NodeJS.ProcessEnv
  restore: (paths: string[], key: string) => Promise<string | undefined>
  info: (message: string) => void
  warn: (message: string) => void
}): Promise<IncrementalRestore> {
  const directory = incrementalDirectory(deps.mbxCache)
  if (directoryHasEntries(directory) || !hasIncrementalEntry(deps.restoredKey)) return 'carried'
  // A plan that was recorded for another tree says nothing about this one.
  const selective =
    deps.selective && restoredTreeMatchesPlan(deps.targetDirectory, deps.selective)
      ? deps.selective
      : undefined
  if (selective && selective.selection.rebuilt === 0) {
    deps.info('Not downloading the incremental state: no workspace unit will be rebuilt')
    return 'not-needed'
  }
  const key = incrementalEntryKey(deps.restoredKey)
  /** Whether the entry was restored; a failure leaves nothing behind. */
  const attempt = async (wrapper: string | undefined): Promise<boolean | 'failed'> => {
    const searchPath = deps.env.PATH
    if (wrapper) deps.env.PATH = `${wrapper}${path.delimiter}${searchPath ?? ''}`
    let failure: string | undefined
    try {
      if ((await deps.restore([directory], key)) !== undefined) return true
    } catch (error) {
      failure = message(error)
    } finally {
      if (wrapper) {
        if (searchPath === undefined) delete deps.env.PATH
        else deps.env.PATH = searchPath
      }
    }
    if (failure === undefined && !directoryHasEntries(directory)) return false
    deps.warn(
      `Could not restore the incremental state${failure === undefined ? '' : ` (${failure})`}`
    )
    try {
      await rm(directory, {recursive: true, force: true})
    } catch (error) {
      deps.warn(`Could not remove the partly restored incremental state: ${message(error)}`)
    }
    return 'failed'
  }
  // As for the large entry: leave out the state of crates that will not be
  // compiled, and try again whole when that did not work.
  let restored = await attempt(selective?.wrapper.directory)
  if (restored === 'failed' && selective) restored = await attempt(undefined)
  if (restored === true) {
    deps.info(`Restored the incremental state from ${key}`)
    return 'restored'
  }
  deps.info('No incremental state was restored; crates that are compiled start from scratch')
  return 'missing'
}
