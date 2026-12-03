import {createHash} from 'node:crypto'
import {lstat, readFile, readdir} from 'node:fs/promises'
import path from 'node:path'
import {planFromDirectory} from './warm-plan.js'

/** The directory mbx records page maps in, below its cache directory. */
export const COMPILER_PAGES_DIRECTORY = 'compiler-pages'

const KEY_PREFIX = 'mbx-compiler-pages-v1'

/**
 * The map directory for a job, or undefined when the action cannot name mbx's
 * cache directory without guessing. Only an `MBX_CACHE_DIR` that is set (by the
 * action's `target` payload or by the job) answers; an isolated objects store
 * is the action's own and is deliberately left alone.
 */
export function compilerPagesDirectory(
  env: NodeJS.ProcessEnv,
  isolatedObjectsStore: boolean
): string | undefined {
  const cacheDirectory = env.MBX_CACHE_DIR
  if (isolatedObjectsStore || !cacheDirectory) return undefined
  return path.join(cacheDirectory, COMPILER_PAGES_DIRECTORY)
}

/** The restore prefix for one platform and toolchain. */
export function compilerPagesRestorePrefix(
  platform: string,
  arch: string,
  toolchain: string
): string {
  return `${KEY_PREFIX}-${platform}-${arch}-${toolchain}-`
}

export function compilerPagesKey(prefix: string, contentHash: string): string {
  return `${prefix}${contentHash}`
}

/**
 * A SHA-256 over the sorted relative names and contents of every regular file
 * below `directory`, first 16 hex characters; the empty string when there is
 * no such file.
 */
export async function hashDirectory(directory: string): Promise<string> {
  const files: string[] = []
  async function walk(current: string, prefix: string): Promise<void> {
    let entries
    try {
      entries = await readdir(current, {withFileTypes: true})
    } catch {
      return
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(path.join(current, entry.name), relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  await walk(directory, '')
  if (files.length === 0) return ''
  files.sort()
  const hash = createHash('sha256')
  for (const name of files) {
    hash.update(`${name}\0`)
    hash.update(await readFile(path.join(directory, ...name.split('/'))))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 16)
}

/** Whether the post step should save the map directory. */
export function shouldSaveCompilerPages(
  saveAllowed: boolean,
  currentHash: string,
  restoredHash: string
): boolean {
  return saveAllowed && currentHash !== '' && currentHash !== restoredHash
}

export interface WarmStart {
  /** The hash of the directory as restored, empty when nothing was. */
  restoredHash: string
  /** Bytes the reader was started on, or 0 when it was not started. */
  bytes: number
}

export interface WarmDependencies {
  directory: string
  prefix: string
  sysroot: () => Promise<string>
  restore: (paths: string[], primaryKey: string, restoreKeys: string[]) => Promise<string | undefined>
  /** Starts the detached reader; may throw. */
  spawnReader: (sysroot: string, directory: string) => void
  debug: (message: string) => void
}

/**
 * Restore the map directory and start the detached reader. The sysroot lookup
 * and the restore run together, and the reader starts as soon as both are in.
 * It never rejects: a failure only costs the warm.
 */
export async function startCompilerWarm(deps: WarmDependencies): Promise<WarmStart> {
  let restoredHash = ''
  try {
    const [sysroot, restoredKey] = await Promise.all([
      deps.sysroot().catch(error => {
        deps.debug(`Compiler warm: could not ask rustc for its sysroot: ${String(error)}`)
        return ''
      }),
      deps.restore([deps.directory], deps.prefix, [deps.prefix]).catch(error => {
        deps.debug(`Compiler warm: could not restore the page map: ${String(error)}`)
        return undefined
      })
    ])
    if (restoredKey) restoredHash = await hashDirectory(deps.directory)
    if (!sysroot) return {restoredHash, bytes: 0}
    const plan = planFromDirectory(sysroot, deps.directory)
    if (!plan) return {restoredHash, bytes: 0}
    deps.spawnReader(sysroot, deps.directory)
    return {restoredHash, bytes: plan.bytes}
  } catch (error) {
    deps.debug(`Compiler warm failed: ${String(error)}`)
    return {restoredHash, bytes: 0}
  }
}

export interface SaveDependencies {
  directory: string
  prefix: string
  restoredHash: string
  saveAllowed: boolean
  save: (paths: string[], key: string) => Promise<number>
  info: (message: string) => void
  warn: (message: string) => void
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await lstat(directory)).isDirectory()
  } catch {
    return false
  }
}

/** Save the map directory when it changed since it was restored. Never rejects. */
export async function saveCompilerPages(deps: SaveDependencies): Promise<boolean> {
  try {
    if (!deps.saveAllowed || !(await isDirectory(deps.directory))) return false
    const hash = await hashDirectory(deps.directory)
    if (!shouldSaveCompilerPages(deps.saveAllowed, hash, deps.restoredHash)) return false
    const key = compilerPagesKey(deps.prefix, hash)
    try {
      // `@actions/cache` reports a reserve conflict or an upload problem by
      // logging it and returning -1, so that is a miss, not an error.
      const id = await deps.save([deps.directory], key)
      if (id === -1) {
        deps.info(`Compiler page map ${key} was not saved`)
        return false
      }
      deps.info(`Saved compiler page map ${key}`)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/already exists|reserve/i.test(message)) {
        deps.info(`Compiler page map ${key} is already cached`)
      } else {
        deps.warn(`Could not save the compiler page map: ${message}`)
      }
      return false
    }
  } catch (error) {
    deps.warn(`Could not save the compiler page map: ${String(error)}`)
    return false
  }
}
