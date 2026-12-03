import {mkdir, mkdtemp, readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it, vi} from 'vitest'
import {
  archiveMemoryDirectory,
  type ArchiveInMemoryDependencies,
  defaultArchiveInMemoryDependencies,
  memAvailableKb,
  MIN_AVAILABLE_KB,
  removeArchiveMemoryDirectory,
  restoreArchiveInMemory
} from '../src/archive-in-memory.js'

const PRIVATE = '/dev/shm/mbx-cache-archive-abc123'

function meminfo(availableKb: number): string {
  return [
    'MemTotal:       16384000 kB',
    'MemFree:         1000000 kB',
    `MemAvailable:   ${availableKb} kB`,
    'Buffers:          100000 kB',
    ''
  ].join('\n')
}

function fakeDeps(
  overrides: Partial<ArchiveInMemoryDependencies> = {},
  entries: string[] = []
): ArchiveInMemoryDependencies {
  return {
    platform: 'linux',
    env: {RUNNER_TEMP: '/home/runner/work/_temp'},
    readMeminfo: vi.fn(async () => meminfo(8 * 1024 * 1024)),
    mkdtemp: vi.fn(async (prefix: string) => `${prefix}abc123`),
    readdir: vi.fn(async () => entries),
    remove: vi.fn(async () => {}),
    info: vi.fn(),
    debug: vi.fn(),
    ...overrides
  }
}

/** Runs the whole restore the way index.ts does and records what the restore saw. */
async function run(deps: ArchiveInMemoryDependencies, results: (string | undefined)[]) {
  const seen: (string | undefined)[] = []
  const restore = vi.fn(async () => {
    seen.push(deps.env.RUNNER_TEMP)
    return results.shift()
  })
  const directory = await archiveMemoryDirectory(deps)
  const key = await restoreArchiveInMemory(directory, restore, deps)
  return {directory, key, seen, restore}
}

describe('MemAvailable', () => {
  it('reads the kB figure', () => {
    expect(memAvailableKb(meminfo(5_000_000))).toBe(5_000_000)
  })

  it('is undefined when the line is missing', () => {
    expect(memAvailableKb('MemTotal: 100 kB\nMemFree: 50 kB\n')).toBeUndefined()
    expect(memAvailableKb('')).toBeUndefined()
  })
})

describe('eligibility', () => {
  it('restores as usual off Linux and leaves RUNNER_TEMP alone', async () => {
    const deps = fakeDeps({platform: 'darwin'})
    const {directory, key, seen, restore} = await run(deps, ['k'])
    expect(directory).toBeUndefined()
    expect(key).toBe('k')
    expect(seen).toEqual(['/home/runner/work/_temp'])
    expect(restore).toHaveBeenCalledTimes(1)
    expect(deps.mkdtemp).not.toHaveBeenCalled()
    expect(deps.info).not.toHaveBeenCalled()
    expect(deps.env.RUNNER_TEMP).toBe('/home/runner/work/_temp')
  })

  it('restores as usual when less than 4 GiB is available', async () => {
    const deps = fakeDeps({readMeminfo: async () => meminfo(MIN_AVAILABLE_KB - 1)})
    const {directory, seen} = await run(deps, ['k'])
    expect(directory).toBeUndefined()
    expect(seen).toEqual(['/home/runner/work/_temp'])
    expect(deps.mkdtemp).not.toHaveBeenCalled()
    expect(deps.debug).toHaveBeenCalled()
  })

  it('accepts exactly 4 GiB available', async () => {
    const deps = fakeDeps({readMeminfo: async () => meminfo(MIN_AVAILABLE_KB)})
    expect(await archiveMemoryDirectory(deps)).toBe(PRIVATE)
  })

  it('restores as usual when /proc/meminfo is unreadable or has no MemAvailable', async () => {
    const unreadable = fakeDeps({
      readMeminfo: async () => {
        throw new Error('ENOENT')
      }
    })
    expect(await archiveMemoryDirectory(unreadable)).toBeUndefined()
    const missing = fakeDeps({readMeminfo: async () => 'MemTotal: 16384000 kB\n'})
    expect(await archiveMemoryDirectory(missing)).toBeUndefined()
    expect(unreadable.mkdtemp).not.toHaveBeenCalled()
    expect(missing.mkdtemp).not.toHaveBeenCalled()
  })

  it('restores as usual when the private directory cannot be created', async () => {
    const deps = fakeDeps({
      mkdtemp: async () => {
        throw new Error('EACCES')
      }
    })
    const {directory, key, seen} = await run(deps, ['k'])
    expect(directory).toBeUndefined()
    expect(key).toBe('k')
    expect(seen).toEqual(['/home/runner/work/_temp'])
    expect(deps.env.RUNNER_TEMP).toBe('/home/runner/work/_temp')
  })

  it('asks for a private directory under /dev/shm', async () => {
    const deps = fakeDeps()
    expect(await archiveMemoryDirectory(deps)).toBe(PRIVATE)
    expect(deps.mkdtemp).toHaveBeenCalledWith('/dev/shm/mbx-cache-archive-')
  })
})

describe('restore in memory', () => {
  it('points RUNNER_TEMP at the private directory for the restore and puts it back', async () => {
    const deps = fakeDeps()
    const {directory, key, seen, restore} = await run(deps, ['k'])
    expect(directory).toBe(PRIVATE)
    expect(key).toBe('k')
    expect(seen).toEqual([PRIVATE])
    expect(restore).toHaveBeenCalledTimes(1)
    expect(deps.env.RUNNER_TEMP).toBe('/home/runner/work/_temp')
    expect(deps.info).toHaveBeenCalledWith('Downloading the cache archive to memory (/dev/shm)')
  })

  it('deletes RUNNER_TEMP again when it was unset', async () => {
    const deps = fakeDeps({env: {}})
    const {seen} = await run(deps, ['k'])
    expect(seen).toEqual([PRIVATE])
    expect('RUNNER_TEMP' in deps.env).toBe(false)
  })

  it('puts RUNNER_TEMP back and passes the error on when the restore throws', async () => {
    const deps = fakeDeps()
    const restore = vi.fn(async () => {
      expect(deps.env.RUNNER_TEMP).toBe(PRIVATE)
      throw new Error('validation')
    })
    await expect(restoreArchiveInMemory(PRIVATE, restore, deps)).rejects.toThrow('validation')
    expect(deps.env.RUNNER_TEMP).toBe('/home/runner/work/_temp')
    expect(restore).toHaveBeenCalledTimes(1)
  })

  it('does not retry a miss that left the private directory empty', async () => {
    const deps = fakeDeps({}, [])
    const {key, seen, restore} = await run(deps, [undefined, 'never'])
    expect(key).toBeUndefined()
    expect(seen).toEqual([PRIVATE])
    expect(restore).toHaveBeenCalledTimes(1)
    expect(deps.readdir).toHaveBeenCalledWith(PRIVATE)
  })

  it('retries once on disk when a failed restore left something in the private directory', async () => {
    const deps = fakeDeps({}, ['4f0c3b6e-uuid'])
    const {key, seen, restore} = await run(deps, [undefined, 'k', 'never'])
    expect(key).toBe('k')
    expect(seen).toEqual([PRIVATE, '/home/runner/work/_temp'])
    expect(restore).toHaveBeenCalledTimes(2)
    expect(deps.info).toHaveBeenCalledWith(
      'No cache was restored with the archive in memory; trying once more on disk'
    )
    expect(deps.env.RUNNER_TEMP).toBe('/home/runner/work/_temp')
  })

  it('returns the retry miss as a miss', async () => {
    const deps = fakeDeps({}, ['4f0c3b6e-uuid'])
    const {key, restore} = await run(deps, [undefined, undefined, 'never'])
    expect(key).toBeUndefined()
    expect(restore).toHaveBeenCalledTimes(2)
  })
})

describe('cleanup', () => {
  it('removes exactly the directory it is given', async () => {
    const deps = fakeDeps()
    await removeArchiveMemoryDirectory(PRIVATE, deps)
    expect(deps.remove).toHaveBeenCalledTimes(1)
    expect(deps.remove).toHaveBeenCalledWith(PRIVATE)
  })

  it('swallows a removal error', async () => {
    const deps = fakeDeps({
      remove: async () => {
        throw new Error('EBUSY')
      }
    })
    await expect(removeArchiveMemoryDirectory(PRIVATE, deps)).resolves.toBeUndefined()
    expect(deps.debug).toHaveBeenCalled()
  })

  it('removes the private directory and its contents but not its siblings', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'mbx-archive-in-memory-'))
    const deps = defaultArchiveInMemoryDependencies(vi.fn(), vi.fn())
    const directory = await deps.mkdtemp(path.join(parent, 'mbx-cache-archive-'))
    await mkdir(path.join(directory, 'uuid'))
    await mkdir(path.join(parent, 'sibling'))
    await removeArchiveMemoryDirectory(directory, deps)
    expect(await readdir(parent)).toEqual(['sibling'])
    await removeArchiveMemoryDirectory(directory, deps)
  })
})
