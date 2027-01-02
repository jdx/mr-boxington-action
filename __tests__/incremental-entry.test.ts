import {execFileSync} from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {
  incrementalDirectory,
  incrementalEntryKey,
  incrementalRestoreKeys,
  restoreIncrementalEntry,
  saveIncrementalAfterExactHit,
  saveIncrementalEntry,
  saveWithoutIncremental,
  stateChangedSince
} from '../src/incremental-entry.js'
import {
  findOnPath,
  selectExclusions,
  tarVersion,
  writeTarWrapper,
  type SelectiveRestore
} from '../src/restore-plan.js'
import {SOURCE_TIMES_MANIFEST} from '../src/source-times.js'
import {createHash} from 'node:crypto'

const created: string[] = []
afterEach(() => {
  for (const directory of created.splice(0)) rmSync(directory, {recursive: true, force: true})
})

function scratch(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'mbx-incremental-test-'))
  created.push(directory)
  return directory
}

function write(file: string, text = 'state'): void {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, text)
}

/** A job with an mbx cache directory, and a restored target tree. */
function job() {
  const root = scratch()
  const mbxCache = path.join(root, 'tool', 'mbx-cache')
  const targetDirectory = path.join(root, 'target')
  mkdirSync(mbxCache, {recursive: true})
  mkdirSync(targetDirectory, {recursive: true})
  write(path.join(targetDirectory, SOURCE_TIMES_MANIFEST), 'times')
  return {root, mbxCache, targetDirectory, directory: incrementalDirectory(mbxCache)}
}

function selection(rebuilt: number, wrapper = '/wrapper', manifest = 'times'): SelectiveRestore {
  return {
    selection: {
      ...selectExclusions({version: 1, manifest: '', units: [], state: []}, {files: new Map(), dirs: new Map()}),
      rebuilt
    },
    members: [],
    manifest: createHash('sha256').update(manifest).digest('hex'),
    wrapper: {directory: wrapper, remove: () => {}}
  }
}

function restoreDeps(setup: ReturnType<typeof job>) {
  return {
    mbxCache: setup.mbxCache,
    restoredKey: 'key',
    revision: 'abc123',
    targetDirectory: setup.targetDirectory,
    selective: undefined as SelectiveRestore | undefined,
    env: {PATH: '/usr/bin'} as NodeJS.ProcessEnv,
    restore: vi.fn(async (_paths: string[], key: string, _keys: string[]): Promise<string | undefined> => {
      write(path.join(setup.directory, 'dep-graph.bin'))
      return key
    }),
    info: vi.fn(),
    warn: vi.fn()
  }
}

describe('saving', () => {
  it('leaves the state out of the large entry and puts it back', async () => {
    const setup = job()
    write(path.join(setup.directory, 'a', 'dep-graph.bin'))
    const result = await saveWithoutIncremental({
      mbxCache: setup.mbxCache,
      key: 'key',
      revision: 'abc123',
      parent: setup.root,
      save: async () => {
        expect(existsSync(setup.directory)).toBe(false)
        return 7
      },
      warn: vi.fn()
    })
    expect(result).toEqual({saved: 7, apart: true})
    expect(readFileSync(path.join(setup.directory, 'a', 'dep-graph.bin'), 'utf8')).toBe('state')
    expect(readdirSync(setup.root).filter(name => name.startsWith('mbx-incremental-aside'))).toEqual([])
  })

  it('puts the state back when the save throws', async () => {
    const setup = job()
    write(path.join(setup.directory, 'dep-graph.bin'))
    await expect(
      saveWithoutIncremental({
        mbxCache: setup.mbxCache,
        key: 'key',
        revision: 'abc123',
        parent: setup.root,
        save: async () => {
          throw new Error('upload failed')
        },
        warn: vi.fn()
      })
    ).rejects.toThrow('upload failed')
    expect(existsSync(path.join(setup.directory, 'dep-graph.bin'))).toBe(true)
  })

  it('saves no second entry when there is no state', async () => {
    const setup = job()
    const result = await saveWithoutIncremental({
      mbxCache: setup.mbxCache,
      key: 'key',
      revision: 'abc123',
      parent: setup.root,
      save: async () => 7,
      warn: vi.fn()
    })
    expect(result).toEqual({saved: 7, apart: false})
  })

  it('keeps the state in the large entry when it cannot be moved', async () => {
    const setup = job()
    write(path.join(setup.directory, 'dep-graph.bin'))
    const warn = vi.fn()
    const result = await saveWithoutIncremental({
      mbxCache: setup.mbxCache,
      key: 'key',
      revision: 'abc123',
      parent: path.join(setup.root, 'no-such-directory'),
      save: async () => {
        expect(existsSync(path.join(setup.directory, 'dep-graph.bin'))).toBe(true)
        return 7
      },
      warn
    })
    expect(result).toEqual({saved: 7, apart: false})
    expect(warn).toHaveBeenCalledOnce()
  })

  it('keeps the state in the large entry when its key has no room for a second', async () => {
    const setup = job()
    write(path.join(setup.directory, 'dep-graph.bin'))
    const result = await saveWithoutIncremental({
      mbxCache: setup.mbxCache,
      key: 'k'.repeat(501 - 'abc123'.length),
      revision: 'abc123',
      parent: setup.root,
      save: async () => {
        expect(existsSync(path.join(setup.directory, 'dep-graph.bin'))).toBe(true)
        return 7
      },
      warn: vi.fn()
    })
    expect(result).toEqual({saved: 7, apart: false})
  })

  it('saves the state under the key of the large entry and the revision', async () => {
    const save = vi.fn(async () => 9)
    await saveIncrementalEntry({
      mbxCache: '/cache',
      key: 'key',
      revision: 'abc123',
      save,
      info: vi.fn()
    })
    expect(save).toHaveBeenCalledWith([incrementalDirectory('/cache')], 'key-incremental-abc123')
    expect(incrementalEntryKey('key', 'abc123')).toBe('key-incremental-abc123')
  })

  it('does not fail the job when the state cannot be saved', async () => {
    const info = vi.fn()
    await saveIncrementalEntry({
      mbxCache: '/cache',
      key: 'key',
      revision: 'abc123',
      save: async () => {
        throw new Error('no room')
      },
      info
    })
    expect(info).toHaveBeenCalledWith('Did not save the incremental state: no room')
  })
})

describe('saving after an exact hit on the large entry', () => {
  /** Restores the state from `entry`, then runs the save of the post step. */
  async function afterRestoring(entry: string | undefined, changed: boolean) {
    const setup = job()
    const restore = restoreDeps(setup)
    restore.restore.mockImplementation(async () => {
      if (entry) write(path.join(setup.directory, 'dep-graph.bin'))
      return entry
    })
    let restoredFrom: string | undefined
    await restoreIncrementalEntry({...restore, onRestored: key => (restoredFrom = key)})
    if (changed) write(path.join(setup.directory, 'compiled', 'dep-graph.bin'))
    const deps = {
      mbxCache: setup.mbxCache,
      key: 'key',
      revision: 'abc123',
      restoredFrom,
      prepare: vi.fn(async () => {}),
      unchanged: vi.fn(() => !changed),
      save: vi.fn(async () => 9),
      info: vi.fn()
    }
    await saveIncrementalAfterExactHit(deps)
    return {...deps, directory: setup.directory}
  }

  it.each([
    ['changed', true],
    ['did not change', false]
  ])("packs nothing when this revision's own entry was restored and the state %s", async (_, changed) => {
    const deps = await afterRestoring('key-incremental-abc123', changed)
    expect(deps.prepare).not.toHaveBeenCalled()
    expect(deps.save).not.toHaveBeenCalled()
    expect(deps.info).toHaveBeenCalledOnce()
    expect(deps.info).toHaveBeenCalledWith(
      'Not saving the incremental state: this job restored it from key-incremental-abc123, and GitHub never replaces a cache entry'
    )
  })

  it.each(['key-incremental-older', 'key-incremental', undefined])(
    'saves changed state that was restored from %s',
    async entry => {
      const deps = await afterRestoring(entry, true)
      expect(deps.prepare).toHaveBeenCalledOnce()
      expect(deps.save).toHaveBeenCalledExactlyOnceWith([deps.directory], 'key-incremental-abc123')
    }
  )

  it("does not save another revision's state that did not change", async () => {
    const deps = await afterRestoring('key-incremental-older', false)
    expect(deps.prepare).toHaveBeenCalledOnce()
    expect(deps.save).not.toHaveBeenCalled()
  })
})

describe('the keys the state is restored with', () => {
  it('put entries keyed on a revision before the exact key an earlier version saved', () => {
    // A restore key that matches a key exactly wins over newer entries it is
    // only a prefix of, so the earlier version's key must come last.
    expect(incrementalRestoreKeys('key', 'abc123')).toEqual({
      key: 'key-incremental-abc123',
      restoreKeys: ['key-incremental-', 'key-incremental']
    })
  })

  it("look for the earlier version's key first when this revision's would be too long", () => {
    const key = 'k'.repeat(494)
    expect(incrementalRestoreKeys(key, 'abc123')).toEqual({
      key: `${key}-incremental`,
      restoreKeys: [`${key}-incremental-`]
    })
  })

  it('are none when even the earlier version could not have saved an entry', () => {
    expect(incrementalRestoreKeys('k'.repeat(501), 'abc123')).toBeUndefined()
  })
})

describe('restoring', () => {
  it("restores this revision's state, or the newest beside the restored key, when there is no plan", async () => {
    const setup = job()
    const deps = restoreDeps(setup)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(deps.restore).toHaveBeenCalledWith([setup.directory], 'key-incremental-abc123', [
      'key-incremental-',
      'key-incremental'
    ])
    expect(deps.env.PATH).toBe('/usr/bin')
  })

  it('names the entry it restored, which can be an older revision or an earlier version', async () => {
    const deps = restoreDeps(job())
    deps.restore.mockImplementation(async () => {
      write(path.join(incrementalDirectory(deps.mbxCache), 'dep-graph.bin'))
      return 'key-incremental'
    })
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(deps.info).toHaveBeenCalledWith('Restored the incremental state from key-incremental')
  })

  it('downloads nothing when no workspace unit will be rebuilt', async () => {
    const deps = restoreDeps(job())
    deps.selective = selection(0)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('not-needed')
    expect(deps.restore).not.toHaveBeenCalled()
  })

  it('skips state in a saving job only for the exact key and the tree the plan describes', async () => {
    const idle = {key: 'key', manifest: selection(0).manifest}
    const exact = restoreDeps(job())
    await expect(restoreIncrementalEntry({...exact, idle})).resolves.toBe('not-needed')
    expect(exact.restore).not.toHaveBeenCalled()
    for (const other of [{...idle, key: 'different'}, {...idle, manifest: 'different'}]) {
      const deps = restoreDeps(job())
      await expect(restoreIncrementalEntry({...deps, idle: other})).resolves.toBe('restored')
      expect(deps.restore).toHaveBeenCalledOnce()
    }
  })

  it('restores with the plan wrapper first on PATH when a unit will be rebuilt', async () => {
    const setup = job()
    const deps = restoreDeps(setup)
    deps.selective = selection(1)
    const paths: (string | undefined)[] = []
    deps.restore.mockImplementation(async (_paths, key) => {
      paths.push(deps.env.PATH)
      return key
    })
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(paths).toEqual([`/wrapper${path.delimiter}/usr/bin`])
    expect(deps.env.PATH).toBe('/usr/bin')
  })

  it('ignores a plan recorded for another tree', async () => {
    const deps = restoreDeps(job())
    deps.selective = selection(0, '/wrapper', 'another tree')
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(deps.restore).toHaveBeenCalledOnce()
  })

  it('leaves alone the state an entry saved by an earlier version holds', async () => {
    const setup = job()
    write(path.join(setup.directory, 'dep-graph.bin'))
    const deps = restoreDeps(setup)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('carried')
    expect(deps.restore).not.toHaveBeenCalled()
  })

  it('carries on without a missing or evicted entry', async () => {
    const deps = restoreDeps(job())
    deps.selective = selection(1)
    deps.restore.mockResolvedValue(undefined)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('missing')
    expect(deps.restore).toHaveBeenCalledOnce()
    expect(deps.warn).not.toHaveBeenCalled()
  })

  it('removes a partly restored entry', async () => {
    const setup = job()
    const deps = restoreDeps(setup)
    deps.restore.mockImplementation(async () => {
      write(path.join(setup.directory, 'dep-graph.bin'), 'cut')
      return undefined
    })
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('missing')
    expect(existsSync(setup.directory)).toBe(false)
    expect(deps.warn).toHaveBeenCalledOnce()
  })

  it('tries again whole when the restore with the wrapper fails', async () => {
    const setup = job()
    const deps = restoreDeps(setup)
    deps.selective = selection(1)
    const paths: (string | undefined)[] = []
    deps.restore.mockImplementationOnce(async () => {
      paths.push(deps.env.PATH)
      throw new Error('tar failed')
    })
    deps.restore.mockImplementationOnce(async (_paths, key) => {
      paths.push(deps.env.PATH)
      return key
    })
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(paths).toEqual([`/wrapper${path.delimiter}/usr/bin`, '/usr/bin'])
  })

  it('looks for no second entry under a key too long to have one', async () => {
    const deps = restoreDeps(job())
    deps.restoredKey = 'k'.repeat(501)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('carried')
    expect(deps.restore).not.toHaveBeenCalled()
  })

  it("restores an earlier version's entry when this revision's key would be too long", async () => {
    const setup = job()
    const deps = restoreDeps(setup)
    deps.restoredKey = 'k'.repeat(494)
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(deps.restore).toHaveBeenCalledWith([setup.directory], `${'k'.repeat(494)}-incremental`, [
      `${'k'.repeat(494)}-incremental-`
    ])
  })

  it('never throws', async () => {
    const deps = restoreDeps(job())
    deps.restore.mockRejectedValue(new Error('service down'))
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('missing')
  })
})

describe('telling whether the state changed since it was restored', () => {
  /** A restored state: every file and directory with the time it was saved at. */
  function restored() {
    const setup = job()
    const session = path.join(setup.directory, 'unit', 's-1')
    write(path.join(session, 'dep-graph.bin'))
    const saved = new Date('2026-01-01T00:00:00Z')
    for (const entry of [
      path.join(session, 'dep-graph.bin'),
      session,
      path.join(setup.directory, 'unit'),
      setup.directory
    ]) {
      utimesSync(entry, saved, saved)
    }
    return {...setup, session, restoredAt: Date.parse('2026-06-01T00:00:00Z')}
  }

  it('says no for a state as it was extracted', () => {
    const state = restored()
    expect(stateChangedSince(state.directory, state.restoredAt)).toBe(false)
  })

  it('says yes once a compilation writes a session', () => {
    const state = restored()
    write(path.join(state.directory, 'unit', 's-2', 'dep-graph.bin'))
    expect(stateChangedSince(state.directory, state.restoredAt)).toBe(true)
  })

  it('says yes once a collection removes a session', () => {
    const state = restored()
    rmSync(state.session, {recursive: true})
    expect(stateChangedSince(state.directory, state.restoredAt)).toBe(true)
  })

  it('says yes for a directory it cannot read', () => {
    const state = restored()
    expect(stateChangedSince(path.join(state.root, 'missing'), state.restoredAt)).toBe(true)
  })
})

const tar = findOnPath('tar', process.env.PATH)
const gnuTar = tar && tarVersion(tar).includes('GNU tar') ? tar : undefined

// `@actions/cache` names members relative to the workspace, so the members a
// plan leaves out of the large entry name the same files in the state's entry.
describe.skipIf(!gnuTar)('the state entry with GNU tar', () => {
  it('leaves out the state of crates that will not be compiled', async () => {
    const setup = job()
    const workspace = path.join(setup.root, 'workspace')
    mkdirSync(workspace)
    const compiled = path.join(setup.directory, 'compiled', 'dep-graph.bin')
    const unread = path.join(setup.directory, 'unread', 'dep-graph.bin')
    write(compiled)
    write(unread)
    const archive = path.join(setup.root, 'state.tar')
    const member = (file: string): string => path.relative(workspace, file)
    execFileSync(gnuTar!, ['-cf', archive, '-P', '-C', workspace, member(setup.directory)])
    rmSync(setup.directory, {recursive: true})
    const wrapper = writeTarWrapper(setup.root, gnuTar!, [member(unread)])
    const deps = restoreDeps(setup)
    deps.selective = {...selection(1), wrapper}
    deps.env = {PATH: process.env.PATH}
    deps.restore.mockImplementation(async (_paths, key) => {
      execFileSync('tar', ['-xf', archive, '-P', '-C', workspace], {env: deps.env})
      return key
    })
    await expect(restoreIncrementalEntry(deps)).resolves.toBe('restored')
    expect(existsSync(compiled)).toBe(true)
    expect(existsSync(unread)).toBe(false)
  })
})
