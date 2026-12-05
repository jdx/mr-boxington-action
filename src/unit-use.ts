import {execFileSync} from 'node:child_process'
import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'

/**
 * When a build last used each build unit of a cached target directory.
 *
 * Cargo builds a crate under a new hash whenever its version, its features or
 * anything it depends on changes, and leaves the unit it built before where it
 * was. The save keeps artifacts by package name, so those older units stayed
 * in every later entry: one dependency update left a second copy of every
 * crate that depends on it.
 *
 * mbx removes such units from a target directory by itself. It reads when a
 * build last used a unit from the access times of the files in the unit's
 * fingerprint directory, which Cargo reads on every build, fresh or not. A
 * cache restore loses exactly that: `tar` gives every file it extracts the
 * time of the extraction as its access time, so in a job that restored the
 * cache every unit looks used a moment ago, for ever.
 *
 * So the entry carries the times itself, in a file at the top of the target
 * directory. The save reads it before pruning, gives the units this job did
 * not use the last use an earlier job recorded, lets `mbx gc` judge the
 * directory, and writes the file again from what is left.
 *
 * Only access times are ever moved, and only on units the job did not use.
 * Modification times are not written at all: Cargo compares them.
 * Nothing here removes a file: which units go, and after how long, is mbx's
 * decision alone.
 */
export const UNIT_USE_FILE = '.mbx-unit-use.json'

const UNIT_USE_VERSION = 1
const PROBE_PREFIX = '.mbx-access-time-probe-'
const DAY_MS = 24 * 60 * 60 * 1000
/** How long before the probe's read its file was last accessed. */
const PROBE_ACCESSED_AGO_MS = 60_000

/** Fingerprint directory, relative to the target directory with `/` between names, to its last use in milliseconds. */
export type UnitUse = Map<string, number>

function subdirectories(directory: string): string[] {
  try {
    return readdirSync(directory, {withFileTypes: true})
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

function collectFingerprintDirectories(directory: string, relative: string, found: string[]): void {
  const names = subdirectories(directory)
  if (!names.some(name => ['build', '.fingerprint', 'deps'].includes(name))) {
    for (const name of names) {
      collectFingerprintDirectories(path.join(directory, name), `${relative}${name}/`, found)
    }
    return
  }
  // Cargo before 1.100: one directory for each unit under `.fingerprint`.
  for (const unit of subdirectories(path.join(directory, '.fingerprint'))) {
    found.push(`${relative}.fingerprint/${unit}`)
  }
  // From Cargo 1.100 a unit owns `build/<package>/<hash>/`.
  const build = path.join(directory, 'build')
  for (const pkg of subdirectories(build)) {
    for (const unit of subdirectories(path.join(build, pkg))) {
      if (subdirectories(path.join(build, pkg, unit)).includes('fingerprint')) {
        found.push(`${relative}build/${pkg}/${unit}/fingerprint`)
      }
    }
  }
}

/**
 * Every unit's fingerprint directory under a target directory, in both of
 * Cargo's layouts, relative to it. Profiles are found the way the pruning
 * finds them: a directory holding `build`, `.fingerprint` or `deps`.
 */
export function fingerprintDirectories(targetDirectory: string): string[] {
  const found: string[] = []
  collectFingerprintDirectories(targetDirectory, '', found)
  return found.sort()
}

/**
 * When a build last used the unit whose fingerprint directory this is: the
 * latest access or modification time of the files in it, or the directory's
 * own modification time, as mbx reads it. Undefined when it cannot be read.
 */
export function lastUse(directory: string): number | undefined {
  try {
    let latest = statSync(directory).mtimeMs
    for (const name of readdirSync(directory)) {
      const metadata = lstatSync(path.join(directory, name))
      latest = Math.max(latest, metadata.atimeMs, metadata.mtimeMs)
    }
    return latest
  } catch {
    return undefined
  }
}

/**
 * The last uses a restored entry carries. The file came out of a cache entry,
 * so anything that is not a positive number under a string is dropped, and its
 * names are only ever looked up, never opened.
 */
export function readUnitUse(targetDirectory: string): UnitUse {
  const units: UnitUse = new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path.join(targetDirectory, UNIT_USE_FILE), 'utf8'))
  } catch {
    return units
  }
  if (typeof parsed !== 'object' || parsed === null) return units
  const {version, units: recorded} = parsed as {version?: unknown; units?: unknown}
  if (version !== UNIT_USE_VERSION || typeof recorded !== 'object' || recorded === null) return units
  for (const [name, value] of Object.entries(recorded)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) units.set(name, value)
  }
  return units
}

/** The last use of every unit in the target directory, as its files say now. */
export function recordUnitUse(targetDirectory: string): UnitUse {
  const units: UnitUse = new Map()
  for (const relative of fingerprintDirectories(targetDirectory)) {
    const use = lastUse(path.join(targetDirectory, ...relative.split('/')))
    if (use !== undefined) units.set(relative, use)
  }
  return units
}

export function writeUnitUse(targetDirectory: string, units: UnitUse): void {
  const sorted = Object.fromEntries([...units].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  writeFileSync(
    path.join(targetDirectory, UNIT_USE_FILE),
    `${JSON.stringify({version: UNIT_USE_VERSION, units: sorted})}\n`
  )
}

export function removeUnitUse(targetDirectory: string): void {
  rmSync(path.join(targetDirectory, UNIT_USE_FILE), {force: true})
}

/**
 * Whether a build's read of a restored file will move the file's access time.
 * With `noatime`, and where a filesystem keeps no access times or keeps them
 * coarsely, a unit a build used looks as unused as one it did not, and nothing
 * may be concluded from either.
 *
 * The probe is one file, written, read and removed, in the state a restore
 * leaves a file in: modified days ago and accessed a moment ago. That is the
 * state that matters. A filesystem that only refreshes an access time older
 * than the modification time would pass a probe made the other way round and
 * still leave every restored unit looking unused.
 */
export function accessTimesRecorded(directory: string, now: number = Date.now()): boolean {
  let probeDirectory: string | undefined
  try {
    probeDirectory = mkdtempSync(path.join(directory, PROBE_PREFIX))
    const probe = path.join(probeDirectory, 'probe')
    writeFileSync(probe, 'probe')
    const accessed = now - PROBE_ACCESSED_AGO_MS
    utimesSync(probe, accessed / 1000, (now - 2 * DAY_MS) / 1000)
    const descriptor = openSync(probe, 'r')
    try {
      readSync(descriptor, Buffer.alloc(8), 0, 8, 0)
    } finally {
      closeSync(descriptor)
    }
    return lstatSync(probe).atimeMs > accessed + PROBE_ACCESSED_AGO_MS / 2
  } catch {
    return false
  } finally {
    if (probeDirectory) rmSync(probeDirectory, {recursive: true, force: true})
  }
}

/**
 * Whether this save judges build units by their last use. Only on Linux, where
 * it has been followed through restores and builds: `tar` there gives every
 * extracted file a new access time and a build's read then moves it. Other
 * platforms differ in both halves (a `tar` that puts the saved access times
 * back, a filesystem that defers or skips the update), so their entries are
 * saved as they were before.
 */
export function tracksUnitUse(platform: NodeJS.Platform, targetDirectory: string): boolean {
  return platform === 'linux' && accessTimesRecorded(targetDirectory)
}

/** Sets the access time of `files` to `seconds` and nothing else. */
export type SetAccessTime = (files: string[], seconds: number) => void

/**
 * Sets only the access time, with `touch -a`. Node's `utimes` always writes
 * both times, and the modification time it is handed back has passed through
 * a floating-point number of seconds, which moves it by a fraction of a
 * microsecond. `touch -a` tells the kernel to leave the modification time as
 * it is. Whole seconds are plenty for rules counted in days.
 */
export const touchAccessTime: SetAccessTime = (files, seconds) => {
  execFileSync('touch', ['-a', '-c', '-d', `@${seconds}`, '--', ...files], {
    stdio: 'ignore',
    timeout: 30_000
  })
}

export interface SettledUnitUse {
  /** Units in the target directory. */
  units: number
  /** Units no build has read or written since the restore. */
  unused: number
  /** Unused units given the last use an earlier job recorded. */
  aged: number
}

/**
 * Give every unit this job did not use the last use the restored entry
 * recorded for it.
 *
 * A unit counts as used when anything in its fingerprint directory was read
 * or written after `restoredAt`, the moment the main step finished restoring:
 * the extraction left every access time before that, and Cargo's first read
 * of a file moves it. A unit the job used keeps the time that read left.
 *
 * An unused unit the entry recorded no time for keeps the time of the
 * extraction, so it starts ageing from this job. One whose recorded time is
 * not earlier than what its files say is left alone as well: times only ever
 * move back to what a build is known to have done.
 *
 * Only the access times of the unit's files are set, to the recorded time in
 * whole seconds. A unit whose times cannot be set keeps looking recently
 * used, which only keeps it longer.
 */
export function settleUnitUse(options: {
  targetDirectory: string
  recorded: UnitUse
  restoredAt: number
  setAccessTime?: SetAccessTime
}): SettledUnitUse {
  const setAccessTime = options.setAccessTime ?? touchAccessTime
  const result: SettledUnitUse = {units: 0, unused: 0, aged: 0}
  for (const relative of fingerprintDirectories(options.targetDirectory)) {
    const directory = path.join(options.targetDirectory, ...relative.split('/'))
    const use = lastUse(directory)
    if (use === undefined) continue
    result.units += 1
    if (use > options.restoredAt) continue
    result.unused += 1
    const known = options.recorded.get(relative)
    if (known === undefined || known >= use) continue
    try {
      const files = readdirSync(directory)
        .map(name => path.join(directory, name))
        .filter(file => lstatSync(file).isFile())
      if (files.length > 0) setAccessTime(files, Math.floor(known / 1000))
      result.aged += 1
    } catch {
      // Left looking recently used.
    }
  }
  return result
}

export function describeSettledUnitUse(settled: SettledUnitUse): string {
  const units = `${settled.units} build ${settled.units === 1 ? 'unit' : 'units'}`
  if (settled.unused === 0) return `This job used all ${units} in the target directory`
  return (
    `This job did not use ${settled.unused} of the ${units} in the target directory; ` +
    `mbx removes a unit once a newer build has replaced it and no job has used it for a week`
  )
}
