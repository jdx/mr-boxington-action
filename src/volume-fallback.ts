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
 */
import {existsSync, realpathSync, statSync} from 'node:fs'
import path from 'node:path'

/** What `isMountedVolume` needs to know about a directory and the home directory. */
export interface VolumeFacts {
  /**
   * The directory, or its nearest existing ancestor when it does not exist
   * yet, as `path.resolve` gives it.
   */
  checked: string
  /** `realpath` of `checked`. */
  real: string
  /** The device ID (`stat.dev`) of `checked`. */
  device: number | bigint
  /** The device ID of the user's home directory. */
  homeDevice: number | bigint
}

/**
 * Whether a directory is on a mounted volume: reached through a symlink
 * somewhere on its path, or on a different filesystem from the home
 * directory. A volume action either mounts a filesystem at the path or links
 * the path to one.
 */
export function isMountedVolume(facts: VolumeFacts): boolean {
  return facts.real !== facts.checked || facts.device !== facts.homeDevice
}

/** The filesystem calls `volumeFacts` makes, injectable for tests. */
export interface VolumeProbe {
  exists: (directory: string) => boolean
  realpath: (directory: string) => string
  device: (directory: string) => number | bigint
}

export const defaultVolumeProbe: VolumeProbe = {
  exists: directory => existsSync(directory),
  realpath: directory => realpathSync(directory),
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
  let checked = path.resolve(directory)
  while (!probe.exists(checked)) {
    const parent = path.dirname(checked)
    if (parent === checked) break
    checked = parent
  }
  return {
    checked,
    real: probe.realpath(checked),
    device: probe.device(checked),
    homeDevice: probe.device(home)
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
