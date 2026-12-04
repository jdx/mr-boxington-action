import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises'
import path from 'node:path'

/**
 * `@actions/cache` downloads the archive into a fresh directory below
 * `RUNNER_TEMP` and extracts it from there. On the runner's disk the archive
 * is still in dirty pages when `tar` starts, so the extraction's own writes
 * wait on the kernel's dirty-page limit. Pointing `RUNNER_TEMP` at a private
 * directory on tmpfs for the main restore keeps those bytes off the disk.
 */

/** The tmpfs the archive is downloaded to. */
export const MEMORY_ROOT = '/dev/shm'

/** The least `MemAvailable` (in kB) before the archive is downloaded to memory: 4 GiB. */
export const MIN_AVAILABLE_KB = 4 * 1024 * 1024

export interface ArchiveInMemoryDependencies {
  platform: string
  env: NodeJS.ProcessEnv
  /** Reads `/proc/meminfo`; may throw. */
  readMeminfo: () => Promise<string>
  /** Reads a file such as `/proc/self/cgroup` or a cgroup's `memory.max`; may throw. */
  readFile: (file: string) => Promise<string>
  /** Creates a private directory whose name starts with `prefix`; may throw. */
  mkdtemp: (prefix: string) => Promise<string>
  readdir: (directory: string) => Promise<string[]>
  /** Removes a directory recursively; may throw. */
  remove: (directory: string) => Promise<void>
  info: (message: string) => void
  debug: (message: string) => void
}

export function defaultArchiveInMemoryDependencies(
  info: (message: string) => void,
  debug: (message: string) => void
): ArchiveInMemoryDependencies {
  return {
    platform: process.platform,
    env: process.env,
    readMeminfo: () => readFile('/proc/meminfo', 'utf8'),
    readFile: file => readFile(file, 'utf8'),
    mkdtemp: prefix => mkdtemp(prefix),
    readdir: directory => readdir(directory),
    remove: directory => rm(directory, {recursive: true, force: true}),
    info,
    debug
  }
}

/** The `MemAvailable` figure in kB, or undefined when it is missing. */
export function memAvailableKb(meminfo: string): number | undefined {
  const match = /^MemAvailable:\s*(\d+)\s*kB\s*$/m.exec(meminfo)
  return match ? Number(match[1]) : undefined
}

/**
 * The least memory (in kB) the process's cgroup and its ancestors can still
 * take before one of them hits its `memory.max`, or undefined when none has a
 * limit that can be read. tmpfs pages count against the cgroup that wrote
 * them, so in a container with a memory limit an archive in memory can get
 * the step killed while `MemAvailable` shows the whole host's memory.
 * Without cgroup v2, a limit is not looked for.
 */
export async function cgroupHeadroomKb(
  deps: Pick<ArchiveInMemoryDependencies, 'readFile'>
): Promise<number | undefined> {
  let own: string | undefined
  try {
    own = /^0::(\/.*)$/m.exec(await deps.readFile('/proc/self/cgroup'))?.[1]
  } catch {
    return undefined
  }
  if (own === undefined) return undefined
  const readNumber = async (file: string): Promise<number | undefined> => {
    try {
      const text = (await deps.readFile(file)).trim()
      return /^\d+$/.test(text) ? Number(text) : undefined
    } catch {
      return undefined
    }
  }
  let least: number | undefined
  for (let cgroup = path.posix.normalize(own); ; cgroup = path.posix.dirname(cgroup)) {
    const directory = `/sys/fs/cgroup${cgroup === '/' ? '' : cgroup}`
    const max = await readNumber(`${directory}/memory.max`)
    const current = max === undefined ? undefined : await readNumber(`${directory}/memory.current`)
    if (max !== undefined && current !== undefined) {
      const headroom = Math.max(0, max - current) / 1024
      if (least === undefined || headroom < least) least = headroom
    }
    if (cgroup === '/') return least
  }
}

/**
 * The private directory to download the archive to, or undefined when the
 * archive should go to disk as usual.
 */
export async function archiveMemoryDirectory(
  deps: ArchiveInMemoryDependencies
): Promise<string | undefined> {
  if (deps.platform !== 'linux') {
    deps.debug('Cache archive stays on disk: not Linux')
    return undefined
  }
  let available: number | undefined
  try {
    available = memAvailableKb(await deps.readMeminfo())
  } catch (error) {
    deps.debug(`Cache archive stays on disk: could not read /proc/meminfo: ${String(error)}`)
    return undefined
  }
  if (available === undefined) {
    deps.debug('Cache archive stays on disk: /proc/meminfo reports no MemAvailable')
    return undefined
  }
  if (available < MIN_AVAILABLE_KB) {
    deps.debug(`Cache archive stays on disk: only ${available} kB of memory available`)
    return undefined
  }
  const headroom = await cgroupHeadroomKb(deps)
  if (headroom !== undefined && headroom < MIN_AVAILABLE_KB) {
    deps.debug(
      `Cache archive stays on disk: only ${Math.floor(headroom)} kB below the cgroup's memory limit`
    )
    return undefined
  }
  try {
    return await deps.mkdtemp(path.join(MEMORY_ROOT, 'mbx-cache-archive-'))
  } catch (error) {
    deps.debug(
      `Cache archive stays on disk: could not create a directory in ${MEMORY_ROOT}: ${String(error)}`
    )
    return undefined
  }
}

/** Runs `restore` with `RUNNER_TEMP` pointing at `directory`, then puts it back. */
async function withRunnerTemp<T>(
  env: NodeJS.ProcessEnv,
  directory: string,
  restore: () => Promise<T>
): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(env, 'RUNNER_TEMP')
  const previous = env.RUNNER_TEMP
  env.RUNNER_TEMP = directory
  try {
    return await restore()
  } finally {
    if (had) env.RUNNER_TEMP = previous
    else delete env.RUNNER_TEMP
  }
}

/**
 * Runs `restore`, downloading the archive into `directory` when there is one.
 * `@actions/cache` reports a failed download or extraction as a miss, but it
 * only creates its temporary directory after a hit; so a miss that left
 * something in `directory` is retried once with the archive on disk.
 * The compiler warm's restore can leave something there too, so a true miss is
 * sometimes looked up twice.
 */
export async function restoreArchiveInMemory(
  directory: string | undefined,
  restore: () => Promise<string | undefined>,
  deps: ArchiveInMemoryDependencies
): Promise<string | undefined> {
  if (!directory) return restore()
  deps.info(`Downloading the cache archive to memory (${MEMORY_ROOT})`)
  const restoredKey = await withRunnerTemp(deps.env, directory, restore)
  if (restoredKey) return restoredKey
  let entries: string[]
  try {
    entries = await deps.readdir(directory)
  } catch {
    entries = []
  }
  if (entries.length === 0) return undefined
  deps.info('No cache was restored with the archive in memory; trying once more on disk')
  return restore()
}

/** Removes the directory `archiveMemoryDirectory` created. Never rejects. */
export async function removeArchiveMemoryDirectory(
  directory: string,
  deps: Pick<ArchiveInMemoryDependencies, 'remove' | 'debug'>
): Promise<void> {
  try {
    await deps.remove(directory)
  } catch (error) {
    deps.debug(`Could not remove ${directory}: ${String(error)}`)
  }
}
