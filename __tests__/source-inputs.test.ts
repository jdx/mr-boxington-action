import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
  parseBuildOutput,
  parseDepInfo,
  scanInputs,
  type InputScanOptions
} from '../src/source-inputs.js'

const HASH = '0123456789abcdef'
const OTHER_HASH = 'fedcba9876543210'

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, content)
}

/** A dep-info file as rustc writes it: its own rule, then one empty rule per source. */
function depInfo(file: string, sources: string[]): void {
  const escaped = sources.map(source => source.replaceAll(' ', '\\ '))
  const rules = escaped.map(source => `${source}:`).join('\n')
  write(file, `${file}: ${escaped.join(' ')}\n\n${rules}\n\n# env-dep:CARGO_PKG_NAME=x\n`)
}

interface Tree {
  root: string
  target: string
  cargoHome: string
  /** `<target>/debug/build/<pkg>/<hash>`, the layout of Cargo's newer build directory. */
  unit: (pkg: string, hash?: string) => string
}

function tree(targetName = 'target'): Tree {
  const base = mkdtempSync(path.join(tmpdir(), 'mbx-source-inputs-'))
  const root = path.join(base, 'repo')
  const target = path.join(root, targetName)
  const cargoHome = path.join(base, 'cargo-home')
  mkdirSync(target, {recursive: true})
  return {
    root,
    target,
    cargoHome,
    unit: (pkg, hash = HASH) => path.join(target, 'debug', 'build', pkg, hash)
  }
}

function options(t: Tree, overrides: Partial<InputScanOptions> = {}): InputScanOptions {
  const trackedFiles = new Set(
    overrides.trackedFiles ?? [
      'Cargo.toml',
      'crates/a/Cargo.toml',
      'crates/a/build.rs',
      'crates/a/src/lib.rs',
      'crates/a/src/util.rs',
      'crates/a/assets/data.json',
      'crates/b/Cargo.toml',
      'crates/b/build.rs',
      'crates/b/src/lib.rs',
      'dir with space/main.rs'
    ]
  )
  const trackedDirs = new Set<string>(['.'])
  for (const file of trackedFiles) {
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
      trackedDirs.add(dir)
    }
  }
  return {
    root: t.root,
    prefix: '',
    cargoWorkspace: t.root,
    targetDirectory: t.target,
    ignored: [t.cargoHome],
    trackedDirs,
    untracked: ['target/'],
    untrackedNotIgnored: [],
    ...overrides,
    trackedFiles
  }
}

function sorted(set: Set<string>): string[] {
  return [...set].sort()
}

describe('reading a dep-info file', () => {
  it('lists the sources of every rule and skips comments and empty rules', () => {
    const text = [
      '/t/debug/deps/a-1.d: src/lib.rs src/util.rs',
      '',
      '/t/debug/deps/liba-1.rmeta: src/lib.rs src/extra.rs',
      '',
      'src/lib.rs:',
      'src/util.rs:',
      '',
      '# env-dep:FOO=bar: baz',
      ''
    ].join('\n')
    expect(parseDepInfo(text, 'a-1.d')).toEqual(['src/lib.rs', 'src/util.rs', 'src/extra.rs'])
  })

  it('joins a name with spaces and reads Windows line endings and drive letters', () => {
    const text = 'C:\\t\\debug\\deps\\a-1.d: dir\\ with\\ space\\main.rs C:\\src\\lib.rs\r\n'
    expect(parseDepInfo(text, 'a-1.d')).toEqual(['dir with space\\main.rs', 'C:\\src\\lib.rs'])
  })

  it('does not take a file with no rule for itself as dep-info', () => {
    expect(parseDepInfo('foo.o: foo.c foo.h\n', 'foo.d')).toBeUndefined()
    expect(parseDepInfo('/t/debug/other-a.d: src/lib.rs\n', 'a.d')).toBeUndefined()
    expect(parseDepInfo('', 'a.d')).toBeUndefined()
  })
})

describe('reading build script output', () => {
  it('finds watched paths, indented ones too, and counts watched variables in both spellings', () => {
    const text = [
      'cargo:rerun-if-changed=build.rs',
      'cargo::rerun-if-changed=assets/a file.json',
      'cargo:rerun-if-env-changed=FOO',
      'cargo::rerun-if-env-changed=BAR',
      'cargo:rustc-env=DATE=today',
      ' cargo:rerun-if-changed=indented',
      '\tcargo::rerun-if-changed= padded \t',
      'warning: cargo:rerun-if-changed=quoted\r',
      ''
    ].join('\r\n')
    expect(parseBuildOutput(text)).toEqual({
      paths: ['build.rs', 'assets/a file.json', 'indented', ' padded'],
      variables: 2
    })
  })
})

describe('finding tracked sources built together with untracked files', () => {
  it('withholds nothing when every unit read only tracked files', () => {
    const t = tree()
    depInfo(path.join(t.unit('a'), 'out', 'a.d'), [
      'crates/a/src/lib.rs',
      'crates/a/src/util.rs',
      'crates/a/src/../assets/data.json',
      'dir with space/main.rs'
    ])
    depInfo(path.join(t.unit('b'), 'out', `b-${HASH}.d`), ['crates/b/src/lib.rs'])
    const scan = scanInputs(options(t))
    expect(scan).toMatchObject({withhold: new Set(), refuse: undefined, units: 2, buildScripts: 0})
  })

  it('withholds the tracked sources of a unit that read an untracked file', () => {
    const t = tree()
    depInfo(path.join(t.unit('a'), 'out', 'a.d'), [
      'crates/a/src/lib.rs',
      'crates/a/src/util.rs',
      'crates/a/src/../generated.txt'
    ])
    depInfo(path.join(t.unit('b'), 'out', 'b.d'), ['crates/b/src/lib.rs'])
    const scan = scanInputs(options(t))
    expect(sorted(scan.withhold)).toEqual(['crates/a/src/lib.rs', 'crates/a/src/util.rs'])
    expect(scan.refuse).toBeUndefined()
  })

  it('reads the older layout with dep-info under deps', () => {
    const t = tree()
    const deps = path.join(t.target, 'x86_64-unknown-linux-gnu', 'release', 'deps')
    depInfo(path.join(deps, `a-${HASH}.d`), ['crates/a/src/lib.rs', 'frontend/dist/index.html'])
    depInfo(path.join(deps, `b-${HASH}.d`), ['crates/b/src/lib.rs'])
    const scan = scanInputs(options(t))
    expect(sorted(scan.withhold)).toEqual(['crates/a/src/lib.rs'])
    expect(scan.units).toBe(2)
  })

  it('does not count files in the target directory, in Cargo home or outside the repository', () => {
    const t = tree()
    depInfo(path.join(t.unit('a'), 'out', 'a.d'), [
      'crates/a/src/lib.rs',
      path.join(t.unit('a', OTHER_HASH), 'out', 'generated.rs'),
      path.join(t.cargoHome, 'registry', 'src', 'x', 'serde-1.0.0', 'src', 'lib.rs'),
      path.join(path.dirname(t.root), 'elsewhere', 'lib.rs'),
      '../outside.rs'
    ])
    expect(scanInputs(options(t)).withhold.size).toBe(0)
  })

  it('counts an absolute path to an untracked file in the repository', () => {
    const t = tree()
    depInfo(path.join(t.unit('a'), 'out', 'a.d'), [
      path.join(t.root, 'crates', 'a', 'src', 'lib.rs'),
      path.join(t.root, 'generated', 'schema.rs')
    ])
    expect(sorted(scanInputs(options(t)).withhold)).toEqual(['crates/a/src/lib.rs'])
  })

  it('has nothing to withhold for a unit built only from untracked files', () => {
    const t = tree()
    depInfo(path.join(t.unit('gen'), 'out', 'gen.d'), ['generated/src/lib.rs'])
    const scan = scanInputs(options(t))
    expect(scan.withhold.size).toBe(0)
    expect(scan.refuse).toBeUndefined()
  })

  it('reads sources relative to a workspace below the repository root', () => {
    const t = tree()
    const workspace = path.join(t.root, 'rust')
    const target = path.join(workspace, 'target')
    depInfo(path.join(target, 'debug', 'build', 'a', HASH, 'out', 'a.d'), [
      'crates/a/src/lib.rs',
      '../web/dist/app.js'
    ])
    depInfo(path.join(target, 'debug', 'build', 'b', HASH, 'out', 'b.d'), [
      'crates/b/src/lib.rs',
      '../web/tracked.js'
    ])
    const scan = scanInputs(
      options(t, {
        prefix: 'rust/',
        cargoWorkspace: workspace,
        targetDirectory: target,
        trackedFiles: new Set([
          'rust/crates/a/src/lib.rs',
          'rust/crates/b/src/lib.rs',
          'web/tracked.js'
        ]),
        untracked: ['rust/target/', 'web/dist/']
      })
    )
    expect(sorted(scan.withhold)).toEqual(['rust/crates/a/src/lib.rs'])
  })

  it('ignores files that are not rustc dep-info and does not search an OUT_DIR', () => {
    const t = tree()
    write(path.join(t.unit('a'), 'out', 'native.d'), 'native.o: crates/a/src/lib.rs missing.h\n')
    depInfo(path.join(t.unit('a'), 'out', 'nested', 'x.d'), ['crates/a/src/lib.rs', 'missing.rs'])
    depInfo(path.join(t.target, 'debug', 'incremental', 'x.d'), ['crates/a/src/lib.rs', 'no.rs'])
    expect(scanInputs(options(t))).toMatchObject({withhold: new Set(), units: 0})
  })

  it('returns an empty result when there is no target directory', () => {
    const t = tree()
    const scan = scanInputs(options(t, {targetDirectory: path.join(t.root, 'missing')}))
    expect(scan).toMatchObject({withhold: new Set(), refuse: undefined, units: 0, buildScripts: 0})
  })
})

describe('build scripts', () => {
  /** Package `a`'s build script, compiled in one unit and run in another. */
  function buildScript(t: Tree, stdout: string, pkg = 'a'): void {
    depInfo(path.join(t.unit(pkg), 'out', 'build_script_build.d'), [`crates/${pkg}/build.rs`])
    write(path.join(t.unit(pkg, OTHER_HASH), 'run', 'stdout'), stdout)
  }

  it('leaves a script alone when everything it watches is tracked', () => {
    const t = tree()
    buildScript(
      t,
      [
        'cargo:rerun-if-changed=build.rs',
        'cargo:rerun-if-changed=assets/data.json',
        'cargo:rerun-if-changed=assets',
        'cargo:rerun-if-changed=src/',
        `cargo:rerun-if-changed=${path.join(t.cargoHome, 'config.toml')}`,
        `cargo:rerun-if-changed=${path.join(t.root, 'crates', 'a', 'src', 'lib.rs')}`,
        'cargo:rerun-if-env-changed=FOO',
        ''
      ].join('\n')
    )
    const scan = scanInputs(options(t, {untracked: ['target/', 'crates/b/notes.txt']}))
    expect(scan).toMatchObject({withhold: new Set(), refuse: undefined, units: 1, buildScripts: 1})
  })

  it.each([
    ['an untracked file', 'generated.json'],
    ['a path that does not exist', 'missing/dir'],
    ['a file under .git', '../../.git/HEAD'],
    ['a tracked directory holding an ignored file', 'assets']
  ])('withholds the script sources when it watches %s', (_name, watched) => {
    const t = tree()
    buildScript(t, `cargo:rerun-if-changed=build.rs\ncargo:rerun-if-changed=${watched}\n`)
    const scan = scanInputs(
      options(t, {untracked: ['target/', 'crates/a/generated.json', 'crates/a/assets/cache/']})
    )
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
    expect(scan.refuse).toBeUndefined()
  })

  it('leaves a script alone when every untracked path it watches is carried', () => {
    const t = tree()
    buildScript(
      t,
      'cargo:rerun-if-changed=build.rs\ncargo:rerun-if-changed=generated.json\ncargo:rerun-if-changed=assets\n'
    )
    const untracked = ['target/', 'crates/a/generated.json', 'crates/a/assets/cache/']
    const plain = scanInputs(options(t, {untracked}))
    expect(plain.runs).toHaveLength(1)
    const watching = plain.runs[0]?.untracked ?? []
    expect([...watching].sort()).toEqual(['crates/a/assets/cache', 'crates/a/generated.json'])

    const some = scanInputs(options(t, {untracked, carried: new Set(['crates/a/generated.json'])}))
    expect(sorted(some.withhold)).toEqual(['crates/a/build.rs'])

    const all = scanInputs(options(t, {untracked, carried: new Set(watching)}))
    expect(all.withhold.size).toBe(0)
    expect(all.refuse).toBeUndefined()
  })

  it('leaves a script that only watches variables alone', () => {
    const t = tree()
    buildScript(t, 'cargo:rerun-if-env-changed=FOO\n')
    const scan = scanInputs(
      options(t, {untracked: ['target/', 'crates/a/x'], untrackedNotIgnored: ['crates/a/x']})
    )
    expect(scan.withhold.size).toBe(0)
  })

  it('withholds a script watching its whole package when the package holds an untracked file', () => {
    const t = tree()
    buildScript(t, 'cargo:rustc-cfg=a\n', 'a')
    buildScript(t, 'cargo:rustc-cfg=b\n', 'b')
    write(path.join(t.root, 'crates', 'a', 'Cargo.toml'), '[package]\nname = "a"\n')
    write(path.join(t.root, 'crates', 'b', 'Cargo.toml'), '[package]\nname = "b"\n')
    const scan = scanInputs(
      options(t, {
        // An ignored file is not one of the package's files to Cargo.
        untracked: ['target/', 'crates/a/generated/', 'crates/b/ignored.bin'],
        untrackedNotIgnored: ['crates/a/generated/']
      })
    )
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
    expect(scan.buildScripts).toBe(2)
  })

  it.each([
    ['include = ["src/**", "build.rs"]'],
    ['include.workspace = true'],
    ['include = { workspace = true }'],
    ["'include'   = []"]
  ])('withholds a script watching its whole package holding an ignored file when the manifest sets %s', line => {
    const t = tree()
    buildScript(t, 'cargo:rustc-cfg=a\n', 'a')
    write(path.join(t.root, 'crates', 'a', 'Cargo.toml'), `[package]\nname = "a"\n${line}\n`)
    const scan = scanInputs(
      options(t, {untracked: ['target/', 'crates/a/ignored.bin'], untrackedNotIgnored: []})
    )
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
  })

  it('withholds a script watching its whole package holding an ignored file when the manifest cannot be read', () => {
    const t = tree()
    buildScript(t, 'cargo:rustc-cfg=a\n', 'a')
    const scan = scanInputs(
      options(t, {untracked: ['target/', 'crates/a/ignored.bin'], untrackedNotIgnored: []})
    )
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
  })

  it('reads no manifest for a script watching its whole package when the package holds nothing untracked', () => {
    const t = tree()
    buildScript(t, 'cargo:rustc-cfg=a\n', 'a')
    const scan = scanInputs(options(t, {untracked: ['target/', 'crates/b/ignored.bin']}))
    expect(scan.withhold.size).toBe(0)
  })

  it('skips the build script of a package from a registry', () => {
    const t = tree()
    const source = path.join(t.cargoHome, 'registry', 'src', 'x', 'libc-0.2.0', 'build.rs')
    depInfo(path.join(t.unit('libc'), 'out', 'build_script_build.d'), [source])
    write(path.join(t.unit('libc', OTHER_HASH), 'run', 'stdout'), 'cargo:rustc-cfg=x\n')
    const scan = scanInputs(options(t, {untrackedNotIgnored: ['notes.txt']}))
    expect(scan).toMatchObject({withhold: new Set(), refuse: undefined, units: 1, buildScripts: 0})
  })

  it('withholds the script sources when its package has no tracked manifest', () => {
    const t = tree()
    buildScript(t, 'cargo:rerun-if-changed=build.rs\n')
    const scan = scanInputs(
      options(t, {trackedFiles: new Set(['crates/a/build.rs', 'crates/a/src/lib.rs'])})
    )
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
  })

  it('reads the older layout, where the package directories carry a hash', () => {
    const t = tree()
    const build = path.join(t.target, 'debug', 'build')
    depInfo(path.join(build, `a-${HASH}`, `build_script_build-${HASH}.d`), ['crates/a/build.rs'])
    write(path.join(build, `a-${OTHER_HASH}`, 'output'), 'cargo:rerun-if-changed=generated.json\n')
    depInfo(path.join(build, `b-${HASH}`, `build_script_build-${HASH}.d`), ['crates/b/build.rs'])
    write(path.join(build, `b-${OTHER_HASH}`, 'output'), 'cargo:rerun-if-changed=build.rs\n')
    // A build script's OUT_DIR can hold a file called output.
    write(path.join(build, `b-${OTHER_HASH}`, 'out', 'output'), 'cargo:rerun-if-changed=nope\n')
    const scan = scanInputs(options(t))
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
    expect(scan).toMatchObject({refuse: undefined, units: 2, buildScripts: 2})
  })

  it('refuses when a build script ran and what it was compiled from is not there', () => {
    const t = tree()
    write(path.join(t.unit('a', OTHER_HASH), 'run', 'stdout'), 'cargo:rerun-if-changed=build.rs\n')
    const scan = scanInputs(options(t))
    expect(scan.refuse).toContain(path.join('debug', 'build', 'a', OTHER_HASH, 'run', 'stdout'))
  })

  it('reads a target directory that is itself called build', () => {
    const t = tree('build')
    buildScript(t, 'cargo:rerun-if-changed=generated.json\n', 'a')
    buildScript(t, 'cargo:rerun-if-changed=build.rs\n', 'b')
    const scan = scanInputs(options(t, {untracked: ['build/']}))
    expect(sorted(scan.withhold)).toEqual(['crates/a/build.rs'])
    expect(scan.buildScripts).toBe(2)
  })
})
