import {createHash} from 'node:crypto'
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'

/**
 * The save step prunes the target directory against the names of every
 * package `cargo metadata` lists and of their targets. To list them Cargo
 * downloads and unpacks every package it names, including the ones only
 * another platform builds, which the save then removes again.
 *
 * Which dependencies Cargo lists is decided by the lockfile and by the
 * workspace's own manifests: the lockfile fixes each registry package by its
 * checksum and each git one by its commit, and the manifests say which of
 * them the workspace's packages and default features reach, and which
 * packages are the workspace's. So the dependencies' names are written beside
 * the saved cache with a hash of those files, and a later save that finds the
 * same hash asks Cargo only about the workspace's own packages, which needs
 * no download.
 */

/** The file, in the tool directory the cache entry already holds. */
export const DEPENDENCY_NAMES_FILE = 'cargo-dependency-names.json'

const VERSION = 2

interface PackageNames {
  name: string
  targets: {name: string}[]
}

interface DependencyNames {
  version: number
  /** What the names were read under: see `listingInputs`. */
  inputs: string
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

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * A hash of everything in the workspace that decides which dependencies the
 * full listing names: the lockfile, the workspace's root manifest, every
 * member's manifest, and which packages are members. Undefined when any of
 * them cannot be read, so that nothing is recorded or reused.
 *
 * Both listings give what this reads, so the hash taken beside the full
 * listing and the one taken beside the workspace-only listing agree exactly
 * when those files do.
 */
export async function listingInputs(metadata: unknown): Promise<string | undefined> {
  if (typeof metadata !== 'object' || metadata === null) return undefined
  const {
    packages,
    workspace_members: members,
    workspace_root: root
  } = metadata as {
    packages?: unknown
    workspace_members?: unknown
    workspace_root?: unknown
  }
  if (typeof root !== 'string' || !root || !Array.isArray(packages) || !Array.isArray(members)) {
    return undefined
  }
  const memberIds = new Set<string>()
  for (const member of members) {
    if (typeof member !== 'string') return undefined
    memberIds.add(member)
  }
  const manifests = new Map<string, string>()
  for (const pkg of packages as {id?: unknown; manifest_path?: unknown}[]) {
    const id = pkg?.id
    if (typeof id !== 'string' || !memberIds.has(id)) continue
    if (typeof pkg.manifest_path !== 'string' || !pkg.manifest_path) return undefined
    manifests.set(id, pkg.manifest_path)
  }
  // A member the listing does not describe leaves its manifest unread.
  if (manifests.size !== memberIds.size) return undefined
  try {
    const files = [
      path.join(root, 'Cargo.lock'),
      path.join(root, 'Cargo.toml'),
      ...[...manifests.values()].sort()
    ]
    const contents = await Promise.all(files.map(async file => sha256(await readFile(file))))
    return sha256(
      JSON.stringify({
        members: [...manifests.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        files: files.map((file, index) => [file, contents[index]])
      })
    )
  } catch {
    return undefined
  }
}

/** The names recorded under `inputs`, or undefined when there are none to trust. */
export async function readDependencyNames(
  file: string,
  inputs: string
): Promise<PackageNames[] | undefined> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Partial<DependencyNames>
  if (record.version !== VERSION || record.inputs !== inputs) return undefined
  if (!Array.isArray(record.dependencies) || !record.dependencies.every(isPackageNames)) {
    return undefined
  }
  return record.dependencies
}

/**
 * The dependencies of a full `cargo metadata` result, or undefined when their
 * names cannot be kept: a package that is neither a workspace member nor from
 * a registry or git lives in a directory, where its targets and its own
 * dependencies can change while the files `listingInputs` reads stay the same.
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
    const inputs = dependencies ? await listingInputs(JSON.parse(rawMetadata)) : undefined
    if (!dependencies || !inputs) {
      await rm(file, {force: true})
      return
    }
    const record: DependencyNames = {version: VERSION, inputs, dependencies}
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
 * When the lockfile and the workspace's manifests are the ones the recorded
 * names were read under, the workspace's packages come from Cargo and the
 * dependencies from the record.
 * Otherwise, and whenever anything about the record or the workspace is
 * unclear, this is the full `cargo metadata`, whose dependencies are then
 * recorded for the next save.
 */
export async function packagesForPruning(deps: PackageListDependencies): Promise<string> {
  try {
    const workspace = JSON.parse(await deps.workspaceMetadata()) as {packages?: unknown}
    const inputs = await listingInputs(workspace)
    const recorded = inputs ? await readDependencyNames(deps.file, inputs) : undefined
    if (recorded && Array.isArray(workspace.packages) && workspace.packages.every(isPackageNames)) {
      deps.info(
        `Cargo.lock and the workspace's manifests are unchanged since an earlier save recorded ${recorded.length} ` +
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
