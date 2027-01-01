import {execFileSync} from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {
  archiveMembers,
  checkoutOf,
  dependencyHashes,
  describeSelection,
  fileSha256,
  findOnPath,
  fingerprintHash,
  idleIncrementalEntry,
  PLAN_ERROR,
  prepareSelectiveRestore,
  readRestorePlan,
  recordRestorePlan,
  RESTORE_PLAN_FILE,
  restoreLeavingOut,
  restorePlanIsRecorded,
  selectExclusions,
  selectiveRestoreApplies,
  tarVersion,
  watchedPaths,
  writeRestorePlan,
  writeTarWrapper,
  type Checkout,
  type RestoreJob,
  type RestorePlan,
  type SelectiveRestore
} from '../src/restore-plan.js'
import {SOURCE_TIMES_MANIFEST, type PreparedSourceTimes} from '../src/source-times.js'

const made: string[] = []

// The wrapper passes GNU tar's options, so these run only where that is the tar.
const tarPath = findOnPath('tar', process.env.PATH)
const gnuTar = tarPath !== undefined && tarVersion(tarPath).includes('GNU tar')

function temp(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'restore-plan-'))
  made.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, {recursive: true, force: true})
})

function write(file: string, content: string | Buffer = 'x'): void {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, content)
}

// Fingerprint hashes as Cargo writes them in a unit's own file, and the
// number it writes for the same unit in the units that depend on it.
const HASH = {
  a: '00000000000000a1',
  script: '00000000000000b1',
  run: '00000000000000b2',
  b: '00000000000000b3',
  c: '00000000000000c1',
  dep: '00000000000000d1'
}

function decimal(hash: string): string {
  return Buffer.from(hash, 'hex').readBigUInt64LE().toString()
}

function fingerprint(
  unit: string,
  name: string,
  hash: string,
  deps: string[],
  local: unknown[] = [{CheckDepInfo: {dep_info: 'x.d', fingerprint: 'mtime'}}]
): void {
  write(path.join(unit, 'fingerprint', name), hash)
  const list = deps.map((dep, index) => `[${index + 1},"dep${index}",false,${decimal(dep)}]`)
  write(
    path.join(unit, 'fingerprint', `${name}.json`),
    `{"rustc":1,"features":"[]","target":2,"profile":3,"path":4,"deps":[${list.join(',')}],` +
      `"local":${JSON.stringify(local)},"rustflags":[],"config":0,"compile_kind":0}`
  )
}

interface Tree {
  root: string
  target: string
  mbxCache: string
  cargoHome: string
  tracked: Set<string>
}

/**
 * A saved tree in Cargo's layout: library `a`; package `b` with a build
 * script that watches `data`, its run, and its library, which depends on `a`
 * and the run; binary `c`, which depends on `b`; and a registry crate.
 */
function tree(): Tree {
  const root = temp()
  const target = path.join(root, 'target')
  const mbxCache = path.join(root, 'tool', 'mbx-cache')
  const cargoHome = path.join(root, 'cargo-home')
  const tracked = new Set([
    'Cargo.toml',
    'Cargo.lock',
    'crates/a/Cargo.toml',
    'crates/a/src/lib.rs',
    'crates/b/Cargo.toml',
    'crates/b/build.rs',
    'crates/b/data/table.txt',
    'crates/b/src/lib.rs',
    'crates/c/Cargo.toml',
    'crates/c/src/main.rs'
  ])
  for (const file of tracked) write(path.join(root, file))
  const build = path.join(target, 'debug', 'build')

  const a = path.join(build, 'a', 'aaaaaaaaaaaaaaaa')
  fingerprint(a, 'lib-a', HASH.a, [])
  write(
    path.join(a, 'out', 'a-aaaaaaaaaaaaaaaa.d'),
    `${a}/out/a-aaaaaaaaaaaaaaaa.d: crates/a/src/lib.rs\n`
  )
  write(path.join(a, 'out', 'liba-aaaaaaaaaaaaaaaa.rlib'), Buffer.alloc(1000))
  // mbx keeps another name for a library's metadata, so it has two links.
  write(path.join(a, 'out', 'liba-aaaaaaaaaaaaaaaa.rmeta'), Buffer.alloc(300))
  const session = path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'abc', 'a-1x2y3z', 's-1-2')
  mkdirSync(session, {recursive: true})
  linkSync(path.join(a, 'out', 'liba-aaaaaaaaaaaaaaaa.rmeta'), path.join(session, 'metadata.rmeta'))
  write(path.join(session, 'dep-graph.bin'), Buffer.alloc(400))
  write(path.join(session, 'query-cache.bin'), Buffer.alloc(100))
  write(path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'abc', 'a-1x2y3z', 's-1-2.lock'), '')

  const script = path.join(build, 'b', 'b1b1b1b1b1b1b1b1')
  fingerprint(script, 'build-script-build-script-build', HASH.script, [])
  write(
    path.join(script, 'out', 'build_script_build-b1b1b1b1b1b1b1b1.d'),
    `${script}/out/build_script_build-b1b1b1b1b1b1b1b1.d: crates/b/build.rs\n`
  )
  write(path.join(script, 'out', 'build_script_build'), Buffer.alloc(50))
  write(path.join(script, 'out', 'build_script_build.mbx-real'), Buffer.alloc(5000))

  const run = path.join(build, 'b', 'b2b2b2b2b2b2b2b2')
  fingerprint(run, 'run-build-script-build-script-build', HASH.run, [HASH.script], [
    {RerunIfChanged: {output: 'debug/build/b/b2b2b2b2b2b2b2b2/run/output', paths: ['data']}},
    {RerunIfEnvChanged: {var: 'B_FLAG', val: null}}
  ])
  write(path.join(run, 'out', 'generated.rs'), Buffer.alloc(700))

  const b = path.join(build, 'b', 'b3b3b3b3b3b3b3b3')
  fingerprint(b, 'lib-b', HASH.b, [HASH.a, HASH.run])
  write(
    path.join(b, 'out', 'b-b3b3b3b3b3b3b3b3.d'),
    `${b}/out/b-b3b3b3b3b3b3b3b3.d: crates/b/src/lib.rs ${run}/out/generated.rs\n`
  )
  write(path.join(b, 'out', 'libb-b3b3b3b3b3b3b3b3.rlib'), Buffer.alloc(2000))
  const stateB = path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'abc', 'b-9q8r7s', 's-3-4')
  write(path.join(stateB, 'dep-graph.bin'), Buffer.alloc(600))

  const c = path.join(build, 'c', 'c1c1c1c1c1c1c1c1')
  fingerprint(c, 'bin-c', HASH.c, [HASH.b])
  write(path.join(c, 'out', 'c.d'), `${c}/out/c.d: crates/c/src/main.rs\n`)
  write(path.join(c, 'out', 'c'), Buffer.alloc(9000))
  write(path.join(c, 'out', 'empty'), '')
  const stateC = path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'abc', 'c-5t6u7v', 's-5-6')
  write(path.join(stateC, 'dep-graph.bin'), Buffer.alloc(800))

  // A registry crate reads nothing a checkout can change.
  const dep = path.join(build, 'dep', 'd1d1d1d1d1d1d1d1')
  const source = path.join(cargoHome, 'registry', 'src', 'index', 'dep-1.0.0', 'src', 'lib.rs')
  write(source)
  fingerprint(dep, 'lib-dep', HASH.dep, [])
  write(path.join(dep, 'out', 'dep-d1d1d1d1d1d1d1d1.d'), `${dep}/out/dep-d1d1d1d1d1d1d1d1.d: ${source}\n`)
  write(path.join(dep, 'out', 'libdep-d1d1d1d1d1d1d1d1.rlib'), Buffer.alloc(4000))
  const stateOther = path.join(mbxCache, 'incremental', 'toolchain', 'blake3', 'abc', 'other-0a0b0c', 's-7-8')
  write(path.join(stateOther, 'dep-graph.bin'), Buffer.alloc(900))
  return {root, target, mbxCache, cargoHome, tracked}
}

function record(t: Tree): RestorePlan {
  const plan = recordRestorePlan({
    root: t.root,
    prefix: '',
    cargoWorkspace: t.root,
    targetDirectory: t.target,
    mbxCache: t.mbxCache,
    ignored: [t.cargoHome],
    trackedFiles: t.tracked,
    manifest: 'saved'
  })
  if (!plan) throw new Error('no plan was recorded')
  return plan
}

/** A checkout in which every tracked path kept its saved time but the ones named. */
function checkout(t: Tree, changed: string[] = [], changedDirs: string[] = []): Checkout {
  const files = new Map<string, boolean>()
  const dirs = new Map<string, boolean>([['.', true]])
  for (const file of t.tracked) {
    files.set(file, !changed.includes(file))
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
      dirs.set(dir, !changedDirs.includes(dir))
    }
  }
  return {files, dirs}
}

describe('reading fingerprints', () => {
  it("writes a dependency's number as the hash in the dependency's own file", () => {
    // Taken from a build of aube with Cargo 1.100.
    expect(fingerprintHash('12630975239416458420')).toBe('b42c2cf80e3d4aaf')
    expect(fingerprintHash('0')).toBe('0000000000000000')
    expect(fingerprintHash('18446744073709551615')).toBe('ffffffffffffffff')
  })

  it('reads the dependency numbers from the text', () => {
    const json =
      '{"rustc":9,"deps":[[5,"one",false,12630975239416458420],[7,"build_script_build",true,1]],"local":[]}'
    expect(dependencyHashes(json)).toEqual(['b42c2cf80e3d4aaf', '0100000000000000'])
    expect(dependencyHashes('{"deps":[]}')).toEqual([])
  })

  it('reads what a build script asked Cargo to watch', () => {
    const json = JSON.stringify({
      local: [
        {RerunIfChanged: {output: 'o', paths: ['build.rs', 'data']}},
        {RerunIfEnvChanged: {var: 'X', val: null}}
      ]
    })
    expect(watchedPaths(json)).toEqual({paths: ['build.rs', 'data'], wholePackage: false})
    expect(watchedPaths('{"local":[{"Precalculated":"1.0.0"}]}')).toEqual({paths: [], wholePackage: true})
    expect(watchedPaths('not json')).toEqual({paths: [], wholePackage: false})
  })
})

describe('recording a plan', () => {
  it('records the units a change in the checkout can reach', () => {
    const t = tree()
    const plan = record(t)
    expect(plan.manifest).toBe('saved')
    expect(plan.units.map(unit => unit.dir)).toEqual([
      'debug/build/a/aaaaaaaaaaaaaaaa',
      'debug/build/b/b1b1b1b1b1b1b1b1',
      'debug/build/b/b2b2b2b2b2b2b2b2',
      'debug/build/b/b3b3b3b3b3b3b3b3',
      'debug/build/c/c1c1c1c1c1c1c1c1'
    ])
    const [a, script, run, b, c] = plan.units
    expect(a).toMatchObject({crates: ['a'], hashes: [HASH.a], deps: [], inputs: ['crates/a/src/lib.rs']})
    expect(script).toMatchObject({crates: ['build_script_build'], inputs: ['crates/b/build.rs']})
    expect(run).toMatchObject({crates: [], deps: [HASH.script], inputs: [], watch: ['crates/b/data']})
    expect(b?.deps.sort()).toEqual([HASH.a, HASH.run].sort())
    // A generated file in another unit's OUT_DIR is not a tracked file.
    expect(b?.inputs).toEqual(['crates/b/src/lib.rs'])
    expect(c).toMatchObject({crates: ['c'], deps: [HASH.b], inputs: ['crates/c/src/main.rs']})
  })

  it('lists only output files that are safe to leave out', () => {
    const plan = record(tree())
    const [a, script, run, b, c] = plan.units
    // The metadata has a second link; dep-info is always restored.
    expect(a?.outputs).toEqual([['liba-aaaaaaaaaaaaaaaa.rlib', 1000]])
    // A build script's executable and what its run wrote are always restored.
    expect(script?.outputs).toEqual([])
    expect(run?.outputs).toEqual([])
    expect(b?.outputs).toEqual([['libb-b3b3b3b3b3b3b3b3.rlib', 2000]])
    // An empty file costs nothing to restore.
    expect(c?.outputs).toEqual([['c', 9000]])
  })

  it('lists the state files of each crate that have a single link', () => {
    const plan = record(tree())
    expect(plan.state).toEqual([
      {
        dir: 'incremental/toolchain/blake3/abc/a-1x2y3z',
        crate: 'a',
        files: ['s-1-2/dep-graph.bin', 's-1-2/query-cache.bin'],
        bytes: 500
      },
      {dir: 'incremental/toolchain/blake3/abc/b-9q8r7s', crate: 'b', files: ['s-3-4/dep-graph.bin'], bytes: 600},
      {dir: 'incremental/toolchain/blake3/abc/c-5t6u7v', crate: 'c', files: ['s-5-6/dep-graph.bin'], bytes: 800},
      {
        dir: 'incremental/toolchain/blake3/abc/other-0a0b0c',
        crate: 'other',
        files: ['s-7-8/dep-graph.bin'],
        bytes: 900
      }
    ])
  })

  it('records nothing for a tree with no unit the checkout can reach', () => {
    const t = tree()
    expect(
      recordRestorePlan({
        root: t.root,
        prefix: '',
        cargoWorkspace: t.root,
        targetDirectory: t.target,
        ignored: [t.cargoHome],
        trackedFiles: new Set(),
        manifest: 'saved'
      })
    ).toBeUndefined()
    expect(
      recordRestorePlan({
        root: t.root,
        prefix: '',
        cargoWorkspace: t.root,
        targetDirectory: path.join(t.root, 'absent'),
        ignored: [],
        trackedFiles: t.tracked,
        manifest: 'saved'
      })
    ).toBeUndefined()
  })

  it('round-trips through the entry and rejects what it did not write', () => {
    const t = tree()
    const plan = record(t)
    const entry = path.join(t.root, 'entry')
    writeRestorePlan(entry, plan)
    expect(readRestorePlan(entry)).toEqual(plan)
    expect(readRestorePlan(path.join(t.root, 'absent'))).toBeUndefined()
    writeFileSync(path.join(entry, RESTORE_PLAN_FILE), JSON.stringify({...plan, version: 0}))
    expect(readRestorePlan(entry)).toBeUndefined()
    writeFileSync(path.join(entry, RESTORE_PLAN_FILE), JSON.stringify({...plan, units: [{dir: 1}]}))
    expect(readRestorePlan(entry)).toBeUndefined()
    writeFileSync(path.join(entry, RESTORE_PLAN_FILE), '{')
    expect(readRestorePlan(entry)).toBeUndefined()
  })
})

describe('choosing what to leave out', () => {
  it('leaves out only state when nothing changed', () => {
    const t = tree()
    const selection = selectExclusions(record(t), checkout(t))
    expect(selection.reason).toBeUndefined()
    expect(selection.rebuilt).toBe(0)
    expect(selection.target).toEqual([])
    expect(selection.fingerprints).toEqual([])
    // State of a crate the plan has no unit for stays.
    expect(selection.state).toEqual([
      'incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/dep-graph.bin',
      'incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/query-cache.bin',
      'incremental/toolchain/blake3/abc/b-9q8r7s/s-3-4/dep-graph.bin',
      'incremental/toolchain/blake3/abc/c-5t6u7v/s-5-6/dep-graph.bin'
    ])
    expect(selection.stateBytes).toBe(1900)
  })

  it('rebuilds a changed unit and everything that depends on it', () => {
    const t = tree()
    const selection = selectExclusions(record(t), checkout(t, ['crates/b/src/lib.rs']))
    expect(selection.rebuilt).toBe(2)
    expect(selection.target).toEqual([
      'debug/build/b/b3b3b3b3b3b3b3b3/out/libb-b3b3b3b3b3b3b3b3.rlib',
      'debug/build/c/c1c1c1c1c1c1c1c1/out/c'
    ])
    expect(selection.outputBytes).toBe(11000)
    // With each unit's outputs goes its fingerprint, so that Cargo cannot
    // call the unit fresh while a file of it is missing.
    expect(selection.fingerprints).toEqual([
      'debug/build/b/b3b3b3b3b3b3b3b3/fingerprint',
      'debug/build/c/c1c1c1c1c1c1c1c1/fingerprint'
    ])
    // `b` and `c` are compiled and read their state; `a` is not.
    expect(selection.state).toEqual([
      'incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/dep-graph.bin',
      'incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/query-cache.bin'
    ])
    expect(describeSelection(selection)).toBe(
      'Selective restore: 2 of 5 workspace units will be rebuilt; leaving out 2 of their outputs (0 MiB) and ' +
        '2 incremental state files of crates that will not be compiled (0 MiB)'
    )
  })

  it('rebuilds from the bottom when the lowest crate changed', () => {
    const t = tree()
    const selection = selectExclusions(record(t), checkout(t, ['crates/a/src/lib.rs']))
    expect(selection.rebuilt).toBe(3)
    expect(selection.target).toHaveLength(3)
    expect(selection.state).toEqual([])
  })

  it('reruns a build script when a file or directory it watches changed', () => {
    const t = tree()
    const plan = record(t)
    for (const selection of [
      selectExclusions(plan, checkout(t, ['crates/b/data/table.txt'])),
      selectExclusions(plan, checkout(t, [], ['crates/b/data']))
    ]) {
      // The run, the library and the binary; the script itself is not compiled again.
      expect(selection.rebuilt).toBe(3)
      expect(selection.target).toEqual([
        'debug/build/b/b3b3b3b3b3b3b3b3/out/libb-b3b3b3b3b3b3b3b3.rlib',
        'debug/build/c/c1c1c1c1c1c1c1c1/out/c'
      ])
      // The run keeps its fingerprint: nothing of it is left out.
      expect(selection.fingerprints).toEqual([
        'debug/build/b/b3b3b3b3b3b3b3b3/fingerprint',
        'debug/build/c/c1c1c1c1c1c1c1c1/fingerprint'
      ])
    }
  })

  it('counts what the commit removed as changed', () => {
    const t = tree()
    const plan = record(t)
    const kept = {stats: {mtimeNs: 5_000_000_000n}}
    const prepare = (gone: string[], goneDirs: string[]): PreparedSourceTimes =>
      ({
        files: new Map(
          [...t.tracked].filter(file => !gone.includes(file)).map(file => [file, kept])
        ),
        dirs: new Map(
          [...checkout(t).dirs.keys()]
            .filter(dir => !goneDirs.includes(dir))
            .map(dir => [dir, kept])
        ),
        early: {manifest: 'm', stamp: 9, indexMs: 0, gone: {files: gone, dirs: goneDirs}}
      }) as unknown as PreparedSourceTimes
    expect(selectExclusions(plan, checkoutOf(prepare([], []))!).rebuilt).toBe(0)
    // A watched file, and a watched directory with everything in it.
    for (const prepared of [
      prepare(['crates/b/data/table.txt'], []),
      prepare(['crates/b/data/table.txt'], ['crates/b/data'])
    ]) {
      const selection = selectExclusions(plan, checkoutOf(prepared)!)
      expect(selection.reason).toBeUndefined()
      expect(selection.rebuilt).toBe(3)
    }
    for (const file of ['Cargo.lock', 'crates/a/Cargo.toml']) {
      const selection = selectExclusions(plan, checkoutOf(prepare([file], []))!)
      expect(selection.reason).toBe(`${file} changed`)
    }
  })

  it('treats a file that is gone as changed', () => {
    const t = tree()
    const plan = record(t)
    const present = checkout(t)
    const files = new Map(present.files)
    files.delete('crates/c/src/main.rs')
    const selection = selectExclusions(plan, {files, dirs: present.dirs})
    expect(selection.target).toEqual(['debug/build/c/c1c1c1c1c1c1c1c1/out/c'])
  })

  it('leaves nothing out when a file that describes the build changed', () => {
    const t = tree()
    const plan = record(t)
    for (const file of ['Cargo.lock', 'crates/a/Cargo.toml']) {
      const selection = selectExclusions(plan, checkout(t, [file]))
      expect(selection.reason).toBe(`${file} changed`)
      expect(selection.target).toEqual([])
      expect(selection.state).toEqual([])
    }
    const extra = checkout(t)
    for (const file of ['rust-toolchain.toml', '.cargo/config.toml']) {
      const files = new Map(extra.files)
      files.set(file, false)
      expect(selectExclusions(plan, {files, dirs: extra.dirs}).reason).toBe(`${file} changed`)
    }
  })

  it('ignores names in a plan that could point outside the saved trees', () => {
    const t = tree()
    const plan = record(t)
    const unit = plan.units[4]
    if (!unit) throw new Error('no unit')
    unit.outputs = [
      ['../../escape', 1],
      ['/etc/passwd', 1],
      ['sub/file', 1],
      ['line\nbreak', 1]
    ]
    plan.state = [
      {dir: '../outside', crate: 'a', files: ['x'], bytes: 1},
      {dir: 'incremental/x/a-1', crate: 'a', files: ['../x', '/x', 'ok'], bytes: 3}
    ]
    const selection = selectExclusions(plan, checkout(t, ['crates/c/src/main.rs']))
    expect(selection.target).toEqual([])
    // A unit none of whose outputs is left out keeps its fingerprint.
    expect(selection.fingerprints).toEqual([])
    expect(selection.state).toEqual(['incremental/x/a-1/ok'])
    expect(selection.stateBytes).toBe(0)
  })
})

describe('naming the members to tar', () => {
  it('names them relative to the workspace, as the archive does', () => {
    const members = archiveMembers(
      {
        target: ['debug/build/c/h/out/c'],
        fingerprints: ['debug/build/c/h/fingerprint'],
        state: ['incremental/t/c-1/s/dep-graph.bin'],
        rebuilt: 1,
        units: 1,
        outputBytes: 0,
        stateBytes: 0
      },
      {
        workspace: path.join(path.sep, 'work', 'repo', 'repo'),
        targetDirectory: path.join(path.sep, 'work', 'repo', 'repo', 'target'),
        mbxCache: path.join(path.sep, 'work', '_temp', 'mbx-target-tool', 'mbx-cache')
      }
    )
    expect(members).toEqual([
      'target/debug/build/c/h/out/c',
      'target/debug/build/c/h/fingerprint',
      '../../_temp/mbx-target-tool/mbx-cache/incremental/t/c-1/s/dep-graph.bin'
    ])
  })

  it.skipIf(process.platform !== 'linux' || !gnuTar)('makes tar skip exactly the named members', () => {
    const base = temp()
    const workspace = path.join(base, 'work', 'repo')
    const tool = path.join(base, 'temp', 'tool')
    write(path.join(workspace, 'target', 'debug', 'out', 'c'), 'binary')
    write(path.join(workspace, 'target', 'debug', 'out', 'c.d'), 'dep-info')
    write(path.join(workspace, 'target', 'debug', 'out', 'c*'), 'a name with a wildcard in it')
    write(path.join(workspace, 'target', 'other', 'target', 'debug', 'out', 'c'), 'same tail, other place')
    write(path.join(workspace, 'target', 'debug', 'fingerprint', 'bin-c'), 'hash')
    write(path.join(workspace, 'target', 'debug', 'fingerprint', 'bin-c.json'), '{}')
    write(path.join(workspace, 'target', 'debug', 'fingerprint-other', 'bin-c'), 'a name that only starts the same')
    write(path.join(tool, 'state', 'a', 'dep-graph.bin'), 'state')
    write(path.join(tool, 'state', 'b', 'dep-graph.bin'), 'state')
    const archive = path.join(base, 'cache.tar')
    // The way @actions/cache names members: relative to the workspace, kept as given.
    execFileSync('tar', ['-cf', archive, '-P', '-C', workspace, 'target', '../../temp/tool'])
    rmSync(path.join(base, 'work'), {recursive: true})
    rmSync(path.join(base, 'temp'), {recursive: true})
    mkdirSync(workspace, {recursive: true})

    const real = findOnPath('tar', process.env.PATH)
    if (!real) throw new Error('no tar')
    const members = ['target/debug/out/c', 'target/debug/fingerprint', '../../temp/tool/state/a/dep-graph.bin']
    const wrapper = writeTarWrapper(path.join(base, 'wrappers'), real, members)
    expect(findOnPath('tar', `${wrapper.directory}${path.delimiter}${process.env.PATH ?? ''}`)).toBe(
      path.join(wrapper.directory, 'tar')
    )
    execFileSync('tar', ['-xf', archive, '-P', '-C', workspace], {
      env: {...process.env, PATH: `${wrapper.directory}${path.delimiter}${process.env.PATH ?? ''}`}
    })
    expect(existsSync(path.join(workspace, 'target', 'debug', 'out', 'c'))).toBe(false)
    expect(existsSync(path.join(tool, 'state', 'a', 'dep-graph.bin'))).toBe(false)
    // A directory that is named goes with everything in it.
    expect(existsSync(path.join(workspace, 'target', 'debug', 'fingerprint'))).toBe(false)
    expect(existsSync(path.join(workspace, 'target', 'debug', 'fingerprint-other', 'bin-c'))).toBe(true)
    expect(readFileSync(path.join(workspace, 'target', 'debug', 'out', 'c.d'), 'utf8')).toBe('dep-info')
    expect(existsSync(path.join(workspace, 'target', 'debug', 'out', 'c*'))).toBe(true)
    expect(existsSync(path.join(workspace, 'target', 'other', 'target', 'debug', 'out', 'c'))).toBe(true)
    expect(existsSync(path.join(tool, 'state', 'b', 'dep-graph.bin'))).toBe(true)
    wrapper.remove()
    expect(existsSync(wrapper.directory)).toBe(false)
    // Removing it again, or after something else did, is not an error.
    wrapper.remove()
  })
})

describe('deciding which jobs restore selectively', () => {
  const job: RestoreJob = {cacheMode: 'target', save: false, platform: 'linux', enabled: true, sourceTimes: true}

  it('applies to a Linux job that only restores', () => {
    expect(selectiveRestoreApplies(job)).toBe(true)
    expect(restorePlanIsRecorded({platform: 'linux', enabled: true})).toBe(true)
  })

  it('never applies on macOS, Windows or any other system', () => {
    const others: NodeJS.Platform[] = ['darwin', 'win32', 'freebsd', 'openbsd', 'sunos', 'aix', 'android']
    for (const platform of others) {
      // Neither does a job there read a plan, nor does a save there write one:
      // the entries and the restore are the ones from before there was a plan.
      expect(selectiveRestoreApplies({...job, platform}), platform).toBe(false)
      expect(restorePlanIsRecorded({platform, enabled: true}), platform).toBe(false)
    }
  })

  it('never extracts a partial target in a job that saves the cache', () => {
    // What that job saves is the tree it restored with its build on top. With
    // files left out, every entry would lack more than the one before it.
    expect(selectiveRestoreApplies({...job, save: true})).toBe(false)
  })

  it('leaves a separate entry in place only with a matching plan and no predicted rebuild', () => {
    const t = tree()
    const entryDirectory = path.join(t.root, 'entry')
    const key = 'exact'
    const saving = {...job, save: true}
    const idle = (changes: string[] = [], manifest = 'saved', job = saving) =>
      idleIncrementalEntry({key, job, entryDirectory, prepared: preparedFor(t, changes, manifest)})
    expect(idle()).toBeUndefined()
    const plan = record(t)
    writeRestorePlan(entryDirectory, plan)
    expect(idle()).toBeUndefined() // state for "other" has no unit in the plan
    plan.state = plan.state.filter(state => state.crate !== 'other')
    writeRestorePlan(entryDirectory, plan)
    expect(idle()).toEqual({key, manifest: 'saved'})
    expect(idleIncrementalEntry({key, job: saving, entryDirectory, prepared: undefined})).toBeUndefined()
    for (const other of [
      job,
      {...saving, enabled: false},
      {...saving, sourceTimes: false},
      {...saving, cacheMode: 'objects'},
      {...saving, platform: 'darwin' as const},
      {...saving, platform: 'win32' as const}
    ]) {
      expect(idle([], 'saved', other)).toBeUndefined()
    }
    expect(idle([], 'other')).toBeUndefined()
    for (const file of ['Cargo.lock', 'crates/c/src/main.rs', 'crates/b/data/table.txt']) {
      expect(idle([file]), file).toBeUndefined()
    }
    writeRestorePlan(entryDirectory, {...plan, units: []})
    expect(idle()).toBeUndefined()
    writeRestorePlan(entryDirectory, {...plan, state: []})
    expect(idle()).toBeUndefined()
    writeFileSync(path.join(entryDirectory, RESTORE_PLAN_FILE), '{')
    expect(idle()).toBeUndefined()
  })

  it('keeps state for a saving job when a generated file a build script watches changed', () => {
    const t = tree()
    const entryDirectory = path.join(t.root, 'entry')
    const plan = record(t)
    plan.state = plan.state.filter(state => state.crate !== 'other')
    writeRestorePlan(entryDirectory, plan)
    const inputs = {key: 'exact', job: {...job, save: true}, entryDirectory, prepared: preparedFor(t)}
    const carried = (kept: boolean) => ({
      savedTimes: 'saved',
      files: new Map([['crates/b/data/generated.txt', kept]]),
      dirs: new Map<string, boolean>()
    })
    expect(idleIncrementalEntry({...inputs, carried: carried(true)})).toBeDefined()
    expect(idleIncrementalEntry({...inputs, carried: carried(false)})).toBeUndefined()
  })

  it('is turned off by either input, and belongs to the target mode only', () => {
    expect(selectiveRestoreApplies({...job, enabled: false})).toBe(false)
    expect(restorePlanIsRecorded({platform: 'linux', enabled: false})).toBe(false)
    expect(selectiveRestoreApplies({...job, sourceTimes: false})).toBe(false)
    expect(selectiveRestoreApplies({...job, cacheMode: 'objects'})).toBe(false)
    expect(selectiveRestoreApplies({...job, cacheMode: ''})).toBe(false)
  })
})

/** Source times set before the restore, with every tracked path kept but the ones named. */
function preparedFor(t: Tree, changed: string[] = [], manifest = 'saved'): PreparedSourceTimes {
  const stamp = 9
  const time = (kept: boolean): {stats: {mtimeNs: bigint}} => ({
    stats: {mtimeNs: kept ? 5_000_000_000n : BigInt(stamp) * 1_000_000_000n}
  })
  const present = checkout(t, changed)
  return {
    files: new Map([...present.files].map(([file, kept]) => [file, time(kept)])),
    dirs: new Map([...present.dirs].map(([dir, kept]) => [dir, time(kept)])),
    early: {manifest, stamp, indexMs: 0, gone: {files: [], dirs: []}}
  } as unknown as PreparedSourceTimes
}

describe('setting up a selective restore', () => {
  const GNU = (): string => 'tar (GNU tar) 1.35\n'

  function setUp(t: Tree, changes: Partial<Parameters<typeof prepareSelectiveRestore>[0]> = {}) {
    const entryDirectory = path.join(t.root, 'entry')
    if (!existsSync(entryDirectory)) writeRestorePlan(entryDirectory, record(t))
    return prepareSelectiveRestore({
      entryDirectory,
      prepared: preparedFor(t, ['crates/c/src/main.rs']),
      workspace: t.root,
      targetDirectory: t.target,
      mbxCache: t.mbxCache,
      tempDirectory: path.join(t.root, 'temp'),
      realTar: '/usr/bin/tar',
      version: GNU,
      ...changes
    })
  }

  it('names the members and writes the wrapper', () => {
    const t = tree()
    const result = setUp(t)
    if (typeof result === 'string') throw new Error(result)
    expect(result.manifest).toBe('saved')
    expect(result.members).toEqual([
      'target/debug/build/c/c1c1c1c1c1c1c1c1/out/c',
      'target/debug/build/c/c1c1c1c1c1c1c1c1/fingerprint',
      'tool/mbx-cache/incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/dep-graph.bin',
      'tool/mbx-cache/incremental/toolchain/blake3/abc/a-1x2y3z/s-1-2/query-cache.bin',
      'tool/mbx-cache/incremental/toolchain/blake3/abc/b-9q8r7s/s-3-4/dep-graph.bin'
    ])
    expect(existsSync(path.join(result.wrapper.directory, 'tar'))).toBe(true)
    result.wrapper.remove()
  })

  it('restores everything, and says why, whenever it cannot be sure', () => {
    const t = tree()
    const none = 'no saved source times were set before the restore'
    expect(setUp(t, {prepared: undefined})).toBe(none)
    // A runner that kept its target directory gets no early source times.
    expect(setUp(t, {prepared: {...preparedFor(t), early: undefined}})).toBe(none)
    expect(setUp(t, {entryDirectory: path.join(t.root, 'absent')})).toBe('the cache was saved without a plan')
    expect(setUp(t, {prepared: preparedFor(t, [], 'another save')})).toBe(
      'the saved plan does not belong to the saved source times'
    )
    expect(setUp(t, {realTar: undefined})).toBe('tar was not found on PATH')
    expect(setUp(t, {prepared: preparedFor(t, ['Cargo.lock'])})).toBe('Cargo.lock changed')
    expect(setUp(t, {prepared: preparedFor(t), mbxCache: undefined})).toBe(
      'nothing in the cache will be rebuilt or left unread'
    )
    // None of these wrote a wrapper.
    expect(existsSync(path.join(t.root, 'temp'))).toBe(false)
  })

  it('restores everything when the tar on PATH is not GNU tar', () => {
    const t = tree()
    for (const version of ['bsdtar 3.7.4 - libarchive 3.7.4 zlib/1.3\n', 'tar (busybox) 1.36.1\n', '']) {
      expect(setUp(t, {version: () => version})).toBe('the tar on PATH is not GNU tar')
    }
    expect(existsSync(path.join(t.root, 'temp'))).toBe(false)
    // A program that cannot be run has no version.
    expect(tarVersion(path.join(t.root, 'absent', 'tar'))).toBe('')
  })

  it.skipIf(process.platform !== 'linux' || !gnuTar)('recognizes the tar of a Linux runner', () => {
    const real = findOnPath('tar', process.env.PATH)
    if (!real) throw new Error('no tar')
    expect(tarVersion(real)).toContain('GNU tar')
  })

  it('reports an error instead of throwing', () => {
    const t = tree()
    // The wrapper cannot be written below a file.
    write(path.join(t.root, 'file'))
    const result = setUp(t, {tempDirectory: path.join(t.root, 'file')})
    expect(typeof result === 'string' && result.startsWith(PLAN_ERROR)).toBe(true)
    writeFileSync(path.join(t.root, 'entry', RESTORE_PLAN_FILE), '{')
    expect(setUp(t)).toBe('the cache was saved without a plan')
  })
})

describe('restoring with files left out', () => {
  interface Job {
    workspace: string
    target: string
    selective: SelectiveRestore
    env: NodeJS.ProcessEnv
    /** The `PATH` each call of the restore saw. */
    paths: (string | undefined)[]
    /** The key each call of the restore was pinned to, if any. */
    keys: (string | undefined)[]
    infos: string[]
    warnings: string[]
    run: (...results: (string | undefined | Error | (() => string | undefined))[]) => Promise<string | undefined>
  }

  /** A job whose restores do what each of `results` says, in turn. */
  function job(searchPath: string | null = '/usr/bin'): Job {
    const base = temp()
    const workspace = path.join(base, 'work')
    const target = path.join(workspace, 'target')
    mkdirSync(workspace, {recursive: true})
    const saved = path.join(base, 'saved.json')
    write(saved, 'the saved source times')
    const members = ['target/debug/build/c/h/out/c']
    const made: Job = {
      workspace,
      target,
      selective: {
        selection: {
          target: ['debug/build/c/h/out/c'],
          fingerprints: [],
          state: [],
          rebuilt: 1,
          units: 1,
          outputBytes: 0,
          stateBytes: 0
        },
        members,
        manifest: fileSha256(saved) as string,
        wrapper: writeTarWrapper(path.join(base, 'temp'), '/usr/bin/tar', members)
      },
      env: searchPath === null ? {} : {PATH: searchPath},
      paths: [],
      keys: [],
      infos: [],
      warnings: [],
      run: async (...results) => {
        let call = 0
        return restoreLeavingOut({
          selective: made.selective,
          workspace,
          targetDirectory: target,
          env: made.env,
          restore: async key => {
            made.paths.push(made.env.PATH)
            made.keys.push(key)
            const result = results[call++]
            if (result instanceof Error) throw result
            return typeof result === 'function' ? result() : result
          },
          info: message => void made.infos.push(message),
          warn: message => void made.warnings.push(message)
        })
      }
    }
    return made
  }

  /** A restore that extracts the tree the plan was recorded for, or another one. */
  const extracts = (j: Job, key: string, manifest = 'the saved source times') => (): string => {
    write(path.join(j.target, SOURCE_TIMES_MANIFEST), manifest)
    write(path.join(j.target, 'debug', 'build', 'c', 'h', 'out', 'c.d'))
    return key
  }

  it('restores once, with the wrapper first on PATH only meanwhile', async () => {
    const j = job()
    expect(await j.run(extracts(j, 'key'))).toBe('key')
    expect(j.paths).toEqual([`${j.selective.wrapper.directory}${path.delimiter}/usr/bin`])
    expect(j.env.PATH).toBe('/usr/bin')
    expect(j.infos).toEqual([])
    expect(j.warnings).toEqual([])
    // The wrapper is the caller's to remove.
    expect(existsSync(j.selective.wrapper.directory)).toBe(true)
  })

  it('leaves no PATH behind where there was none', async () => {
    const j = job(null)
    expect(await j.run(extracts(j, 'key'))).toBe('key')
    expect(j.paths).toEqual([`${j.selective.wrapper.directory}${path.delimiter}`])
    expect('PATH' in j.env).toBe(false)
  })

  it('restores the whole cache when the restore fails', async () => {
    const j = job()
    expect(await j.run(new Error('tar exited with 2'), extracts(j, 'key'))).toBe('key')
    // The second time without the wrapper.
    expect(j.paths).toEqual([`${j.selective.wrapper.directory}${path.delimiter}/usr/bin`, '/usr/bin'])
    // No entry is known after a failure, so the second restore uses the job's keys.
    expect(j.keys).toEqual([undefined, undefined])
    expect(j.warnings).toEqual([
      'Selective restore: the restore failed (tar exited with 2); restoring the whole cache'
    ])
  })

  it('fails only as a whole restore would', async () => {
    const j = job()
    await expect(j.run(new Error('first'), new Error('second'))).rejects.toThrow('second')
    expect(j.paths).toHaveLength(2)
    expect(j.env.PATH).toBe('/usr/bin')
  })

  it('restores the whole cache when the extraction stopped part way', async () => {
    const j = job()
    const partly = (): undefined => {
      write(path.join(j.target, 'debug', 'build', 'c', 'h', 'out', 'c.d'))
      return undefined
    }
    expect(await j.run(partly, extracts(j, 'key'))).toBe('key')
    expect(j.paths[1]).toBe('/usr/bin')
    expect(j.warnings).toEqual([
      'Selective restore: the cache was only partly restored; restoring the whole cache'
    ])
  })

  it('tries once more without the wrapper when nothing was restored', async () => {
    const j = job()
    expect(await j.run(undefined, undefined)).toBeUndefined()
    expect(j.paths).toEqual([`${j.selective.wrapper.directory}${path.delimiter}/usr/bin`, '/usr/bin'])
    expect(j.keys).toEqual([undefined, undefined])
    expect(j.warnings).toEqual([])
    expect(j.infos).toEqual([
      'Selective restore: no cache was restored; trying again without leaving files out'
    ])
  })

  it('restores the same entry whole when the tree is not the one the plan was recorded for', async () => {
    const j = job()
    expect(await j.run(extracts(j, 'first', 'the times of another save'), extracts(j, 'second', 'the times of another save'))).toBe(
      'second'
    )
    expect(j.paths[1]).toBe('/usr/bin')
    // Pinned to the entry the first restore found, so the two trees are one entry's.
    expect(j.keys).toEqual([undefined, 'first'])
    expect(j.warnings).toEqual([
      'Selective restore: the restored cache is not the one the plan was recorded for; restoring the whole cache'
    ])
    // A tree without saved source times is not the plan's either.
    const bare = job()
    const noTimes = (): string => {
      write(path.join(bare.target, 'debug', 'build', 'c', 'h', 'out', 'c.d'))
      return 'first'
    }
    expect(await bare.run(noTimes, extracts(bare, 'second'))).toBe('second')
    expect(bare.warnings).toHaveLength(1)
  })

  it('reports the tree that is there when the whole restore then finds nothing', async () => {
    const j = job()
    // The entry was evicted between the two restores. What the first one
    // extracted is still on disk, so its key is the one to report: the caller
    // treats the tree as restored, which it is.
    expect(await j.run(extracts(j, 'first', 'the times of another save'), undefined)).toBe('first')
    expect(j.paths).toEqual([`${j.selective.wrapper.directory}${path.delimiter}/usr/bin`, '/usr/bin'])
    expect(j.keys).toEqual([undefined, 'first'])
    expect(j.env.PATH).toBe('/usr/bin')
    expect(j.warnings).toEqual([
      'Selective restore: the restored cache is not the one the plan was recorded for; restoring the whole cache',
      'Selective restore: the whole cache could not be restored a second time; ' +
        'the build starts from a cache with files left out and may compile more than it had to'
    ])
  })

  it('says so when files it named were restored anyway', async () => {
    const j = job()
    const all = (): string => {
      write(path.join(j.target, 'debug', 'build', 'c', 'h', 'out', 'c'))
      return extracts(j, 'key')()
    }
    expect(await j.run(all)).toBe('key')
    expect(j.paths).toHaveLength(1)
    expect(j.infos).toEqual(['Selective restore: 1 of the files left out were restored anyway'])
  })
})
