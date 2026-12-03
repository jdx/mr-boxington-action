/**
 * Carry the files a build script generated into the source tree, so the script
 * is not run again in every job.
 *
 * Some build scripts write a file beside their sources, in a path git ignores,
 * and ask Cargo to watch it. A fresh checkout does not have the file, so Cargo
 * runs the script again, and then rebuilds the package and everything that
 * depends on it, whatever the cache restored. Saved times cannot help: the
 * file is not tracked, so it gets none, and the script's own sources are
 * recorded without a time (see `source-inputs.ts`).
 *
 * The job that saves the cache copies such files into the small entry that
 * holds the saved source times. The restoring job puts back each one that is
 * absent from the checkout, and gives it, and the directories the script made
 * for it, a time older than the script's run, so Cargo sees the script as
 * fresh. The script's tracked sources then keep their saved times.
 *
 * This says more than the saved tree does. Cargo compares a watched path with
 * the moment the script started, so a file the script wrote during its run
 * looks changed, and a second build in the saving job would have run the
 * script once more. The older time claims the file is what that run left
 * behind and that running the script again would change nothing. What keeps
 * the claim narrow:
 * - Only a file written while the one script run that watches it was running
 *   is carried (or one this action put back itself and nobody changed since).
 *   A file another step supplied before the build is left to that step.
 * - Only files git ignores are carried, and only regular files within the size
 *   limits below. A file that a compiled crate reads directly (it is named in
 *   rustc's dep-info) is not carried.
 * - A file already in the checkout is never overwritten. With the carried
 *   content it gets the old time; with other content it gets a new time, so
 *   Cargo runs the script again.
 * - A directory gets the old time only while it lists exactly the names it
 *   listed when the tree was saved.
 * - When the restored tree is not the one the files were saved with, the files
 *   this action put back are removed again.
 *
 * Setting a time to the nanosecond is not needed: every time given is a whole
 * second, not later than the start of any script run that watches the path.
 */
import {createHash} from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  utimesSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import path from 'node:path'
import {isBelow, type ScriptRun} from './source-inputs.js'
import {directoryDigest, type GitRunner} from './source-times.js'

/** The record's name inside the saved times' own cache entry. */
export const CARRIED_FILE = 'carried.json'
/** The directory beside it that holds the files, at their paths below the repository root. */
export const CARRIED_DIRECTORY = 'carried'
const VERSION = 1
export const MAX_CARRIED_FILE_BYTES = 16 * 1024 * 1024
export const MAX_CARRIED_BYTES = 64 * 1024 * 1024
export const MAX_CARRIED_FILES = 64

export interface CarriedFile {
  sha256: string
  size: number
  /** The whole second the restoring job gives the file. */
  seconds: number
  /** Whether anyone may execute it. */
  executable: boolean
}

export interface CarriedDirectory {
  /** `directoryDigest` of the directory when the tree was saved. */
  digest: string
  seconds: number
}

export interface CarriedRecords {
  version: number
  /** SHA-256 of the saved times these were recorded with. */
  savedTimes: string
  /** Paths below the repository root, with forward slashes. */
  files: Record<string, CarriedFile>
  dirs: Record<string, CarriedDirectory>
}

/** What the saving job decided to carry. */
export interface CarryPlan {
  root: string
  files: Map<string, CarriedFile>
  dirs: Map<string, CarriedDirectory>
  /** The untracked entries a build script may watch without losing its saved times. */
  covered: Set<string>
}

function lstat(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, {bigint: true})
  } catch {
    return undefined
  }
}

function sha256Of(file: string): string | undefined {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return undefined
  }
}

const NS = 1_000_000_000n

/** A path below the root with no `.`, `..` or empty part, as git prints one. */
function isPlainKey(key: string): boolean {
  return (
    key !== '' &&
    !key.startsWith('/') &&
    !key.includes('\\') &&
    !key.includes('\0') &&
    !key.includes('\n') &&
    !key.split('/').some(part => part === '' || part === '.' || part === '..')
  )
}

/** A script run as Cargo timed it. */
interface Timed {
  run: ScriptRun
  /** The time Cargo compares watched paths with: when the script started. */
  started: bigint
  /** When Cargo wrote down what the script printed to stderr: after it exited. */
  finished: bigint
}

function timed(run: ScriptRun): Timed | undefined {
  const output = lstat(run.output)
  const directory = path.dirname(run.output)
  const stderr = lstat(path.join(directory, 'stderr'))
  if (!output || !stderr) return undefined
  return {run, started: output.mtimeNs, finished: stderr.mtimeNs}
}

/**
 * The whole second to give a path with modification time `modified`, or
 * nothing when it must not get one. It gets one when exactly one of the runs
 * that watch it was going while it was last written and the others started
 * later, or when no run has started since and `ours` says the path is as this
 * action left it in this job.
 */
function secondsFor(modified: bigint, watchers: Timed[], ours: boolean): number | undefined {
  if (watchers.length === 0) return undefined
  const writers = watchers.filter(watcher => modified > watcher.started)
  if (writers.length > 1) return undefined
  const [writer] = writers
  if (writer && modified > writer.finished) return undefined
  if (!writer && !ours) return undefined
  let earliest = watchers[0]!.started
  for (const watcher of watchers) if (watcher.started < earliest) earliest = watcher.started
  const seconds = Number(earliest / NS)
  return seconds > 0 ? seconds : undefined
}

/** The regular files below an untracked entry, or nothing when it holds anything else. */
function filesBelow(root: string, key: string, limit: number): string[] | undefined {
  const stats = lstat(path.join(root, key))
  if (!stats) return undefined
  if (stats.isFile()) return [key]
  if (!stats.isDirectory()) return undefined
  const found: string[] = []
  let names: string[]
  try {
    names = readdirSync(path.join(root, key))
  } catch {
    return undefined
  }
  // An empty directory would not be made again.
  if (names.length === 0) return undefined
  for (const name of names) {
    const below = filesBelow(root, `${key}/${name}`, limit - found.length)
    if (!below) return undefined
    found.push(...below)
    if (found.length > limit) return undefined
  }
  return found
}

/** Which of the paths git ignores. */
function ignoredBy(git: GitRunner, root: string, keys: string[]): Set<string> {
  if (keys.length === 0) return new Set()
  try {
    // Exits with 1, which the runner throws for, when none is ignored. A name
    // git prints in quotes matches no key, and so is not carried.
    const output = git(['-c', 'core.quotePath=off', '-C', root, 'check-ignore', '--', ...keys])
    return new Set(output.split(/\r?\n/).filter(Boolean))
  } catch {
    return new Set()
  }
}

/**
 * Decides which untracked files the saved tree's build scripts watch can be
 * carried. `restored` is what the main step of this job put back, when it did.
 */
export function planCarried(options: {
  root: string
  runs: ScriptRun[]
  trackedDirs: ReadonlySet<string>
  /** Untracked files a compiled unit read, which are not carried. */
  readByUnits?: ReadonlySet<string>
  restored?: CarriedRecords
  git: GitRunner
}): CarryPlan {
  const plan: CarryPlan = {root: options.root, files: new Map(), dirs: new Map(), covered: new Set()}
  const runs = options.runs.map(timed)
  const watchersOf = (key: string): Timed[] | undefined => {
    const watchers: Timed[] = []
    for (let index = 0; index < runs.length; index++) {
      const run = options.runs[index]!
      if (!run.watched.some(watched => isBelow(key, watched))) continue
      const known = runs[index]
      // A run that cannot be timed: nothing it watches is carried.
      if (!known) return undefined
      watchers.push(known)
    }
    return watchers
  }

  const entries = new Map<string, string[]>()
  for (const run of options.runs) {
    for (const entry of run.untracked) {
      if (entries.has(entry) || !isPlainKey(entry)) continue
      const files = filesBelow(options.root, entry, MAX_CARRIED_FILES)
      if (files) entries.set(entry, files)
    }
  }
  const candidates = [...new Set([...entries.values()].flat())]
  const ignored = ignoredBy(options.git, options.root, candidates)
  const files = new Map<string, CarriedFile>()
  for (const key of candidates) {
    if (!ignored.has(key) || options.readByUnits?.has(key)) continue
    const file = path.join(options.root, key)
    const stats = lstat(file)
    if (!stats?.isFile() || stats.size > BigInt(MAX_CARRIED_FILE_BYTES)) continue
    const watchers = watchersOf(key)
    if (!watchers) continue
    const digest = sha256Of(file)
    if (!digest) continue
    const before = options.restored?.files[key]
    const ours =
      before !== undefined &&
      before.sha256 === digest &&
      stats.mtimeNs === BigInt(before.seconds) * NS
    const seconds = secondsFor(stats.mtimeNs, watchers, ours)
    if (seconds === undefined) continue
    // Read again: the same file, unchanged while it was hashed.
    const after = lstat(file)
    if (!after || after.mtimeNs !== stats.mtimeNs || after.size !== stats.size) continue
    files.set(key, {
      sha256: digest,
      size: Number(stats.size),
      seconds,
      executable: (Number(stats.mode) & 0o111) !== 0
    })
  }

  // An entry is carried whole or not at all: Cargo watches every file below a
  // directory, and one that is missing makes the script run again anyway.
  let bytes = 0
  for (const [entry, below] of entries) {
    if (!below.every(key => files.has(key))) continue
    const size = below.reduce((sum, key) => sum + (plan.files.has(key) ? 0 : files.get(key)!.size), 0)
    if (bytes + size > MAX_CARRIED_BYTES || plan.files.size + below.length > MAX_CARRIED_FILES) continue
    bytes += size
    for (const key of below) plan.files.set(key, files.get(key)!)
    plan.covered.add(entry)
  }
  for (const key of plan.files.keys()) plan.covered.add(key)

  // The directories the script made or changed on the way to each file, up to
  // the first one that holds a tracked file.
  for (const key of plan.files.keys()) {
    for (let dir = path.posix.dirname(key); ; dir = path.posix.dirname(dir)) {
      if (!plan.dirs.has(dir)) {
        const directory = dir === '.' ? options.root : path.join(options.root, dir)
        try {
          const stats = lstat(directory)
          const watchers = stats?.isDirectory() ? watchersOf(dir) : undefined
          if (stats && watchers) {
            const digest = directoryDigest(directory)
            const before = options.restored?.dirs[dir]
            const ours =
              before !== undefined &&
              before.digest === digest &&
              stats.mtimeNs === BigInt(before.seconds) * NS
            const seconds = secondsFor(stats.mtimeNs, watchers, ours)
            if (seconds !== undefined) plan.dirs.set(dir, {digest, seconds})
          }
        } catch {
          // Left out: the directory then gets a new time and the script runs.
        }
      }
      if (dir === '.' || options.trackedDirs.has(dir)) break
    }
  }
  return plan
}

/** One line for the log about what is carried, or nothing when nothing is. */
export function describeCarryPlan(plan: CarryPlan | undefined): string | undefined {
  if (!plan || plan.files.size === 0) return undefined
  let bytes = 0
  for (const file of plan.files.values()) bytes += file.size
  return (
    `Generated files: carrying ${plan.files.size} that build scripts wrote into the source tree ` +
    `(${(bytes / 1024).toFixed(0)} KiB): ${[...plan.files.keys()].slice(0, 5).join(', ')}` +
    (plan.files.size > 5 ? ', ...' : '')
  )
}

/**
 * Copies the planned files into the saved times' entry and writes their
 * record. Returns whether anything was written; on any doubt nothing is, and
 * the restoring job's Cargo then finds the files missing and runs the scripts.
 */
export function writeCarried(entryDirectory: string, plan: CarryPlan, savedTimes: string): boolean {
  const directory = path.join(entryDirectory, CARRIED_DIRECTORY)
  const record = path.join(entryDirectory, CARRIED_FILE)
  rmSync(directory, {recursive: true, force: true})
  rmSync(record, {force: true})
  if (plan.files.size === 0 || !savedTimes) return false
  try {
    for (const [key, file] of plan.files) {
      const copy = path.join(directory, key)
      mkdirSync(path.dirname(copy), {recursive: true})
      copyFileSync(path.join(plan.root, key), copy)
      // The file may have changed since it was planned.
      if (sha256Of(copy) !== file.sha256) throw new Error(`${key} changed while it was saved`)
    }
    const records: CarriedRecords = {
      version: VERSION,
      savedTimes,
      files: Object.fromEntries(plan.files),
      dirs: Object.fromEntries(plan.dirs)
    }
    writeFileSync(record, JSON.stringify(records))
    return true
  } catch {
    rmSync(directory, {recursive: true, force: true})
    rmSync(record, {force: true})
    return false
  }
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** The record in a restored entry, or nothing when it has no usable one. */
export function readCarried(entryDirectory: string): CarriedRecords | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path.join(entryDirectory, CARRIED_FILE), 'utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const records = parsed as Partial<CarriedRecords>
  if (records.version !== VERSION || typeof records.savedTimes !== 'string') return undefined
  const {files, dirs} = records
  if (typeof files !== 'object' || files === null || typeof dirs !== 'object' || dirs === null) {
    return undefined
  }
  if (Object.keys(files).length > MAX_CARRIED_FILES) return undefined
  let bytes = 0
  for (const [key, file] of Object.entries(files)) {
    if (!isPlainKey(key) || typeof file !== 'object' || file === null) return undefined
    if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) return undefined
    if (typeof file.size !== 'number' || file.size < 0 || file.size > MAX_CARRIED_FILE_BYTES) {
      return undefined
    }
    if (!isSeconds(file.seconds) || typeof file.executable !== 'boolean') return undefined
    bytes += file.size
  }
  if (bytes > MAX_CARRIED_BYTES) return undefined
  for (const [key, dir] of Object.entries(dirs)) {
    if (key !== '.' && !isPlainKey(key)) return undefined
    if (typeof dir !== 'object' || dir === null) return undefined
    if (typeof dir.digest !== 'string' || !isSeconds(dir.seconds)) return undefined
  }
  return records as CarriedRecords
}

/** What became of a carried file: put back, found with the same content, or neither. */
export type CarriedOutcome = 'placed' | 'same' | 'differs' | 'failed'

export interface CarriedRestore {
  root: string
  records: CarriedRecords
  files: Map<string, CarriedOutcome>
  /** Directories made for the files, deepest last. */
  made: string[]
}

/** Whether every directory from the root down to `key`'s own is a real directory, making the missing ones. */
function makeParents(root: string, key: string, made: string[]): boolean {
  let directory = root
  let below = ''
  for (const part of key.split('/').slice(0, -1)) {
    directory = path.join(directory, part)
    below = below === '' ? part : `${below}/${part}`
    const stats = lstat(directory)
    if (stats) {
      if (!stats.isDirectory()) return false
      continue
    }
    mkdirSync(directory)
    made.push(below)
  }
  return true
}

/**
 * Puts back the carried files that the checkout does not have, before the
 * source times are set and the cache is restored. Times are left for
 * `finishCarried`, when it is known which tree was restored. Never throws.
 */
export function placeCarried(deps: {
  entryDirectory: string
  cargoWorkspace: string
  /** SHA-256 of the saved times restored beside the record. */
  savedTimes: string | undefined
  git: GitRunner
}): CarriedRestore | undefined {
  const records = readCarried(deps.entryDirectory)
  if (!records || records.savedTimes !== deps.savedTimes) return undefined
  const keys = Object.keys(records.files)
  if (keys.length === 0) return undefined
  let root: string
  let tracked: Set<string>
  try {
    root = deps.git(['-C', deps.cargoWorkspace, 'rev-parse', '--show-toplevel']).trim()
    if (!root) return undefined
    tracked = new Set(
      deps.git(['-C', root, 'ls-files', '-z', '--', ...keys])
        .split('\0')
        .filter(Boolean)
    )
  } catch {
    return undefined
  }
  const restore: CarriedRestore = {root, records, files: new Map(), made: []}
  for (const key of keys) {
    const record = records.files[key]!
    const file = path.join(root, key)
    try {
      // A path the repository has started to track is the repository's.
      if (tracked.has(key)) {
        restore.files.set(key, 'differs')
        continue
      }
      const copy = path.join(deps.entryDirectory, CARRIED_DIRECTORY, key)
      const existing = lstat(file)
      if (existing) {
        const same = existing.isFile() && sha256Of(file) === record.sha256
        restore.files.set(key, same ? 'same' : 'differs')
        continue
      }
      const saved = lstat(copy)
      if (!saved?.isFile() || sha256Of(copy) !== record.sha256) {
        restore.files.set(key, 'failed')
        continue
      }
      if (!makeParents(root, key, restore.made)) {
        restore.files.set(key, 'failed')
        continue
      }
      copyFileSync(copy, file)
      chmodSync(file, record.executable ? 0o755 : 0o644)
      restore.files.set(key, 'placed')
    } catch {
      restore.files.set(key, 'failed')
    }
  }
  return restore
}

/**
 * How Cargo will see the carried paths once `finishCarried` has run after a
 * restore of the tree they were saved with: a file that is not as it was
 * saved counts as changed, and a directory that lists what it listed then
 * keeps its time.
 */
export function carriedCheckout(restore: CarriedRestore): {
  files: Map<string, boolean>
  dirs: Map<string, boolean>
} {
  const files = new Map<string, boolean>()
  for (const [key, outcome] of restore.files) files.set(key, outcome === 'placed' || outcome === 'same')
  const dirs = new Map<string, boolean>()
  for (const [key, record] of Object.entries(restore.records.dirs)) {
    let kept = false
    try {
      kept = directoryDigest(key === '.' ? restore.root : path.join(restore.root, key)) === record.digest
    } catch {
      kept = false
    }
    dirs.set(key, kept)
  }
  return {files, dirs}
}

export interface CarriedResult {
  /** Whether the restored tree is the one the files were saved with. */
  applied: boolean
  /** Files and directories given the time they were saved with. */
  filesKept: number
  dirsKept: number
  /** Files found with other content, which got a new time. */
  filesChanged: number
  /** Files put back and removed again because another tree was restored. */
  removed: number
}

/**
 * After the cache is restored and the source times are set: gives the carried
 * paths their old times when the restored tree is the one they were saved
 * with, and otherwise takes back what `placeCarried` put there. `stamp` is the
 * new time the source times were set with, when they were set. Never throws.
 */
export function finishCarried(
  restore: CarriedRestore,
  restored: {savedTimes?: string; stamp?: number}
): CarriedResult {
  const {stamp} = restored
  const belongs =
    stamp !== undefined &&
    restored.savedTimes !== undefined &&
    restored.savedTimes === restore.records.savedTimes
  const result: CarriedResult = {applied: belongs, filesKept: 0, dirsKept: 0, filesChanged: 0, removed: 0}
  const setTime = (file: string, seconds: number): boolean => {
    try {
      utimesSync(file, seconds, seconds)
      return lstat(file)?.mtimeNs === BigInt(seconds) * NS
    } catch {
      return false
    }
  }
  for (const [key, outcome] of restore.files) {
    const record = restore.records.files[key]!
    const file = path.join(restore.root, key)
    const intact = (): boolean => lstat(file)?.isFile() === true && sha256Of(file) === record.sha256
    if (!belongs) {
      // Only a file this step made, and only while it is still that file. One
      // that cannot be removed has the time it was put there, which is new.
      if (outcome === 'placed' && intact()) {
        try {
          rmSync(file)
          result.removed++
        } catch {
          // Left where it is.
        }
      }
      continue
    }
    if ((outcome === 'placed' || outcome === 'same') && intact()) {
      if (setTime(file, record.seconds)) result.filesKept++
      else setTime(file, stamp)
    } else if (lstat(file)?.isFile()) {
      // Other content under an old time would look unchanged to Cargo.
      setTime(file, stamp)
      result.filesChanged++
    }
  }
  if (!belongs) {
    for (const key of [...restore.made].reverse()) {
      try {
        rmdirSync(path.join(restore.root, key))
      } catch {
        // Not empty: something else is using it.
      }
    }
    return result
  }
  for (const [key, record] of Object.entries(restore.records.dirs)) {
    const directory = key === '.' ? restore.root : path.join(restore.root, key)
    try {
      if (!lstat(directory)?.isDirectory() || directoryDigest(directory) !== record.digest) continue
      if (setTime(directory, record.seconds)) result.dirsKept++
    } catch {
      // Left with the time it has, which is newer than the restored tree.
    }
  }
  return result
}

/** One line for the log about what `finishCarried` did, or nothing. */
export function describeCarried(restore: CarriedRestore, result: CarriedResult): string | undefined {
  const total = restore.files.size
  if (total === 0) return undefined
  if (result.removed > 0) {
    return `Generated files: took back ${result.removed} of ${total} because another cache was restored than the one they were saved with`
  }
  return (
    `Generated files: ${result.filesKept} of ${total} that build scripts wrote into the source tree ` +
    `are as they were saved` +
    (result.filesChanged > 0 ? `; ${result.filesChanged} differ and count as changed` : '')
  )
}
