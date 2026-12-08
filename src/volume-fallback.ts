/**
 * The local backend's empty-volume fallback.
 *
 * A CI cache volume mounted over mbx's cache directory is often handed to a
 * job brand new and empty, and that job then compiles everything from
 * scratch. When the directory is on such a volume and empty, the local
 * backend runs as the GitHub backend's non-isolated `objects` mode against it
 * instead: it restores portable mbx objects from the GitHub Actions cache into
 * the volume and saves them again under that mode's rules.
 *
 * The decisions are pure functions of facts gathered elsewhere, so each case
 * can be tested without a mounted volume.
 *
 * The fallback must never fail a job that plain `local` would have passed.
 * A failure before the restore leaves the job as plain `local`; a failed
 * restore or import, or anything in the post step, only warns, and the build
 * goes on from whatever is in the store.
 */
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, readdirSync, statSync} from 'node:fs'
import path from 'node:path'

/** What `isMountedVolume` needs to know about a directory and the home directory. */
export interface VolumeFacts {
  /**
   * The directory, or its nearest existing ancestor when it does not exist
   * yet, as `path.resolve` gives it.
   */
  checked: string
  /** The device ID (`stat.dev`) of `checked`. */
  device: number | bigint
  /** The device ID of the user's home directory. */
  homeDevice: number | bigint
  /** Whether the directory's own path is a symbolic link; an ancestor's link does not count. */
  storeIsSymlink: boolean
}

/**
 * Whether a directory is on a mounted volume: on a different filesystem from
 * the home directory, or itself a symbolic link. A volume action either mounts
 * a filesystem at the path or links the path to one. A link further up the
 * path, such as a home directory reached through one, is not a volume by
 * itself; when it leads to another filesystem the device IDs differ.
 */
export function isMountedVolume(facts: VolumeFacts): boolean {
  return facts.device !== facts.homeDevice || facts.storeIsSymlink
}

/** The filesystem calls `volumeFacts` makes, injectable for tests. */
export interface VolumeProbe {
  exists: (directory: string) => boolean
  /** Whether the path itself is a symbolic link; false when nothing is there. */
  isSymlink: (directory: string) => boolean
  device: (directory: string) => number | bigint
}

export const defaultVolumeProbe: VolumeProbe = {
  exists: directory => existsSync(directory),
  isSymlink: directory => {
    try {
      return lstatSync(directory).isSymbolicLink()
    } catch {
      return false
    }
  },
  device: directory => statSync(directory).dev
}

/**
 * The facts `isMountedVolume` decides on, for `directory`, or its nearest
 * existing ancestor when it does not exist yet. Throws when the filesystem
 * cannot answer.
 */
export function volumeFacts(
  directory: string,
  home: string,
  probe: VolumeProbe = defaultVolumeProbe
): VolumeFacts {
  const store = path.resolve(directory)
  let checked = store
  while (!probe.exists(checked)) {
    const parent = path.dirname(checked)
    if (parent === checked) break
    checked = parent
  }
  return {
    checked,
    device: probe.device(checked),
    homeDevice: probe.device(home),
    storeIsSymlink: probe.isSymlink(store)
  }
}

/**
 * mbx's cache directory: the one a volume is mounted over, holding the
 * action store `mbx cache dir` prints (`<cache directory>/actions`) and the
 * object store beside it.
 */
export function mbxCacheRoot(actionStore: string): string {
  return path.basename(actionStore) === 'actions' ? path.dirname(actionStore) : actionStore
}

export interface VolumeFallbackInputs {
  /** The `empty-volume-fallback` input. */
  enabled: boolean
  /** Whether mbx's cache directory is on a mounted volume. */
  mountedVolume: boolean
  /** Whether that directory is absent or holds no entries, before the action creates anything. */
  storeEmpty: boolean
  /** Whether the GitHub Actions cache runtime is available to the step. */
  runtimeAvailable: boolean
}

/** `apply`, or why the local backend stays as it is. */
export type VolumeFallbackDecision = 'apply' | 'disabled' | 'not-volume' | 'not-empty' | 'no-runtime'

export function volumeFallbackDecision(inputs: VolumeFallbackInputs): VolumeFallbackDecision {
  if (!inputs.enabled) return 'disabled'
  if (!inputs.mountedVolume) return 'not-volume'
  if (!inputs.storeEmpty) return 'not-empty'
  if (!inputs.runtimeAvailable) return 'no-runtime'
  return 'apply'
}

/**
 * The line the local backend logs for a decision, or undefined when it logs
 * nothing new: a job that is not on an empty volume looks as it always did.
 */
export function describeVolumeFallback(
  decision: VolumeFallbackDecision,
  storeDirectory: string
): string | undefined {
  switch (decision) {
    case 'apply':
      return (
        `mbx's store at ${storeDirectory} is on a mounted volume and is empty; restoring ` +
        'portable mbx objects from the GitHub Actions cache into it ' +
        '(set empty-volume-fallback: false to turn this off)'
      )
    case 'no-runtime':
      return (
        `mbx's store at ${storeDirectory} is on a mounted volume and is empty, and no GitHub ` +
        'Actions cache is available to this step; the build starts from an empty store'
      )
    default:
      return undefined
  }
}

/** The parts of a fallback job whose failure is turned into a warning. */
export type FallbackStage = 'prepare' | 'restore' | 'import' | 'post'

/**
 * What a fallback job does when `stage` fails: a failed restore or import
 * keeps the fallback, so the post step can still save what the build makes;
 * anything else in the main step leaves the job as plain `local`; the post
 * step only warns.
 */
export function fallbackFailureOutcome(stage: FallbackStage): 'plain-local' | 'continue' {
  return stage === 'prepare' ? 'plain-local' : 'continue'
}

const STAGE_ACTIONS: Record<FallbackStage, string> = {
  prepare: 'be set up',
  restore: 'restore from the GitHub Actions cache',
  import: 'import the restored objects with mbx cache import',
  post: 'export and save the objects'
}

/** The warning for a failed fallback stage. */
export function describeFallbackFailure(
  stage: FallbackStage,
  error: unknown,
  storeDirectory: string
): string {
  const reason = error instanceof Error ? error.message : String(error)
  const after =
    fallbackFailureOutcome(stage) === 'plain-local'
      ? 'continuing as the plain local backend; '
      : ''
  return (
    `The empty-volume fallback could not ${STAGE_ACTIONS[stage]} (${reason}); ` +
    `${after}the build continues from whatever is in mbx's store at ${storeDirectory}`
  )
}

/**
 * The key segment that keeps each job's fallback entry apart: the toolchain
 * segment followed by the job's ID from the workflow.
 *
 * An entry holds what one job built, and jobs of one workflow build different
 * things with the same compiler (a build job, a test job), so under one key
 * the first job to save would keep the others from saving, and every job
 * would restore that one job's objects. The toolchain comes first so that a
 * job with no entry of its own can still restore another job's entry for the
 * same compiler through the toolchain's prefix.
 *
 * The job's ID is written as it is and closed with a `.`, a character no job
 * ID contains, so the restore prefix of `build` does not also match the
 * entries of `build-test`, and no two IDs share a segment. A name that is not
 * a job ID (GitHub allows letters, digits, `_` and `-`), or is too long for a
 * key, is replaced by a digest of all of it.
 */
export function fallbackKeyScope(toolchain: string, job: string | undefined): string {
  if (!job) return toolchain
  const name = /^[A-Za-z0-9_-]{1,64}$/.test(job)
    ? job
    : `.${createHash('sha256').update(job).digest('hex').slice(0, 16)}`
  return `${toolchain}-job-${name}.`
}

/** What a look inside mbx's cache directory found. */
export type StoreContents = 'empty' | 'occupied' | 'unreadable'

/** Directories visited before a tree without a single file is called occupied. */
const STORE_WALK_LIMIT = 2048

/**
 * Whether mbx's cache directory holds anything a build could use.
 *
 * A file anywhere below it counts; directories alone do not. A new ext4
 * volume carries `lost+found`, and a job that failed before its build leaves
 * the directories this action and mbx make, and neither is a store to build
 * from. A directory that cannot be read is `unreadable`, which the caller
 * leaves alone: nothing shows that it is empty. A missing directory is empty.
 *
 * The walk stops at the first file, so a warm store costs one or two reads,
 * and a tree of more than `limit` directories without a file is called
 * occupied rather than walked to the end.
 */
export function storeContents(directory: string, limit = STORE_WALK_LIMIT): StoreContents {
  const pending = [directory]
  let visited = 0
  while (pending.length > 0) {
    const current = pending.pop() as string
    if (++visited > limit) return 'occupied'
    let entries
    try {
      entries = readdirSync(current, {withFileTypes: true})
    } catch (error) {
      // Gone since it was listed, or never there: nothing to count.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return 'unreadable'
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) return 'occupied'
      // The filesystem's own directory, readable only by root.
      if (current === directory && entry.name === 'lost+found') continue
      pending.push(path.join(current, entry.name))
    }
  }
  return 'empty'
}
