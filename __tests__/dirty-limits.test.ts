import {describe, expect, it, vi} from 'vitest'
import {raiseDirtyPageLimits, type DirtyLimitDependencies} from '../src/dirty-limits.js'

const RUNNER_DEFAULTS: Record<string, string> = {
  '/proc/sys/vm/dirty_background_ratio': '10\n',
  '/proc/sys/vm/dirty_ratio': '20\n',
  '/proc/sys/vm/dirty_background_bytes': '0\n',
  '/proc/sys/vm/dirty_bytes': '0\n'
}

function dependencies(
  overrides: Partial<DirtyLimitDependencies> = {},
  files: Record<string, string | Error> = {}
) {
  const proc: Record<string, string | Error> = {...RUNNER_DEFAULTS, ...files}
  const readFile = vi.fn(async (file: string) => {
    const value = proc[file]
    if (value === undefined) throw new Error(`ENOENT: ${file}`)
    if (value instanceof Error) throw value
    return value
  })
  const run = vi.fn(async (_command: string, _args: string[]) => 0)
  const info = vi.fn()
  const debug = vi.fn()
  const deps: DirtyLimitDependencies = {
    enabled: true,
    platform: 'linux',
    env: {RUNNER_ENVIRONMENT: 'github-hosted'},
    readFile,
    run,
    uid: 1001,
    info,
    debug,
    ...overrides
  }
  return {deps, readFile, run: (overrides.run as typeof run | undefined) ?? run, info, debug}
}

describe('raising the dirty-page limits', () => {
  it('raises both ratios with sudo on a stock hosted runner and says so once', async () => {
    const {deps, run, info} = dependencies()
    await expect(raiseDirtyPageLimits(deps)).resolves.toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('sudo', [
      '-n',
      'sysctl',
      '-w',
      'vm.dirty_ratio=80',
      'vm.dirty_background_ratio=50'
    ])
    expect(info).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledWith(
      "Raised the kernel's dirty-page limits for this job (vm.dirty_background_ratio 10 -> 50, " +
        "vm.dirty_ratio 20 -> 80) so restoring is not held to the disk's write speed. " +
        "Set raise-dirty-page-limits: false to keep the runner's values."
    )
  })

  it('runs sysctl directly as root', async () => {
    const {deps, run} = dependencies({uid: 0})
    await raiseDirtyPageLimits(deps)
    expect(run).toHaveBeenCalledWith('sysctl', [
      '-w',
      'vm.dirty_ratio=80',
      'vm.dirty_background_ratio=50'
    ])
  })

  it('does nothing when the input is false', async () => {
    const {deps, run, readFile, info} = dependencies({enabled: false})
    await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
    expect(readFile).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]![0]).toMatch(/raise-dirty-page-limits is false/)
  })

  it('says nothing about the input where it would not have raised them', async () => {
    for (const overrides of [
      {enabled: false, platform: 'darwin'},
      {enabled: false, env: {RUNNER_ENVIRONMENT: 'self-hosted'}}
    ]) {
      const {deps, run, info} = dependencies(overrides)
      await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
      expect(run).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
    }
  })

  it('does nothing, silently, off Linux', async () => {
    for (const platform of ['darwin', 'win32']) {
      const {deps, run, readFile, info, debug} = dependencies({platform})
      await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
      expect(readFile).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
      expect(debug).not.toHaveBeenCalled()
    }
  })

  it('leaves self-hosted runners alone', async () => {
    for (const env of [{}, {RUNNER_ENVIRONMENT: 'self-hosted'}]) {
      const {deps, run, readFile, info} = dependencies({env})
      await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
      expect(readFile).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
    }
  })

  it('respects byte limits someone configured', async () => {
    for (const files of <Record<string, string | Error>[]>[
      {'/proc/sys/vm/dirty_bytes': '4294967296\n'},
      {'/proc/sys/vm/dirty_background_bytes': '1073741824\n'}
    ]) {
      const {deps, run, info} = dependencies({}, files)
      await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
      expect(run).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
    }
  })

  it('never lowers limits that are already high', async () => {
    const {deps, run, info} = dependencies(
      {},
      {'/proc/sys/vm/dirty_background_ratio': '60', '/proc/sys/vm/dirty_ratio': '80'}
    )
    await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
  })

  it('raises only the ratio below its target', async () => {
    const background = dependencies({}, {'/proc/sys/vm/dirty_ratio': '90'})
    await raiseDirtyPageLimits(background.deps)
    expect(background.run).toHaveBeenCalledWith('sudo', [
      '-n',
      'sysctl',
      '-w',
      'vm.dirty_background_ratio=50'
    ])
    expect(background.info.mock.calls[0]![0]).toContain('(vm.dirty_background_ratio 10 -> 50)')

    const foreground = dependencies({}, {'/proc/sys/vm/dirty_background_ratio': '50'})
    await raiseDirtyPageLimits(foreground.deps)
    expect(foreground.run).toHaveBeenCalledWith('sudo', ['-n', 'sysctl', '-w', 'vm.dirty_ratio=80'])
    expect(foreground.info.mock.calls[0]![0]).toContain('(vm.dirty_ratio 20 -> 80)')
  })

  it('carries on when the command fails', async () => {
    const {deps, info} = dependencies({run: vi.fn(async () => 1)})
    await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]![0]).toMatch(/^Could not raise .*sudo exited with code 1/)
  })

  it('carries on when the command cannot run', async () => {
    const {deps, info} = dependencies({
      run: vi.fn(async () => {
        throw new Error('Unable to locate executable file: sudo')
      })
    })
    await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]![0]).toMatch(/^Could not raise .*Unable to locate executable file/)
  })

  it('does nothing when a proc file is unreadable or not a count', async () => {
    for (const files of <Record<string, string | Error>[]>[
      {'/proc/sys/vm/dirty_ratio': new Error('EACCES')},
      {'/proc/sys/vm/dirty_bytes': new Error('ENOENT')},
      {'/proc/sys/vm/dirty_ratio': 'twenty'},
      {'/proc/sys/vm/dirty_background_ratio': ''},
      {'/proc/sys/vm/dirty_background_ratio': '-5'},
      {'/proc/sys/vm/dirty_background_bytes': '1.5'}
    ]) {
      const {deps, run, info, debug} = dependencies({}, files)
      await expect(raiseDirtyPageLimits(deps)).resolves.toBe(false)
      expect(run).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
      expect(debug).toHaveBeenCalled()
    }
  })
})
