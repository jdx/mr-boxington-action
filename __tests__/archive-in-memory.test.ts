import {mkdir, mkdtemp, readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it, vi} from 'vitest'
import {
  archiveMemoryDirectory,
  type ArchiveInMemoryDependencies,
  cgroupHeadroomKb,
  defaultArchiveInMemoryDependencies,
  memAvailableKb,
  MIN_AVAILABLE_KB,
  removeArchiveMemoryDirectory,
  restoreArchiveInMemory,
  SPARE_KB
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
    readFile: vi.fn(async (file: string) => {
      throw new Error(`ENOENT: ${file}`)
    }),
    mkdtemp: vi.fn(async (prefix: string) => `${prefix}abc123`),
    readdir: vi.fn(async () => entries),
    freeBytes: vi.fn(async () => 8 * 1024 * 1024 * 1024),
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

describe('cgroup memory limit', () => {
  const GIB = 1024 * 1024 * 1024
  /** A `readFile` serving `files`, and failing for any other path. */
  const serving =
    (files: Record<string, string>) =>
    async (file: string): Promise<string> => {
      const text = files[file]
      if (text === undefined) throw new Error(`ENOENT: ${file}`)
      return text
    }
  const own = '0::/system.slice/job.scope\n'

  it('finds no limit without cgroup files', async () => {
    const deps = fakeDeps()
    expect(await cgroupHeadroomKb(deps)).toBeUndefined()
    expect(await archiveMemoryDirectory(deps)).toBe(PRIVATE)
  })

  it('finds no limit under cgroup v1, which has no 0:: line', async () => {
    const deps = fakeDeps({readFile: serving({'/proc/self/cgroup': '4:memory:/docker/abc\n'})})
    expect(await cgroupHeadroomKb(deps)).toBeUndefined()
  })

  it('finds no limit when every memory.max is max', async () => {
    const deps = fakeDeps({
      readFile: serving({
        '/proc/self/cgroup': own,
        '/sys/fs/cgroup/system.slice/job.scope/memory.max': 'max\n',
        '/sys/fs/cgroup/system.slice/job.scope/memory.current': `${GIB}\n`,
        '/sys/fs/cgroup/system.slice/memory.max': 'max\n',
        '/sys/fs/cgroup/system.slice/memory.current': `${GIB}\n`
      })
    })
    expect(await cgroupHeadroomKb(deps)).toBeUndefined()
    expect(await archiveMemoryDirectory(deps)).toBe(PRIVATE)
  })

  it('stays on disk under a tight limit on its own cgroup', async () => {
    const deps = fakeDeps({
      readFile: serving({
        '/proc/self/cgroup': own,
        '/sys/fs/cgroup/system.slice/job.scope/memory.max': `${7 * GIB}\n`,
        '/sys/fs/cgroup/system.slice/job.scope/memory.current': `${4 * GIB}\n`,
        '/sys/fs/cgroup/system.slice/memory.max': 'max\n'
      })
    })
    expect(await cgroupHeadroomKb(deps)).toBe(3 * 1024 * 1024)
    expect(await archiveMemoryDirectory(deps)).toBeUndefined()
    expect(deps.mkdtemp).not.toHaveBeenCalled()
    expect(deps.debug).toHaveBeenCalledWith(
      `Cache archive stays on disk: only ${3 * 1024 * 1024} kB below the cgroup's memory limit`
    )
  })

  it('stays on disk under a tight limit on an ancestor', async () => {
    const deps = fakeDeps({
      readFile: serving({
        '/proc/self/cgroup': own,
        '/sys/fs/cgroup/system.slice/job.scope/memory.max': `${64 * GIB}\n`,
        '/sys/fs/cgroup/system.slice/job.scope/memory.current': `${GIB}\n`,
        '/sys/fs/cgroup/system.slice/memory.max': `${6 * GIB}\n`,
        '/sys/fs/cgroup/system.slice/memory.current': `${3 * GIB}\n`
      })
    })
    expect(await cgroupHeadroomKb(deps)).toBe(3 * 1024 * 1024)
    expect(await archiveMemoryDirectory(deps)).toBeUndefined()
  })

  it('reads the root of a namespaced cgroup and accepts room for 4 GiB', async () => {
    const deps = fakeDeps({
      readFile: serving({
        '/proc/self/cgroup': '0::/\n',
        '/sys/fs/cgroup/memory.max': `${12 * GIB}\n`,
        '/sys/fs/cgroup/memory.current': `${8 * GIB}\n`
      })
    })
    expect(await cgroupHeadroomKb(deps)).toBe(MIN_AVAILABLE_KB)
    expect(await archiveMemoryDirectory(deps)).toBe(PRIVATE)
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

describe('room for the archive', () => {
  const GIB = 1024 * 1024 * 1024
  const SPARE = SPARE_KB * 1024

  async function restoreOf(bytes: number | undefined, deps: ArchiveInMemoryDependencies) {
    const seen: (string | undefined)[] = []
    const key = await restoreArchiveInMemory(
      PRIVATE,
      async () => {
        seen.push(deps.env.RUNNER_TEMP)
        return 'k'
      },
      deps,
      async () => bytes
    )
    expect(key).toBe('k')
    return seen
  }

  it('downloads straight to disk when the archive is larger than /dev/shm', async () => {
    const deps = fakeDeps({
      readMeminfo: async () => meminfo(14 * 1024 * 1024),
      freeBytes: async () => 6.25 * GIB
    })
    expect(await restoreOf(8_600_156_574, deps)).toEqual(['/home/runner/work/_temp'])
    expect(deps.info).toHaveBeenCalledTimes(1)
    expect(deps.info).toHaveBeenCalledWith(
      'Downloading the cache archive to disk: it is 8201 MiB and there is room for 6400 MiB in /dev/shm'
    )
  })

  it('uses memory for an archive that fits with room to spare', async () => {
    const deps = fakeDeps({freeBytes: async () => GIB})
    expect(await restoreOf(GIB - SPARE, deps)).toEqual([PRIVATE])
    expect(deps.info).toHaveBeenCalledWith('Downloading the 768 MiB cache archive to memory (/dev/shm)')
    expect(await restoreOf(GIB - SPARE + 1, deps)).toEqual(['/home/runner/work/_temp'])
  })

  it('uses disk for an archive larger than the available memory', async () => {
    const deps = fakeDeps({freeBytes: async () => 32 * GIB})
    expect(await restoreOf(9 * GIB, deps)).toEqual(['/home/runner/work/_temp'])
  })

  it('uses disk for an archive that would cross a cgroup limit', async () => {
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/\n',
      '/sys/fs/cgroup/memory.max': `${12 * GIB}\n`,
      '/sys/fs/cgroup/memory.current': `${7 * GIB}\n`
    }
    const deps = fakeDeps({readFile: async file => files[file] ?? ''})
    expect(await restoreOf(6 * GIB, deps)).toEqual(['/home/runner/work/_temp'])
  })

  it('needs 4 GiB free in /dev/shm for an archive of unknown size', async () => {
    const roomy = fakeDeps({freeBytes: async () => 4 * GIB})
    expect(await restoreOf(undefined, roomy)).toEqual([PRIVATE])
    const small = fakeDeps({freeBytes: async () => 64 * 1024 * 1024})
    expect(await restoreOf(undefined, small)).toEqual(['/home/runner/work/_temp'])
    expect(small.info).toHaveBeenCalledWith(
      'Downloading the cache archive to disk: /dev/shm has only 64 MiB free'
    )
  })

  it('uses memory when the free space cannot be read', async () => {
    const deps = fakeDeps({
      freeBytes: async () => {
        throw new Error('ENOSYS')
      }
    })
    expect(await restoreOf(GIB, deps)).toEqual([PRIVATE])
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
