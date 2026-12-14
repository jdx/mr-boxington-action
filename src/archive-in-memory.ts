import {mkdtemp, readFile, readdir, rm, statfs} from 'node:fs/promises'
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

/**
 * Left free beside an archive of known size (in kB): 256 MiB. The compiler
 * warm's archive may land in memory at the same time.
 */
export const SPARE_KB = 256 * 1024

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
  /** The bytes free on the filesystem holding `directory`; may throw. */
  freeBytes: (directory: string) => Promise<number>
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
    freeBytes: async directory => {
      const stats = await statfs(directory)
      return stats.bavail * stats.bsize
    },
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
 * Why the archive should not be downloaded into `directory`, or undefined when
 * it fits. tmpfs has a size of its own, often half the machine's memory and
 * far less in a container, so free memory alone does not show that it does.
 * An archive of unknown size needs `MIN_AVAILABLE_KB` free there.
 */
export async function whyNotInMemory(
  directory: string,
  archiveBytes: number | undefined,
  deps: ArchiveInMemoryDependencies
): Promise<string | undefined> {
  let free: number
  try {
    free = await deps.freeBytes(directory)
  } catch (error) {
    deps.debug(`Could not read the free space in ${MEMORY_ROOT}: ${String(error)}`)
    return undefined
  }
  const mib = (bytes: number): string => `${Math.floor(bytes / 1048576)} MiB`
  if (archiveBytes === undefined) {
    if (free >= MIN_AVAILABLE_KB * 1024) return undefined
    return `${MEMORY_ROOT} has only ${mib(free)} free`
  }
  // The archive's pages also have to fit in memory and below any cgroup limit.
  let room = free
  try {
    const available = memAvailableKb(await deps.readMeminfo())
    if (available !== undefined) room = Math.min(room, available * 1024)
  } catch {
    // `archiveMemoryDirectory` already read it once; go by the other figures.
  }
  const headroom = await cgroupHeadroomKb(deps)
  if (headroom !== undefined) room = Math.min(room, headroom * 1024)
  if (archiveBytes + SPARE_KB * 1024 <= room) return undefined
  return `it is ${mib(archiveBytes)} and there is room for ${mib(room)} in ${MEMORY_ROOT}`
}

/**
 * Runs `restore`, downloading the archive into `directory` when there is one
 * and the archive fits. `archiveBytes` finds its size before the download.
 * `@actions/cache` reports a failed download or extraction as a miss, but it
 * only creates its temporary directory after a hit; so a miss that left
 * something in `directory` is retried once with the archive on disk.
 * The compiler warm's restore can leave something there too, so a true miss is
 * sometimes looked up twice.
 */
export async function restoreArchiveInMemory(
  directory: string | undefined,
  restore: () => Promise<string | undefined>,
  deps: ArchiveInMemoryDependencies,
  archiveBytes: () => Promise<number | undefined> = async () => undefined
): Promise<string | undefined> {
  if (!directory) return restore()
  const bytes = await archiveBytes()
  const reason = await whyNotInMemory(directory, bytes, deps)
  if (reason) {
    deps.info(`Downloading the cache archive to disk: ${reason}`)
    return restore()
  }
  const size = bytes === undefined ? '' : `${Math.ceil(bytes / 1048576)} MiB `
  deps.info(`Downloading the ${size}cache archive to memory (${MEMORY_ROOT})`)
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
