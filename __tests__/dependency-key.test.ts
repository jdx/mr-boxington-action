import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {dependencyEnvironmentName, dependencyKey} from '../src/dependency-key.js'
import {runGit} from '../src/source-times.js'

function write(root: string, file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), {recursive: true})
  writeFileSync(path.join(root, file), content)
}

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'mbx-dependency-key-'))
  write(root, 'Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n')
  write(root, 'Cargo.lock', 'version = 4\n')
  write(root, 'crates/app/Cargo.toml', '[package]\nname = "app"\n')
  write(root, 'crates/app/src/main.rs', 'fn main() {}\n')
  runGit(['-C', root, 'init', '-q'])
  runGit(['-C', root, 'add', '.'])
  return root
}

function key(root: string, env: NodeJS.ProcessEnv = {}): {segment: string; files: string[]} {
  const result = dependencyKey({cargoWorkspace: root, env, git: runGit})
  if ('manifestsUnlisted' in result) throw new Error(result.manifestsUnlisted)
  return result
}

describe('dependency key', () => {
  it('covers the lock file, every tracked manifest and the root configuration', () => {
    const root = workspace()
    write(root, '.cargo/config.toml', '[build]\n')
    const result = key(root)
    expect(result.segment).toMatch(/^deps-[0-9a-f]{16}$/)
    expect(result.files).toEqual([
      '.cargo/config.toml',
      'Cargo.lock',
      'Cargo.toml',
      'crates/app/Cargo.toml'
    ])
  })

  it('covers a member manifest inside a submodule', () => {
    const sub = mkdtempSync(path.join(tmpdir(), 'mbx-dependency-key-sub-'))
    write(sub, 'Cargo.toml', '[package]\nname = "vendored"\n')
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']
    runGit(['-C', sub, 'init', '-q'])
    runGit(['-C', sub, 'add', '.'])
    runGit(['-C', sub, ...identity, 'commit', '-q', '-m', 'init'])
    const root = workspace()
    runGit(['-C', root, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', sub, 'vendor/sub'])
    expect(key(root).files).toContain('vendor/sub/Cargo.toml')
    const before = key(root).segment
    write(root, 'vendor/sub/Cargo.toml', '[package]\nname = "vendored"\nversion = "2.0.0"\n')
    expect(key(root).segment).not.toBe(before)
  })

  it('stays the same when only sources change', () => {
    const root = workspace()
    const before = key(root).segment
    write(root, 'crates/app/src/main.rs', 'fn main() { println!("changed") }\n')
    write(root, 'README.md', 'docs\n')
    expect(key(root).segment).toBe(before)
  })

  it.each([
    ['Cargo.lock', 'version = 4\n# a new dependency\n'],
    ['crates/app/Cargo.toml', '[package]\nname = "app"\n[features]\nx = []\n'],
    ['rust-toolchain.toml', '[toolchain]\nchannel = "1.91"\n'],
    ['.mbx.toml', 'eager_incremental = false\n']
  ])('changes when %s changes', (file, content) => {
    const root = workspace()
    const before = key(root).segment
    write(root, file, content)
    expect(key(root).segment).not.toBe(before)
  })

  it('follows the build environment, not unrelated variables', () => {
    const root = workspace()
    const base = key(root, {HOME: '/a'}).segment
    expect(key(root, {HOME: '/b', MBX_CACHE_DIR: '/x', CARGO_TERM_COLOR: 'always'}).segment).toBe(
      base
    )
    expect(key(root, {RUSTFLAGS: '-Dwarnings'}).segment).not.toBe(base)
    expect(key(root, {CARGO_PROFILE_DEV_DEBUG: '0'}).segment).not.toBe(base)
  })

  it('gives no digest when git cannot list the manifests', () => {
    const root = workspace()
    const result = dependencyKey({
      cargoWorkspace: root,
      env: {},
      git: () => {
        throw new Error('not a git repository')
      }
    })
    expect(result).toEqual({manifestsUnlisted: 'not a git repository'})
  })

  it.each([
    ['RUSTFLAGS', true],
    ['RUSTC_WRAPPER', true],
    ['CARGO_PROFILE_RELEASE_LTO', true],
    ['CC', true],
    ['CFLAGS_x86_64_unknown_linux_gnu', true],
    ['CC_x86_64-unknown-linux-gnu', true],
    ['CC-aarch64-apple-darwin', true],
    ['CFLAGS_thumbv7em-none-eabihf.custom', true],
    ['TARGET_CFLAGS', true],
    ['HOST_CC', true],
    ['ARFLAGS', true],
    ['RANLIB_x86_64-pc-windows-gnu', true],
    ['TARGET_RC', true],
    ['RCFLAGS', true],
    ['HOST_CC_TOKEN', false],
    ['CARGO_TERM_COLOR', false],
    ['CARGO_REGISTRIES_CRATES_IO_TOKEN', false],
    ['MBX_CACHE_DIR', false],
    ['CCACHE_DIR', false],
    ['HOME', false]
  ])('treats %s as build environment: %s', (name, expected) => {
    expect(dependencyEnvironmentName(name)).toBe(expected)
  })
})
