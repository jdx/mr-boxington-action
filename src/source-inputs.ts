/**
 * Which tracked files must not get a saved modification time, because
 * something compiled from them also read a file git does not track.
 *
 * Saved times are only given back to tracked files. Cargo then decides
 * whether an untracked input changed by its time alone, and a step that
 * restores another cache can put back an untracked file with an old time and
 * different content. Cargo would call the crate fresh and keep an output built
 * from the other content. So a compiled unit that read an untracked file in
 * the repository gets no saved times for its tracked sources: they get a new
 * time in every job and the unit goes back through Cargo, as it did before
 * times were restored. The same holds for a build script that asked Cargo to
 * watch a path that is not tracked, or that left Cargo watching its whole
 * package while the package holds an untracked file.
 *
 * The exception is an untracked path the restoring job puts back itself, with
 * its content checked (see `carried.ts`): a build script that watches only
 * tracked paths and those keeps its saved times.
 *
 * rustc writes a workspace crate's sources relative to the workspace root,
 * which is where Cargo runs it, and anything else as an absolute path.
 *
 * What a unit read comes from the target directory itself: rustc's dep-info
 * files (`*.d`) and the `rerun-if-changed` lines build scripts printed.
 */
import {existsSync, readFileSync, readdirSync} from 'node:fs'
import path from 'node:path'

export interface InputScanOptions {
  /** The repository root as git prints it. */
  root: string
  /** The Cargo workspace below the root with forward slashes; empty at the root. */
  prefix: string
  cargoWorkspace: string
  targetDirectory: string
  /** Other directories whose files Cargo does not check by time, such as its home. */
  ignored: string[]
  /** Tracked files that exist, as paths below the root with forward slashes. */
  trackedFiles: ReadonlySet<string>
  trackedDirs: ReadonlySet<string>
  /**
   * `git ls-files --others --directory`: untracked files, and with a trailing
   * slash directories that hold nothing tracked. Ignored files included.
   */
  untracked: string[]
  /** The same with `--exclude-standard`: untracked files git does not ignore. */
  untrackedNotIgnored: string[]
  /**
   * Untracked files, and untracked directories with everything below them,
   * that the restoring job puts back as they were when the tree was saved.
   */
  carried?: ReadonlySet<string>
}

/** One run of a workspace package's build script. */
export interface ScriptRun {
  /** The file holding what the script printed. Cargo compares watched paths with its time. */
  output: string
  /** Every path in the repository the script asked Cargo to watch, as a path below the root. */
  watched: string[]
  /**
   * The untracked ones among them, and the untracked entries below a watched
   * tracked directory, named as git lists them: a directory holding nothing
   * tracked is one entry.
   */
  untracked: string[]
}

export interface InputScan {
  /** Tracked files whose times must not be saved. */
  withhold: Set<string>
  /** Why no time can be saved at all: a build script whose sources were not found. */
  refuse?: string
  /** rustc dep-info files read. */
  units: number
  /** Build script runs read. */
  buildScripts: number
  /** What each of those runs asked Cargo to watch. */
  runs: ScriptRun[]
  /** Untracked files in the repository that a compiled unit read. */
  readUntracked: Set<string>
}

interface DepFile {
  file: string
  /** The package directory name under `build`, when below one. */
  group?: string
}

interface UnitFiles {
  depFiles: DepFile[]
  outputs: Required<DepFile>[]
}

const MAX_DEPTH = 6
/** Directories that hold no dep-info and can be large. */
const SKIPPED_DIRECTORIES = new Set([
  'incremental',
  '.fingerprint',
  'fingerprint',
  '.mbx-build-script-shims',
  'doc',
  'package',
  'tmp'
])

function stripUnitHash(name: string): string {
  return name.replace(/-[0-9a-f]{16}$/, '')
}

function depFilesIn(directory: string, group: string | undefined, found: UnitFiles): void {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    if (entry.isFile() && entry.name.endsWith('.d')) {
      found.depFiles.push({file: path.join(directory, entry.name), group})
    }
  }
}

/**
 * Finds dep-info files and build script output in both target layouts:
 * `<profile>/deps/*.d` with `<profile>/build/<pkg>-<hash>/output`, and
 * `<profile>/build/<pkg>/<hash>/out/*.d` with `.../run/stdout`.
 */
function findUnitFiles(
  directory: string,
  depth: number,
  group: string | undefined,
  found: UnitFiles
): void {
  // Not the target directory itself, whatever it is called.
  const belowBuild = depth > 0 && path.basename(directory) === 'build' && group === undefined
  const unitBelowBuild = group !== undefined && path.basename(path.dirname(directory)) === 'build'
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name)
    if (entry.isFile()) {
      if (entry.name.endsWith('.d')) found.depFiles.push({file: child, group})
      else if (unitBelowBuild && entry.name === 'output') found.outputs.push({file: child, group})
      continue
    }
    if (!entry.isDirectory() || SKIPPED_DIRECTORIES.has(entry.name)) continue
    if (entry.name === 'run' && group !== undefined) {
      const stdout = path.join(child, 'stdout')
      if (existsSync(stdout)) found.outputs.push({file: stdout, group})
      continue
    }
    if (entry.name === 'out') {
      // A unit's outputs, or a build script's OUT_DIR, which is not searched.
      depFilesIn(child, group, found)
      continue
    }
    if (depth >= MAX_DEPTH) continue
    findUnitFiles(child, depth + 1, belowBuild ? stripUnitHash(entry.name) : group, found)
  }
}

/**
 * The files a rustc dep-info file lists, read the way Cargo reads it, or
 * undefined when the text is not rustc's: one of its rules must be for the
 * dep-info file itself.
 */
export function parseDepInfo(text: string, name: string): string[] | undefined {
  const files = new Set<string>()
  let own = false
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('#')) continue
    const at = line.indexOf(': ')
    if (at < 0) continue
    const target = line.slice(0, at)
    if (target === name || target.endsWith(`/${name}`) || target.endsWith(`\\${name}`)) own = true
    const words = line
      .slice(at + 2)
      .split(/\s+/)
      .filter(Boolean)
    for (let index = 0; index < words.length; index++) {
      let file = words[index] ?? ''
      // A space in a name is written as a backslash and a space.
      while (file.endsWith('\\') && index + 1 < words.length) {
        file = `${file.slice(0, -1)} ${words[++index]}`
      }
      files.add(file)
    }
  }
  return own ? [...files] : undefined
}

/** The paths and the number of variables a build script asked Cargo to watch. */
export function parseBuildOutput(text: string): {paths: string[]; variables: number} {
  const paths: string[] = []
  let variables = 0
  for (const raw of text.split('\n')) {
    // Cargo trims each line before it looks for a directive, so an indented
    // directive counts and a path loses its trailing spaces but keeps its
    // leading ones.
    const line = raw.trim()
    const changed = /^cargo::?rerun-if-changed=(.*)$/.exec(line)
    if (changed) paths.push(changed[1] ?? '')
    else if (/^cargo::?rerun-if-env-changed=/.test(line)) variables++
  }
  return {paths, variables}
}

/**
 * Whether a package manifest sets `include`, which makes Cargo list the
 * package's files by walking its directory instead of asking git, or
 * undefined when the manifest cannot be read. The test is textual and errs
 * towards yes: any `include` key, in any table and in any spelling TOML
 * allows (`include = [...]`, `include.workspace = true`, a quoted key, an
 * inline table, a dotted `package.include`), counts.
 */
export function setsInclude(manifest: string): boolean | undefined {
  let text: string
  try {
    text = readFileSync(manifest, 'utf8')
  } catch {
    return undefined
  }
  return /(^|[\s{,.])["']?include["']?[ \t]*[=.]/m.test(text)
}

export function isBelow(key: string, directory: string): boolean {
  return directory === '.' || key === directory || key.startsWith(`${directory}/`)
}

/** How the paths a unit read are named: as paths below the repository root. */
export interface InputKeys {
  /** The Cargo workspace below the root; `.` at the root. */
  prefixKey: string
  /** A path below the root, or undefined when it is outside the repository. */
  keyOf: (file: string, base: string) => string | undefined
  /** Whether a path is in the target directory or another ignored one. */
  isSkipped: (key: string) => boolean
}

/** Names the files rustc and build scripts report the way git names them. */
export function inputKeys(
  options: Pick<InputScanOptions, 'root' | 'prefix' | 'cargoWorkspace' | 'targetDirectory' | 'ignored'>
): InputKeys {
  const prefix = options.prefix.replace(/\/+$/, '')
  const prefixKey = prefix === '' ? '.' : prefix
  const depth = prefix === '' ? 0 : prefix.split('/').length
  // The root as git names it, and as the workspace's own path names it: the
  // two differ when the checkout is reached through a symlink.
  const roots = [
    ...new Set([
      path.resolve(options.root),
      path.resolve(options.cargoWorkspace, ...Array<string>(depth).fill('..'))
    ])
  ]
  const keyOfAbsolute = (file: string): string | undefined => {
    const plain = file.startsWith('\\\\?\\') ? file.slice(4) : file
    for (const root of roots) {
      const relative = path.relative(root, plain)
      if (relative === '') return '.'
      if (relative === '..' || relative.startsWith(`..${path.sep}`)) continue
      if (path.isAbsolute(relative)) continue
      return relative.split(path.sep).join('/')
    }
    return undefined
  }
  const keyOf = (file: string, base: string): string | undefined => {
    if (path.isAbsolute(file)) return keyOfAbsolute(file)
    const posix = process.platform === 'win32' ? file.replaceAll('\\', '/') : file
    const joined = path.posix.normalize(path.posix.join(base, posix)).replace(/\/+$/, '')
    if (joined === '..' || joined.startsWith('../')) return undefined
    return joined === '' ? '.' : joined
  }
  const skipped = [options.targetDirectory, ...options.ignored]
    .map(directory => keyOfAbsolute(path.resolve(directory)))
    .filter((key): key is string => key !== undefined && key !== '.')
  const isSkipped = (key: string): boolean => skipped.some(directory => isBelow(key, directory))
  return {prefixKey, keyOf, isSkipped}
}

/**
 * Reads what every unit in the target directory was built from and decides
 * which tracked files must not get a saved time. Throws when the target
 * directory cannot be read.
 */
export function scanInputs(options: InputScanOptions): InputScan {
  const {prefixKey, keyOf, isSkipped} = inputKeys(options)
  const clean = (entries: string[]): string[] =>
    entries.map(entry => entry.replace(/\/+$/, '')).filter(entry => entry && !isSkipped(entry))
  const untracked = clean(options.untracked)
  const untrackedNotIgnored = clean(options.untrackedNotIgnored)

  const found: UnitFiles = {depFiles: [], outputs: []}
  if (existsSync(options.targetDirectory)) {
    findUnitFiles(options.targetDirectory, 0, undefined, found)
  }

  const withhold = new Set<string>()
  const readUntracked = new Set<string>()
  let refuse: string | undefined
  let units = 0
  /** Per package directory name: the tracked sources of its build script. */
  const buildScripts = new Map<string, {sources: string[]; first: string[]}>()
  for (const {file, group} of found.depFiles) {
    const name = path.basename(file)
    const listed = parseDepInfo(readFileSync(file, 'utf8'), name)
    if (!listed) continue
    units++
    const tracked: string[] = []
    let other = false
    for (const input of listed) {
      const key = keyOf(input, prefixKey)
      if (key === undefined || isSkipped(key)) continue
      if (options.trackedFiles.has(key)) {
        tracked.push(key)
      } else {
        other = true
        readUntracked.add(key)
      }
    }
    // With no tracked source there is nothing to withhold, and nothing this
    // changes: Cargo judges such a unit by its untracked files either way.
    if (other) for (const key of tracked) withhold.add(key)
    if (group !== undefined && name.startsWith('build_script_')) {
      const script = buildScripts.get(group) ?? {sources: [], first: []}
      script.sources.push(...tracked)
      const [first] = tracked
      if (first !== undefined) script.first.push(first)
      buildScripts.set(group, script)
    }
  }

  const packageRoot = (source: string): string | undefined => {
    let directory = path.posix.dirname(source)
    for (;;) {
      const manifest = directory === '.' ? 'Cargo.toml' : `${directory}/Cargo.toml`
      if (options.trackedFiles.has(manifest)) return directory
      if (directory === '.') return undefined
      directory = path.posix.dirname(directory)
    }
  }
  const carried = options.carried ?? new Set<string>()
  const runs: ScriptRun[] = []
  for (const {file, group} of found.outputs) {
    const script = buildScripts.get(group)
    if (!script) {
      refuse ??= `the build script that wrote ${path.relative(options.targetDirectory, file)} was not found`
      continue
    }
    // A package from a registry: Cargo does not check its files by time.
    if (script.sources.length === 0) continue
    const run: ScriptRun = {output: file, watched: [], untracked: []}
    runs.push(run)
    const packageRoots = new Set(script.first.map(packageRoot))
    const [root] = packageRoots
    let covered = packageRoots.size === 1 && root !== undefined
    if (covered && root !== undefined) {
      const {paths, variables} = parseBuildOutput(readFileSync(file, 'utf8'))
      if (paths.length === 0 && variables === 0) {
        // Cargo watches the whole package: every file git does not ignore,
        // or with `include` every file that matches it, ignored or not.
        covered =
          !untrackedNotIgnored.some(entry => isBelow(entry, root)) &&
          (!untracked.some(entry => isBelow(entry, root)) ||
            setsInclude(path.join(options.root, root, 'Cargo.toml')) === false)
      }
      for (const watched of paths) {
        const key = keyOf(watched, root)
        if (key === undefined || isSkipped(key)) continue
        run.watched.push(key)
        if (options.trackedFiles.has(key)) continue
        // Cargo watches every file below a directory, tracked or not.
        const entries = options.trackedDirs.has(key)
          ? untracked.filter(entry => isBelow(entry, key))
          : [key]
        for (const entry of entries) {
          run.untracked.push(entry)
          if (!carried.has(entry)) covered = false
        }
      }
    }
    if (!covered) for (const key of script.sources) withhold.add(key)
  }
  return {withhold, refuse, units, buildScripts: runs.length, runs, readUntracked}
}
