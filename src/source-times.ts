/**
 * Give source files that did not change since a target cache was saved the
 * modification times they had then, so Cargo sees their crates as fresh.
 *
 * A fresh checkout gives every file a new time, newer than every fingerprint
 * in the restored target tree, so Cargo rebuilds every workspace crate. The
 * main step sets the time of every git-tracked file and of every directory
 * holding one: the time recorded in the restored tree when the path's digest
 * still matches, and a new whole second otherwise. It leaves what it set in a
 * state file. When the job saves the tree, the post step records the paths
 * that still have exactly the content and time the main step gave them.
 *
 * The recorded times are also saved as a small cache entry of their own, and
 * the main step restores that one first. With it the times are set, and git's
 * index refreshed, before the large entry is extracted: afterwards the disk is
 * busy writing that entry out and git takes many seconds to read the checkout
 * again. The copy is only a prediction of what the large entry holds. After
 * the restore it is compared, byte for byte, with the manifest in the restored
 * tree, and when they differ every time is decided again from that manifest.
 *
 * Invariant: after the main step, every tracked file and directory either has
 * exactly the content and time it had before the saving job's build, or a
 * time newer than everything in the restored tree. The workspace then looks
 * like the saving job's workspace with some files edited since, which Cargo's
 * freshness check handles.
 *
 * What keeps that true:
 * - Only whole seconds are set: Node sets fractional times inexactly, and
 *   Cargo compares some times for equality.
 * - A path is recorded only when its content and time at save are what the
 *   main step set, so a file changed during the job is never recorded.
 * - The new time is later than the moment the restored tree was saved, by
 *   that job's clock as well as this one's.
 * - Cargo's whole-package fingerprint does not notice a deleted file, so the
 *   tracked files beside a deleted one get the new time.
 * - Nothing is touched when the target directory held files before the cache
 *   was restored: those files were not built from the recorded sources.
 * - Files git does not track never get a saved time, and another step can put
 *   one back with an old time and different content. So the tracked sources of
 *   anything that also read such a file are recorded without a time, and that
 *   crate is checked by Cargo in every job (see `source-inputs.ts`).
 * - The manifest is untrusted. The paths to touch always come from git, and
 *   the manifest is only consulted for them.
 */
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import path from 'node:path'
import {scanInputs, type ScriptRun} from './source-inputs.js'

/** The manifest's name inside the Cargo target directory. */
export const SOURCE_TIMES_MANIFEST = '.mbx-source-times.json'
const VERSION = 1
/** A manifest saved further ahead of this runner's clock than this is ignored. */
export const MAX_SECONDS_AHEAD = 3600
/** A tracked file with no usable time, kept so its deletion is noticed. */
const NO_TIME: [string, number, number] = ['', 0, 0]

/** Runs git with the given arguments and returns its stdout; throws on failure. */
export type GitRunner = (args: string[]) => string

export interface SourceTimesDependencies {
  /** The `restore-source-times` input. */
  enabled: boolean
  cargoWorkspace: string
  targetDirectory: string
  /** Where the main step leaves what it set, for the post step. */
  stateFile: string
  /** Whether the target directory held anything before the cache was restored. */
  targetHadEntries?: boolean
  /** What `prepareSourceTimes` read before the cache was restored. */
  prepared?: PreparedSourceTimes
  /** The manifest restored from its own cache entry, if that entry was found. */
  savedTimesFile?: string
  /** Milliseconds spent restoring that entry. */
  savedTimesRestoreMs?: number
  /** Directories besides the target whose files Cargo does not check by time. */
  ignoredDirectories?: string[]
  /**
   * When recording: given what the build scripts watched, returns the
   * untracked entries among it that the next job will find as they are now
   * (see `carried.ts`). A script that watches only those keeps its sources'
   * times.
   */
  carry?: (context: CarryContext) => ReadonlySet<string>
  git?: GitRunner
  /** Milliseconds since the epoch. */
  now?: () => number
  digest?: (file: string, stats: DigestStats) => string
  info: (message: string) => void
  warn: (message: string) => void
}

export type DigestStats = Pick<BigIntStats, 'isSymbolicLink' | 'mode'>

export interface CarryContext {
  root: string
  runs: ScriptRun[]
  trackedDirs: ReadonlySet<string>
  /** Untracked files a compiled unit read. */
  readByUnits: ReadonlySet<string>
  git: GitRunner
}

export interface FileRecord {
  digest: string
  size: number
  seconds: number
}

export interface DirectoryRecord {
  digest: string
  seconds: number
}

export interface SourceTimesRecords {
  /** When the manifest was saved, or the new time the main step used. */
  at: number
  files: Map<string, FileRecord>
  dirs: Map<string, DirectoryRecord>
}

interface Read {
  digest: string
  stats: BigIntStats
  /** Same saved contents, but stamped anew to make Cargo notice a deletion. */
  retimed?: boolean
}

/**
 * The tracked paths and their digests, read before the cache is restored.
 * Extracting a large entry leaves the disk busy writing it out, and reading
 * the checkout then is many times slower than reading it now.
 */
export interface PreparedSourceTimes {
  root: string
  paths: string[]
  files: Map<string, Read>
  dirs: Map<string, Read>
  /** When reading began, in nanoseconds since the epoch. */
  startedNs: bigint
  elapsedMs: number
  /** Milliseconds spent restoring the saved times' own cache entry. */
  entryMs: number
  /**
   * Set when the times were already given, from the saved times' own entry.
   * `files` and `dirs` then hold each path as it was just after its time was
   * set.
   */
  early?: EarlyTimes
}

export interface EarlyTimes {
  /** SHA-256 of the manifest the times came from. */
  manifest: string
  /** The whole second given to paths that did not keep a saved time. */
  stamp: number
  /** Milliseconds git took to note the new times. */
  indexMs: number
  /** Paths the save had a time for that the checkout no longer has. */
  gone: {files: string[]; dirs: string[]}
}

/** Where the main step's time went, in milliseconds. */
export interface StampPhases {
  /** Restoring the saved times' own cache entry. */
  entry: number
  /** Before the restore: listing and reading the tracked paths, and setting times. */
  before: number
  /** Before the restore: having git take note of the new times. */
  indexBefore: number
  /** Listing the paths after the restore, when nothing was prepared. */
  list: number
  /** Reading the saved times from the restored tree. */
  manifest: number
  /** After the restore: setting times, and reading what changed. */
  set: number
  /** After the restore: having git take note of the new times. */
  index: number
}

export type StampResult =
  | {status: 'disabled' | 'skipped' | 'failed'}
  | {
      status: 'stamped'
      manifest: boolean
      /** The whole second given to paths that did not keep a saved time. */
      stamp: number
      filesKept: number
      filesStamped: number
      dirsKept: number
      dirsStamped: number
      /** Paths whose time could not be set. */
      left: number
      /** Paths read after the restore: nothing was prepared, or they changed. */
      readAfter: number
      /**
       * What became of times set before the restore: `used` when the restored
       * tree held the manifest they came from, `replaced` when it did not.
       */
      early: 'none' | 'used' | 'replaced'
      /** SHA-256 of the saved times the restored tree held, when it held usable ones. */
      savedTimes?: string
      phases: StampPhases
      elapsedMs: number
    }

export type RecordResult =
  | {status: 'disabled' | 'skipped' | 'failed'}
  | {
      status: 'recorded'
      files: number
      filesTotal: number
      dirs: number
      dirsTotal: number
      /** Tracked files left without a time because of an untracked input. */
      withheld: number
      elapsedMs: number
    }

interface Entry {
  key: string
  file: string
  stats: BigIntStats
}

interface Tracked {
  files: Entry[]
  dirs: Entry[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function runGit(args: string[]): string {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = result.stderr.trim().split('\n')[0]
    throw new Error(detail || `git exited with code ${result.status}`)
  }
  return result.stdout
}

/** Whether a directory exists and holds at least one entry. */
export function directoryHasEntries(directory: string): boolean {
  try {
    return readdirSync(directory).length > 0
  } catch {
    return false
  }
}

/**
 * The repository root and its tracked paths, or why they could not be listed.
 */
export function listTrackedPaths(
  cargoWorkspace: string,
  git: GitRunner
): {root: string; paths: string[]} | string {
  let root: string
  try {
    root = git(['-C', cargoWorkspace, 'rev-parse', '--show-toplevel']).trim()
  } catch (error) {
    return `could not find a git repository at ${cargoWorkspace} (${errorMessage(error)})`
  }
  if (!root) return `git printed no repository root for ${cargoWorkspace}`
  let output: string
  try {
    output = git(['-C', root, 'ls-files', '-z', '--recurse-submodules'])
  } catch {
    try {
      output = git(['-C', root, 'ls-files', '-z'])
    } catch (error) {
      return `could not list the files git tracks (${errorMessage(error)})`
    }
  }
  return {root, paths: [...new Set(output.split('\0').filter(Boolean))]}
}

/** Every ancestor directory of the given paths, including the root (`.`). */
export function trackedDirectories(paths: string[]): Set<string> {
  const dirs = new Set<string>()
  for (const file of paths) {
    let dir = path.posix.dirname(file)
    while (!dirs.has(dir)) {
      dirs.add(dir)
      if (dir === '.') break
      dir = path.posix.dirname(dir)
    }
  }
  return dirs
}

function depth(key: string): number {
  return key === '.' ? 0 : key.split('/').length
}

function lstatOrUndefined(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, {bigint: true})
  } catch {
    return undefined
  }
}

/**
 * Tracked files and directories that exist on disk. A path below something
 * that is not a real directory, such as a symlink, is left out.
 */
function collectTracked(root: string, paths: string[]): Tracked {
  const realDirectories = new Set<string>()
  const dirs: Entry[] = []
  for (const key of [...trackedDirectories(paths)].sort((a, b) => depth(a) - depth(b))) {
    if (key !== '.' && !realDirectories.has(path.posix.dirname(key))) continue
    const file = key === '.' ? root : path.join(root, key)
    const stats = lstatOrUndefined(file)
    if (!stats?.isDirectory()) continue
    realDirectories.add(key)
    dirs.push({key, file, stats})
  }
  const files: Entry[] = []
  for (const key of paths) {
    if (!realDirectories.has(path.posix.dirname(key))) continue
    const file = path.join(root, key)
    const stats = lstatOrUndefined(file)
    if (!stats || !(stats.isFile() || stats.isSymbolicLink())) continue
    files.push({key, file, stats})
  }
  return {files, dirs}
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

const readBuffer = Buffer.allocUnsafe(1024 * 1024)

/**
 * A digest of a file's kind, executable bit and content; for a symlink, of
 * its target.
 */
export function fileDigest(file: string, stats: DigestStats): string {
  if (stats.isSymbolicLink()) return `l:${sha256(readlinkSync(file, {encoding: 'buffer'}))}`
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    for (;;) {
      const read = readSync(fd, readBuffer, 0, readBuffer.length, null)
      if (read === 0) break
      hash.update(readBuffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  const executable = (Number(stats.mode) & 0o111) !== 0 ? 'x' : '-'
  return `f:${executable}:${hash.digest('hex')}`
}

/** A digest of every name in a directory, tracked or not. */
export function directoryDigest(directory: string): string {
  const names = readdirSync(directory, {encoding: 'buffer'}).sort(Buffer.compare)
  const hash = createHash('sha256')
  for (const name of names) hash.update(name).update('\0')
  return `d:${hash.digest('hex')}`
}

/**
 * A path changed this recently before it was read is read again: a later
 * change could leave the same size and times. The longer limit is for a time
 * with no sub-second part, which a filesystem that keeps whole seconds, or
 * two-second steps, gives every file.
 */
const RACY_NS = 50_000_000n
const RACY_COARSE_NS = 2_500_000_000n

/** Whether a digest read under `before` still describes the path. */
function unchangedSince(before: BigIntStats, current: BigIntStats, startedNs: bigint): boolean {
  const margin = current.ctimeNs % 1_000_000_000n === 0n ? RACY_COARSE_NS : RACY_NS
  return (
    before.dev === current.dev &&
    before.ino === current.ino &&
    before.mode === current.mode &&
    before.size === current.size &&
    before.mtimeNs === current.mtimeNs &&
    before.ctimeNs === current.ctimeNs &&
    current.ctimeNs + margin < startedNs
  )
}

/**
 * Whether a path is as it was just after this step set its time. Setting the
 * time gave it a change time of that moment, so a later change shows unless it
 * came within the same tick of the clock and left the size and time alone.
 */
function sameStats(before: BigIntStats, current: BigIntStats): boolean {
  return (
    before.dev === current.dev &&
    before.ino === current.ino &&
    before.mode === current.mode &&
    before.size === current.size &&
    before.mtimeNs === current.mtimeNs &&
    before.ctimeNs === current.ctimeNs
  )
}

/**
 * List the tracked paths and read their digests before the cache is restored.
 * When the saved times' own entry was restored, also set every time from it
 * and refresh git's index, while the disk is idle. Returns nothing when the
 * main step will not set times, or when git cannot list the files;
 * `stampSourceTimes` then reports why. Never throws.
 */
export function prepareSourceTimes(
  deps: Pick<
    SourceTimesDependencies,
    | 'enabled'
    | 'cargoWorkspace'
    | 'targetHadEntries'
    | 'savedTimesFile'
    | 'savedTimesRestoreMs'
    | 'git'
    | 'digest'
    | 'now'
  >
): PreparedSourceTimes | undefined {
  if (!deps.enabled || deps.targetHadEntries) return undefined
  try {
    const started = Date.now()
    const nowMs = Math.floor((deps.now ?? Date.now)())
    const startedNs = BigInt(nowMs) * 1_000_000n
    const git = deps.git ?? runGit
    const listed = listTrackedPaths(deps.cargoWorkspace, git)
    if (typeof listed === 'string') return undefined
    const digest = deps.digest ?? fileDigest
    const tracked = collectTracked(listed.root, listed.paths)
    const entryMs = deps.savedTimesRestoreMs ?? 0
    const now = Math.floor(nowMs / 1000)
    const saved = deps.savedTimesFile ? readManifestFile(deps.savedTimesFile, now) : undefined
    if (saved && typeof saved !== 'string') {
      const stamp = Math.max(now, saved.records.at + 1)
      const applied = applyTimes(tracked, saved.records, stamp, digest, () => undefined, true)
      const setAt = Date.now()
      refreshIndex(listed.root, git)
      return {
        root: listed.root,
        paths: listed.paths,
        files: applied.after.files,
        dirs: applied.after.dirs,
        startedNs,
        elapsedMs: setAt - started,
        entryMs,
        early: {
          manifest: saved.sha,
          stamp,
          indexMs: Date.now() - setAt,
          gone: {
            files: [...saved.records.files.keys()].filter(key => !applied.after.files.has(key)),
            dirs: [...saved.records.dirs.keys()].filter(key => !applied.after.dirs.has(key))
          }
        }
      }
    }
    const files = new Map<string, Read>()
    const dirs = new Map<string, Read>()
    for (const entry of tracked.files) {
      try {
        files.set(entry.key, {digest: digest(entry.file, entry.stats), stats: entry.stats})
      } catch {
        // Read again, and reported, when the times are set.
      }
    }
    for (const entry of tracked.dirs) {
      try {
        dirs.set(entry.key, {digest: directoryDigest(entry.file), stats: entry.stats})
      } catch {
        // As above.
      }
    }
    return {
      root: listed.root,
      paths: listed.paths,
      files,
      dirs,
      startedNs,
      elapsedMs: Date.now() - started,
      entryMs
    }
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Parses a manifest (`field` is `savedAt`) or the main step's state (`stamp`),
 * or returns why it cannot be used.
 */
export function parseRecords(text: string, field: 'savedAt' | 'stamp'): SourceTimesRecords | string {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return 'it is not valid JSON'
  }
  if (!isObject(data) || data.version !== VERSION) return 'its version is not supported'
  const at = data[field]
  if (!isSeconds(at) || !isObject(data.files) || !isObject(data.dirs)) {
    return 'it has an unexpected shape'
  }
  const files = new Map<string, FileRecord>()
  for (const [key, value] of Object.entries(data.files)) {
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      typeof value[0] !== 'string' ||
      typeof value[1] !== 'number' ||
      typeof value[2] !== 'number'
    ) {
      return 'it has an unexpected shape'
    }
    files.set(key, {digest: value[0], size: value[1], seconds: value[2]})
  }
  const dirs = new Map<string, DirectoryRecord>()
  for (const [key, value] of Object.entries(data.dirs)) {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== 'string' ||
      typeof value[1] !== 'number'
    ) {
      return 'it has an unexpected shape'
    }
    dirs.set(key, {digest: value[0], seconds: value[1]})
  }
  return {at, files, dirs}
}

/** Whether a recorded time may be given back: a whole second no later than `limit`. */
export function usableSeconds(seconds: number, limit: number): boolean {
  return isSeconds(seconds) && seconds <= limit
}

function setModified(entry: Entry, seconds: number): void {
  // Keeps the access time; sets the link itself for a symlink.
  const atime = Number(entry.stats.atimeNs / 1000n) / 1e6
  lutimesSync(entry.file, atime, seconds)
}

function hasTime(stats: BigIntStats, seconds: number): boolean {
  return stats.mtimeNs === BigInt(seconds) * 1_000_000_000n
}

interface SavedTimes {
  records: SourceTimesRecords
  /** SHA-256 of the file the records were read from. */
  sha: string
}

/** A manifest file's records, nothing when there is no file, or why it cannot be used. */
function readManifestFile(file: string, now: number): SavedTimes | string | undefined {
  let data: Buffer
  try {
    data = readFileSync(file)
  } catch {
    return undefined
  }
  const records = parseRecords(data.toString('utf8'), 'savedAt')
  if (typeof records === 'string') return records
  if (records.at > now + MAX_SECONDS_AHEAD) {
    return `it was saved ${records.at - now} s ahead of this runner's clock`
  }
  return {records, sha: sha256(data)}
}

function readManifest(
  targetDirectory: string,
  now: number,
  info: (message: string) => void
): SavedTimes | undefined {
  const manifest = readManifestFile(path.join(targetDirectory, SOURCE_TIMES_MANIFEST), now)
  if (typeof manifest === 'string') {
    info(`Source times: ignoring the saved times in the restored cache because ${manifest}`)
    return undefined
  }
  return manifest
}

/**
 * For each recorded file that is no longer a tracked file on disk, the
 * nearest directory at or above its place that holds a tracked file, and the
 * tracked `Cargo.toml` nearest above it. A package's manifest is such a file,
 * so the directory is inside the package the file was deleted from. The
 * package's `include` or `exclude` can leave that directory's other files out
 * of what Cargo lists for the package, but never its manifest, so a build
 * script that watches its whole package sees the deletion through it.
 */
function missingFiles(
  manifest: SourceTimesRecords,
  files: Entry[]
): {dirs: Set<string>; manifests: Set<string>} {
  const present = new Set<string>()
  const holdingFiles = new Set<string>()
  for (const entry of files) {
    present.add(entry.key)
    holdingFiles.add(path.posix.dirname(entry.key))
  }
  const dirs = new Set<string>()
  const manifests = new Set<string>()
  for (const key of manifest.files.keys()) {
    if (present.has(key)) continue
    let holding = false
    let dir = path.posix.dirname(key)
    for (;;) {
      if (!holding && holdingFiles.has(dir)) {
        dirs.add(dir)
        holding = true
      }
      const cargoManifest = dir === '.' ? 'Cargo.toml' : `${dir}/Cargo.toml`
      if (present.has(cargoManifest)) {
        manifests.add(cargoManifest)
        break
      }
      const parent = path.posix.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return {dirs, manifests}
}

/**
 * Changing times makes git's cached file information stale, and plumbing such
 * as `git diff-index` would then report every file as modified.
 */
function refreshIndex(root: string, git: GitRunner): void {
  try {
    git(['-C', root, 'update-index', '-q', '--refresh'])
  } catch {
    // Exits non-zero when a file really differs from the index.
  }
  if (!existsSync(path.join(root, '.gitmodules'))) return
  try {
    git([
      '-C',
      root,
      'submodule',
      '--quiet',
      'foreach',
      '--recursive',
      'git update-index -q --refresh || :'
    ])
  } catch {
    // The times are set either way.
  }
}

interface Applied {
  files: Map<string, [string, number, number]>
  dirs: Map<string, [string, number]>
  filesKept: number
  dirsKept: number
  /** Paths whose time could not be set. */
  left: number
  firstFailure?: string
  /** Paths read because no digest was known for them. */
  read: number
  /** Tracked files whose time was changed, which git's index does not know yet. */
  filesSet: number
  /** Each path's digest, with what `lstat` says after its time was set. */
  after: {files: Map<string, Read>; dirs: Map<string, Read>}
}

/**
 * Give each tracked path its recorded time when its digest matches the
 * manifest, and `stamp` otherwise. `known` returns a digest already known to
 * describe a path, or nothing when it has to be read. A path that already has
 * the time it should get is left alone.
 */
function applyTimes(
  tracked: Tracked,
  manifest: SourceTimesRecords | undefined,
  stamp: number,
  digest: (file: string, stats: DigestStats) => string,
  known: (kind: 'files' | 'dirs', entry: Entry) => string | undefined,
  keepAfter: boolean
): Applied {
  const missing = manifest
    ? missingFiles(manifest, tracked.files)
    : {dirs: new Set<string>(), manifests: new Set<string>()}
  const applied: Applied = {
    files: new Map(),
    dirs: new Map(),
    filesKept: 0,
    dirsKept: 0,
    left: 0,
    read: 0,
    filesSet: 0,
    after: {files: new Map(), dirs: new Map()}
  }
  const failed = (entry: Entry, error: unknown): void => {
    applied.left++
    applied.firstFailure ??= `${entry.key}: ${errorMessage(error)}`
  }
  const set = (entry: Entry, seconds: number): boolean => {
    if (hasTime(entry.stats, seconds)) return false
    setModified(entry, seconds)
    return true
  }
  const noteAfter = (kind: 'files' | 'dirs', entry: Entry, current: string, retimed = false): void => {
    if (keepAfter) {
      applied.after[kind].set(entry.key, {
        digest: current,
        stats: lstatSync(entry.file, {bigint: true}),
        retimed
      })
    }
  }
  for (const entry of tracked.files) {
    try {
      let current = known('files', entry)
      if (current === undefined) {
        applied.read++
        current = digest(entry.file, entry.stats)
      }
      const size = Number(entry.stats.size)
      const record = manifest?.files.get(entry.key)
      const same =
        manifest !== undefined &&
        record !== undefined &&
        usableSeconds(record.seconds, manifest.at) &&
        record.size === size &&
        record.digest === current
      const keep =
        same &&
        !missing.dirs.has(path.posix.dirname(entry.key)) &&
        !missing.manifests.has(entry.key)
      const seconds = keep ? record.seconds : stamp
      if (set(entry, seconds)) applied.filesSet++
      applied.files.set(entry.key, [current, size, seconds])
      if (keep) applied.filesKept++
      noteAfter('files', entry, current, same && !keep)
    } catch (error) {
      failed(entry, error)
    }
  }
  for (const entry of tracked.dirs) {
    try {
      let current = known('dirs', entry)
      if (current === undefined) {
        applied.read++
        current = directoryDigest(entry.file)
      }
      const record = manifest?.dirs.get(entry.key)
      const keep =
        manifest !== undefined &&
        record !== undefined &&
        usableSeconds(record.seconds, manifest.at) &&
        record.digest === current
      const seconds = keep ? record.seconds : stamp
      set(entry, seconds)
      applied.dirs.set(entry.key, [current, seconds])
      if (keep) applied.dirsKept++
      noteAfter('dirs', entry, current)
    } catch (error) {
      failed(entry, error)
    }
  }
  return applied
}

function writeRecords(
  file: string,
  field: 'savedAt' | 'stamp',
  at: number,
  files: Map<string, [string, number, number]>,
  dirs: Map<string, [string, number]>
): void {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(
      temporary,
      JSON.stringify({
        version: VERSION,
        [field]: at,
        files: Object.fromEntries(files),
        dirs: Object.fromEntries(dirs)
      })
    )
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, {force: true})
  }
}

/**
 * Give each tracked file and directory its recorded time when its digest
 * matches the restored manifest, and a new whole second otherwise, and leave
 * what was set in the state file. Never throws.
 */
export function stampSourceTimes(deps: SourceTimesDependencies): StampResult {
  if (!deps.enabled) {
    deps.info('Left source modification times alone because restore-source-times is false')
    return {status: 'disabled'}
  }
  try {
    rmSync(deps.stateFile, {force: true})
    if (deps.targetHadEntries) {
      deps.info(
        'Source times: left alone because the target directory held files before the cache ' +
          'was restored'
      )
      return {status: 'skipped'}
    }
    const started = Date.now()
    const git = deps.git ?? runGit
    const prepared = deps.prepared
    const listed = prepared ?? listTrackedPaths(deps.cargoWorkspace, git)
    if (typeof listed === 'string') {
      deps.info(`Source times: left alone because ${listed}`)
      return {status: 'skipped'}
    }
    const listedAt = Date.now()
    const now = Math.floor((deps.now ?? Date.now)() / 1000)
    const saved = readManifest(deps.targetDirectory, now, deps.info)
    const manifest = saved?.records
    const manifestAt = Date.now()
    // Times set before the restore stand only when they came from the very
    // manifest the restored tree holds. Otherwise each is decided again here.
    const early = prepared?.early
    const sameSave = early !== undefined && saved !== undefined && saved.sha === early.manifest
    if (early && saved && !sameSave) {
      deps.info(
        'Source times: the restored cache holds other saved times than the ones set before ' +
          'the restore; setting them again'
      )
    }
    // Later than everything in the restored tree, by the saving job's clock
    // too: its files were written before the second after `savedAt` began, and
    // no recorded time is later than `savedAt`. Strictly later than those
    // times matters: Cargo's whole-package fingerprint is the newest time and
    // the first file that has it, so a tie could leave it unchanged. The time
    // chosen before the restore was chosen the same way from the same
    // manifest, and the paths that got it then keep it.
    const stamp = sameSave ? early.stamp : manifest ? Math.max(now, manifest.at + 1) : now
    const digest = deps.digest ?? fileDigest
    const tracked = collectTracked(listed.root, listed.paths)
    const applied = applyTimes(
      tracked,
      manifest,
      stamp,
      digest,
      (kind, entry) => {
        const before = prepared?.[kind].get(entry.key)
        if (!before || !prepared) return undefined
        const unchanged = prepared.early
          ? sameStats(before.stats, entry.stats)
          : unchangedSince(before.stats, entry.stats, prepared.startedNs)
        return unchanged ? before.digest : undefined
      },
      false
    )
    if (applied.firstFailure) {
      deps.warn(
        `Source times: could not set ${applied.left} paths, the first being ${applied.firstFailure}`
      )
    }
    try {
      writeRecords(deps.stateFile, 'stamp', stamp, applied.files, applied.dirs)
    } catch (error) {
      deps.warn(
        `Source times: will not be recorded when the cache is saved (${errorMessage(error)})`
      )
    }
    const setAt = Date.now()
    // Git already knows the times set before the restore.
    if (applied.filesSet > 0) refreshIndex(listed.root, git)
    const done = Date.now()
    const entry = prepared?.entryMs ?? 0
    const before = prepared?.elapsedMs ?? 0
    const indexBefore = early?.indexMs ?? 0
    return {
      status: 'stamped',
      manifest: manifest !== undefined,
      stamp,
      filesKept: applied.filesKept,
      filesStamped: applied.files.size - applied.filesKept,
      dirsKept: applied.dirsKept,
      dirsStamped: applied.dirs.size - applied.dirsKept,
      left: applied.left,
      readAfter: applied.read,
      early: early ? (sameSave ? 'used' : 'replaced') : 'none',
      savedTimes: saved?.sha,
      phases: {
        entry,
        before,
        indexBefore,
        list: listedAt - started,
        manifest: manifestAt - listedAt,
        set: setAt - manifestAt,
        index: done - setAt
      },
      elapsedMs: entry + before + indexBefore + (done - started)
    }
  } catch (error) {
    deps.warn(`Could not restore source modification times: ${errorMessage(error)}`)
    return {status: 'failed'}
  }
}

/** The line the action logs after stamping, if any. */
export function describeStamp(result: StampResult): string | undefined {
  if (result.status !== 'stamped') return undefined
  const files = result.filesKept + result.filesStamped
  const dirs = result.dirsKept + result.dirsStamped
  if (!result.manifest) {
    return (
      `Source times: stamped ${files} files and ${dirs} directories; ` +
      'no saved times in the restored cache'
    )
  }
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`
  const phases = result.phases
  const after = phases.list + phases.manifest
  return (
    `Source times: kept ${result.filesKept} of ${files} files and ${result.dirsKept} of ${dirs} ` +
    `directories from the restored cache in ${seconds(result.elapsedMs)} ` +
    `(before the restore: ${seconds(phases.entry)} restoring the saved times, ` +
    `${seconds(phases.before)} on the checkout, ${seconds(phases.indexBefore)} in git's index; ` +
    `after it: ${seconds(after)} reading the saved times, ${seconds(phases.set)} on the ` +
    `checkout, ${seconds(phases.index)} in git's index; ` +
    `${result.readAfter} paths read after the restore)`
  )
}

/** The key of the cache entry that holds only the saved times of the entry saved as `key`. */
export function sourceTimesEntryKey(key: string): string {
  return `${key}-source-times`
}

/**
 * Restore keys that lead to the saved times of the entry the main restore
 * will pick. The cache service prefers a key that names an entry exactly to
 * any prefix, so each restore key is tried as an exact key first.
 */
export function sourceTimesEntryRestoreKeys(restoreKeys: string[]): string[] {
  return [...restoreKeys.map(sourceTimesEntryKey), ...restoreKeys]
}

/** The file inside the saved times' own cache entry. */
export function sourceTimesEntryFile(directory: string): string {
  return path.join(directory, 'saved.json')
}

/** Empty the place the saved times' own entry is restored to, so a miss leaves nothing. */
export function clearSourceTimesEntry(directory: string): void {
  rmSync(directory, {recursive: true, force: true})
}

/**
 * Copy the manifest just recorded to where its own cache entry is saved from.
 * Returns whether there was one to copy.
 */
export function copyManifestToEntry(
  targetDirectory: string,
  directory: string,
  expected?: string
): boolean {
  let bytes: Buffer
  try {
    bytes = readFileSync(path.join(targetDirectory, SOURCE_TIMES_MANIFEST))
  } catch {
    return false
  }
  // The build may have removed or replaced what the cache restored.
  if (expected !== undefined && sha256(bytes) !== expected) return false
  rmSync(directory, {recursive: true, force: true})
  mkdirSync(directory, {recursive: true})
  writeFileSync(sourceTimesEntryFile(directory), bytes)
  return true
}

function removeManifest(targetDirectory: string): void {
  rmSync(path.join(targetDirectory, SOURCE_TIMES_MANIFEST), {force: true})
}

function readState(stateFile: string): SourceTimesRecords | undefined {
  if (!stateFile) return undefined
  try {
    const state = parseRecords(readFileSync(stateFile, 'utf8'), 'stamp')
    return typeof state === 'string' ? undefined : state
  } catch {
    return undefined
  }
}

/**
 * Write the manifest into the target directory: for each tracked path that
 * still has exactly the content and time the main step gave it, its digest
 * and time. Every other tracked file is listed without a time, and so are the
 * sources of anything that also read a file git does not track. When
 * disabled, when the main step set nothing, when git cannot list the files, or
 * when a build script's sources cannot be found, removes any manifest instead,
 * so a saved tree carries no times this job did not record. Never throws.
 */
export function recordSourceTimes(deps: SourceTimesDependencies): RecordResult {
  const started = Date.now()
  try {
    if (!deps.enabled) {
      removeManifest(deps.targetDirectory)
      return {status: 'disabled'}
    }
    const state = readState(deps.stateFile)
    if (!state) {
      removeManifest(deps.targetDirectory)
      deps.info('Source times: not recorded because none were set when the job started')
      return {status: 'skipped'}
    }
    const git = deps.git ?? runGit
    const listed = listTrackedPaths(deps.cargoWorkspace, git)
    if (typeof listed === 'string') {
      removeManifest(deps.targetDirectory)
      deps.info(`Source times: not recorded because ${listed}`)
      return {status: 'skipped'}
    }
    const digest = deps.digest ?? fileDigest
    const tracked = collectTracked(listed.root, listed.paths)
    // git does not list a submodule's untracked files from the repository above it.
    const submodules = existsSync(path.join(listed.root, '.gitmodules'))
      ? git(['-C', listed.root, 'submodule', 'foreach', '--quiet', '--recursive', 'echo "$displaypath"'])
          .split(/\r?\n/)
          .filter(Boolean)
      : []
    const othersIn = (directory: string, prefix: string, flags: string[]): string[] =>
      git(['-C', directory, 'ls-files', '-z', '--others', '--directory', ...flags])
        .split('\0')
        .filter(Boolean)
        .map(entry => prefix + entry)
    const others = (...flags: string[]): string[] => [
      ...othersIn(listed.root, '', flags),
      ...submodules.flatMap(submodule =>
        othersIn(path.join(listed.root, submodule), `${submodule}/`, flags)
      )
    ]
    const scanOptions = {
      root: listed.root,
      prefix: git(['-C', deps.cargoWorkspace, 'rev-parse', '--show-prefix']).trim(),
      cargoWorkspace: deps.cargoWorkspace,
      targetDirectory: deps.targetDirectory,
      ignored: deps.ignoredDirectories ?? [],
      trackedFiles: new Set(tracked.files.map(entry => entry.key)),
      trackedDirs: new Set(tracked.dirs.map(entry => entry.key)),
      untracked: others(),
      untrackedNotIgnored: others('--exclude-standard')
    }
    let scan = scanInputs(scanOptions)
    if (deps.carry && !scan.refuse && scan.runs.some(run => run.untracked.length > 0)) {
      const carried = deps.carry({
        root: listed.root,
        runs: scan.runs,
        trackedDirs: scanOptions.trackedDirs,
        readByUnits: scan.readUntracked,
        git
      })
      if (carried.size > 0) scan = scanInputs({...scanOptions, carried})
    }
    if (scan.refuse) {
      removeManifest(deps.targetDirectory)
      deps.info(`Source times: not recorded because ${scan.refuse}`)
      return {status: 'skipped'}
    }
    const files = new Map<string, [string, number, number]>()
    const dirs = new Map<string, [string, number]>()
    let fileCount = 0
    let withheld = 0
    for (const entry of tracked.files) {
      const set = state.files.get(entry.key)
      const size = Number(entry.stats.size)
      if (scan.withhold.has(entry.key)) {
        files.set(entry.key, NO_TIME)
        withheld++
      } else if (
        set !== undefined &&
        usableSeconds(set.seconds, state.at) &&
        hasTime(entry.stats, set.seconds) &&
        set.size === size &&
        set.digest === digest(entry.file, entry.stats)
      ) {
        files.set(entry.key, [set.digest, size, set.seconds])
        fileCount++
      } else {
        files.set(entry.key, NO_TIME)
      }
    }
    for (const entry of tracked.dirs) {
      const set = state.dirs.get(entry.key)
      if (
        set !== undefined &&
        usableSeconds(set.seconds, state.at) &&
        hasTime(entry.stats, set.seconds) &&
        set.digest === directoryDigest(entry.file)
      ) {
        dirs.set(entry.key, [set.digest, set.seconds])
      }
    }
    // The current second, or the main step's new time when this runner's
    // clock is behind the job that saved the tree it restored.
    const savedAt = Math.max(Math.floor((deps.now ?? Date.now)() / 1000), state.at)
    writeRecords(
      path.join(deps.targetDirectory, SOURCE_TIMES_MANIFEST),
      'savedAt',
      savedAt,
      files,
      dirs
    )
    return {
      status: 'recorded',
      files: fileCount,
      filesTotal: tracked.files.length,
      dirs: dirs.size,
      dirsTotal: tracked.dirs.length,
      withheld,
      elapsedMs: Date.now() - started
    }
  } catch (error) {
    try {
      removeManifest(deps.targetDirectory)
    } catch {
      // The warning below already says the times were not recorded.
    }
    deps.warn(`Could not record source modification times: ${errorMessage(error)}`)
    return {status: 'failed'}
  }
}

/** The line the action logs after recording, if any. */
export function describeRecord(result: RecordResult): string | undefined {
  if (result.status !== 'recorded') return undefined
  const recorded =
    `Source times: recorded ${result.files} of ${result.filesTotal} files and ` +
    `${result.dirs} of ${result.dirsTotal} directories for the next restore in ` +
    `${(result.elapsedMs / 1000).toFixed(2)} s`
  if (result.withheld === 0) return recorded
  const files = result.withheld === 1 ? 'file was' : 'files were'
  return (
    `${recorded}; ${result.withheld} ${files} built together with files git does not track ` +
    'and will get a new time in every job'
  )
}
