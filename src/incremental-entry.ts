/**
 * mbx's carried incremental state has a cache entry of its own.
 *
 * It is a large part of what the `target` payload carries, and a job that
 * compiles no workspace crate never opens it. Saved inside the large entry it
 * is downloaded by every job, whether or not it is then extracted. Saved on its
 * own, a job that expects no rebuild can leave it where it is.
 *
 * The large entry is keyed on the dependencies (see `dependency-key.ts`), so
 * the default branch saves it again only when they change, and the target tree
 * it holds grows older in between. The state cannot wait that long: it is what
 * lets rustc compile a crate that changed since then without starting over. So
 * the state's entry is keyed on the commit, as `<large key>-incremental-<commit>`,
 * and can be refreshed even on an exact hit. A run that skips the state's
 * download on an exact hit leaves that entry alone in the post step. mbx names
 * a crate's state by its rustc invocation, which the dependencies decide and
 * the target tree does not, so newer state is read against an older tree.
 *
 * The large entry keeps the paths it always had: the post step moves the state
 * out of the way while that entry is saved. A cache's paths are part of what
 * identifies it, so entries saved by earlier versions of the action are still
 * found, with the state inside them. Earlier versions saved the state as
 * `<large key>-incremental`, which the prefix restore also finds.
 *
 * Losing this entry costs time and nothing else: rustc compiles a crate with no
 * incremental state from scratch.
 */
import {randomUUID} from 'node:crypto'
import {lstatSync, readdirSync} from 'node:fs'
import {rename, rm} from 'node:fs/promises'
import path from 'node:path'
import {MAX_CACHE_KEY_LENGTH} from './lib.js'
import {restoredTreeMatchesPlan, type SelectiveRestore} from './restore-plan.js'
import {directoryHasEntries} from './source-times.js'

/** The carried incremental state below mbx's cache directory: the entry's only path. */
export function incrementalDirectory(mbxCache: string): string {
  return path.join(mbxCache, 'incremental')
}

/**
 * The prefix of the keys of the entries that hold the incremental state used
 * with the large entry saved as `key`. Also the whole key an earlier version
 * saved that state under.
 */
export function incrementalEntryPrefix(key: string): string {
  return `${key}-incremental`
}

/** The key the state of `revision` (a commit, or a run) is saved under. */
export function incrementalEntryKey(key: string, revision: string): string {
  return `${incrementalEntryPrefix(key)}-${revision}`
}

/**
 * Whether the state of `revision` beside the large entry saved as `key` can
 * have an entry of its own. Not when its key would be too long: the large
 * entry then carries it.
 */
export function hasIncrementalEntry(key: string, revision: string): boolean {
  return incrementalEntryKey(key, revision).length <= MAX_CACHE_KEY_LENGTH
}

/**
 * The keys to restore the state beside the large entry restored as `key`
 * with, or nothing when no state entry can exist beside it.
 *
 * Entries keyed on a revision come first, newest first, under the prefix
 * that ends in a hyphen: an entry an earlier version saved has exactly the
 * other prefix as its key, and a restore key that matches a key exactly wins
 * over newer entries it is only a prefix of. That entry is restored only when
 * none keyed on a revision exists, and also when this revision's own key is
 * too long, since an earlier version could save it under a shorter key.
 */
export function incrementalRestoreKeys(
  key: string,
  revision: string
): {key: string; restoreKeys: string[]} | undefined {
  const legacy = incrementalEntryPrefix(key)
  if (legacy.length > MAX_CACHE_KEY_LENGTH) return undefined
  const revisions = `${legacy}-`
  const restoreKeys = revisions.length <= MAX_CACHE_KEY_LENGTH ? [revisions, legacy] : [legacy]
  return hasIncrementalEntry(key, revision)
    ? {key: incrementalEntryKey(key, revision), restoreKeys}
    : {key: legacy, restoreKeys: restoreKeys.filter(restoreKey => restoreKey !== legacy)}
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
  /** What the state's own entry is saved under beside it. */
  revision: string
  parent: string
  save: () => Promise<T>
  warn: (message: string) => void
}): Promise<{saved: T; apart: boolean}> {
  const directory = incrementalDirectory(deps.mbxCache)
  if (!directoryHasEntries(directory) || !hasIncrementalEntry(deps.key, deps.revision)) {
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
 * Saves the incremental state of `revision` beside the large entry saved as
 * `key`. Never throws: without it, a later job compiles from scratch.
 */
export async function saveIncrementalEntry(deps: {
  mbxCache: string
  key: string
  revision: string
  save: (paths: string[], key: string) => Promise<number>
  info: (message: string) => void
  now?: () => number
}): Promise<void> {
  const now = deps.now ?? Date.now
  const started = now()
  const entry = incrementalEntryKey(deps.key, deps.revision)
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

/**
 * Saves the incremental state of `revision` after an exact hit on the large
 * entry `key`, unless this job restored it from the entry it would save.
 *
 * GitHub never replaces an entry, so that save is refused however much the
 * job compiled since, and collecting and packing the state for it is wasted.
 * It happens when an earlier job of the same run, or an earlier attempt, took
 * the key. State restored from another revision's entry, or none, is saved.
 * If the entry was evicted since the restore it is not saved again: asking
 * costs a request in every such job, and the next revision saves its own.
 */
export async function saveIncrementalAfterExactHit(deps: {
  mbxCache: string
  key: string
  revision: string
  /** The key of the entry the state was restored from, if it was. */
  restoredFrom: string | undefined
  /** Reduces the state to what is worth saving. */
  prepare: () => Promise<void>
  /** Whether the prepared state is still the one that was restored. */
  unchanged: () => boolean
  save: (paths: string[], key: string) => Promise<number>
  info: (message: string) => void
}): Promise<void> {
  const entry = incrementalEntryKey(deps.key, deps.revision)
  if (deps.restoredFrom === entry) {
    deps.info(
      `Not saving the incremental state: this job restored it from ${entry}, and GitHub never replaces a cache entry`
    )
    return
  }
  await deps.prepare()
  if (!directoryHasEntries(incrementalDirectory(deps.mbxCache)) || deps.unchanged()) return
  await saveIncrementalEntry(deps)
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
 * Restores the newest incremental state saved beside the cache restored as
 * `restoredKey`, unless that cache holds it already, or this job's restore plan
 * says no workspace unit will be rebuilt. A saving job can skip the whole
 * entry on an exact hit, but never extracts only part of it. Never throws.
 */
export async function restoreIncrementalEntry(deps: {
  mbxCache: string
  restoredKey: string
  /** This run's revision: its own state, saved by an earlier attempt, comes first. */
  revision: string
  targetDirectory: string
  /** The plan the large entry was restored with, if it was restored selectively. */
  selective: SelectiveRestore | undefined
  /** A saving job predicted no rebuild for this exact target and manifest. */
  idle?: {key: string; manifest: string}
  env: NodeJS.ProcessEnv
  /**
   * Restores the entry saved as `key`, or else the newest one whose key starts
   * with one of `restoreKeys`, and returns the key it restored.
   */
  restore: (paths: string[], key: string, restoreKeys: string[]) => Promise<string | undefined>
  /** Told the key of the entry the state was restored from. */
  onRestored?: (key: string) => void
  info: (message: string) => void
  warn: (message: string) => void
}): Promise<IncrementalRestore> {
  const directory = incrementalDirectory(deps.mbxCache)
  const keys = incrementalRestoreKeys(deps.restoredKey, deps.revision)
  if (directoryHasEntries(directory) || !keys) return 'carried'
  // A plan that was recorded for another tree says nothing about this one.
  const selective =
    deps.selective && restoredTreeMatchesPlan(deps.targetDirectory, deps.selective)
      ? deps.selective
      : undefined
  if (
    selective?.selection.rebuilt === 0 ||
    (deps.idle?.key === deps.restoredKey && restoredTreeMatchesPlan(deps.targetDirectory, deps.idle))
  ) {
    deps.info('Not downloading the incremental state: no workspace unit will be rebuilt')
    return 'not-needed'
  }
  /** The key that was restored; a failure leaves nothing behind. */
  const attempt = async (
    wrapper: string | undefined
  ): Promise<{key: string} | 'missing' | 'failed'> => {
    const searchPath = deps.env.PATH
    if (wrapper) deps.env.PATH = `${wrapper}${path.delimiter}${searchPath ?? ''}`
    let failure: string | undefined
    try {
      const restored = await deps.restore([directory], keys.key, keys.restoreKeys)
      if (restored !== undefined) return {key: restored}
    } catch (error) {
      failure = message(error)
    } finally {
      if (wrapper) {
        if (searchPath === undefined) delete deps.env.PATH
        else deps.env.PATH = searchPath
      }
    }
    if (failure === undefined && !directoryHasEntries(directory)) return 'missing'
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
  // compiled, and try again whole when that did not work. The plan names the
  // state files the large entry's save saw; a newer entry's other files are
  // restored, which costs extraction and nothing else.
  let restored = await attempt(selective?.wrapper.directory)
  if (restored === 'failed' && selective) restored = await attempt(undefined)
  if (typeof restored === 'object') {
    deps.info(`Restored the incremental state from ${restored.key}`)
    deps.onRestored?.(restored.key)
    return 'restored'
  }
  deps.info('No incremental state was restored; crates that are compiled start from scratch')
  return 'missing'
}

/**
 * Whether anything in the incremental state was written or removed after
 * `since`, a time in milliseconds taken once the state was restored.
 *
 * Extraction gives every file and directory the time it had when it was
 * saved, so only what a compilation or a collection did since shows up: a new
 * rustc session, a file in one, or an entry removed from a directory. A state
 * nothing changed is the one an entry already holds, and is not saved again.
 * A directory that cannot be read counts as changed.
 */
export function stateChangedSince(directory: string, since: number): boolean {
  const visit = (current: string): boolean => {
    let entries
    try {
      if (lstatSync(current).mtimeMs > since) return true
      entries = readdirSync(current, {withFileTypes: true})
    } catch {
      return true
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (visit(child)) return true
        continue
      }
      try {
        if (lstatSync(child).mtimeMs > since) return true
      } catch {
        return true
      }
    }
    return false
  }
  return visit(directory)
}
