import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import path from 'node:path'

/**
 * `@actions/cache` compresses the archive with `zstdmt`, which starts one
 * worker for each physical core. A GitHub-hosted Linux runner's four
 * processors are two cores with two threads each, so the save compresses on
 * two workers while the rest of the runner waits for it. A `zstdmt` first on
 * `PATH` that names the worker count uses every processor; the archive is the
 * same size and any zstd reads it.
 */

export interface CompressionWrapper {
  /** The directory to put first on `PATH`. */
  directory: string
  remove: () => void
}

/** zstd's own limit on workers is 200; a runner with more gains nothing from them here. */
const MAX_WORKERS = 64

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Writes a `zstdmt` that runs `zstd` on `processors` workers, or nothing
 * where that would change nothing or cannot be done: off Linux, on one
 * processor, or with no `zstd` to run. Never throws.
 */
export function writeCompressionWrapper(deps: {
  platform: NodeJS.Platform
  /** The processors the step may use. */
  processors: number
  /** The `zstd` on `PATH`, if there is one. */
  zstd: string | undefined
  /** Where the wrapper's directory is made. */
  parent: string
}): CompressionWrapper | undefined {
  const {zstd} = deps
  if (deps.platform !== 'linux' || !zstd) return undefined
  const workers = Math.min(Math.floor(deps.processors), MAX_WORKERS)
  if (!(workers >= 2)) return undefined
  try {
    mkdirSync(deps.parent, {recursive: true})
    const directory = mkdtempSync(path.join(deps.parent, 'mbx-compress-'))
    const script = path.join(directory, 'zstdmt')
    writeFileSync(script, `#!/bin/sh\nexec ${shellQuote(zstd)} -T${workers} "$@"\n`)
    chmodSync(script, 0o755)
    return {
      directory,
      remove: () => {
        try {
          rmSync(directory, {recursive: true, force: true})
        } catch {
          // A temporary directory left behind is not worth a failed job.
        }
      }
    }
  } catch {
    return undefined
  }
}

/**
 * Runs `run` with the wrapper's directory first on `PATH`, and puts `PATH`
 * back and removes the wrapper afterwards. Without a wrapper it only runs `run`.
 */
export async function withCompressionWrapper<T>(
  wrapper: CompressionWrapper | undefined,
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>
): Promise<T> {
  if (!wrapper) return run()
  const searchPath = env.PATH
  env.PATH = `${wrapper.directory}${path.delimiter}${searchPath ?? ''}`
  try {
    return await run()
  } finally {
    if (searchPath === undefined) delete env.PATH
    else env.PATH = searchPath
    wrapper.remove()
  }
}
