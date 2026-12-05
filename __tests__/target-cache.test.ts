import {execFileSync, spawnSync} from 'node:child_process'
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
  CARGO_METADATA_ARGS,
  cargoKeepSets,
  dehydrateMbxShimBinaries,
  hasReusableCargoTarget,
  hydrateMbxShimBinaries,
  isStrictlyInside,
  matchesCargoEntry,
  prepareCarriedIncrementalState,
  pruneCargoTargetCache,
  makeTreeRemovable,
  reduceMbxCacheToIncremental,
  removeGitDownloadsSince,
  removeRegistryDownloadsSince,
  snapshotGitDownloads,
  snapshotRegistryDownloads
} from '../src/target-cache.js'
import {findOnPath} from '../src/restore-plan.js'

const cargoPath = findOnPath(process.platform === 'win32' ? 'cargo.exe' : 'cargo', process.env.PATH)

const metadata = JSON.stringify({
  packages: [
    {
      name: 'my-package',
      targets: [{name: 'my_lib'}, {name: 'helper-bin'}]
    },
    {name: 'serde', targets: [{name: 'serde'}]}
  ]
})

describe('target cache pruning', () => {
  it('derives Cargo artifact names from packages and targets', () => {
    const keep = cargoKeepSets(metadata)
    expect(keep.packages).toContain('my-package')
    expect(keep.packages).toContain('my_package')
    expect(keep.packages).toContain('helper_bin')
    expect(keep.dependencies).toContain('libmy_package')
    expect(keep.registry).toEqual(new Set(['my-package', 'serde']))
    expect(matchesCargoEntry('libmy_package-0123.rlib', keep.dependencies)).toBe(true)
    expect(matchesCargoEntry('libunrelated-0123.rlib', keep.dependencies)).toBe(false)
  })

  it('keeps reusable Cargo state and removes final products and unused sparse entries', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-cache-'))
    const target = path.join(root, 'target')
    const cargoHome = path.join(root, 'cargo')
    const profile = path.join(target, 'debug')
    const sparse = path.join(cargoHome, 'registry', 'index', 'index.test')

    for (const directory of [
      path.join(profile, 'build'),
      path.join(profile, '.fingerprint'),
      path.join(profile, 'deps'),
      path.join(profile, '.mbx-build-script-shims', 'identity'),
      path.join(sparse, '.cache', 'se', 'rd')
    ]) {
      await mkdir(directory, {recursive: true})
    }
    const files: Record<string, string> = {
      'target/CACHEDIR.TAG': 'tag',
      'target/debug/my-package': 'final binary',
      'target/debug/build/my-package-abcd/output': 'build state',
      'target/debug/build/unrelated-abcd/output': 'unused',
      'target/debug/.fingerprint/my-package-abcd': 'fingerprint',
      'target/debug/.fingerprint/unrelated-abcd': 'unused',
      'target/debug/deps/libmy_package-abcd.rlib': 'dependency',
      'target/debug/deps/libunrelated-abcd.rlib': 'unused',
      'target/debug/.mbx-build-script-shims/identity/mbx': 'shim',
      'cargo/registry/index/index.test/config.json': 'config',
      'cargo/registry/index/index.test/.cache/se/rd/serde': 'serde index',
      'cargo/registry/index/index.test/.cache/un/us/unused': 'unused index'
    }
    for (const [relative, contents] of Object.entries(files)) {
      const file = path.join(root, relative)
      await mkdir(path.dirname(file), {recursive: true})
      await writeFile(file, contents)
    }

    await pruneCargoTargetCache(target, cargoHome, metadata)

    await expect(readFile(path.join(target, 'CACHEDIR.TAG'), 'utf8')).resolves.toBe('tag')
    await expect(
      readFile(path.join(profile, 'build', 'my-package-abcd', 'output'), 'utf8')
    ).resolves.toBe('build state')
    await expect(
      readFile(path.join(profile, '.mbx-build-script-shims', 'identity', 'mbx'), 'utf8')
    ).resolves.toBe('shim')
    await expect(readFile(path.join(profile, 'my-package'), 'utf8')).rejects.toThrow()
    await expect(
      readFile(path.join(profile, 'deps', 'libunrelated-abcd.rlib'), 'utf8')
    ).rejects.toThrow()
    await expect(
      readFile(path.join(sparse, '.cache', 'se', 'rd', 'serde'), 'utf8')
    ).resolves.toBe('serde index')
    await expect(
      readFile(path.join(sparse, '.cache', 'un', 'us', 'unused'), 'utf8')
    ).rejects.toThrow()
    await expect(readFile(path.join(sparse, 'config.json'), 'utf8')).resolves.toBe('config')
    await expect(hasReusableCargoTarget(target)).resolves.toBe(true)
  })

  // An optional dependency that only a non-default feature enables is missing
  // from `cargo metadata` without `--all-features`; pruning against that list
  // made a job building with the feature compile it again after every restore.
  it.skipIf(!cargoPath)('keeps dependencies that only a non-default feature enables', async () => {
    const cargo = cargoPath!
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-optional-dependency-'))
    const files: Record<string, string> = {
      'app/Cargo.toml':
        '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n' +
        '[dependencies]\nextra = {path = "../extra", optional = true}\n\n' +
        '[features]\nmore = ["dep:extra"]\n',
      'app/src/lib.rs': '',
      'extra/Cargo.toml': '[package]\nname = "extra"\nversion = "0.1.0"\nedition = "2021"\n',
      'extra/src/lib.rs': ''
    }
    for (const [relative, contents] of Object.entries(files)) {
      const file = path.join(root, relative)
      await mkdir(path.dirname(file), {recursive: true})
      await writeFile(file, contents)
    }
    const workspace = path.join(root, 'app')
    const cargoHome = path.join(root, 'cargo-home')
    const env: NodeJS.ProcessEnv = {...process.env, CARGO_HOME: cargoHome, CARGO_NET_OFFLINE: 'true'}
    delete env.CARGO_TARGET_DIR
    delete env.CARGO_BUILD_TARGET_DIR
    const build = () =>
      spawnSync(cargo, ['build', '--features', 'more'], {cwd: workspace, env, encoding: 'utf8'})

    expect(build().status).toBe(0)
    const metadataOutput = execFileSync(cargo, CARGO_METADATA_ARGS, {cwd: workspace, env, encoding: 'utf8'})
    expect(cargoKeepSets(metadataOutput).registry).toContain('extra')
    await pruneCargoTargetCache(path.join(workspace, 'target'), cargoHome, metadataOutput)

    const rebuilt = build()
    expect(rebuilt.status).toBe(0)
    expect(rebuilt.stderr).not.toMatch(/Compiling (extra|app) /)
    // Two real Cargo builds: vitest's 5 s default is too short on a busy runner.
  }, 60_000)

  it('distinguishes an empty target from reusable Cargo state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-empty-target-'))
    await expect(hasReusableCargoTarget(path.join(root, 'missing'))).resolves.toBe(false)
    await mkdir(path.join(root, 'target', 'debug', '.fingerprint'), {recursive: true})
    await expect(hasReusableCargoTarget(path.join(root, 'target'))).resolves.toBe(false)
    await writeFile(path.join(root, 'target', 'debug', '.fingerprint', 'crate-hash'), 'state')
    await expect(hasReusableCargoTarget(path.join(root, 'target'))).resolves.toBe(true)
  })

  it('recognizes reusable state in the per-unit build-dir layout', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-unit-layout-'))
    const unit = path.join(root, 'target', 'debug', 'build', 'my-package', 'abcd1234')
    await mkdir(path.join(unit, 'fingerprint'), {recursive: true})
    await expect(hasReusableCargoTarget(path.join(root, 'target'))).resolves.toBe(false)
    await writeFile(path.join(unit, 'fingerprint', 'lib-my_package'), 'state')
    await expect(hasReusableCargoTarget(path.join(root, 'target'))).resolves.toBe(true)
  })

  it('omits and restores shared mbx shim binaries around transport', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-shims-'))
    const target = path.join(root, 'target')
    const mbxName = process.platform === 'win32' ? 'mbx.exe' : 'mbx'
    const source = path.join(root, mbxName)
    const shim = path.join(target, 'debug', '.mbx-build-script-shims', 'identity', mbxName)
    await mkdir(path.dirname(shim), {recursive: true})
    await writeFile(source, 'current mbx')
    await writeFile(shim, 'cached mbx')

    await expect(dehydrateMbxShimBinaries(target)).resolves.toBe(1)
    await expect(readFile(shim, 'utf8')).rejects.toThrow()
    await expect(hydrateMbxShimBinaries(target, source)).resolves.toBe(1)
    await expect(readFile(shim, 'utf8')).resolves.toBe('current mbx')
    await writeFile(shim, 'stale mbx')
    await expect(hydrateMbxShimBinaries(target, source)).resolves.toBe(1)
    await expect(readFile(shim, 'utf8')).resolves.toBe('current mbx')
  })

  it('omits legacy copied build-script shims but preserves tiny launchers', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-legacy-shims-'))
    const target = path.join(root, 'target')
    const source = path.join(root, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
    const legacy = path.join(target, 'debug', 'build', 'legacy-hash', 'build_script_build-legacy')
    const legacyAlias = path.join(path.dirname(legacy), 'build-script-build')
    const launcher = path.join(target, 'debug', 'build', 'current-hash', 'build_script_build-current')
    const launcherAlias = path.join(path.dirname(launcher), 'build-script-build')
    for (const shim of [legacy, launcher]) {
      await mkdir(path.dirname(shim), {recursive: true})
      await writeFile(`${shim}.mbx-real`, 'compiled build script')
    }
    await writeFile(source, 'current mbx')
    await writeFile(legacy, 'copied mbx executable')
    await link(legacy, legacyAlias)
    const legacyMtime = new Date('2025-01-02T03:04:05Z')
    await utimes(legacy, legacyMtime, legacyMtime)
    await utimes(legacyAlias, legacyMtime, legacyMtime)
    await writeFile(launcher, '#!/bin/sh\nexec mbx "$@"\n')
    await writeFile(launcherAlias, 'compiled build script')

    await expect(dehydrateMbxShimBinaries(target)).resolves.toBe(1)
    await expect(readFile(legacy, 'utf8')).resolves.toBe('')
    await expect(readFile(legacyAlias, 'utf8')).resolves.toBe('')
    expect((await stat(legacy)).mtime.getTime()).toBe(legacyMtime.getTime())
    expect((await stat(legacyAlias)).mtime.getTime()).toBe(legacyMtime.getTime())
    await expect(readFile(launcher, 'utf8')).resolves.toMatch(/^#!\/bin\/sh/)
    await expect(readFile(launcherAlias, 'utf8')).resolves.toBe('compiled build script')
    await expect(hydrateMbxShimBinaries(target, source)).resolves.toBe(1)
    await expect(readFile(legacy, 'utf8')).resolves.toBe('current mbx')
    await expect(readFile(legacyAlias, 'utf8')).resolves.toBe('current mbx')
    expect((await stat(legacy)).mtime.getTime()).toBe(legacyMtime.getTime())
    expect((await stat(legacyAlias)).mtime.getTime()).toBe(legacyMtime.getTime())
    await expect(readFile(launcher, 'utf8')).resolves.toMatch(/^#!\/bin\/sh/)
    await expect(readFile(launcherAlias, 'utf8')).resolves.toBe('compiled build script')
  })

  it('restores only the build-script files the save emptied', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-unit-shims-'))
    const target = path.join(root, 'target')
    const source = path.join(root, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
    // Cargo's per-unit layout has one build-script path and no hyphenated alias.
    const out = path.join(target, 'debug', 'build', 'my-package', 'abcd1234', 'out')
    const launcher = path.join(out, 'build_script_build')
    await mkdir(out, {recursive: true})
    await writeFile(source, 'current mbx')
    await writeFile(`${launcher}.mbx-real`, 'compiled build script')
    await writeFile(launcher, '#!/bin/sh\nexec mbx "$@"\n')

    await expect(dehydrateMbxShimBinaries(target)).resolves.toBe(0)
    await expect(hydrateMbxShimBinaries(target, source)).resolves.toBe(0)
    await expect(readdir(out)).resolves.toEqual([
      'build_script_build',
      'build_script_build.mbx-real'
    ])
    await expect(readFile(launcher, 'utf8')).resolves.toMatch(/^#!\/bin\/sh/)
  })

  it('omits the mbx copies an earlier restore left beside per-unit build scripts', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-stray-shims-'))
    const target = path.join(root, 'target')
    const stray = path.join(target, 'debug', 'build', 'stray', 'abcd1234', 'out')
    const linked = path.join(target, 'debug', 'build', 'linked', 'abcd1234', 'out')
    const legacy = path.join(target, 'debug', 'build', 'legacy-hash')
    for (const directory of [stray, linked]) {
      await mkdir(directory, {recursive: true})
      await writeFile(path.join(directory, 'build_script_build.mbx-real'), 'compiled build script')
      await writeFile(path.join(directory, 'build_script_build'), '#!/bin/sh\nexec mbx "$@"\n')
    }
    await writeFile(path.join(stray, 'build-script-build'), 'copied mbx executable')
    await link(path.join(linked, 'build_script_build'), path.join(linked, 'build-script-build'))
    // The layout before per-unit directories: the alias there is Cargo's.
    await mkdir(legacy, {recursive: true})
    await writeFile(path.join(legacy, 'build_script_build-legacy.mbx-real'), 'compiled build script')
    await writeFile(path.join(legacy, 'build_script_build-legacy'), '#!/bin/sh\nexec mbx "$@"\n')
    await writeFile(path.join(legacy, 'build-script-build'), 'compiled build script')

    await expect(dehydrateMbxShimBinaries(target)).resolves.toBe(1)
    await expect(readdir(stray)).resolves.toEqual([
      'build_script_build',
      'build_script_build.mbx-real'
    ])
    await expect(readFile(path.join(linked, 'build-script-build'), 'utf8')).resolves.toMatch(
      /^#!\/bin\/sh/
    )
    await expect(readFile(path.join(legacy, 'build-script-build'), 'utf8')).resolves.toBe(
      'compiled build script'
    )
    await expect(dehydrateMbxShimBinaries(target)).resolves.toBe(0)
  })
})

describe('carried mbx cache directory', () => {
  async function populatedCache(): Promise<{tool: string; cache: string}> {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-incremental-'))
    const tool = path.join(root, 'mbx-target-tool')
    const cache = path.join(tool, 'mbx-cache')
    const files: Record<string, string> = {
      'incremental/0123/abcd/s-session/query-cache.bin': 'rustc state',
      'incremental/0123/checkout.json': 'record',
      'actions/objects/ab/cdef': 'object',
      'out-dirs/v1/digest/private.rs': 'generated',
      'records.json': 'records'
    }
    for (const [relative, contents] of Object.entries(files)) {
      const file = path.join(cache, relative)
      await mkdir(path.dirname(file), {recursive: true})
      await writeFile(file, contents)
    }
    await writeFile(path.join(tool, process.platform === 'win32' ? 'mbx.exe' : 'mbx'), 'mbx')
    return {tool, cache}
  }

  it('names only paths strictly below the parent as inside it', () => {
    const tool = path.resolve('/runner/temp/mbx-target-tool')
    expect(isStrictlyInside(tool, path.join(tool, 'mbx-cache'))).toBe(true)
    expect(isStrictlyInside(tool, tool)).toBe(false)
    expect(isStrictlyInside(tool, path.dirname(tool))).toBe(false)
    expect(isStrictlyInside(tool, path.join(tool, '..', 'mbx-cache'))).toBe(false)
    expect(isStrictlyInside(tool, `${tool}-other`)).toBe(false)
    expect(isStrictlyInside(tool, path.join(tool, '..', 'mbx-target-tool', 'mbx-cache'))).toBe(true)
  })

  it('keeps incremental state and removes the store, generated sources, and records', async () => {
    const {tool, cache} = await populatedCache()
    // mbx's store marks its directories read-only.
    await chmod(path.join(cache, 'actions', 'objects', 'ab'), 0o555)
    await chmod(path.join(cache, 'actions', 'objects'), 0o555)

    await expect(reduceMbxCacheToIncremental(cache, tool)).resolves.toBe(3)

    expect(await readdir(cache)).toEqual(['incremental'])
    await expect(
      readFile(path.join(cache, 'incremental', '0123', 'abcd', 's-session', 'query-cache.bin'), 'utf8')
    ).resolves.toBe('rustc state')
    await expect(
      readFile(path.join(tool, process.platform === 'win32' ? 'mbx.exe' : 'mbx'), 'utf8')
    ).resolves.toBe('mbx')
  })

  it('also keeps the directories it is told to keep', async () => {
    const {tool, cache} = await populatedCache()
    await mkdir(path.join(cache, 'targets', 'plain', 'v1'), {recursive: true})
    await writeFile(path.join(cache, 'targets', 'plain', 'v1', 'digest.json'), 'record')
    // A file of that name is not what was asked for.
    const kept = ['targets', 'records.json']

    await expect(reduceMbxCacheToIncremental(cache, tool, process.platform, kept)).resolves.toBe(3)

    expect((await readdir(cache)).sort()).toEqual(['incremental', 'targets'])
    await expect(
      readFile(path.join(cache, 'targets', 'plain', 'v1', 'digest.json'), 'utf8')
    ).resolves.toBe('record')

    await expect(reduceMbxCacheToIncremental(cache, tool)).resolves.toBe(1)
    expect(await readdir(cache)).toEqual(['incremental'])
  })

  it('gives read-only files their write bit back on Windows only', async () => {
    if (process.platform === 'win32') return
    for (const [platform, expected] of [
      ['win32', 0o644],
      ['linux', 0o444]
    ] as const) {
      const {cache} = await populatedCache()
      const objects = path.join(cache, 'actions', 'objects')
      const object = path.join(objects, 'ab', 'cdef')
      await chmod(object, 0o444)
      await chmod(path.join(objects, 'ab'), 0o555)

      await makeTreeRemovable(path.join(cache, 'actions'), platform)

      expect((await lstat(object)).mode & 0o777).toBe(expected)
      expect((await lstat(path.join(objects, 'ab'))).mode & 0o700).toBe(0o700)
    }
  })

  it('does nothing when no mbx cache directory was created', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-incremental-absent-'))
    const tool = path.join(root, 'mbx-target-tool')
    await expect(reduceMbxCacheToIncremental(path.join(tool, 'mbx-cache'), tool)).resolves.toBe(0)
  })

  it('refuses to prune anything outside the tool directory', async () => {
    const {tool, cache} = await populatedCache()
    const outside = path.join(path.dirname(tool), 'elsewhere')
    await mkdir(path.join(outside, 'actions'), {recursive: true})

    for (const candidate of [tool, path.dirname(tool), outside, path.join(tool, '..', 'elsewhere')]) {
      await expect(reduceMbxCacheToIncremental(candidate, tool)).rejects.toThrow(/refusing to prune/)
    }
    await expect(stat(path.join(outside, 'actions'))).resolves.toBeDefined()
    expect((await readdir(cache)).sort()).toEqual(['actions', 'incremental', 'out-dirs', 'records.json'])
  })

  it.skipIf(process.platform === 'win32')(
    'refuses to follow a symbolic link out of the tool directory',
    async () => {
      const {tool} = await populatedCache()
      const outside = path.join(path.dirname(tool), 'elsewhere')
      await mkdir(path.join(outside, 'actions'), {recursive: true})
      const linked = path.join(tool, 'linked-cache')
      await symlink(outside, linked)
      await expect(reduceMbxCacheToIncremental(linked, tool)).rejects.toThrow(/refusing to prune/)

      const nested = path.join(tool, 'nested')
      await symlink(path.dirname(tool), nested)
      await expect(
        reduceMbxCacheToIncremental(path.join(nested, 'elsewhere'), tool)
      ).rejects.toThrow(/refusing to prune/)
      await expect(stat(path.join(outside, 'actions'))).resolves.toBeDefined()
    }
  )
})

describe('preparing carried incremental state', () => {
  function recorder(collect: () => Promise<number>) {
    const calls: string[] = []
    return {
      calls,
      preparation: {
        reduce: async () => {
          calls.push('reduce')
          return 0
        },
        collect: async () => {
          calls.push('gc')
          return collect()
        },
        warn: (message: string) => {
          calls.push(`warn: ${message}`)
        }
      }
    }
  }

  it('reduces before and after mbx gc', async () => {
    const {calls, preparation} = recorder(async () => 0)
    await prepareCarriedIncrementalState(preparation)
    expect(calls).toEqual(['reduce', 'gc', 'reduce'])
  })

  it('tells the reduction which side of the collection it is on', async () => {
    const passes: string[] = []
    await prepareCarriedIncrementalState({
      reduce: async pass => {
        passes.push(pass)
        return 0
      },
      collect: async () => {
        passes.push('gc')
        return 0
      },
      warn: () => {}
    })
    expect(passes).toEqual(['before-collection', 'gc', 'after-collection'])
  })

  it('warns and still reduces when mbx gc fails', async () => {
    const {calls, preparation} = recorder(async () => 2)
    await prepareCarriedIncrementalState(preparation)
    expect(calls).toEqual([
      'reduce',
      'gc',
      'warn: mbx gc exited with code 2; saving the incremental state uncollected',
      'reduce'
    ])
  })

  it('warns and still reduces when mbx gc cannot run', async () => {
    const {calls, preparation} = recorder(async () => {
      throw new Error('Unable to locate executable file: mbx')
    })
    await prepareCarriedIncrementalState(preparation)
    expect(calls).toEqual([
      'reduce',
      'gc',
      'warn: mbx gc did not run (Unable to locate executable file: mbx); saving the incremental state uncollected',
      'reduce'
    ])
  })

  it('does not collect when the reduction refuses the directory', async () => {
    const calls: string[] = []
    await expect(
      prepareCarriedIncrementalState({
        reduce: async () => {
          calls.push('reduce')
          throw new Error('refusing to prune /elsewhere')
        },
        collect: async () => {
          calls.push('gc')
          return 0
        },
        warn: () => {}
      })
    ).rejects.toThrow(/refusing to prune/)
    expect(calls).toEqual(['reduce'])
  })

  it('removes what mbx gc writes after the first reduction', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mbx-target-prepare-'))
    const tool = path.join(root, 'mbx-target-tool')
    const cache = path.join(tool, 'mbx-cache')
    await mkdir(path.join(cache, 'incremental', 'checkout'), {recursive: true})
    await mkdir(path.join(cache, 'actions', 'objects'), {recursive: true})
    await prepareCarriedIncrementalState({
      reduce: () => reduceMbxCacheToIncremental(cache, tool),
      collect: async () => {
        // What mbx 1.31.0's gc leaves in a reduced directory.
        await expect(readdir(cache)).resolves.toEqual(['incremental'])
        await mkdir(path.join(cache, 'actions', 'gc', 'v1'), {recursive: true})
        await writeFile(path.join(cache, 'actions', 'gc', 'v1', 'collector.lock'), '')
        return 0
      },
      warn: message => {
        throw new Error(message)
      }
    })
    await expect(readdir(cache)).resolves.toEqual(['incremental'])
    await expect(readdir(path.join(cache, 'incremental'))).resolves.toEqual(['checkout'])
  })
})

describe('crates cargo metadata downloads', () => {
  async function cargoHomeWith(files: string[]): Promise<string> {
    const home = await mkdtemp(path.join(tmpdir(), 'mbx-registry-downloads-'))
    for (const relative of files) {
      const file = path.join(home, ...relative.split('/'))
      await mkdir(path.dirname(file), {recursive: true})
      await writeFile(file, relative)
    }
    return home
  }

  async function listing(directory: string): Promise<string[]> {
    const names: string[] = []
    async function walk(current: string, prefix: string): Promise<void> {
      for (const entry of await readdir(current, {withFileTypes: true})) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(path.join(current, entry.name), relative)
        else names.push(relative)
      }
    }
    await walk(directory, '')
    return names.sort()
  }

  const INDEX = 'index.crates.io-1949cf8c6b5b557f'

  it('removes only what appeared after the snapshot, from cache and src', async () => {
    const home = await cargoHomeWith([
      `registry/cache/${INDEX}/serde-1.0.0.crate`,
      `registry/src/${INDEX}/serde-1.0.0/src/lib.rs`,
      `registry/index/${INDEX}/config.json`,
      `registry/CACHEDIR.TAG`
    ])
    const before = await snapshotRegistryDownloads(home)
    for (const relative of [
      `registry/cache/${INDEX}/windows-sys-0.59.0.crate`,
      `registry/src/${INDEX}/windows-sys-0.59.0/src/lib.rs`,
      `registry/cache/${INDEX}/libc-0.2.0.crate`,
      `registry/index/${INDEX}/wi/nd/windows-sys`,
      `registry/new-top-level-file`
    ]) {
      const file = path.join(home, ...relative.split('/'))
      await mkdir(path.dirname(file), {recursive: true})
      await writeFile(file, relative)
    }

    await expect(removeRegistryDownloadsSince(home, before)).resolves.toBe(2)

    expect(await listing(path.join(home, 'registry'))).toEqual([
      'CACHEDIR.TAG',
      `cache/${INDEX}/serde-1.0.0.crate`,
      `index/${INDEX}/config.json`,
      `index/${INDEX}/wi/nd/windows-sys`,
      'new-top-level-file',
      `src/${INDEX}/serde-1.0.0/src/lib.rs`
    ])
  })

  it('removes an index directory that did not exist before', async () => {
    const home = await cargoHomeWith([`registry/cache/${INDEX}/serde-1.0.0.crate`])
    const before = await snapshotRegistryDownloads(home)
    await mkdir(path.join(home, 'registry', 'cache', 'other-index-0123'), {recursive: true})
    await writeFile(path.join(home, 'registry', 'cache', 'other-index-0123', 'a-1.0.0.crate'), 'a')
    await mkdir(path.join(home, 'registry', 'src', INDEX, 'serde-1.0.0'), {recursive: true})

    await expect(removeRegistryDownloadsSince(home, before)).resolves.toBe(2)

    expect(await readdir(path.join(home, 'registry', 'cache'))).toEqual([INDEX])
    expect(await readdir(path.join(home, 'registry', 'src'))).toEqual([])
    expect(await readdir(path.join(home, 'registry', 'cache', INDEX))).toEqual(['serde-1.0.0.crate'])
  })

  it('treats missing directories as empty', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'mbx-registry-downloads-empty-'))
    const before = await snapshotRegistryDownloads(path.join(empty, 'no-cargo-home'))
    expect(before.size).toBe(0)
    await expect(removeRegistryDownloadsSince(path.join(empty, 'no-cargo-home'), before)).resolves.toBe(0)

    const home = await cargoHomeWith([`registry/index/${INDEX}/config.json`])
    const nothing = await snapshotRegistryDownloads(home)
    await writeFile(path.join(home, 'registry', 'cache'), 'not a directory')
    await expect(removeRegistryDownloadsSince(home, nothing)).resolves.toBe(0)
    expect(await listing(path.join(home, 'registry'))).toEqual(['cache', `index/${INDEX}/config.json`])

    const created = path.join(home, 'registry', 'src', INDEX, 'serde-1.0.0')
    await mkdir(created, {recursive: true})
    await expect(removeRegistryDownloadsSince(home, nothing)).resolves.toBe(1)
    expect(await readdir(path.join(home, 'registry', 'src'))).toEqual([])
  })

  it('leaves everything in place when nothing was added', async () => {
    const home = await cargoHomeWith([
      `registry/cache/${INDEX}/serde-1.0.0.crate`,
      `registry/src/${INDEX}/serde-1.0.0/src/lib.rs`
    ])
    const before = await snapshotRegistryDownloads(home)
    await expect(removeRegistryDownloadsSince(home, before)).resolves.toBe(0)
    expect(await listing(path.join(home, 'registry'))).toEqual([
      `cache/${INDEX}/serde-1.0.0.crate`,
      `src/${INDEX}/serde-1.0.0/src/lib.rs`
    ])
  })

  it.skipIf(process.platform === 'win32')('removes read-only unpacked sources', async () => {
    const home = await cargoHomeWith([`registry/src/${INDEX}/serde-1.0.0/src/lib.rs`])
    const before = await snapshotRegistryDownloads(home)
    const added = path.join(home, 'registry', 'src', INDEX, 'windows-sys-0.59.0')
    await mkdir(path.join(added, 'src'), {recursive: true})
    await writeFile(path.join(added, 'src', 'lib.rs'), 'lib')
    await chmod(path.join(added, 'src', 'lib.rs'), 0o444)
    await chmod(path.join(added, 'src'), 0o555)
    await chmod(added, 0o555)

    await expect(removeRegistryDownloadsSince(home, before)).resolves.toBe(1)
    expect(await readdir(path.join(home, 'registry', 'src', INDEX))).toEqual(['serde-1.0.0'])
  })

  it('removes a git database that did not exist before and keeps one that did', async () => {
    const home = await cargoHomeWith(['git/db/old-1a2b/HEAD', 'git/checkouts/old-1a2b/abc1234/src/lib.rs'])
    const before = await snapshotGitDownloads(home)
    await mkdir(path.join(home, 'git', 'db', 'new-3c4d'), {recursive: true})
    await writeFile(path.join(home, 'git', 'db', 'new-3c4d', 'HEAD'), 'ref')
    await writeFile(path.join(home, 'git', 'db', 'old-1a2b', 'FETCH_HEAD'), 'more')

    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(1)

    expect(await listing(path.join(home, 'git'))).toEqual([
      'checkouts/old-1a2b/abc1234/src/lib.rs',
      'db/old-1a2b/FETCH_HEAD',
      'db/old-1a2b/HEAD'
    ])
  })

  it('removes a new revision under an existing checkout and keeps the old one', async () => {
    const home = await cargoHomeWith(['git/checkouts/dep-1a2b/abc1234/src/lib.rs'])
    const before = await snapshotGitDownloads(home)
    await mkdir(path.join(home, 'git', 'checkouts', 'dep-1a2b', 'def5678', 'src'), {recursive: true})
    await writeFile(path.join(home, 'git', 'checkouts', 'dep-1a2b', 'def5678', 'src', 'lib.rs'), 'lib')

    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(1)

    expect(await listing(path.join(home, 'git'))).toEqual(['checkouts/dep-1a2b/abc1234/src/lib.rs'])
  })

  it('removes a git checkout directory that did not exist before', async () => {
    const home = await cargoHomeWith(['git/checkouts/dep-1a2b/abc1234/src/lib.rs'])
    const before = await snapshotGitDownloads(home)
    await mkdir(path.join(home, 'git', 'checkouts', 'other-3c4d', 'def5678'), {recursive: true})
    await writeFile(path.join(home, 'git', 'checkouts', 'other-3c4d', 'def5678', 'a.rs'), 'a')

    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(1)

    expect(await readdir(path.join(home, 'git', 'checkouts'))).toEqual(['dep-1a2b'])
  })

  it('handles a Cargo home with no git directory', async () => {
    const home = await cargoHomeWith([`registry/cache/${INDEX}/serde-1.0.0.crate`])
    const before = await snapshotGitDownloads(home)
    expect(before.db.size).toBe(0)
    expect(before.checkouts.size).toBe(0)
    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(0)

    await mkdir(path.join(home, 'git', 'db', 'new-3c4d'), {recursive: true})
    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(1)
    expect(await readdir(path.join(home, 'git', 'db'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('removes read-only git checkouts', async () => {
    const home = await cargoHomeWith(['git/checkouts/dep-1a2b/abc1234/src/lib.rs'])
    const before = await snapshotGitDownloads(home)
    const added = path.join(home, 'git', 'checkouts', 'dep-1a2b', 'def5678')
    await mkdir(path.join(added, 'src'), {recursive: true})
    await writeFile(path.join(added, 'src', 'lib.rs'), 'lib')
    await chmod(path.join(added, 'src', 'lib.rs'), 0o444)
    await chmod(path.join(added, 'src'), 0o555)
    await chmod(added, 0o555)

    await expect(removeGitDownloadsSince(home, before)).resolves.toBe(1)
    expect(await readdir(path.join(home, 'git', 'checkouts', 'dep-1a2b'))).toEqual(['abc1234'])
  })
})
