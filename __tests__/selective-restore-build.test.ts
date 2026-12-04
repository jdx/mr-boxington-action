// What the selective restore leaves out is safe only because of how Cargo and
// rustc treat a missing file. These tests act a saving job and the jobs that
// restore from it out with the real tools: Cargo and rustc build a small
// workspace, `tar` packs and extracts it the way `@actions/cache` does, and
// the action's own functions run in the order its main and post steps call
// them. Each class of file left out has a test in which the guess that left it
// out was wrong, and the build still has to come out right.
import {execFileSync, spawnSync} from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {
  archiveMembers,
  checkoutOf,
  findOnPath,
  prepareSelectiveRestore,
  recordPlanForSave,
  restoreLeavingOut,
  selectExclusions,
  selectiveRestoreApplies,
  tarVersion,
  writeRestorePlan,
  writeTarWrapper,
  type RestorePlan,
  type SelectiveRestore
} from '../src/restore-plan.js'
import {
  copyManifestToEntry,
  prepareSourceTimes,
  recordSourceTimes,
  sourceTimesEntryFile,
  stampSourceTimes,
  type PreparedSourceTimes
} from '../src/source-times.js'

/**
 * The toolchain's own `cargo`. Asked of rustup first: the `cargo` on `PATH`
 * can be a wrapper that puts mbx in front of it.
 */
function realCargo(): string | undefined {
  try {
    const cargo = execFileSync('rustup', ['which', 'cargo'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (cargo && existsSync(cargo)) return cargo
  } catch {
    // No rustup; whatever is on PATH then.
  }
  return findOnPath('cargo', process.env.PATH)
}

/** What Cargo runs with here: nothing of the machine's own setup. */
function cargoEnv(cargo: string, home: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${path.dirname(cargo)}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: path.join(home, 'home'),
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(homedir(), '.rustup'),
    ...(process.env.RUSTUP_TOOLCHAIN ? {RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN} : {}),
    CARGO_HOME: path.join(home, 'cargo-home'),
    CARGO_INCREMENTAL: '0',
    CARGO_NET_OFFLINE: 'true',
    CARGO_TERM_COLOR: 'never',
    ...more
  }
}

/**
 * How this Cargo lays a target directory out, found by building a crate: a
 * directory for each unit with the unit's fingerprint in it, which is what a
 * plan is recorded from, or one `.fingerprint` directory for all of them, as
 * older releases have it. Nothing when Cargo could not build.
 */
function targetLayout(cargo: string | undefined): 'units' | 'flat' | undefined {
  if (!cargo) return undefined
  const base = mkdtempSync(path.join(tmpdir(), 'selective-layout-'))
  try {
    write(path.join(base, 'probe', 'Cargo.toml'), '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n')
    write(path.join(base, 'probe', 'src', 'lib.rs'), '')
    execFileSync(cargo, ['build'], {
      cwd: path.join(base, 'probe'),
      stdio: 'ignore',
      env: cargoEnv(cargo, base)
    })
    const debug = path.join(base, 'probe', 'target', 'debug')
    if (existsSync(path.join(debug, '.fingerprint'))) return 'flat'
    const units = path.join(debug, 'build', 'probe')
    const perUnit = existsSync(units) && readdirSync(units).some(unit => existsSync(path.join(units, unit, 'fingerprint')))
    return perUnit ? 'units' : undefined
  } catch {
    return undefined
  } finally {
    rmSync(base, {recursive: true, force: true})
  }
}

const cargoPath = realCargo()
const tarPath = findOnPath('tar', process.env.PATH)
const gnuTar = tarPath !== undefined && tarVersion(tarPath).includes('GNU tar')
const gitPath = findOnPath('git', process.env.PATH)
const layout = process.platform === 'linux' ? targetLayout(cargoPath) : undefined
const usable = layout !== undefined && gnuTar && gitPath !== undefined

const made: string[] = []

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, {recursive: true, force: true})
})

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, content)
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}
  )
}

// Stands in for mbx: gives every crate rustc compiles an incremental state
// directory under mbx's cache directory, laid out the way mbx lays its out.
const WRAPPER = `#!/bin/sh
rustc=$1
shift
name= meta= prev=
for arg in "$@"; do
  [ "$prev" = --crate-name ] && name=$arg
  case $arg in metadata=*) meta=\${arg#metadata=} ;; esac
  prev=$arg
done
if [ -n "$name" ] && [ -n "$meta" ]; then
  exec "$rustc" "$@" -C incremental="$STATE_ROOT/incremental/toolchain/blake3/ab/$name-$meta"
fi
exec "$rustc" "$@"
`

interface Options {
  /** Whether rustc keeps incremental state, as it does under mbx. */
  state?: boolean
  /** Makes rustc write debuginfo files beside each output, which Cargo does not check. */
  splitDebuginfo?: boolean
}

interface Saved {
  /** The large entry: the target directory and the tool directory. */
  archive: string
  /** The small entry: the saved source times and the plan. */
  entry: string
  plan: RestorePlan | undefined
}

/**
 * A repository with three crates and the places a job keeps things in:
 * library `low`; library `mid`, which depends on `low` and has a build script
 * that turns `data/table.txt` into a constant; binary `top`, which prints
 * `low() + TABLE`.
 */
class Runner {
  readonly base = mkdtempSync(path.join(tmpdir(), 'selective-build-'))
  readonly origin = path.join(this.base, 'origin')
  readonly workspace = path.join(this.base, 'work', 'repo')
  readonly target = path.join(this.workspace, 'target')
  readonly runnerTemp = path.join(this.base, 'temp')
  readonly tool = path.join(this.runnerTemp, 'tool')
  readonly mbxCache: string | undefined
  readonly cargoHome = path.join(this.base, 'cargo-home')
  readonly entry = path.join(this.runnerTemp, 'mbx-saved-source-times')
  readonly stateFile = path.join(this.runnerTemp, 'source-times-state.json')
  readonly messages: string[] = []
  readonly warnings: string[] = []
  private readonly said: string[] = []
  private readonly wrapper = path.join(this.base, 'rustc-wrapper.sh')
  private saves = 0

  constructor(options: Options = {}) {
    made.push(this.base)
    this.mbxCache = options.state === false ? undefined : path.join(this.tool, 'mbx-cache')
    write(this.wrapper, WRAPPER)
    chmodSync(this.wrapper, 0o755)
    const o = this.origin
    write(
      path.join(o, 'Cargo.toml'),
      '[workspace]\nresolver = "2"\nmembers = ["crates/low", "crates/mid", "crates/top"]\n' +
        (options.splitDebuginfo ? '\n[profile.dev]\nsplit-debuginfo = "unpacked"\n' : '')
    )
    write(path.join(o, '.gitignore'), '/target\n')
    write(path.join(o, 'crates/low/Cargo.toml'), '[package]\nname = "low"\nversion = "0.1.0"\nedition = "2021"\n')
    write(path.join(o, 'crates/low/src/lib.rs'), 'pub fn low() -> u32 {\n    1\n}\n')
    write(
      path.join(o, 'crates/mid/Cargo.toml'),
      '[package]\nname = "mid"\nversion = "0.1.0"\nedition = "2021"\nbuild = "build.rs"\n\n' +
        '[dependencies]\nlow = { path = "../low" }\n'
    )
    write(
      path.join(o, 'crates/mid/build.rs'),
      'use std::{env, fs, path::Path};\n' +
        'fn main() {\n' +
        '    println!("cargo:rerun-if-changed=data");\n' +
        '    let table = fs::read_to_string("data/table.txt").unwrap();\n' +
        '    let out = Path::new(&env::var("OUT_DIR").unwrap()).join("table.rs");\n' +
        '    fs::write(out, format!("pub const TABLE: u32 = {};\\n", table.trim())).unwrap();\n' +
        '}\n'
    )
    write(path.join(o, 'crates/mid/data/table.txt'), '10\n')
    write(
      path.join(o, 'crates/mid/src/lib.rs'),
      'include!(concat!(env!("OUT_DIR"), "/table.rs"));\n' +
        'pub fn mid() -> u32 {\n    low::low() + TABLE\n}\n\n' +
        '#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() {\n        assert!(super::mid() > 10);\n    }\n}\n'
    )
    write(
      path.join(o, 'crates/top/Cargo.toml'),
      '[package]\nname = "top"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nmid = { path = "../mid" }\n'
    )
    write(path.join(o, 'crates/top/src/main.rs'), 'fn main() {\n    println!("{}", mid::mid());\n}\n')
    git(o, 'init', '-q', '-b', 'main', '.')
    git(o, 'add', '-A')
    git(o, 'commit', '-q', '-m', 'first')
  }

  /** A commit in the repository the jobs check out. */
  commit(file: string, content: string): void {
    write(path.join(this.origin, file), content)
    git(this.origin, 'commit', '-q', '-a', '-m', `change ${file}`)
  }

  /** A new runner: nothing but a fresh checkout, every file with a new time. */
  checkout(): void {
    rmSync(path.join(this.base, 'work'), {recursive: true, force: true})
    rmSync(this.runnerTemp, {recursive: true, force: true})
    mkdirSync(this.runnerTemp, {recursive: true})
    git(this.base, 'clone', '-q', this.origin, this.workspace)
  }

  /**
   * Runs Cargo and returns the names of the crates it compiled, sorted. What
   * Cargo said of each unit, with its reason for building one, goes to `said`.
   */
  cargo(...args: string[]): string[] {
    const cargo = cargoPath as string
    const result = spawnSync(cargo, [...args, '--verbose'], {
      cwd: this.workspace,
      encoding: 'utf8',
      env: cargoEnv(
        cargo,
        this.base,
        this.mbxCache ? {RUSTC_WRAPPER: this.wrapper, STATE_ROOT: this.mbxCache} : {}
      )
    })
    if (result.status !== 0) {
      throw new Error(`cargo ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`)
    }
    const compiled = new Set<string>()
    for (const match of result.stderr.matchAll(/^\s*Compiling (\S+) /gm)) compiled.add(match[1] ?? '')
    this.said.push(...result.stderr.split('\n').filter(line => /^\s*(Compiling|Dirty|Fresh) /.test(line)))
    return [...compiled].sort()
  }

  /** Everything the jobs here build: the binary, and the test executables. */
  build(): string[] {
    this.said.length = 0
    return [...new Set([...this.cargo('build'), ...this.cargo('test', '--no-run')])].sort()
  }

  /** Why the last build compiled what it did, for a failed expectation. */
  why(): string {
    return this.said.join('\n')
  }

  /** What the built binary prints. */
  run(): string {
    return execFileSync(path.join(this.target, 'debug', 'top'), {encoding: 'utf8'}).trim()
  }

  private log = {
    info: (message: string): void => void this.messages.push(message),
    warn: (message: string): void => void this.warnings.push(message)
  }

  /** The main step of a job that found no cache. */
  startWithoutCache(): void {
    const result = stampSourceTimes({
      enabled: true,
      cargoWorkspace: this.workspace,
      targetDirectory: this.target,
      stateFile: this.stateFile,
      targetHadEntries: false,
      ...this.log
    })
    expect(result.status).toBe('stamped')
  }

  /** The post step of a job that saves: both entries, as they would be uploaded. */
  save(): Saved {
    const recorded = recordSourceTimes({
      enabled: true,
      cargoWorkspace: this.workspace,
      targetDirectory: this.target,
      stateFile: this.stateFile,
      ignoredDirectories: [this.cargoHome],
      ...this.log
    })
    expect(recorded.status).toBe('recorded')
    const plan = recordPlanForSave({
      cargoWorkspace: this.workspace,
      targetDirectory: this.target,
      mbxCache: this.mbxCache,
      ignoredDirectories: [this.cargoHome]
    })
    const directory = path.join(this.base, 'saves', String(++this.saves))
    mkdirSync(directory, {recursive: true})
    const archive = path.join(directory, 'cache.tar')
    // As @actions/cache names the paths: relative to the workspace, kept as given.
    const paths = ['target', ...(this.mbxCache ? [path.relative(this.workspace, this.tool)] : [])]
    execFileSync('tar', ['--posix', '-cf', archive, '-P', '-C', this.workspace, ...paths])
    expect(copyManifestToEntry(this.target, this.entry)).toBe(true)
    if (plan) writeRestorePlan(this.entry, plan)
    const entry = path.join(directory, 'entry')
    cpSync(this.entry, entry, {recursive: true})
    // No job starts in the second its cache was saved in. One that did would
    // give a changed file a time later than its own build.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 - (Date.now() % 1000) + 20)
    return {archive, entry, plan}
  }

  /** Sets the source times from the small entry, as the main step does first. */
  prepare(saved: Saved): PreparedSourceTimes {
    rmSync(this.entry, {recursive: true, force: true})
    cpSync(saved.entry, this.entry, {recursive: true})
    const prepared = prepareSourceTimes({
      enabled: true,
      cargoWorkspace: this.workspace,
      targetHadEntries: false,
      savedTimesFile: sourceTimesEntryFile(this.entry),
      savedTimesRestoreMs: 0
    })
    if (!prepared) throw new Error('the source times were not prepared')
    return prepared
  }

  /** The selective restore the action itself would set up, or why it would not. */
  select(prepared: PreparedSourceTimes): SelectiveRestore | string {
    return prepareSelectiveRestore({
      entryDirectory: this.entry,
      prepared,
      workspace: this.workspace,
      targetDirectory: this.target,
      mbxCache: this.mbxCache,
      tempDirectory: this.runnerTemp,
      realTar: tarPath
    })
  }

  /**
   * A selective restore decided as if the named tracked files had changed
   * too: a guess that is wrong about them.
   */
  selectAsIfChanged(saved: Saved, prepared: PreparedSourceTimes, changed: string[]): SelectiveRestore {
    const real = checkoutOf(prepared)
    if (!real || !saved.plan || !tarPath) throw new Error('nothing to select from')
    const files = new Map(real.files)
    for (const file of changed) {
      expect(files.get(file)).toBe(true)
      files.set(file, false)
    }
    const selection = selectExclusions(saved.plan, {files, dirs: real.dirs})
    const members = archiveMembers(selection, {
      workspace: this.workspace,
      targetDirectory: this.target,
      mbxCache: this.mbxCache
    })
    return {
      selection,
      members,
      manifest: saved.plan.manifest,
      wrapper: writeTarWrapper(this.runnerTemp, tarPath, members)
    }
  }

  /** The large restore and what the main step does after it. Returns how often `tar` ran. */
  async restore(saved: Saved, prepared: PreparedSourceTimes, selective?: SelectiveRestore): Promise<number> {
    const env: NodeJS.ProcessEnv = {...process.env}
    let extractions = 0
    // As @actions/cache does it: `tar` looked up on PATH when the restore runs.
    const extract = async (): Promise<string | undefined> => {
      const tar = findOnPath('tar', env.PATH)
      if (!tar) throw new Error('no tar')
      extractions++
      execFileSync(tar, ['-xf', saved.archive, '-P', '-C', this.workspace], {env})
      return 'key'
    }
    if (selective) {
      const key = await restoreLeavingOut({
        selective,
        workspace: this.workspace,
        targetDirectory: this.target,
        env,
        restore: extract,
        ...this.log
      })
      selective.wrapper.remove()
      expect(key).toBe('key')
    } else {
      await extract()
    }
    const stamped = stampSourceTimes({
      enabled: true,
      cargoWorkspace: this.workspace,
      targetDirectory: this.target,
      stateFile: this.stateFile,
      targetHadEntries: false,
      prepared,
      ...this.log
    })
    expect(stamped).toMatchObject({status: 'stamped', early: 'used'})
    return extractions
  }

  /** Whether an archive member that was named to `tar` is there now. */
  has(member: string): boolean {
    return existsSync(path.resolve(this.workspace, member))
  }

  /** The first job: a miss, the build, and the save. */
  firstSave(): Saved {
    this.checkout()
    this.startWithoutCache()
    expect(this.build()).toEqual(['low', 'mid', 'top'])
    expect(this.run()).toBe('11')
    return this.save()
  }
}

function selected(result: SelectiveRestore | string): SelectiveRestore {
  if (typeof result === 'string') throw new Error(`restoring everything because ${result}`)
  return result
}

/** The incremental state files of a crate below mbx's cache directory. */
function stateFiles(mbxCache: string, crate: string, name: string): string[] {
  const found: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (entry.name === name) found.push(file)
    }
  }
  const root = path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'ab')
  for (const entry of readdirSync(root)) {
    if (entry.startsWith(`${crate}-`)) visit(path.join(root, entry))
  }
  return found
}

describe('the tools these tests need', () => {
  // Without this a CI image that lost its toolchain, or whose Cargo is too
  // old to write the layout a plan is recorded from, would pass with every
  // test of a selective restore skipped.
  it.runIf(process.env.CI && process.platform === 'linux')('are on a Linux CI runner', () => {
    expect({layout, gnuTar, git: gitPath !== undefined}).toEqual({layout: 'units', gnuTar: true, git: true})
  })
})

describe.skipIf(!usable || layout !== 'flat')('a tree with one fingerprint directory for all crates', () => {
  it('gets no plan, so every restore of it is a whole one', {timeout: 120_000}, () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    expect(saved.plan).toBeUndefined()
    runner.checkout()
    expect(runner.select(runner.prepare(saved))).toBe('the cache was saved without a plan')
  })
})

describe.skipIf(!usable || layout !== 'units')('a selective restore, with real Cargo, rustc and tar', {timeout: 180_000}, () => {
  it('records a plan for the tree Cargo wrote', () => {
    const runner = new Runner()
    const {plan} = runner.firstSave()
    if (!plan) throw new Error('no plan')
    // The library, the test executable and for `mid` the script and its run.
    const crates = new Set(plan.units.flatMap(unit => unit.crates))
    expect([...crates].sort()).toEqual(['build_script_build', 'low', 'mid', 'top'])
    expect(plan.units.some(unit => unit.watch.includes('crates/mid/data'))).toBe(true)
    // Every test executable has one name and can be left out.
    const outputs = plan.units.flatMap(unit => unit.outputs.map(([name]) => name))
    for (const crate of ['low', 'mid', 'top']) {
      expect(outputs.some(name => new RegExp(`^${crate}-[0-9a-f]{16}$`).test(name))).toBe(true)
    }
    expect(plan.state.map(state => state.crate).sort()).toContain('low')
  })

  it('builds nothing when nothing changed, with the state left out', async () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    runner.checkout()
    const prepared = runner.prepare(saved)
    const selective = selected(runner.select(prepared))
    expect(selective.selection.rebuilt).toBe(0)
    expect(selective.selection.target).toEqual([])
    expect(selective.selection.state.length).toBeGreaterThan(0)
    expect(await runner.restore(saved, prepared, selective)).toBe(1)
    for (const member of selective.members) expect(runner.has(member)).toBe(false)
    // Cargo finds every unit fresh, and never asks rustc for the state.
    expect(runner.build(), runner.why()).toEqual([])
    expect(runner.run()).toBe('11')
    expect(runner.warnings).toEqual([])
  })

  it('rebuilds a changed crate and what depends on it without their old outputs', async () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    runner.commit('crates/low/src/lib.rs', 'pub fn low() -> u32 {\n    2\n}\n')
    runner.checkout()
    const prepared = runner.prepare(saved)
    const selective = selected(runner.select(prepared))
    // Outputs are left out, each with its unit's fingerprint.
    expect(selective.selection.target.length).toBeGreaterThan(0)
    expect(selective.selection.fingerprints.length).toBeGreaterThan(0)
    expect(await runner.restore(saved, prepared, selective)).toBe(1)
    for (const member of selective.members) expect(runner.has(member)).toBe(false)
    expect(runner.build(), runner.why()).toEqual(['low', 'mid', 'top'])
    expect(runner.run()).toBe('12')
    runner.cargo('test')
    expect(runner.warnings).toEqual([])
  })

  it('reruns a build script whose watched file changed, with its executable restored', async () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    runner.commit('crates/mid/data/table.txt', '20\n')
    runner.checkout()
    const prepared = runner.prepare(saved)
    const selective = selected(runner.select(prepared))
    await runner.restore(saved, prepared, selective)
    // The script is not compiled again, only run; `low` is untouched.
    expect(runner.build(), runner.why()).toEqual(['mid', 'top'])
    expect(runner.run()).toBe('21')
  })

  it('has Cargo build again every output left out by a wrong guess', async () => {
    // Without state and with debuginfo beside the outputs there are files in
    // a unit's directory that Cargo does not look at before it calls the unit
    // fresh. They are what the fingerprint is left out for.
    const runner = new Runner({state: false, splitDebuginfo: true})
    const saved = runner.firstSave()
    runner.checkout()
    const prepared = runner.prepare(saved)
    // Nothing changed; the restore is decided as if `top` had. No other unit
    // is built, so nothing but its own files can make Cargo build one of `top`'s.
    const selective = runner.selectAsIfChanged(saved, prepared, ['crates/top/src/main.rs'])
    const {selection} = selective
    expect(selection.target.length).toBeGreaterThan(0)
    // The case that matters is in the tree: a unit all of whose left-out
    // files are ones Cargo does not check, so only the missing fingerprint
    // makes Cargo build it.
    const byUnit = new Map<string, string[]>()
    for (const file of selection.target) {
      const unit = file.slice(0, file.indexOf('/out/'))
      byUnit.set(unit, [...(byUnit.get(unit) ?? []), file])
    }
    expect([...byUnit.values()].some(files => files.every(file => file.endsWith('.dwo')))).toBe(true)
    expect(selection.fingerprints.sort()).toEqual([...byUnit.keys()].map(unit => `${unit}/fingerprint`).sort())

    expect(await runner.restore(saved, prepared, selective)).toBe(1)
    for (const member of selective.members) expect(runner.has(member)).toBe(false)
    expect(runner.build(), runner.why()).toEqual(['top'])
    // Every file that was left out is there again, written by this build.
    for (const member of selective.members) expect(runner.has(member), `${member}\n${runner.why()}`).toBe(true)
    expect(runner.run()).toBe('11')
    runner.cargo('test')
  })

  it('has rustc compile from scratch a crate whose state was left out by a wrong guess', async () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    runner.checkout()
    const prepared = runner.prepare(saved)
    const selective = selected(runner.select(prepared))
    await runner.restore(saved, prepared, selective)
    const mbxCache = runner.mbxCache as string
    // The session is there without its dependency graph: the metadata has
    // another name in the target directory and is always restored.
    expect(stateFiles(mbxCache, 'low', 'dep-graph.bin')).toEqual([])
    expect(stateFiles(mbxCache, 'low', 'metadata.rmeta').length).toBeGreaterThan(0)
    // A change the plan could not know of makes Cargo compile them after all.
    write(path.join(runner.workspace, 'crates/low/src/lib.rs'), 'pub fn low() -> u32 {\n    5\n}\n')
    expect(runner.build(), runner.why()).toEqual(['low', 'mid', 'top'])
    expect(runner.run()).toBe('15')
    runner.cargo('test')
    expect(stateFiles(mbxCache, 'low', 'dep-graph.bin').length).toBeGreaterThan(0)
  })

  it('restores the whole entry when the tree is not the one the plan was recorded for', async () => {
    const runner = new Runner()
    const first = runner.firstSave()
    // A second save of another tree; its plan is then paired with the first tree.
    runner.commit('crates/top/src/main.rs', 'fn main() {\n    println!("{}", mid::mid() + 100);\n}\n')
    runner.checkout()
    runner.startWithoutCache()
    runner.build()
    const second = runner.save()
    expect(second.plan?.manifest).not.toBe(first.plan?.manifest)

    runner.commit('crates/low/src/lib.rs', 'pub fn low() -> u32 {\n    2\n}\n')
    runner.checkout()
    const prepared = runner.prepare(second)
    const selective = selected(runner.select(prepared))
    const env: NodeJS.ProcessEnv = {...process.env}
    let extractions = 0
    const key = await restoreLeavingOut({
      selective,
      workspace: runner.workspace,
      targetDirectory: runner.target,
      env,
      restore: async () => {
        extractions++
        execFileSync(findOnPath('tar', env.PATH) as string, ['-xf', first.archive, '-P', '-C', runner.workspace], {env})
        return 'key'
      },
      info: message => void runner.messages.push(message),
      warn: message => void runner.warnings.push(message)
    })
    selective.wrapper.remove()
    expect(key).toBe('key')
    expect(extractions).toBe(2)
    expect(runner.warnings).toEqual([
      'Selective restore: the restored cache is not the one the plan was recorded for; restoring the whole cache'
    ])
    // The second extraction named no members to skip: the tree is whole.
    const whole = execFileSync('tar', ['-tf', first.archive, '-P'], {encoding: 'utf8', maxBuffer: 1 << 28})
      .split('\n')
      .filter(member => member !== '' && !member.endsWith('/'))
    for (const member of whole) expect(runner.has(member), member).toBe(true)
  })

  it('still builds right from an entry saved after a selective restore', async () => {
    // The action never saves from a job that restored selectively. This acts
    // out what would happen if it did, over two generations of entries.
    const runner = new Runner()
    const first = runner.firstSave()

    runner.commit('crates/top/src/main.rs', 'fn main() {\n    println!("{}", mid::mid() + 100);\n}\n')
    runner.checkout()
    let prepared = runner.prepare(first)
    let selective = selected(runner.select(prepared))
    await runner.restore(first, prepared, selective)
    expect(runner.build(), runner.why()).toEqual(['top'])
    expect(runner.run()).toBe('111')
    const second = runner.save()
    if (!first.plan || !second.plan) throw new Error('no plan')
    // What the second entry lacks: the state of the crates that job did not
    // compile. Nothing puts it back in the entries saved after it, which is
    // why the job that restores selectively is never one that saves.
    const withState = (plan: RestorePlan): string[] => [...new Set(plan.state.map(state => state.crate))].sort()
    expect(withState(first.plan)).toEqual(['build_script_build', 'low', 'mid', 'top'])
    expect(withState(second.plan)).toEqual(['top'])
    expect(
      selectiveRestoreApplies({cacheMode: 'target', save: true, platform: 'linux', enabled: true, sourceTimes: true})
    ).toBe(false)

    // With nothing changed, the second entry is as fresh as the first.
    runner.checkout()
    prepared = runner.prepare(second)
    selective = selected(runner.select(prepared))
    await runner.restore(second, prepared, selective)
    expect(runner.build(), runner.why()).toEqual([])
    expect(runner.run()).toBe('111')

    // After a change, crates whose state the entry lacks compile from scratch.
    runner.commit('crates/low/src/lib.rs', 'pub fn low() -> u32 {\n    2\n}\n')
    runner.checkout()
    prepared = runner.prepare(second)
    selective = selected(runner.select(prepared))
    await runner.restore(second, prepared, selective)
    expect(runner.build(), runner.why()).toEqual(['low', 'mid', 'top'])
    expect(runner.run()).toBe('112')
    runner.cargo('test')
    expect(runner.warnings).toEqual([])
  })

  it('leaves only regular files with one name out of the tree', () => {
    const runner = new Runner()
    const saved = runner.firstSave()
    if (!saved.plan) throw new Error('no plan')
    for (const unit of saved.plan.units) {
      for (const [name] of unit.outputs) {
        const stats = lstatSync(path.join(runner.target, unit.dir, 'out', name))
        expect(stats.isFile() && stats.nlink === 1, `${unit.dir}/out/${name}`).toBe(true)
        expect(name.endsWith('.d')).toBe(false)
      }
    }
    for (const state of saved.plan.state) {
      for (const file of state.files) {
        const stats = lstatSync(path.join(runner.mbxCache as string, state.dir, file))
        expect(stats.isFile() && stats.nlink === 1, `${state.dir}/${file}`).toBe(true)
      }
    }
  })
})
