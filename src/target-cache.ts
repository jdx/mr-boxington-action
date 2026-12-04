import {
  chmod,
  copyFile,
  lstat,
  open,
  readdir,
  realpath,
  rm,
  stat,
  truncate,
  utimes
} from 'node:fs/promises'
import path from 'node:path'

const BUILD_SCRIPT_REAL_SUFFIX = '.mbx-real'

interface CargoMetadata {
  packages: {
    name: string
    targets: {name: string}[]
  }[]
}

interface KeepSets {
  packages: Set<string>
  dependencies: Set<string>
  registry: Set<string>
}

/**
 * The `cargo metadata` arguments whose `packages` the keep sets are built
 * from. Without `--all-features` Cargo leaves out optional dependencies that
 * only a non-default feature enables, and a job that builds with such a
 * feature would lose their saved state and compile them again after every
 * restore, along with every crate that depends on them.
 */
export const CARGO_METADATA_ARGS = ['metadata', '--format-version', '1', '--all-features']

function crateName(name: string): string {
  return name.replaceAll('-', '_')
}

export function cargoKeepSets(rawMetadata: string): KeepSets {
  const metadata = JSON.parse(rawMetadata) as CargoMetadata
  const packages = new Set<string>()
  const dependencies = new Set<string>()
  const registry = new Set<string>()
  for (const pkg of metadata.packages) {
    registry.add(pkg.name)
    for (const name of [pkg.name, ...pkg.targets.map(target => target.name)]) {
      packages.add(name)
      packages.add(crateName(name))
      dependencies.add(crateName(name))
      dependencies.add(`lib${crateName(name)}`)
    }
  }
  return {packages, dependencies, registry}
}

export function matchesCargoEntry(name: string, keep: Set<string>): boolean {
  if (keep.has(name)) return true
  const separator = name.lastIndexOf('-')
  return separator > 0 && keep.has(name.slice(0, separator))
}

async function remove(entry: string): Promise<void> {
  await rm(entry, {recursive: true, force: true})
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory()
  } catch {
    return false
  }
}

async function pruneNamedDirectory(directory: string, keep: Set<string>): Promise<void> {
  if (!(await directoryExists(directory))) return
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (!matchesCargoEntry(entry.name, keep)) await remove(path.join(directory, entry.name))
  }
}

async function pruneProfile(directory: string, keep: KeepSets): Promise<void> {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (!['build', '.fingerprint', 'deps', '.mbx-build-script-shims'].includes(entry.name)) {
      await remove(path.join(directory, entry.name))
    }
  }
  await pruneNamedDirectory(path.join(directory, 'build'), keep.packages)
  await pruneNamedDirectory(path.join(directory, '.fingerprint'), keep.packages)
  await pruneNamedDirectory(path.join(directory, 'deps'), keep.dependencies)
}

async function pruneTargetDirectory(directory: string, keep: KeepSets): Promise<void> {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name)
    if (!entry.isDirectory()) {
      if (entry.name !== 'CACHEDIR.TAG') await remove(child)
      continue
    }
    const isProfile = await Promise.all(
      ['build', '.fingerprint', 'deps'].map(marker => directoryExists(path.join(child, marker)))
    )
    if (isProfile.some(Boolean)) await pruneProfile(child, keep)
    else await pruneTargetDirectory(child, keep)
  }
}

async function pruneSparseIndex(
  directory: string,
  keep: Set<string>,
  isRoot = false
): Promise<boolean> {
  let empty = true
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (await pruneSparseIndex(child, keep)) await remove(child)
      else empty = false
    } else if (
      keep.has(entry.name) ||
      (isRoot && ['config.json', 'CACHEDIR.TAG'].includes(entry.name))
    ) {
      empty = false
    } else {
      await remove(child)
    }
  }
  return empty
}

/**
 * Cargo's per-unit build-dir layout keeps each unit's state in
 * `build/<package>/<hash>/fingerprint` instead of a profile-level `.fingerprint`
 * directory, so a populated one marks reusable state the same way.
 */
async function hasUnitFingerprints(buildDirectory: string): Promise<boolean> {
  for (const pkg of await readdir(buildDirectory, {withFileTypes: true})) {
    if (!pkg.isDirectory()) continue
    for (const unit of await readdir(path.join(buildDirectory, pkg.name), {withFileTypes: true})) {
      if (!unit.isDirectory()) continue
      const fingerprint = path.join(buildDirectory, pkg.name, unit.name, 'fingerprint')
      if ((await directoryExists(fingerprint)) && (await readdir(fingerprint)).length > 0) {
        return true
      }
    }
  }
  return false
}

export async function hasReusableCargoTarget(targetDirectory: string): Promise<boolean> {
  if (!(await directoryExists(targetDirectory))) return false
  for (const entry of await readdir(targetDirectory, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue
    const child = path.join(targetDirectory, entry.name)
    if (entry.name === '.fingerprint') {
      if ((await readdir(child)).length > 0) return true
      continue
    }
    if (entry.name === 'build') {
      if (await hasUnitFingerprints(child)) return true
      continue
    }
    if (!['deps', '.mbx-build-script-shims'].includes(entry.name)) {
      if (await hasReusableCargoTarget(child)) return true
    }
  }
  return false
}

async function visitShimDirectories(
  directory: string,
  visitor: (shimDirectory: string) => Promise<void>
): Promise<void> {
  if (!(await directoryExists(directory))) return
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue
    const child = path.join(directory, entry.name)
    if (entry.name === '.mbx-build-script-shims') {
      for (const identity of await readdir(child, {withFileTypes: true})) {
        if (identity.isDirectory()) await visitor(path.join(child, identity.name))
      }
    } else if (!['build', '.fingerprint', 'deps'].includes(entry.name)) {
      await visitShimDirectories(child, visitor)
    }
  }
}

async function visitBuildScriptShims(
  directory: string,
  visitor: (shim: string) => Promise<void>
): Promise<void> {
  if (!(await directoryExists(directory))) return
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name)
    if (entry.isFile() && entry.name.endsWith(BUILD_SCRIPT_REAL_SUFFIX)) {
      await visitor(child.slice(0, -BUILD_SCRIPT_REAL_SUFFIX.length))
    } else if (
      entry.isDirectory() &&
      !['.fingerprint', 'deps', '.mbx-build-script-shims'].includes(entry.name)
    ) {
      await visitBuildScriptShims(child, visitor)
    }
  }
}

async function isShellLauncher(file: string): Promise<boolean> {
  try {
    const handle = await open(file, 'r')
    try {
      const prefix = Buffer.alloc(2)
      const {bytesRead} = await handle.read(prefix, 0, prefix.length, 0)
      return bytesRead === prefix.length && prefix.equals(Buffer.from('#!'))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function cargoBuildScriptAlias(shim: string): string {
  return path.join(path.dirname(shim), process.platform === 'win32' ? 'build-script-build.exe' : 'build-script-build')
}

async function installCachedBinary(source: string, destination: string): Promise<void> {
  await copyFile(source, destination)
  if (process.platform !== 'win32') await chmod(destination, 0o755)
}

/**
 * Remove the mbx executable an earlier version of this action wrote beside a
 * build script it restored. It filled the `build-script-build` alias whether or
 * not the alias existed, and Cargo's per-unit layout, whose executables sit in
 * an `out` directory, has none: every restore added a full copy of mbx per
 * build script, and the next save packed them.
 *
 * Only a regular file with a single name is removed, so an alias Cargo had
 * hard-linked to the build script would be left alone.
 */
async function removeStrayAlias(shim: string): Promise<boolean> {
  if (path.basename(path.dirname(shim)) !== 'out') return false
  const alias = cargoBuildScriptAlias(shim)
  if (alias === shim) return false
  try {
    const metadata = await lstat(alias)
    if (!metadata.isFile() || metadata.nlink !== 1) return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (await isShellLauncher(alias)) return false
  await rm(alias)
  return true
}

export async function dehydrateMbxShimBinaries(targetDirectory: string): Promise<number> {
  let removed = 0
  await visitShimDirectories(targetDirectory, async shimDirectory => {
    const binary = path.join(shimDirectory, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
    try {
      await rm(binary)
      removed += 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  })
  // mbx releases before the shared Unix launcher put a complete mbx binary at
  // every Cargo build-script path. The preserved `.mbx-real` sibling identifies
  // those paths without guessing names. Keep newer tiny shell launchers intact.
  await visitBuildScriptShims(targetDirectory, async shim => {
    if (await removeStrayAlias(shim)) removed += 1
    if (await isShellLauncher(shim)) return
    for (const installed of [shim, cargoBuildScriptAlias(shim)]) {
      try {
        const metadata = await stat(installed)
        if (metadata.size === 0) continue
        await truncate(installed, 0)
        await utimes(installed, metadata.atime, metadata.mtime)
        removed += 1
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  })
  return removed
}

export async function hydrateMbxShimBinaries(
  targetDirectory: string,
  sourceBinary: string
): Promise<number> {
  let hydrated = 0
  await visitShimDirectories(targetDirectory, async shimDirectory => {
    const binary = path.join(shimDirectory, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
    await copyFile(sourceBinary, binary)
    if (process.platform !== 'win32') await chmod(binary, 0o755)
    hydrated += 1
  })
  // The save leaves an emptied file where it omitted a copied mbx executable,
  // so only an empty file is one to fill. A path that is absent was never
  // there: Cargo's per-unit layout has no `build-script-build` alias, and
  // writing mbx to it would put a full copy beside every build script.
  await visitBuildScriptShims(targetDirectory, async shim => {
    for (const installed of [shim, cargoBuildScriptAlias(shim)]) {
      let metadata
      try {
        metadata = await stat(installed)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        continue
      }
      if (metadata.size > 0) continue
      await installCachedBinary(sourceBinary, installed)
      await utimes(installed, metadata.atime, metadata.mtime)
      hydrated += 1
    }
  })
  return hydrated
}

/** Whether `child` names a path strictly below `parent`. */
export function isStrictlyInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

/**
 * Make everything below `directory` removable: owner write and search
 * permission on every directory, and on Windows the write bit on every file,
 * because Windows refuses to delete a read-only file whatever its directory
 * allows. Symbolic links are left alone.
 */
export async function makeTreeRemovable(directory: string, platform: NodeJS.Platform): Promise<void> {
  const mode = (await lstat(directory)).mode
  await chmod(directory, mode | 0o700)
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      await makeTreeRemovable(child, platform)
    } else if (platform === 'win32' && entry.isFile()) {
      const fileMode = (await lstat(child)).mode
      if ((fileMode & 0o200) === 0) await chmod(child, fileMode | 0o200)
    }
  }
}

/**
 * What `mbx gc` needs beside the incremental state to collect a target
 * directory mbx does not manage: the record a wrapped build leaves of where
 * that directory is, and the lease beside it.
 */
export const MBX_TARGET_RECORDS = 'targets'

/**
 * Reduce mbx's cache directory to the learned incremental state the `target`
 * payload carries, removing its object store, generated sources, and
 * records. Returns how many top-level entries were removed.
 *
 * `keep` names further top-level directories to leave, for the pass that runs
 * before `mbx gc`.
 *
 * mbx's store holds read-only directories and files, so they are made
 * removable first. Nothing is touched unless the cache directory is a real
 * directory strictly inside `toolDirectory`, the directory the action created
 * for this payload, both as named and with symbolic links resolved.
 */
export async function reduceMbxCacheToIncremental(
  cacheDirectory: string,
  toolDirectory: string,
  platform: NodeJS.Platform = process.platform,
  keep: readonly string[] = []
): Promise<number> {
  if (!isStrictlyInside(toolDirectory, cacheDirectory)) {
    throw new Error(
      `refusing to prune ${cacheDirectory}: it is not inside the action's tool directory ${toolDirectory}`
    )
  }
  let metadata
  try {
    metadata = await lstat(cacheDirectory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  if (
    !metadata.isDirectory() ||
    !isStrictlyInside(await realpath(toolDirectory), await realpath(cacheDirectory))
  ) {
    throw new Error(
      `refusing to prune ${cacheDirectory}: it is not a directory inside the action's tool directory ${toolDirectory}`
    )
  }
  let removed = 0
  for (const entry of await readdir(cacheDirectory, {withFileTypes: true})) {
    if (entry.isDirectory() && (entry.name === 'incremental' || keep.includes(entry.name))) continue
    const child = path.join(cacheDirectory, entry.name)
    if (entry.isDirectory()) {
      await makeTreeRemovable(child, platform)
    } else if (platform === 'win32' && entry.isFile()) {
      const fileMode = (await lstat(child)).mode
      if ((fileMode & 0o200) === 0) await chmod(child, fileMode | 0o200)
    }
    await remove(child)
    removed += 1
  }
  return removed
}

export interface CarriedStatePreparation {
  /**
   * Reduce the cache directory to its incremental state. Before the
   * collection it also leaves what the collection reads to find the target
   * directory.
   */
  reduce: (pass: 'before-collection' | 'after-collection') => Promise<number>
  /** Run `mbx gc` against the cache directory and return its exit code. */
  collect: () => Promise<number>
  warn: (message: string) => void
}

/**
 * Prepare the carried mbx cache directory for saving: reduce it, let mbx
 * collect incremental state no recent build used and the build units of the
 * target directory nothing will use again, and reduce it again.
 *
 * Reducing first keeps `mbx gc` from walking an object store that is about to
 * be deleted. The second reduction removes the records the collection reads
 * and writes, and anything a background collector the job started wrote
 * meanwhile: `mbx gc` waits for that collector's lock before it runs. A failed
 * or missing `mbx gc` is only a warning, since uncollected state is still
 * valid state.
 */
export async function prepareCarriedIncrementalState({
  reduce,
  collect,
  warn
}: CarriedStatePreparation): Promise<void> {
  await reduce('before-collection')
  try {
    const exitCode = await collect()
    if (exitCode !== 0) {
      warn(`mbx gc exited with code ${exitCode}; saving the incremental state uncollected`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warn(`mbx gc did not run (${message}); saving the incremental state uncollected`)
  }
  await reduce('after-collection')
}

const REGISTRY_DOWNLOAD_DIRECTORIES = ['cache', 'src'] as const

/**
 * The names under each `registry/cache/<index>` and `registry/src/<index>`
 * directory of a Cargo home, keyed by `cache/<index>` or `src/<index>`. A
 * missing directory at any level records nothing.
 */
export type RegistryDownloads = Map<string, Set<string>>

async function namesIn(directory: string): Promise<string[] | undefined> {
  try {
    return await readdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

async function registryIndexDirectories(kindDirectory: string): Promise<string[]> {
  const indexes: string[] = []
  for (const name of (await namesIn(kindDirectory)) ?? []) {
    if (await directoryExists(path.join(kindDirectory, name))) indexes.push(name)
  }
  return indexes
}

export async function snapshotRegistryDownloads(cargoHome: string): Promise<RegistryDownloads> {
  const snapshot: RegistryDownloads = new Map()
  for (const kind of REGISTRY_DOWNLOAD_DIRECTORIES) {
    const kindDirectory = path.join(cargoHome, 'registry', kind)
    for (const index of await registryIndexDirectories(kindDirectory)) {
      snapshot.set(`${kind}/${index}`, new Set((await namesIn(path.join(kindDirectory, index))) ?? []))
    }
  }
  return snapshot
}

async function removeDownloaded(entry: string): Promise<void> {
  // Unpacked sources can be read-only, which would stop their removal.
  if ((await lstat(entry)).isDirectory()) await makeTreeRemovable(entry, process.platform)
  await remove(entry)
}

/**
 * Remove every entry under `registry/cache/<index>` and `registry/src/<index>`
 * that `before` did not record, including whole index directories that did
 * not exist then. Returns how many crates were removed, counting a `.crate`
 * file and its unpacked directory as one.
 */
export async function removeRegistryDownloadsSince(
  cargoHome: string,
  before: RegistryDownloads
): Promise<number> {
  const removed = new Set<string>()
  for (const kind of REGISTRY_DOWNLOAD_DIRECTORIES) {
    const kindDirectory = path.join(cargoHome, 'registry', kind)
    for (const index of await registryIndexDirectories(kindDirectory)) {
      const indexDirectory = path.join(kindDirectory, index)
      const known = before.get(`${kind}/${index}`)
      const added = ((await namesIn(indexDirectory)) ?? []).filter(name => !known?.has(name))
      for (const name of added) {
        removed.add(`${index}/${kind === 'cache' ? name.replace(/\.crate$/, '') : name}`)
      }
      if (!known) {
        await removeDownloaded(indexDirectory)
        continue
      }
      for (const name of added) await removeDownloaded(path.join(indexDirectory, name))
    }
  }
  return removed.size
}

/**
 * The names under `git/db` and the revision names under each
 * `git/checkouts/<name>` of a Cargo home. A missing directory at any level
 * records nothing.
 */
export interface GitDownloads {
  db: Set<string>
  checkouts: Map<string, Set<string>>
}

async function gitCheckoutNames(checkouts: string): Promise<string[]> {
  const names: string[] = []
  for (const name of (await namesIn(checkouts)) ?? []) {
    if (await directoryExists(path.join(checkouts, name))) names.push(name)
  }
  return names
}

export async function snapshotGitDownloads(cargoHome: string): Promise<GitDownloads> {
  const checkouts = path.join(cargoHome, 'git', 'checkouts')
  const snapshot: GitDownloads = {
    db: new Set((await namesIn(path.join(cargoHome, 'git', 'db'))) ?? []),
    checkouts: new Map()
  }
  for (const name of await gitCheckoutNames(checkouts)) {
    snapshot.checkouts.set(name, new Set((await namesIn(path.join(checkouts, name))) ?? []))
  }
  return snapshot
}

/**
 * Remove every `git/db/<name>` and every `git/checkouts/<name>/<rev>` that
 * `before` did not record, including whole `git/checkouts/<name>` directories
 * that did not exist then. A `git/db/<name>` that existed is left alone even if
 * more was fetched into it. Returns how many git sources were removed,
 * counting a database and its checkouts as one.
 */
export async function removeGitDownloadsSince(cargoHome: string, before: GitDownloads): Promise<number> {
  const removed = new Set<string>()
  const db = path.join(cargoHome, 'git', 'db')
  for (const name of (await namesIn(db)) ?? []) {
    if (before.db.has(name)) continue
    removed.add(name)
    await removeDownloaded(path.join(db, name))
  }
  const checkouts = path.join(cargoHome, 'git', 'checkouts')
  for (const name of await gitCheckoutNames(checkouts)) {
    const directory = path.join(checkouts, name)
    const known = before.checkouts.get(name)
    if (!known) {
      removed.add(name)
      await removeDownloaded(directory)
      continue
    }
    for (const revision of (await namesIn(directory)) ?? []) {
      if (known.has(revision)) continue
      removed.add(name)
      await removeDownloaded(path.join(directory, revision))
    }
  }
  return removed.size
}

export async function pruneCargoTargetCache(
  targetDirectory: string,
  cargoHome: string,
  rawMetadata: string
): Promise<void> {
  const keep = cargoKeepSets(rawMetadata)
  if (await directoryExists(targetDirectory)) await pruneTargetDirectory(targetDirectory, keep)

  const indexes = path.join(cargoHome, 'registry', 'index')
  if (!(await directoryExists(indexes))) return
  for (const entry of await readdir(indexes, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue
    const index = path.join(indexes, entry.name)
    if (await directoryExists(path.join(index, '.git'))) {
      await remove(path.join(index, '.cache'))
    } else {
      await pruneSparseIndex(index, keep.registry, true)
    }
  }
}
