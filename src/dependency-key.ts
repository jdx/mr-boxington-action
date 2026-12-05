/**
 * The cache key segment the `target` payload puts where the commit goes: a
 * digest of what decides which dependency builds a job needs.
 *
 * Pushes whose digest matches an entry that already exists restore it as an
 * exact hit, and an exact hit does not save the `target` tree again. So a
 * default branch saves a new one only when Cargo's lock file, a manifest,
 * Cargo's or mbx's workspace configuration, the toolchain file or the build's
 * environment changes. The toolchain itself is already part of the key. The
 * incremental state is keyed on the commit (see `incremental-entry.ts`).
 */
import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import path from 'node:path'

/** Files at the workspace root whose content is part of the digest when they exist. */
export const DEPENDENCY_ROOT_FILES = [
  'Cargo.lock',
  'Cargo.toml',
  '.cargo/config',
  '.cargo/config.toml',
  'rust-toolchain',
  'rust-toolchain.toml',
  '.mbx.toml'
]

/**
 * Environment variables that change what Cargo, rustc or a C compiler
 * produces. The C toolchain variables (compilers, archiver, `ranlib`, the
 * Windows resource compiler and their flags) come in the forms the `cc` crate
 * reads: `CC`, `CC_<target>` and `CC-<target>` (a target triple can hold hyphens and
 * periods), and `HOST_CC` or `TARGET_CC`. Names the action itself exports
 * (`MBX_*`), cosmetic settings and credentials, which can rotate without
 * changing a build, are left out.
 */
export function dependencyEnvironmentName(name: string): boolean {
  if (name.startsWith('CARGO_TERM_') || /(_TOKEN|_SECRET|_PASSWORD)$/.test(name)) return false
  return (
    /^(RUST\w*|CARGO_\w+)$/.test(name) ||
    /^((HOST|TARGET)_)?(CC|CXX|AR|ARFLAGS|RANLIB|RANLIBFLAGS|RC|RCFLAGS|CFLAGS|CXXFLAGS|CPPFLAGS|LDFLAGS)([_-][\w.-]+)?$/.test(name)
  )
}

export interface DependencyKeyOptions {
  cargoWorkspace: string
  env: NodeJS.ProcessEnv
  /** Runs git with the given arguments and returns its standard output. */
  git: (args: string[]) => string
}

export type DependencyKey =
  | {
      /** `deps-` and the first 16 hex digits of the digest. */
      segment: string
      /** The files that went into it, relative to the workspace, sorted. */
      files: string[]
    }
  | {
      /**
       * Why git could not list the workspace's manifests. A digest without
       * them would stay the same when a member's manifest changes, and the
       * stale entry would then be an exact hit, so there is no segment and the
       * key keeps the commit.
       */
      manifestsUnlisted: string
    }

export function dependencyKey(options: DependencyKeyOptions): DependencyKey {
  const files = new Set(
    DEPENDENCY_ROOT_FILES.filter(file => existsSync(path.join(options.cargoWorkspace, file)))
  )
  try {
    const listed = options.git([
      '-C',
      options.cargoWorkspace,
      'ls-files',
      '-z',
      // A workspace member can live in a submodule.
      '--recurse-submodules',
      '--',
      ':(glob)**/Cargo.toml'
    ])
    for (const file of listed.split('\0')) {
      if (file && existsSync(path.join(options.cargoWorkspace, file))) files.add(file)
    }
  } catch (error) {
    return {manifestsUnlisted: error instanceof Error ? error.message : String(error)}
  }
  const sorted = [...files].sort()
  const hash = createHash('sha256')
  for (const file of sorted) {
    const content = readFileSync(path.join(options.cargoWorkspace, file))
    hash.update(`file\0${file}\0${content.length}\0`).update(content)
  }
  const names = Object.keys(options.env).filter(dependencyEnvironmentName).sort()
  for (const name of names) hash.update(`env\0${name}\0${options.env[name] ?? ''}\0`)
  return {segment: `deps-${hash.digest('hex').slice(0, 16)}`, files: sorted}
}
