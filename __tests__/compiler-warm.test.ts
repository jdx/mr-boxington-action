import {mkdir, mkdtemp, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it, vi} from 'vitest'
import {
  compilerPagesDirectory,
  compilerPagesKey,
  compilerPagesRestorePrefix,
  hashDirectory,
  saveCompilerPages,
  shouldSaveCompilerPages,
  startCompilerWarm,
  type WarmDependencies
} from '../src/compiler-warm.js'
import {rustcSysrootArgs, toolchainSegment} from '../src/lib.js'
import {reduceMbxCacheToIncremental} from '../src/target-cache.js'
import {
  executePlan,
  isSafeRelativePath,
  MAX_MAP_BYTES,
  mergeRanges,
  parseMap,
  planFromDirectory,
  planWarm,
  selectMap,
  type ParsedMap
} from '../src/warm-plan.js'

const DRIVER = 'librustc_driver-62d0ff9ea62999cc.so'

async function scratch(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'mbx-compiler-warm-'))
}

async function sysrootWith(files: Record<string, number>): Promise<string> {
  const sysroot = await scratch()
  for (const [relative, size] of Object.entries(files)) {
    const file = path.join(sysroot, ...relative.split('/'))
    await mkdir(path.dirname(file), {recursive: true})
    await writeFile(file, Buffer.alloc(size, 7))
  }
  return sysroot
}

function mapText(files: unknown[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({version: 1, driver: DRIVER, files, ...overrides})
}

function parsed(files: unknown[], overrides: Record<string, unknown> = {}): ParsedMap {
  const result = parseMap(mapText(files, overrides))
  if (!result) throw new Error('map did not parse')
  return result
}

describe('keys', () => {
  it('builds the restore prefix and the full key', () => {
    const toolchain = toolchainSegment('rustc 1.91.0')
    const prefix = compilerPagesRestorePrefix('linux', 'x64', toolchain)
    expect(prefix).toBe(`mbx-compiler-pages-v1-linux-x64-${toolchain}-`)
    expect(compilerPagesKey(prefix, '0123456789abcdef')).toBe(`${prefix}0123456789abcdef`)
    expect(compilerPagesKey(prefix, '0123456789abcdef').startsWith(prefix)).toBe(true)
  })

  it('asks the sysroot of the toolchain the identity probe asks', () => {
    expect(rustcSysrootArgs('')).toEqual(['--print', 'sysroot'])
    expect(rustcSysrootArgs('+1.91')).toEqual(['+1.91', '--print', 'sysroot'])
    expect(rustcSysrootArgs(' 1.91 ')).toEqual(['+1.91', '--print', 'sysroot'])
  })

  it('finds the map directory only where the cache directory is known', () => {
    expect(compilerPagesDirectory({MBX_CACHE_DIR: '/t/mbx-cache'}, false)).toBe(
      '/t/mbx-cache/compiler-pages'
    )
    expect(compilerPagesDirectory({}, false)).toBeUndefined()
    expect(compilerPagesDirectory({MBX_CACHE_DIR: '/t/store'}, true)).toBeUndefined()
  })
})

describe('directory content hash', () => {
  it('is empty for a missing or empty directory', async () => {
    const root = await scratch()
    expect(await hashDirectory(path.join(root, 'missing'))).toBe('')
    expect(await hashDirectory(root)).toBe('')
  })

  it('depends on names and contents, not creation order', async () => {
    const a = await scratch()
    const b = await scratch()
    await writeFile(path.join(a, 'one.json'), '1')
    await writeFile(path.join(a, 'two.json'), '2')
    await writeFile(path.join(b, 'two.json'), '2')
    await writeFile(path.join(b, 'one.json'), '1')
    const hash = await hashDirectory(a)
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
    expect(await hashDirectory(b)).toBe(hash)
    await writeFile(path.join(b, 'two.json'), '3')
    expect(await hashDirectory(b)).not.toBe(hash)
    await writeFile(path.join(b, 'two.json'), '2')
    await writeFile(path.join(b, 'renamed.json'), '1')
    expect(await hashDirectory(b)).not.toBe(hash)
  })
})

describe('map validation', () => {
  it('accepts a well-formed version 1 map', () => {
    const result = parsed([{path: `lib/${DRIVER}`, size: 100, ranges: [[0, 50], [90, 10]]}])
    expect(result.invalid).toBe(0)
    expect(result.map.files[0]?.ranges).toEqual([[0, 50], [90, 10]])
  })

  it('rejects a bad version, unparsable text, a bad driver, and an oversized map', () => {
    expect(parseMap(mapText([], {version: 2}))).toBeNull()
    expect(parseMap(mapText([], {version: '1'}))).toBeNull()
    expect(parseMap('not json')).toBeNull()
    expect(parseMap('[]')).toBeNull()
    expect(parseMap(mapText([], {driver: '../x.so'}))).toBeNull()
    expect(parseMap(mapText([], {driver: ''}))).toBeNull()
    expect(parseMap(mapText([], {files: 'x'}))).toBeNull()
    expect(parseMap(mapText([], {pad: 'x'.repeat(MAX_MAP_BYTES)}))).toBeNull()
  })

  it('drops files with unsafe paths', () => {
    for (const bad of ['../etc/passwd', 'lib/../../x', '/etc/passwd', 'lib//x', './x', '', 'lib\\x', 'C:/x']) {
      expect(isSafeRelativePath(bad)).toBe(false)
      expect(parsed([{path: bad, size: 10, ranges: [[0, 1]]}]).invalid).toBe(1)
    }
    expect(isSafeRelativePath('lib/rustlib/x/lib/libstd.rlib')).toBe(true)
  })

  it('drops files with out-of-range or malformed ranges', () => {
    const entry = (ranges: unknown) => ({path: 'lib/a', size: 100, ranges})
    for (const ranges of [[[95, 10]], [[-1, 5]], [[0.5, 5]], [[0]], [[0, 1, 2]], 'x', [['0', 5]]]) {
      const result = parsed([entry(ranges)])
      expect(result.invalid).toBe(1)
      expect(result.map.files).toEqual([])
    }
    expect(parsed([entry([[0, 100]])]).invalid).toBe(0)
  })
})

describe('planning', () => {
  it('skips files that differ in size, are missing, or are not regular files', async () => {
    const sysroot = await sysrootWith({'lib/a': 100, 'lib/b': 100})
    await mkdir(path.join(sysroot, 'lib', 'dir'))
    const plan = planWarm(
      parsed([
        {path: 'lib/a', size: 100, ranges: [[0, 10]]},
        {path: 'lib/b', size: 99, ranges: [[0, 10]]},
        {path: 'lib/missing', size: 100, ranges: [[0, 10]]},
        {path: 'lib/dir', size: 100, ranges: [[0, 10]]},
        {path: '../x', size: 100, ranges: [[0, 10]]}
      ]),
      sysroot
    )
    expect(plan.files.map(file => file.path)).toEqual(['lib/a'])
    expect(plan.skipped).toBe(4)
    expect(plan.bytes).toBe(10)
  })

  it('refuses a symbolic link that leads outside the sysroot but follows one inside', async () => {
    const outside = await sysrootWith({'secret': 64})
    const sysroot = await sysrootWith({'lib/real': 64})
    await symlink(path.join(outside, 'secret'), path.join(sysroot, 'lib', 'escape'))
    await symlink(path.join(sysroot, 'lib', 'real'), path.join(sysroot, 'lib', 'inside'))
    const plan = planWarm(
      parsed([
        {path: 'lib/escape', size: 64, ranges: [[0, 8]]},
        {path: 'lib/inside', size: 64, ranges: [[0, 8]]}
      ]),
      sysroot
    )
    expect(plan.files.map(file => file.path)).toEqual(['lib/inside'])
  })

  it('plans each byte once when a map repeats ranges, files, or links to one file', async () => {
    const sysroot = await sysrootWith({'lib/real': 100})
    await symlink(path.join(sysroot, 'lib', 'real'), path.join(sysroot, 'lib', 'alias'))
    const whole = Array.from({length: 1000}, () => [0, 100])
    const map = parsed([
      {path: 'lib/real', size: 100, ranges: whole},
      {path: 'lib/real', size: 100, ranges: whole},
      {path: 'lib/alias', size: 100, ranges: whole}
    ])
    const plan = planWarm(map, sysroot)
    // Planning leaves the parsed map as it was.
    expect(map.map.files.map(file => file.ranges.length)).toEqual([1000, 1000, 1000])
    expect(plan.files.map(file => file.path)).toEqual(['lib/real'])
    expect(plan.files[0]?.ranges).toEqual([[0, 100]])
    expect(plan.bytes).toBe(100)
    expect(plan.skipped).toBe(0)
  })

  it('merges overlapping and touching ranges and drops empty ones', () => {
    expect(mergeRanges([[50, 10], [0, 20], [10, 15], [25, 5], [70, 0], [90, 10]])).toEqual([
      [0, 30],
      [50, 10],
      [90, 10]
    ])
    expect(mergeRanges([[0, 100], [10, 5]])).toEqual([[0, 100]])
    expect(mergeRanges([])).toEqual([])
  })

  it('reads rustlib first, then the driver, then the rest, keeping map order within each', async () => {
    const sysroot = await sysrootWith({
      'lib/other': 10,
      [`lib/${DRIVER}`]: 10,
      'lib/rustlib/x/lib/libstd.rlib': 10,
      'lib/aaa': 10,
      'lib/rustlib/x/lib/libcore.rlib': 10
    })
    const plan = planWarm(
      parsed(
        [
          'lib/other',
          `lib/${DRIVER}`,
          'lib/rustlib/x/lib/libstd.rlib',
          'lib/aaa',
          'lib/rustlib/x/lib/libcore.rlib'
        ].map(file => ({path: file, size: 10, ranges: [[0, 4]]}))
      ),
      sysroot
    )
    expect(plan.files.map(file => file.path)).toEqual([
      'lib/rustlib/x/lib/libstd.rlib',
      'lib/rustlib/x/lib/libcore.rlib',
      `lib/${DRIVER}`,
      'lib/other',
      'lib/aaa'
    ])
    expect(plan.bytes).toBe(20)
  })
})

describe('choosing the map', () => {
  it('uses the map whose driver exists in the sysroot', async () => {
    const sysroot = await sysrootWith({[`lib/${DRIVER}`]: 100, 'lib/a': 10})
    const directory = await scratch()
    const entry = [{path: 'lib/a', size: 10, ranges: [[0, 10]]}]
    await writeFile(
      path.join(directory, 'librustc_driver-0000000000000000.so-100.json'),
      mapText(entry, {driver: 'librustc_driver-0000000000000000.so'})
    )
    await writeFile(path.join(directory, `${DRIVER}-100.json`), mapText(entry))
    await writeFile(path.join(directory, 'broken.json'), '{')
    await writeFile(path.join(directory, 'ignored.txt'), mapText(entry))
    const selected = selectMap(sysroot, directory)
    expect(path.basename(selected!.file)).toBe(`${DRIVER}-100.json`)
    expect(planFromDirectory(sysroot, directory)?.files).toHaveLength(1)
  })

  it('returns nothing when no driver matches or the directory is missing', async () => {
    const sysroot = await sysrootWith({'lib/a': 10})
    const directory = await scratch()
    await writeFile(path.join(directory, 'm.json'), mapText([]))
    expect(selectMap(sysroot, directory)).toBeNull()
    expect(selectMap(sysroot, path.join(directory, 'missing'))).toBeNull()
    expect(planFromDirectory(sysroot, directory)).toBeNull()
  })

  it('prefers the file named for the driver size over another matching map', async () => {
    const sysroot = await sysrootWith({[`lib/${DRIVER}`]: 100})
    const directory = await scratch()
    await writeFile(path.join(directory, `${DRIVER}-1.json`), mapText([]))
    await writeFile(path.join(directory, `${DRIVER}-100.json`), mapText([]))
    expect(path.basename(selectMap(sysroot, directory)!.file)).toBe(`${DRIVER}-100.json`)
  })
})

describe('reading', () => {
  it('reads every planned range and reports the totals', async () => {
    const sysroot = await sysrootWith({'lib/a': 3 * 1024 * 1024, 'lib/b': 10})
    const plan = planWarm(
      parsed([
        {path: 'lib/a', size: 3 * 1024 * 1024, ranges: [[0, 2 * 1024 * 1024 + 5], [100, 0]]},
        {path: 'lib/b', size: 10, ranges: [[0, 10]]},
        {path: 'lib/gone', size: 10, ranges: [[0, 10]]}
      ]),
      sysroot
    )
    const result = executePlan(plan)
    expect(result).toMatchObject({
      bytes: 2 * 1024 * 1024 + 5 + 10,
      filesRead: 2,
      filesSkipped: 1
    })
  })
})

describe('the post-step decision', () => {
  it('saves only a changed, non-empty directory the policy allows', () => {
    expect(shouldSaveCompilerPages(true, 'aaaa', 'aaaa')).toBe(false)
    expect(shouldSaveCompilerPages(true, 'bbbb', 'aaaa')).toBe(true)
    expect(shouldSaveCompilerPages(true, 'bbbb', '')).toBe(true)
    expect(shouldSaveCompilerPages(true, '', '')).toBe(false)
    expect(shouldSaveCompilerPages(false, 'bbbb', 'aaaa')).toBe(false)
  })

  async function saveWith(options: {
    restoredHash?: string
    saveAllowed?: boolean
    files?: Record<string, string>
    failure?: Error
    result?: number
  }) {
    const directory = path.join(await scratch(), 'compiler-pages')
    if (options.files) {
      await mkdir(directory)
      for (const [name, text] of Object.entries(options.files)) {
        await writeFile(path.join(directory, name), text)
      }
    }
    const save = vi.fn(async (_paths: string[], _key: string) => {
      if (options.failure) throw options.failure
      return options.result ?? 1
    })
    const warn = vi.fn()
    const saved = await saveCompilerPages({
      directory,
      prefix: 'p-',
      restoredHash: options.restoredHash ?? '',
      saveAllowed: options.saveAllowed ?? true,
      save,
      info: () => {},
      warn
    })
    return {saved, save, warn, directory}
  }

  it('does not save an unchanged directory', async () => {
    const first = await saveWith({files: {'m.json': '1'}})
    const hash = (first.save.mock.calls[0]![1] as string).slice('p-'.length)
    const unchanged = await saveWith({files: {'m.json': '1'}, restoredHash: hash})
    expect(unchanged.saved).toBe(false)
    expect(unchanged.save).not.toHaveBeenCalled()
  })

  it('saves a changed directory under the content-hash key', async () => {
    const changed = await saveWith({files: {'m.json': '2'}, restoredHash: 'stale'})
    expect(changed.saved).toBe(true)
    expect(changed.save).toHaveBeenCalledWith(
      [changed.directory],
      `p-${await hashDirectory(changed.directory)}`
    )
  })

  it('does not save when the policy says no, or there is no directory', async () => {
    expect((await saveWith({files: {'m.json': '2'}, saveAllowed: false})).save).not.toHaveBeenCalled()
    expect((await saveWith({})).save).not.toHaveBeenCalled()
  })

  it('treats an existing entry as fine and any other failure as a warning', async () => {
    const exists = await saveWith({
      files: {'m.json': '2'},
      failure: new Error('Unable to reserve cache with key p-x, another job may be creating this cache.')
    })
    expect(exists.saved).toBe(false)
    expect(exists.warn).not.toHaveBeenCalled()
    const reported = await saveWith({files: {'m.json': '2'}, result: -1})
    expect(reported.saved).toBe(false)
    expect(reported.warn).not.toHaveBeenCalled()
    const broken = await saveWith({files: {'m.json': '2'}, failure: new Error('boom')})
    expect(broken.warn).toHaveBeenCalled()
  })
})

describe('starting the warm', () => {
  async function dependencies(overrides: Partial<WarmDependencies> = {}) {
    const sysroot = await sysrootWith({[`lib/${DRIVER}`]: 100, 'lib/a': 50})
    const directory = path.join(await scratch(), 'compiler-pages')
    const restore = vi.fn(async (paths: string[]) => {
      await mkdir(paths[0]!, {recursive: true})
      await writeFile(
        path.join(paths[0]!, `${DRIVER}-100.json`),
        mapText([{path: 'lib/a', size: 50, ranges: [[0, 50]]}])
      )
      return 'mbx-compiler-pages-v1-linux-x64-rust-x-abcdef'
    })
    const spawnReader = vi.fn()
    const deps: WarmDependencies = {
      directory,
      prefix: 'mbx-compiler-pages-v1-linux-x64-rust-x-',
      sysroot: async () => sysroot,
      restore,
      spawnReader,
      debug: () => {},
      ...overrides
    }
    return {deps, restore, spawnReader, sysroot, directory}
  }

  it('restores by prefix, records the restored hash, and starts the reader', async () => {
    const {deps, restore, spawnReader, sysroot, directory} = await dependencies()
    const started = await startCompilerWarm(deps)
    expect(restore).toHaveBeenCalledWith([directory], deps.prefix, [deps.prefix])
    expect(spawnReader).toHaveBeenCalledWith(sysroot, directory)
    expect(started).toEqual({restoredHash: await hashDirectory(directory), bytes: 50})
    expect(started.restoredHash).not.toBe('')
  })

  it('does not wait for the restore before asking for the sysroot', async () => {
    const order: string[] = []
    const {deps} = await dependencies({
      sysroot: async () => {
        order.push('sysroot')
        return ''
      },
      restore: async () => {
        order.push('restore')
        return undefined
      }
    })
    await startCompilerWarm(deps)
    expect(order).toEqual(['sysroot', 'restore'])
  })

  it('starts nothing and records no hash when nothing was restored', async () => {
    const {deps, spawnReader} = await dependencies({restore: async () => undefined})
    expect(await startCompilerWarm(deps)).toEqual({restoredHash: '', bytes: 0})
    expect(spawnReader).not.toHaveBeenCalled()
  })

  it('never rejects, whatever fails', async () => {
    const debug = vi.fn()
    const failing = await dependencies({
      sysroot: async () => {
        throw new Error('no rustc')
      },
      restore: async () => {
        throw new Error('cache down')
      },
      debug
    })
    await expect(startCompilerWarm(failing.deps)).resolves.toEqual({restoredHash: '', bytes: 0})
    expect(debug).toHaveBeenCalledTimes(2)
    const spawning = await dependencies({
      spawnReader: () => {
        throw new Error('spawn failed')
      }
    })
    await expect(startCompilerWarm(spawning.deps)).resolves.toMatchObject({bytes: 0})
  })
})

describe('the target payload', () => {
  it('does not carry the page map directory in the main cache entry', async () => {
    const tool = await scratch()
    const cache = path.join(tool, 'mbx-cache')
    await mkdir(path.join(cache, 'incremental'), {recursive: true})
    await mkdir(path.join(cache, 'compiler-pages'))
    await writeFile(path.join(cache, 'compiler-pages', 'm.json'), '{}')
    await reduceMbxCacheToIncremental(cache, tool)
    const {readdir} = await import('node:fs/promises')
    expect(await readdir(cache)).toEqual(['incremental'])
  })
})
