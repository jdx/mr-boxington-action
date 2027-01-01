/**
 * Leave out of a restore the files the build will write again and the
 * incremental state it will not read.
 *
 * A job that only restores the cache extracts the whole saved target tree and
 * then builds on it. Whatever changed since the save makes Cargo rebuild some
 * units, and each rebuilt unit writes its outputs again: the library, and
 * above all the linked executables and dynamic libraries, which are the
 * largest files in the tree. Extracting those first only keeps the disk busy.
 * The reverse holds for mbx's incremental state: a crate Cargo finds fresh is
 * not compiled, and its state is never opened.
 *
 * The job that saves the tree records a plan: for every unit that a change in
 * the checkout can reach, the tracked files it was compiled from, the units it
 * depends on, and the output files it wrote; and the state files of each
 * crate. The plan is saved beside the saved source times, in their small cache
 * entry, which is restored before the large one. The restoring job has by then
 * set the time of every tracked file, so it knows which files Cargo will see
 * as changed: the ones that did not keep a saved time. A unit that read one of
 * them is rebuilt, and so is everything that depends on it. Their outputs, and
 * the state of the crates that are not rebuilt, are named to `tar` as members
 * to skip. The state usually has a cache entry of its own, which is not
 * downloaded at all when no unit is rebuilt. A cache saved by an earlier
 * version, or under a key too long for a second entry, holds the state itself:
 * it is downloaded with the cache, and only its extraction is skipped (see
 * `incremental-entry.ts`).
 *
 * The prediction only has to be good, never right. Cargo builds a unit that
 * has no fingerprint as it builds one for the first time, and rustc compiles a
 * crate from scratch when its state is missing, so a wrong guess costs time
 * and nothing else. What keeps that true:
 * - A unit's outputs are left out together with its `fingerprint` directory.
 *   Cargo checks only some of a unit's files before it calls the unit fresh,
 *   and a unit it called fresh with a file missing would be a wrong build;
 *   without the fingerprint there is nothing for it to call fresh.
 * - Only regular files with a single link are ever left out. A file with
 *   another name in the saved trees is stored once in the archive and as a link
 *   for the other name, and extracting the link without the file fails.
 * - A build script's executable and its `OUT_DIR` are always restored: mbx
 *   replaces the executable with a launcher that needs the saved file, and a
 *   script may not write everything in `OUT_DIR` again.
 * - A saving job always restores the full target. When it leaves the separate
 *   state entry untouched on an exact hit, it also skips publishing state.
 * - Only on Linux. Leaving individual members out requires GNU tar options.
 */
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
  type Dirent
} from 'node:fs'
import path from 'node:path'
import {inputKeys, isBelow, parseDepInfo} from './source-inputs.js'
import {
  SOURCE_TIMES_MANIFEST,
  listTrackedPaths,
  runGit,
  type GitRunner,
  type PreparedSourceTimes
} from './source-times.js'

/** The plan's name inside the saved times' own cache entry. */
export const RESTORE_PLAN_FILE = 'restore-plan.json'
const VERSION = 1
/** How deep below the target directory a `build` directory is looked for. */
const MAX_BUILD_DEPTH = 3

export interface PlanUnit {
  /** The unit's directory below the target directory, with forward slashes. */
  dir: string
  /** The crate names rustc compiled here; empty for a build script's run. */
  crates: string[]
  /** Cargo's fingerprint hashes of the units in this directory. */
  hashes: string[]
  /** Fingerprint hashes of the units these depend on. */
  deps: string[]
  /** Tracked files the unit was compiled from, as paths below the repository root. */
  inputs: string[]
  /** Paths below the repository root a build script asked Cargo to watch. */
  watch: string[]
  /** Output files that can be left out when the unit is rebuilt, with their sizes. */
  outputs: [string, number][]
}

export interface PlanState {
  /** The crate's state directory below mbx's cache directory, with forward slashes. */
  dir: string
  crate: string
  /** Files below `dir` that can be left out when the crate is not compiled. */
  files: string[]
  bytes: number
}

export interface RestorePlan {
  version: number
  /** SHA-256 of the saved source times the plan was recorded with. */
  manifest: string
  units: PlanUnit[]
  state: PlanState[]
}

export interface RecordPlanOptions {
  /** The repository root as git prints it. */
  root: string
  /** The Cargo workspace below the root with forward slashes; empty at the root. */
  prefix: string
  cargoWorkspace: string
  targetDirectory: string
  /** mbx's cache directory, when the job carries incremental state. */
  mbxCache?: string
  /** Other directories whose files Cargo does not check by time, such as its home. */
  ignored: string[]
  /** Tracked files that exist, as paths below the root with forward slashes. */
  trackedFiles: ReadonlySet<string>
  /** SHA-256 of the saved source times recorded for the same tree. */
  manifest: string
}

function posix(file: string): string {
  return file.split(path.sep).join('/')
}

function entries(directory: string): Dirent[] {
  try {
    return readdirSync(directory, {withFileTypes: true})
  } catch {
    return []
  }
}

/** Every `build/<package>/<hash>` directory that has Cargo's `fingerprint` directory. */
function unitDirectories(targetDirectory: string): string[] {
  const found: string[] = []
  const visit = (directory: string, depth: number): void => {
    for (const entry of entries(directory)) {
      if (!entry.isDirectory()) continue
      const child = path.join(directory, entry.name)
      if (entry.name === 'build') {
        for (const pkg of entries(child)) {
          if (!pkg.isDirectory()) continue
          for (const hash of entries(path.join(child, pkg.name))) {
            const unit = path.join(child, pkg.name, hash.name)
            if (hash.isDirectory() && existsSync(path.join(unit, 'fingerprint'))) found.push(unit)
          }
        }
      } else if (depth < MAX_BUILD_DEPTH && !entry.name.startsWith('.')) {
        visit(child, depth + 1)
      }
    }
  }
  visit(targetDirectory, 0)
  return found.sort()
}

/**
 * The fingerprint hash Cargo writes for a unit, from the number it writes in
 * the units that depend on it: the bytes of the number, lowest first, in hex.
 */
export function fingerprintHash(decimal: string): string {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(decimal)))
  return bytes.toString('hex')
}

/**
 * The fingerprint hashes of a unit's dependencies. The numbers are larger than
 * JSON.parse keeps exactly, so they are read from the text.
 */
export function dependencyHashes(json: string): string[] {
  const hashes: string[] = []
  for (const match of json.matchAll(/\[\d+,"[^"\\]*",(?:true|false),(\d+)\]/g)) {
    hashes.push(fingerprintHash(match[1] ?? '0'))
  }
  return hashes
}

interface Watched {
  /** Paths relative to the package. */
  paths: string[]
  /** Cargo watches every file of the package. */
  wholePackage: boolean
}

/** What a build script's run asked Cargo to watch, from its fingerprint. */
export function watchedPaths(json: string): Watched {
  const watched: Watched = {paths: [], wholePackage: false}
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return watched
  }
  const local = (parsed as {local?: unknown} | null)?.local
  if (!Array.isArray(local)) return watched
  for (const item of local) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if ('Precalculated' in record) watched.wholePackage = true
    const changed = record.RerunIfChanged as {paths?: unknown} | undefined
    if (changed && Array.isArray(changed.paths)) {
      for (const file of changed.paths) if (typeof file === 'string') watched.paths.push(file)
    }
  }
  return watched
}

interface ScannedUnit extends PlanUnit {
  run: boolean
  buildScript: boolean
  watched: Watched
}

function scanUnit(
  unit: string,
  options: RecordPlanOptions,
  keys: ReturnType<typeof inputKeys>
): ScannedUnit | undefined {
  const scanned: ScannedUnit = {
    dir: posix(path.relative(options.targetDirectory, unit)),
    crates: [],
    hashes: [],
    deps: [],
    inputs: [],
    watch: [],
    outputs: [],
    run: false,
    buildScript: false,
    watched: {paths: [], wholePackage: false}
  }
  const fingerprint = path.join(unit, 'fingerprint')
  for (const entry of entries(fingerprint)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const name = entry.name.slice(0, -'.json'.length)
    let hash: string
    let json: string
    try {
      hash = readFileSync(path.join(fingerprint, name), 'utf8').trim()
      json = readFileSync(path.join(fingerprint, entry.name), 'utf8')
    } catch {
      return undefined
    }
    if (!/^[0-9a-f]{16}$/.test(hash)) return undefined
    scanned.hashes.push(hash)
    scanned.deps.push(...dependencyHashes(json))
    if (name.startsWith('run-')) {
      scanned.run = true
      const watched = watchedPaths(json)
      scanned.watched.paths.push(...watched.paths)
      scanned.watched.wholePackage ||= watched.wholePackage
    } else if (name.startsWith('build-script-')) {
      scanned.buildScript = true
    }
  }
  if (scanned.hashes.length === 0) return undefined
  if (scanned.run) return scanned
  const out = path.join(unit, 'out')
  const inputs = new Set<string>()
  for (const entry of entries(out)) {
    if (!entry.isFile()) continue
    const file = path.join(out, entry.name)
    if (entry.name.endsWith('.d')) {
      let listed: string[] | undefined
      try {
        listed = parseDepInfo(readFileSync(file, 'utf8'), entry.name)
      } catch {
        listed = undefined
      }
      if (!listed) continue
      scanned.crates.push(entry.name.slice(0, -2).replace(/-[0-9a-f]{16}$/, ''))
      for (const input of listed) {
        const key = keys.keyOf(input, keys.prefixKey)
        if (key === undefined || keys.isSkipped(key)) continue
        if (options.trackedFiles.has(key)) inputs.add(key)
      }
      continue
    }
    if (scanned.buildScript) continue
    let stats: BigIntStats
    try {
      stats = lstatSync(file, {bigint: true})
    } catch {
      continue
    }
    if (stats.isFile() && stats.nlink === 1n && stats.size > 0n) {
      scanned.outputs.push([entry.name, Number(stats.size)])
    }
  }
  scanned.inputs = [...inputs]
  return scanned
}

function packageRoot(source: string, trackedFiles: ReadonlySet<string>): string | undefined {
  let directory = path.posix.dirname(source)
  for (;;) {
    const manifest = directory === '.' ? 'Cargo.toml' : `${directory}/Cargo.toml`
    if (trackedFiles.has(manifest)) return directory
    if (directory === '.') return undefined
    directory = path.posix.dirname(directory)
  }
}

function scanState(mbxCache: string): PlanState[] {
  const state: PlanState[] = []
  const incremental = path.join(mbxCache, 'incremental')
  for (const toolchain of entries(incremental)) {
    if (!toolchain.isDirectory() || toolchain.name.startsWith('.')) continue
    const hashed = path.join(incremental, toolchain.name, 'blake3')
    for (const bucket of entries(hashed)) {
      if (!bucket.isDirectory()) continue
      for (const crate of entries(path.join(hashed, bucket.name))) {
        const dash = crate.name.lastIndexOf('-')
        if (!crate.isDirectory() || dash <= 0) continue
        const directory = path.join(hashed, bucket.name, crate.name)
        const files: string[] = []
        let bytes = 0
        const visit = (current: string): void => {
          for (const entry of entries(current)) {
            const file = path.join(current, entry.name)
            if (entry.isDirectory()) {
              visit(file)
            } else if (entry.isFile()) {
              let stats: BigIntStats
              try {
                stats = lstatSync(file, {bigint: true})
              } catch {
                continue
              }
              if (stats.nlink !== 1n || stats.size === 0n) continue
              files.push(posix(path.relative(directory, file)))
              bytes += Number(stats.size)
            }
          }
        }
        visit(directory)
        if (files.length > 0) {
          state.push({
            dir: posix(path.relative(mbxCache, directory)),
            crate: crate.name.slice(0, dash),
            files: files.sort(),
            bytes
          })
        }
      }
    }
  }
  return state.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
}

/**
 * Reads the saved tree and returns its plan, or nothing when the tree has no
 * unit a change in the checkout can reach, as with Cargo's older layout, which
 * is not read.
 */
export function recordRestorePlan(options: RecordPlanOptions): RestorePlan | undefined {
  const keys = inputKeys(options)
  const scanned: ScannedUnit[] = []
  for (const unit of unitDirectories(options.targetDirectory)) {
    const result = scanUnit(unit, options, keys)
    if (result) scanned.push(result)
  }
  const byHash = new Map<string, ScannedUnit>()
  for (const unit of scanned) for (const hash of unit.hashes) byHash.set(hash, unit)
  // What a build script watches is relative to its package, which is where its
  // own source is.
  for (const unit of scanned) {
    if (!unit.run) continue
    let root: string | undefined
    for (const hash of unit.deps) {
      const script = byHash.get(hash)
      const [first] = script?.buildScript ? script.inputs : []
      if (first !== undefined) root = packageRoot(first, options.trackedFiles)
      if (root !== undefined) break
    }
    if (root === undefined) continue
    const watch = new Set<string>()
    if (unit.watched.wholePackage) watch.add(root)
    for (const file of unit.watched.paths) {
      const key = keys.keyOf(file, root)
      if (key !== undefined && !keys.isSkipped(key)) watch.add(key)
    }
    unit.watch = [...watch]
  }
  // Only units that a change in the checkout can reach: the ones compiled
  // from tracked files or watching them, and everything that depends on them.
  const reachable = new Set<ScannedUnit>(
    scanned.filter(unit => unit.inputs.length > 0 || unit.watch.length > 0)
  )
  for (let grew = true; grew; ) {
    grew = false
    for (const unit of scanned) {
      if (reachable.has(unit)) continue
      if (unit.deps.some(hash => reachable.has(byHash.get(hash) as ScannedUnit))) {
        reachable.add(unit)
        grew = true
      }
    }
  }
  if (reachable.size === 0) return undefined
  const kept = new Set<string>()
  for (const unit of reachable) for (const hash of unit.hashes) kept.add(hash)
  const units = scanned
    .filter(unit => reachable.has(unit))
    .map(
      (unit): PlanUnit => ({
        dir: unit.dir,
        crates: [...new Set(unit.crates)],
        hashes: unit.hashes,
        deps: [...new Set(unit.deps.filter(hash => kept.has(hash)))],
        inputs: unit.inputs,
        watch: unit.watch,
        outputs: unit.outputs
      })
    )
  return {
    version: VERSION,
    manifest: options.manifest,
    units,
    state: options.mbxCache ? scanState(options.mbxCache) : []
  }
}

/** SHA-256 of a file's bytes, or nothing when it cannot be read. */
export function fileSha256(file: string): string | undefined {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return undefined
  }
}

export function writeRestorePlan(directory: string, plan: RestorePlan): void {
  mkdirSync(directory, {recursive: true})
  writeFileSync(path.join(directory, RESTORE_PLAN_FILE), JSON.stringify(plan))
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** A plan read from the saved times' entry, or nothing when it has no usable one. */
export function readRestorePlan(directory: string): RestorePlan | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path.join(directory, RESTORE_PLAN_FILE), 'utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const plan = parsed as Partial<RestorePlan>
  if (plan.version !== VERSION || typeof plan.manifest !== 'string') return undefined
  if (!Array.isArray(plan.units) || !Array.isArray(plan.state)) return undefined
  for (const unit of plan.units as Partial<PlanUnit>[]) {
    if (typeof unit !== 'object' || unit === null || typeof unit.dir !== 'string') return undefined
    for (const list of [unit.crates, unit.hashes, unit.deps, unit.inputs, unit.watch]) {
      if (!isStrings(list)) return undefined
    }
    if (
      !Array.isArray(unit.outputs) ||
      !unit.outputs.every(
        output =>
          Array.isArray(output) && typeof output[0] === 'string' && typeof output[1] === 'number'
      )
    ) {
      return undefined
    }
  }
  for (const state of plan.state as Partial<PlanState>[]) {
    if (typeof state !== 'object' || state === null) return undefined
    if (typeof state.dir !== 'string' || typeof state.crate !== 'string') return undefined
    if (!isStrings(state.files) || typeof state.bytes !== 'number') return undefined
  }
  return plan as RestorePlan
}

/** Files whose change makes Cargo rebuild in ways the plan does not describe. */
function describesTheBuild(key: string): boolean {
  const name = path.posix.basename(key)
  return (
    name === 'Cargo.toml' ||
    name === 'Cargo.lock' ||
    name === 'rust-toolchain' ||
    name === 'rust-toolchain.toml' ||
    /(^|\/)\.cargo\/config(\.toml)?$/.test(key)
  )
}

export interface Checkout {
  /**
   * Every tracked file that exists, and whether it kept the time it had at the
   * save. A file the save had and the checkout does not is here as not kept.
   */
  files: ReadonlyMap<string, boolean>
  /** Files stamped solely to signal a deletion, despite matching the saved digest. */
  retimed?: ReadonlySet<string>
  /** The same for every directory that holds, or held, a tracked file. */
  dirs: ReadonlyMap<string, boolean>
}

export interface Selection {
  /** Why nothing is left out, when nothing is. */
  reason?: string
  /** Output files to leave out, as paths below the target directory. */
  target: string[]
  /**
   * The `fingerprint` directories of the units those outputs belong to, as
   * paths below the target directory. Left out with them, so Cargo builds
   * each of those units as it would for the first time.
   */
  fingerprints: string[]
  /** Paths below mbx's cache directory to leave out. */
  state: string[]
  /** Units Cargo is expected to rebuild, of the units a change can reach. */
  rebuilt: number
  units: number
  outputBytes: number
  stateBytes: number
}

/** A path with no leading slash, drive or `..`, as a plan made by this action has. */
function isPlain(file: string): boolean {
  return (
    file !== '' &&
    !file.startsWith('/') &&
    !file.includes('\\') &&
    !file.includes('\n') &&
    !file.split('/').some(part => part === '..' || part === '')
  )
}

/** Which units read a changed input, or why the plan cannot predict that. */
function changedInputs(checkout: Checkout): ((unit: PlanUnit) => boolean) | string {
  const changedFiles: string[] = []
  for (const [key, kept] of checkout.files) {
    if (kept) continue
    // A deletion can give every sibling (including Cargo.lock) a new time.
    // Keep that change for inputs and watches below, but the build definition
    // itself is still the one the plan describes.
    if (describesTheBuild(key) && !checkout.retimed?.has(key)) return `${key} changed`
    changedFiles.push(key)
  }
  const changedDirs: string[] = []
  for (const [key, kept] of checkout.dirs) if (!kept) changedDirs.push(key)
  const changedBelow = (watched: string): boolean =>
    changedFiles.some(key => isBelow(key, watched)) || changedDirs.some(key => isBelow(key, watched))
  // A file that is gone is as good as changed: Cargo rebuilds for it.
  return unit => unit.inputs.some(key => checkout.files.get(key) !== true) || unit.watch.some(changedBelow)
}

/**
 * Decides what to leave out of the restore. A unit that read a changed input
 * is rebuilt, and so is every unit that depends on a rebuilt one.
 */
export function selectExclusions(plan: RestorePlan, checkout: Checkout): Selection {
  const selection: Selection = {
    target: [],
    fingerprints: [],
    state: [],
    rebuilt: 0,
    units: plan.units.length,
    outputBytes: 0,
    stateBytes: 0
  }
  const changed = changedInputs(checkout)
  if (typeof changed === 'string') return {...selection, reason: changed}
  const rebuilt = new Set(plan.units.filter(changed))
  const dependents = new Map<string, PlanUnit[]>()
  for (const unit of plan.units) {
    for (const hash of unit.deps) {
      const list = dependents.get(hash)
      if (list) list.push(unit)
      else dependents.set(hash, [unit])
    }
  }
  const queue = [...rebuilt]
  for (let unit = queue.pop(); unit; unit = queue.pop()) {
    for (const hash of unit.hashes) {
      for (const dependent of dependents.get(hash) ?? []) {
        if (rebuilt.has(dependent)) continue
        rebuilt.add(dependent)
        queue.push(dependent)
      }
    }
  }
  selection.rebuilt = rebuilt.size

  const compiled = new Set<string>()
  const known = new Set<string>()
  for (const unit of plan.units) {
    for (const crate of unit.crates) {
      known.add(crate)
      if (rebuilt.has(unit)) compiled.add(crate)
    }
    if (!rebuilt.has(unit) || !isPlain(unit.dir)) continue
    let left = 0
    for (const [name, size] of unit.outputs) {
      if (!isPlain(name) || name.includes('/')) continue
      selection.target.push(`${unit.dir}/out/${name}`)
      selection.outputBytes += size
      left++
    }
    // Never an output without the fingerprint: see the top of this file.
    if (left > 0) selection.fingerprints.push(`${unit.dir}/fingerprint`)
  }
  for (const state of plan.state) {
    // State of a crate the plan has no unit for is state nothing is known about.
    //
    // State is matched to units by crate name, which is all a state directory
    // says about where it came from, and a name is not always one crate: every
    // build script is `build_script_build`, and a path dependency built from
    // files Git does not track (a submodule's, say) has no unit in the plan
    // and can share a name with a crate that has one. State under a shared
    // name is restored when any unit of that name is compiled and left out
    // when none is, so a crate outside the plan can lose state it would have
    // used. That costs it a compilation from scratch and nothing else.
    // Registry crates are not affected: Cargo asks for incremental compilation
    // only for workspace members and path dependencies, so they have no state.
    if (!known.has(state.crate) || compiled.has(state.crate) || !isPlain(state.dir)) continue
    let left = 0
    for (const file of state.files) {
      if (!isPlain(file)) continue
      selection.state.push(`${state.dir}/${file}`)
      left++
    }
    if (left === state.files.length) selection.stateBytes += state.bytes
  }
  return selection
}

/**
 * The names the selection's files have in the archive `@actions/cache` made:
 * paths relative to the workspace directory, which it passes to `tar -C`.
 */
export function archiveMembers(
  selection: Selection,
  where: {workspace: string; targetDirectory: string; mbxCache?: string}
): string[] {
  const member = (base: string, file: string): string =>
    posix(path.relative(where.workspace, path.join(base, ...file.split('/'))))
  const members = [...selection.target, ...selection.fingerprints].map(file =>
    member(where.targetDirectory, file)
  )
  const {mbxCache} = where
  if (mbxCache) members.push(...selection.state.map(file => member(mbxCache, file)))
  return members
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export interface TarWrapper {
  /** The directory to put first on `PATH`. */
  directory: string
  remove: () => void
}

/**
 * Writes a `tar` that runs the real one with the members to skip. The names
 * are matched whole and from the start of a member's name, with no wildcards,
 * and a name that is a directory also skips what is below it.
 */
export function writeTarWrapper(parent: string, realTar: string, members: string[]): TarWrapper {
  mkdirSync(parent, {recursive: true})
  const directory = mkdtempSync(path.join(parent, 'mbx-selective-'))
  const list = path.join(directory, 'leave-out.txt')
  writeFileSync(list, members.map(member => `${member}\n`).join(''))
  const script = path.join(directory, 'tar')
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${shellQuote(realTar)} "$@" --anchored --no-wildcards --exclude-from=${shellQuote(list)}\n`
  )
  chmodSync(script, 0o755)
  return {
    directory,
    remove: () => {
      try {
        rmSync(directory, {recursive: true, force: true})
      } catch {
        // A temporary directory left behind is not worth a failed job.
      }
    }
  }
}

/** A line for the log saying what the restore left out. */
export function describeSelection(selection: Selection): string {
  const mib = (bytes: number): string => `${Math.round(bytes / 1048576)} MiB`
  return (
    `Selective restore: ${selection.rebuilt} of ${selection.units} workspace units will be rebuilt; ` +
    `leaving out ${selection.target.length} of their outputs (${mib(selection.outputBytes)}) and ` +
    `${selection.state.length} incremental state files of crates that will not be compiled ` +
    `(${mib(selection.stateBytes)})`
  )
}

/**
 * The plan for the tree the post step is about to save, or nothing when there
 * is none to record. Never throws.
 */
export function recordPlanForSave(deps: {
  cargoWorkspace: string
  targetDirectory: string
  mbxCache?: string
  ignoredDirectories: string[]
  git?: GitRunner
}): RestorePlan | undefined {
  try {
    const manifest = fileSha256(path.join(deps.targetDirectory, SOURCE_TIMES_MANIFEST))
    if (!manifest) return undefined
    const git = deps.git ?? runGit
    const listed = listTrackedPaths(deps.cargoWorkspace, git)
    if (typeof listed === 'string') return undefined
    return recordRestorePlan({
      root: listed.root,
      prefix: git(['-C', deps.cargoWorkspace, 'rev-parse', '--show-prefix']).trim(),
      cargoWorkspace: deps.cargoWorkspace,
      targetDirectory: deps.targetDirectory,
      mbxCache: deps.mbxCache,
      ignored: deps.ignoredDirectories,
      trackedFiles: new Set(listed.paths),
      manifest
    })
  } catch {
    return undefined
  }
}

/** Which tracked paths kept a saved time when the times were set before the restore. */
export function checkoutOf(prepared: PreparedSourceTimes): Checkout | undefined {
  const {early} = prepared
  if (!early) return undefined
  const stamp = BigInt(early.stamp) * 1_000_000_000n
  const files = new Map<string, boolean>()
  const retimed = new Set<string>()
  for (const [key, read] of prepared.files) {
    files.set(key, read.stats.mtimeNs !== stamp)
    if (read.retimed) retimed.add(key)
  }
  const dirs = new Map<string, boolean>()
  for (const [key, read] of prepared.dirs) dirs.set(key, read.stats.mtimeNs !== stamp)
  // What the commit removed is a change too: Cargo runs a build script whose
  // watched path is gone, and a manifest that is gone describes another build.
  for (const key of early.gone.files) if (!files.has(key)) files.set(key, false)
  for (const key of early.gone.dirs) if (!dirs.has(key)) dirs.set(key, false)
  return {files, dirs, retimed}
}

export interface RestoreJob {
  /** The GitHub backend's cache mode: `target`, or the mode that saves one archive. */
  cacheMode: string
  /** Whether this job's post step saves the cache. */
  save: boolean
  platform: NodeJS.Platform
  /** The `selective-restore` input. */
  enabled: boolean
  /** The `restore-source-times` input. */
  sourceTimes: boolean
}

/** Only a job that will not save may extract a partial target. */
export function selectiveRestoreApplies(job: RestoreJob): boolean {
  return !job.save && canUsePlan(job)
}

function canUsePlan(job: RestoreJob): boolean {
  return job.cacheMode === 'target' && job.sourceTimes && restorePlanIsRecorded(job)
}

/**
 * Whether a job that saves the cache records a plan with it. Only where a job
 * could read one, so that the entries saved on macOS and Windows, and with the
 * input off, are the ones they were before.
 */
export function restorePlanIsRecorded(job: {platform: NodeJS.Platform; enabled: boolean}): boolean {
  return job.platform === 'linux' && job.enabled
}

/** What `tar --version` prints, or nothing when it could not be run. */
export function tarVersion(tar: string): string {
  try {
    return execFileSync(tar, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return ''
  }
}

/** How the reason starts when preparing the restore failed, which is worth a warning. */
export const PLAN_ERROR = 'the plan could not be used'

export interface SelectiveRestore {
  selection: Selection
  /** The members named to `tar`, relative to the workspace directory. */
  members: string[]
  /** SHA-256 of the saved source times the plan belongs to. */
  manifest: string
  wrapper: TarWrapper
}

/**
 * Whether the tree a selective restore produced is the one its plan was
 * recorded for: the saved source times in it are the plan's. The plan and the
 * large entry are two cache entries, and a restore can pair one save's plan
 * with another save's tree.
 */
export function restoredTreeMatchesPlan(targetDirectory: string, restore: {manifest: string}): boolean {
  return fileSha256(path.join(targetDirectory, SOURCE_TIMES_MANIFEST)) === restore.manifest
}

interface PlanInputs {
  entryDirectory: string
  prepared: PreparedSourceTimes | undefined
  /**
   * Paths that will have the time they had at the save although the saved
   * source times do not say so, and paths that will not: generated files put
   * back beside the sources, and the directories they are in.
   */
  carried?: {savedTimes: string; files: ReadonlyMap<string, boolean>; dirs: ReadonlyMap<string, boolean>}
}

function matchingPlan(deps: PlanInputs): {plan: RestorePlan; checkout: Checkout} | string {
  let checkout = deps.prepared ? checkoutOf(deps.prepared) : undefined
  if (!checkout || !deps.prepared?.early) return 'no saved source times were set before the restore'
  if (deps.carried && deps.carried.savedTimes === deps.prepared.early.manifest) {
    checkout = {
      ...checkout,
      files: new Map([...checkout.files, ...deps.carried.files]),
      dirs: new Map([...checkout.dirs, ...deps.carried.dirs])
    }
  }
  const plan = readRestorePlan(deps.entryDirectory)
  if (!plan) return 'the cache was saved without a plan'
  if (plan.manifest !== deps.prepared.early.manifest) {
    return 'the saved plan does not belong to the saved source times'
  }
  return {plan, checkout}
}

/**
 * A saving job always extracts the entire target. Only an exact hit leaves
 * that target in the cache, so only then can we leave its separate state in
 * place too. Check the target's manifest again once it has actually arrived.
 */
export function idleIncrementalEntry(
  deps: PlanInputs & {job: RestoreJob; key: string}
): {key: string; manifest: string} | undefined {
  if (!deps.job.save || !canUsePlan(deps.job)) return undefined
  try {
    const match = matchingPlan(deps)
    if (typeof match === 'string') return undefined
    const {plan, checkout} = match
    if (!plan.units.length || !plan.state.length) return undefined
    // Stop at the first changed unit. No dependency walk or tar list needed.
    const changed = changedInputs(checkout)
    if (typeof changed === 'string' || plan.units.some(changed)) return undefined
    // A path dependency outside the checkout may have state but no inputs
    // in the plan. Keep restoring it on saving jobs.
    const known = new Set(plan.units.flatMap(unit => unit.crates))
    if (plan.state.some(state => !known.has(state.crate))) return undefined
    return {key: deps.key, manifest: plan.manifest}
  } catch {
    return undefined
  }
}

/**
 * Sets up a restore that leaves files out, or returns why the whole entry is
 * restored. Never throws.
 */
export function prepareSelectiveRestore(deps: PlanInputs & {
  workspace: string
  targetDirectory: string
  mbxCache?: string
  /** Where the wrapper's directory is made. */
  tempDirectory: string
  /** The `tar` on `PATH`, if there is one. */
  realTar: string | undefined
  /** What that `tar` prints for `--version`. */
  version?: (tar: string) => string
}): SelectiveRestore | string {
  try {
    const match = matchingPlan(deps)
    if (typeof match === 'string') return match
    const {plan, checkout} = match
    if (!deps.realTar) return 'tar was not found on PATH'
    const selection = selectExclusions(plan, checkout)
    if (selection.reason) return selection.reason
    const members = archiveMembers(selection, deps)
    if (members.length === 0) return 'nothing in the cache will be rebuilt or left unread'
    // The options that name the members are GNU tar's.
    if (!(deps.version ?? tarVersion)(deps.realTar).includes('GNU tar')) {
      return 'the tar on PATH is not GNU tar'
    }
    return {
      selection,
      members,
      manifest: plan.manifest,
      wrapper: writeTarWrapper(deps.tempDirectory, deps.realTar, members)
    }
  } catch (error) {
    return `${PLAN_ERROR} (${error instanceof Error ? error.message : String(error)})`
  }
}

/**
 * Restores the cache with the wrapper first on `PATH`, and restores it again
 * whole whenever the result is in doubt: the restore threw or restored
 * nothing, or the tree it produced is not the one the plan was recorded for.
 * `restore` extracts over what is there, so a second call completes the tree,
 * as long as it restores the same entry.
 * The wrapper is left for the caller to remove, once nothing that looked `tar`
 * up while it was on `PATH` can still be about to run it.
 */
export async function restoreLeavingOut(deps: {
  selective: SelectiveRestore
  workspace: string
  targetDirectory: string
  env: NodeJS.ProcessEnv
  /**
   * Restores the entry for the job's keys, or with `key` that entry alone,
   * with no restore keys.
   */
  restore: (key?: string) => Promise<string | undefined>
  info: (message: string) => void
  warn: (message: string) => void
}): Promise<string | undefined> {
  const {selective, env} = deps
  const searchPath = env.PATH
  let restored: string | undefined
  let failure: string | undefined
  env.PATH = `${selective.wrapper.directory}${path.delimiter}${searchPath ?? ''}`
  try {
    restored = await deps.restore()
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    if (searchPath === undefined) delete env.PATH
    else env.PATH = searchPath
  }
  if (failure !== undefined) {
    deps.warn(`Selective restore: the restore failed (${failure}); restoring the whole cache`)
    return deps.restore()
  }
  if (restored === undefined) {
    // A miss, a download that failed, or an extraction that stopped part way.
    if (entries(deps.targetDirectory).length > 0) {
      deps.warn('Selective restore: the cache was only partly restored; restoring the whole cache')
    } else {
      deps.info('Selective restore: no cache was restored; trying again without leaving files out')
    }
    return deps.restore()
  }
  if (!restoredTreeMatchesPlan(deps.targetDirectory, selective)) {
    deps.warn(
      'Selective restore: the restored cache is not the one the plan was recorded for; ' +
        'restoring the whole cache'
    )
    // The same entry again: the job's keys could now find a newer one, whose
    // files would land among the first tree's.
    const whole = await deps.restore(restored)
    if (whole !== undefined) return whole
    // The entry was there a moment ago and is not now, so what is on disk is
    // the first restore's tree, with files left out by a plan recorded for
    // another tree. It is reported as restored from that key all the same,
    // because it is: the caller has to do for it what it does for any restored
    // tree, and calling it a miss would leave that undone. A build can use it.
    // Every name a plan leaves out is an output, the whole fingerprint
    // directory of the unit that output belongs to, or a file of a crate's
    // incremental state. So whatever tree those names were taken from, an
    // output is missing only where its unit's fingerprint is missing too, and
    // Cargo builds that unit again; a crate whose state is missing or cut
    // short is compiled without it.
    deps.warn(
      'Selective restore: the whole cache could not be restored a second time; ' +
        'the build starts from a cache with files left out and may compile more than it had to'
    )
    return restored
  }
  const present = selective.members.filter(member =>
    existsSync(path.resolve(deps.workspace, member))
  )
  if (present.length > 0) {
    deps.info(`Selective restore: ${present.length} of the files left out were restored anyway`)
  }
  return restored
}

/** The first executable called `name` on `PATH`. */
export function findOnPath(name: string, searchPath: string | undefined): string | undefined {
  for (const directory of (searchPath ?? '').split(path.delimiter)) {
    if (!directory) continue
    const file = path.join(directory, name)
    try {
      if (lstatSync(file, {throwIfNoEntry: false}) && existsSync(file)) {
        accessSync(file, constants.X_OK)
        return file
      }
    } catch {
      // Not executable; keep looking.
    }
  }
  return undefined
}
