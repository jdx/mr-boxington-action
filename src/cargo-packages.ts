import {createHash} from 'node:crypto'
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'

/**
 * The save step prunes the target directory against the names of every
 * package in the lockfile and of their targets. `cargo metadata` gives them,
 * and to do so it downloads and unpacks every package the lockfile names,
 * including the ones only another platform builds, which the save then
 * removes again.
 *
 * A dependency's names cannot change while the lockfile names the same
 * packages: a registry package is fixed by its checksum and a git one by its
 * commit. So the names are written beside the saved cache with the
 * lockfile's hash, and a later save whose lockfile has that hash asks Cargo
 * only about the workspace's own packages, which needs no download.
 */

/** The file, in the tool directory the cache entry already holds. */
export const DEPENDENCY_NAMES_FILE = 'cargo-dependency-names.json'

const VERSION = 1

interface PackageNames {
  name: string
  targets: {name: string}[]
}

interface DependencyNames {
  version: number
  /** SHA-256 of the `Cargo.lock` the names were read under. */
  lockfile: string
  dependencies: PackageNames[]
}

export interface PackageListDependencies {
  /** Where the dependency names are kept between saves. */
  file: string
  /** `cargo metadata --format-version 1 --no-deps`: the workspace's packages, with no download. */
  workspaceMetadata: () => Promise<string>
  /** `cargo metadata --format-version 1`: every package in the lockfile. */
  fullMetadata: () => Promise<string>
  info: (message: string) => void
  warn: (message: string) => void
}

function isPackageNames(value: unknown): value is PackageNames {
  if (typeof value !== 'object' || value === null) return false
  const {name, targets} = value as {name?: unknown; targets?: unknown}
  return (
    typeof name === 'string' &&
    Array.isArray(targets) &&
    targets.every(
      target =>
        typeof target === 'object' &&
        target !== null &&
        typeof (target as {name?: unknown}).name === 'string'
    )
  )
}

function namesOf(pkg: PackageNames): PackageNames {
  return {name: pkg.name, targets: pkg.targets.map(target => ({name: target.name}))}
}

async function sha256Of(file: string): Promise<string | undefined> {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex')
  } catch {
    return undefined
  }
}

async function lockfileHash(workspaceRoot: unknown): Promise<string | undefined> {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot) return undefined
  return sha256Of(path.join(workspaceRoot, 'Cargo.lock'))
}

/** The names recorded under `lockfile`, or undefined when there are none to trust. */
export async function readDependencyNames(
  file: string,
  lockfile: string
): Promise<PackageNames[] | undefined> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Partial<DependencyNames>
  if (record.version !== VERSION || record.lockfile !== lockfile) return undefined
  if (!Array.isArray(record.dependencies) || !record.dependencies.every(isPackageNames)) {
    return undefined
  }
  return record.dependencies
}

/**
 * The dependencies of a full `cargo metadata` result, or undefined when their
 * names cannot be kept: a package that is neither a workspace member nor from
 * a registry or git lives in a directory, where its targets can change while
 * the lockfile stays the same.
 */
export function dependencyNames(rawMetadata: string): PackageNames[] | undefined {
  const metadata = JSON.parse(rawMetadata) as {
    packages?: unknown
    workspace_members?: unknown
  }
  if (!Array.isArray(metadata.packages) || !Array.isArray(metadata.workspace_members)) {
    return undefined
  }
  const members = new Set(metadata.workspace_members)
  const dependencies: PackageNames[] = []
  for (const pkg of metadata.packages as {id?: unknown; source?: unknown}[]) {
    if (members.has(pkg.id)) continue
    if (typeof pkg.source !== 'string' || !pkg.source || !isPackageNames(pkg)) return undefined
    dependencies.push(namesOf(pkg))
  }
  return dependencies
}

async function recordDependencyNames(
  file: string,
  rawMetadata: string,
  warn: (message: string) => void
): Promise<void> {
  try {
    const dependencies = dependencyNames(rawMetadata)
    // After the full run, which writes the lockfile when it was missing or stale.
    const lockfile = await lockfileHash(
      (JSON.parse(rawMetadata) as {workspace_root?: unknown}).workspace_root
    )
    if (!dependencies || !lockfile) {
      await rm(file, {force: true})
      return
    }
    const record: DependencyNames = {version: VERSION, lockfile, dependencies}
    await mkdir(path.dirname(file), {recursive: true})
    await writeFile(file, JSON.stringify(record))
  } catch (error) {
    warn(`Could not record the dependencies' names for the next save: ${String(error)}`)
  }
}

/**
 * What `cargo metadata` says about the packages to keep in the saved cache, as
 * the JSON it prints: `{packages: [{name, targets: [{name}]}]}`.
 *
 * When the lockfile is the one the recorded names were read under, the
 * workspace's packages come from Cargo and the dependencies from the record.
 * Otherwise, and whenever anything about the record or the workspace is
 * unclear, this is the full `cargo metadata`, whose dependencies are then
 * recorded for the next save.
 */
export async function packagesForPruning(deps: PackageListDependencies): Promise<string> {
  try {
    const workspace = JSON.parse(await deps.workspaceMetadata()) as {
      packages?: unknown
      workspace_root?: unknown
    }
    const lockfile = await lockfileHash(workspace.workspace_root)
    const recorded = lockfile ? await readDependencyNames(deps.file, lockfile) : undefined
    if (recorded && Array.isArray(workspace.packages) && workspace.packages.every(isPackageNames)) {
      deps.info(
        `Cargo.lock is unchanged since an earlier save recorded its ${recorded.length} ` +
          `${recorded.length === 1 ? 'dependency' : 'dependencies'}; not asking Cargo to download every package it names`
      )
      return JSON.stringify({packages: [...workspace.packages.map(namesOf), ...recorded]})
    }
  } catch {
    // The full listing below reports what is wrong, if anything is.
  }
  const metadata = await deps.fullMetadata()
  await recordDependencyNames(deps.file, metadata, deps.warn)
  return metadata
}
