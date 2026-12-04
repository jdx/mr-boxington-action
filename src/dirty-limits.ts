/** The ratios the action raises the kernel's dirty-page limits to. */
export const DIRTY_RATIO_TARGETS = {
  'vm.dirty_ratio': 80,
  'vm.dirty_background_ratio': 50
} as const

type RatioName = keyof typeof DIRTY_RATIO_TARGETS

const PROC_FILES = {
  'vm.dirty_background_ratio': '/proc/sys/vm/dirty_background_ratio',
  'vm.dirty_ratio': '/proc/sys/vm/dirty_ratio',
  'vm.dirty_background_bytes': '/proc/sys/vm/dirty_background_bytes',
  'vm.dirty_bytes': '/proc/sys/vm/dirty_bytes'
} as const

type ProcName = keyof typeof PROC_FILES

export interface DirtyLimitDependencies {
  /** The `raise-dirty-page-limits` input. */
  enabled: boolean
  platform: string
  env: NodeJS.ProcessEnv
  readFile: (file: string) => Promise<string>
  /** Runs a command quietly and returns its exit code; may throw. */
  run: (command: string, args: string[]) => Promise<number>
  /** The effective user ID, or undefined where there is none. */
  uid: number | undefined
  info: (message: string) => void
  debug: (message: string) => void
}

function parseCount(text: string): number | undefined {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * Raise the kernel's dirty-page limits on a GitHub-hosted Linux runner, so the
 * cache restore and the build's writes are not held to the disk's write speed
 * once about a gigabyte of written data is waiting to reach it.
 *
 * Only a ratio below its target is raised; byte limits someone configured are
 * respected. It never rejects and never fails the job: a runner that will not
 * let the limits change keeps its own. Returns whether anything was raised.
 *
 * The limits are not restored afterwards, since lowering them mid-job would
 * stall every process with dirty pages until the disk caught up.
 */
export async function raiseDirtyPageLimits(deps: DirtyLimitDependencies): Promise<boolean> {
  if (deps.platform !== 'linux') return false
  if (deps.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    deps.debug("Dirty-page limits: not a GitHub-hosted runner; leaving the kernel's values")
    return false
  }
  // Said only where the action would otherwise have raised them.
  if (!deps.enabled) {
    deps.info("Left the kernel's dirty-page limits alone because raise-dirty-page-limits is false")
    return false
  }

  const current = {} as Record<ProcName, number>
  for (const [name, file] of Object.entries(PROC_FILES) as [ProcName, string][]) {
    let value: number | undefined
    try {
      value = parseCount(await deps.readFile(file))
    } catch (error) {
      deps.debug(`Dirty-page limits: could not read ${file}: ${String(error)}`)
      return false
    }
    if (value === undefined) {
      deps.debug(`Dirty-page limits: could not parse ${file}`)
      return false
    }
    current[name] = value
  }
  if (current['vm.dirty_background_bytes'] !== 0 || current['vm.dirty_bytes'] !== 0) {
    deps.debug('Dirty-page limits: byte limits are configured and override the ratios; leaving them')
    return false
  }

  const raise = (Object.keys(DIRTY_RATIO_TARGETS) as RatioName[]).filter(
    name => current[name] < DIRTY_RATIO_TARGETS[name]
  )
  if (raise.length === 0) {
    deps.debug('Dirty-page limits: already at or above the targets')
    return false
  }

  const settings = raise.map(name => `${name}=${DIRTY_RATIO_TARGETS[name]}`)
  const [command, args] =
    deps.uid === 0
      ? ['sysctl', ['-w', ...settings]]
      : ['sudo', ['-n', 'sysctl', '-w', ...settings]]
  try {
    const exitCode = await deps.run(command, args)
    if (exitCode !== 0) {
      deps.info(
        `Could not raise the kernel's dirty-page limits (${command} exited with code ${exitCode}); keeping the runner's values`
      )
      return false
    }
  } catch (error) {
    deps.info(
      `Could not raise the kernel's dirty-page limits (${String(error)}); keeping the runner's values`
    )
    return false
  }

  // Listed background first, the order the kernel documents them in.
  const changes = (['vm.dirty_background_ratio', 'vm.dirty_ratio'] as RatioName[])
    .filter(name => raise.includes(name))
    .map(name => `${name} ${current[name]} -> ${DIRTY_RATIO_TARGETS[name]}`)
  deps.info(
    `Raised the kernel's dirty-page limits for this job (${changes.join(', ')}) so restoring ` +
      "is not held to the disk's write speed. Set raise-dirty-page-limits: false to keep the runner's values."
  )
  return true
}
