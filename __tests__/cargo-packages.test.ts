import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
  DEPENDENCY_NAMES_FILE,
  dependencyNames,
  listingInputs,
  packagesForPruning,
  readDependencyNames,
  type PackageListDependencies
} from '../src/cargo-packages.js'
import {cargoKeepSets} from '../src/target-cache.js'

const REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index'
const LOCK = '# lockfile\n[[package]]\nname = "serde"\n'
const MANIFEST = '[package]\nname = "app"\n\n[dependencies]\nserde = "1"\nmd-5 = "1"\n'

interface Workspace {
  root: string
  file: string
  /** What the full `cargo metadata` prints. */
  full: Record<string, unknown>
  /** How often each listing was asked for. */
  calls: {workspace: number; full: number}
  messages: string[]
  deps: PackageListDependencies
}

function member(root: string, targets: string[]): Record<string, unknown> {
  return {
    name: 'app',
    id: `path+file://${root}#app@0.1.0`,
    source: null,
    targets: targets.map(name => ({name, kind: ['bin']})),
    manifest_path: path.join(root, 'Cargo.toml')
  }
}

function dependency(name: string, targets: string[] = [name]): Record<string, unknown> {
  return {
    name,
    id: `${REGISTRY}#${name}@1.0.0`,
    source: REGISTRY,
    targets: targets.map(target => ({name: target, kind: ['lib']}))
  }
}

function workspace(lock: string | null = LOCK): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'mbx-cargo-packages-'))
  if (lock !== null) writeFileSync(path.join(root, 'Cargo.lock'), lock)
  writeFileSync(path.join(root, 'Cargo.toml'), MANIFEST)
  const state: Workspace = {
    root,
    file: path.join(root, 'tool', DEPENDENCY_NAMES_FILE),
    full: {
      packages: [member(root, ['app']), dependency('serde'), dependency('md-5', ['md5'])],
      workspace_members: [`path+file://${root}#app@0.1.0`],
      workspace_root: root
    },
    calls: {workspace: 0, full: 0},
    messages: [],
    deps: undefined as unknown as PackageListDependencies
  }
  state.deps = {
    file: state.file,
    workspaceMetadata: async () => {
      state.calls.workspace += 1
      const members = state.full.workspace_members as unknown[]
      const packages = (state.full.packages as {id: unknown}[]).filter(pkg => members.includes(pkg.id))
      return JSON.stringify({...state.full, packages})
    },
    fullMetadata: async () => {
      state.calls.full += 1
      return JSON.stringify(state.full)
    },
    info: message => state.messages.push(message),
    warn: message => state.messages.push(`warning: ${message}`)
  }
  return state
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

describe('packages the saved cache is pruned against', () => {
  it('asks Cargo for every package the first time and records the dependencies', async () => {
    const ws = workspace()

    const listed = await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(1)
    expect(JSON.parse(listed)).toEqual(ws.full)
    expect(JSON.parse(readFileSync(ws.file, 'utf8'))).toEqual({
      version: 2,
      inputs: await listingInputs(ws.full),
      dependencies: [
        {name: 'serde', targets: [{name: 'serde'}]},
        {name: 'md-5', targets: [{name: 'md5'}]}
      ]
    })
    expect(ws.messages).toEqual([])
  })

  it('does not ask for every package again while the lockfile is the same', async () => {
    const ws = workspace()
    const first = cargoKeepSets(await packagesForPruning(ws.deps))

    const second = cargoKeepSets(await packagesForPruning(ws.deps))

    expect(ws.calls.full).toBe(1)
    expect(second).toEqual(first)
    expect(second.dependencies).toContain('libmd5')
    expect(ws.messages).toEqual([
      "Cargo.lock and the workspace's manifests are unchanged since an earlier save recorded 2 dependencies; " +
        'not asking Cargo to download every package it names'
    ])
  })

  it('takes the workspace packages and their targets from Cargo every time', async () => {
    const ws = workspace()
    await packagesForPruning(ws.deps)
    // A new file under src/bin adds a target without touching the lockfile.
    ;(ws.full.packages as unknown[])[0] = member(ws.root, ['app', 'new-tool'])

    const keep = cargoKeepSets(await packagesForPruning(ws.deps))

    expect(ws.calls.full).toBe(1)
    expect(keep.packages).toContain('new-tool')
    expect(keep.packages).toContain('new_tool')
    expect(keep.registry).toEqual(new Set(['app', 'serde', 'md-5']))
  })

  it('asks for every package again when the lockfile changes', async () => {
    const ws = workspace()
    await packagesForPruning(ws.deps)
    const before = JSON.parse(readFileSync(ws.file, 'utf8')).inputs
    writeFileSync(path.join(ws.root, 'Cargo.lock'), `${LOCK}[[package]]\nname = "itoa"\n`)
    ;(ws.full.packages as unknown[]).push(dependency('itoa'))

    const keep = cargoKeepSets(await packagesForPruning(ws.deps))

    expect(ws.calls.full).toBe(2)
    expect(keep.registry).toContain('itoa')
    expect(JSON.parse(readFileSync(ws.file, 'utf8')).inputs).toBe(await listingInputs(ws.full))
    await expect(readDependencyNames(ws.file, before)).resolves.toBeUndefined()
  })

  it('asks for every package again when a manifest changes under the same lockfile', async () => {
    const ws = workspace()
    // The lockfile names an optional dependency whether or not a feature turns it on.
    writeFileSync(path.join(ws.root, 'Cargo.lock'), `${LOCK}[[package]]\nname = "itoa"\n`)
    await packagesForPruning(ws.deps)
    writeFileSync(path.join(ws.root, 'Cargo.toml'), `${MANIFEST}\n[features]\ndefault = ["dep:itoa"]\n`)
    ;(ws.full.packages as unknown[]).push(dependency('itoa'))

    const keep = cargoKeepSets(await packagesForPruning(ws.deps))

    expect(ws.calls.full).toBe(2)
    expect(keep.registry).toContain('itoa')
    expect(ws.messages).toEqual([])
  })

  it('asks for every package again when a member manifest other than the root one changes', async () => {
    const ws = workspace()
    const manifest = path.join(ws.root, 'crates', 'tool', 'Cargo.toml')
    mkdirSync(path.dirname(manifest), {recursive: true})
    writeFileSync(manifest, '[package]\nname = "tool"\n')
    const id = `path+file://${ws.root}/crates/tool#0.1.0`
    ;(ws.full.packages as unknown[]).push({
      name: 'tool',
      id,
      source: null,
      targets: [{name: 'tool'}],
      manifest_path: manifest
    })
    ;(ws.full.workspace_members as unknown[]).push(id)
    await packagesForPruning(ws.deps)
    await packagesForPruning(ws.deps)
    expect(ws.calls.full).toBe(1)
    writeFileSync(manifest, '[package]\nname = "tool"\n\n[dependencies]\nitoa = "1"\n')

    await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(2)
  })

  it('asks for every package again when a member stops being one under the same lockfile', async () => {
    const ws = workspace()
    const manifest = path.join(ws.root, 'helper', 'Cargo.toml')
    mkdirSync(path.dirname(manifest), {recursive: true})
    writeFileSync(manifest, '[package]\nname = "helper"\n')
    const id = `path+file://${ws.root}/helper#0.1.0`
    const helper = {name: 'helper', id, source: null, targets: [{name: 'helper'}], manifest_path: manifest}
    ;(ws.full.packages as unknown[]).push(helper)
    ;(ws.full.workspace_members as unknown[]).push(id)
    await packagesForPruning(ws.deps)
    // Still a dependency by its path, and so still in the full listing, but
    // no longer in the workspace-only one.
    ;(ws.full.workspace_members as unknown[]).pop()

    const keep = cargoKeepSets(await packagesForPruning(ws.deps))
    await packagesForPruning(ws.deps)

    expect(keep.packages).toContain('helper')
    expect(ws.calls.full).toBe(3)
    expect(existsSync(ws.file)).toBe(false)
  })

  it('keeps no record when a member\'s manifest cannot be read', async () => {
    const ws = workspace()
    ;(ws.full.packages as unknown[])[0] = {
      ...member(ws.root, ['app']),
      manifest_path: path.join(ws.root, 'gone', 'Cargo.toml')
    }

    await packagesForPruning(ws.deps)
    await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(2)
    expect(existsSync(ws.file)).toBe(false)
    await expect(listingInputs(ws.full)).resolves.toBeUndefined()
  })

  it('records the lockfile as the full listing left it', async () => {
    const ws = workspace(null)
    const full = ws.deps.fullMetadata
    ws.deps.fullMetadata = async () => {
      // Cargo writes a missing lockfile while it resolves.
      writeFileSync(path.join(ws.root, 'Cargo.lock'), LOCK)
      return full()
    }

    await packagesForPruning(ws.deps)
    await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(1)
    expect(JSON.parse(readFileSync(ws.file, 'utf8')).inputs).toBe(await listingInputs(ws.full))
  })

  it('keeps no record without a lockfile', async () => {
    const ws = workspace(null)
    mkdirSync(path.dirname(ws.file), {recursive: true})
    writeFileSync(ws.file, '{"version":2,"inputs":"stale","dependencies":[]}')

    await packagesForPruning(ws.deps)
    await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(2)
    expect(existsSync(ws.file)).toBe(false)
  })

  it('keeps no record when a dependency lives in a directory outside the workspace', async () => {
    const ws = workspace()
    await packagesForPruning(ws.deps)
    expect(existsSync(ws.file)).toBe(true)
    const changed = `${LOCK}[[package]]\nname = "local-helper"\n`
    writeFileSync(path.join(ws.root, 'Cargo.lock'), changed)
    ;(ws.full.packages as unknown[]).push({
      name: 'local-helper',
      id: 'path+file:///elsewhere/local-helper#0.1.0',
      source: null,
      targets: [{name: 'local_helper'}]
    })

    const keep = cargoKeepSets(await packagesForPruning(ws.deps))
    await packagesForPruning(ws.deps)

    expect(keep.packages).toContain('local-helper')
    expect(ws.calls.full).toBe(3)
    expect(existsSync(ws.file)).toBe(false)
    expect(dependencyNames(JSON.stringify(ws.full))).toBeUndefined()
  })

  it.each([
    ['is not JSON', () => 'not json'],
    ['has another version', (inputs: string) => JSON.stringify({version: 1, inputs, lockfile: sha256(LOCK), dependencies: []})],
    ['has no dependency list', (inputs: string) => JSON.stringify({version: 2, inputs})],
    [
      'names a target without a name',
      (inputs: string) =>
        JSON.stringify({version: 2, inputs, dependencies: [{name: 'serde', targets: [{}]}]})
    ]
  ])('ignores a record that %s', async (_, content) => {
    const ws = workspace()
    mkdirSync(path.dirname(ws.file), {recursive: true})
    writeFileSync(ws.file, content((await listingInputs(ws.full)) as string))

    const listed = await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(1)
    expect(JSON.parse(listed)).toEqual(ws.full)
    expect(JSON.parse(readFileSync(ws.file, 'utf8')).version).toBe(2)
  })

  it('falls back to the full listing when the workspace cannot be listed alone', async () => {
    const ws = workspace()
    await packagesForPruning(ws.deps)
    ws.deps.workspaceMetadata = async () => {
      throw new Error('cargo exited with code 101')
    }

    const listed = await packagesForPruning(ws.deps)

    expect(ws.calls.full).toBe(2)
    expect(JSON.parse(listed)).toEqual(ws.full)
  })

  it('reports a failing full listing', async () => {
    const ws = workspace()
    ws.deps.fullMetadata = async () => {
      throw new Error('cargo exited with code 101')
    }

    await expect(packagesForPruning(ws.deps)).rejects.toThrow('cargo exited with code 101')
    expect(existsSync(ws.file)).toBe(false)
  })

  it('warns, and still lists the packages, when the record cannot be written', async () => {
    const ws = workspace()
    // A file where the record's directory should be.
    writeFileSync(path.dirname(ws.file), 'in the way')

    const listed = await packagesForPruning(ws.deps)

    expect(JSON.parse(listed)).toEqual(ws.full)
    expect(ws.messages).toHaveLength(1)
    expect(ws.messages[0]).toMatch(/^warning: Could not record the dependencies' names/)
  })
})
