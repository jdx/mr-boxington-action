import * as cache from '@actions/cache'
import * as core from '@actions/core'
import * as exec from '@actions/exec'
import {context} from '@actions/github'
import * as tc from '@actions/tool-cache'
import {createHash, randomUUID} from 'node:crypto'
import {access, chmod, copyFile, mkdir, readFile, rm, stat} from 'node:fs/promises'
import {spawn} from 'node:child_process'
import {constants, existsSync, readFileSync} from 'node:fs'
import {availableParallelism, homedir, tmpdir} from 'node:os'
import path from 'node:path'
import {dependencyKey} from './dependency-key.js'
import {flushed, runStep} from './exit.js'
import {
  aliasedInput,
  type Backend,
  type BundleForm,
  type GithubCacheMode,
  type TargetModeSettings,
  cacheLinksValue,
  carriedStateCollectionEnv,
  cacheRevision,
  canReuseCachedMbx,
  describeSaveTimes,
  callingCard,
  type CallingCardRow,
  cargoTargetDirectory,
  effectiveRestoreKeys,
  generatedKey,
  generatedRestoreKey,
  githubCacheGeneration,
  githubObjectGcDefault,
  targetShareOutDirDefault,
  githubApiHeaders,
  githubTokenValue,
  incrementalOffExports,
  isEmptyExport,
  mbxReleaseToInstall,
  normalizedVersion,
  parseBackend,
  parseGithubCacheMode,
  parsedMbxVersion,
  primaryCacheKey,
  pullRequestRestoreKey,
  type PullRequestRepositories,
  remoteExports,
  remoteStatus,
  type RemoteStatus,
  hasGithubCacheRuntime,
  requireGithubCacheRuntime,
  releaseTarget,
  rustcIdentityArgs,
  rustcSysrootArgs,
  isSameRepositoryPullRequest,
  savePolicy,
  supportsDirectoryBundle,
  targetModeSettings,
  targetToolDirectory,
  toolchainSegment,
  validateCleanTargetBeforeExport,
  verifiedReleaseAsset,
  type GithubRelease,
  type VerifiedReleaseAsset
} from './lib.js'
import {
  compilerPagesDirectory,
  compilerPagesRestorePrefix,
  saveCompilerPages,
  startCompilerWarm,
  type WarmStart
} from './compiler-warm.js'
import {
  carriedCheckout,
  describeCarried,
  describeCarryPlan,
  finishCarried,
  placeCarried,
  planCarried,
  readCarried,
  writeCarried,
  type CarriedRestore,
  type CarryPlan
} from './carried.js'
import {withCompressionWrapper, writeCompressionWrapper} from './compression-threads.js'
import {raiseDirtyPageLimits} from './dirty-limits.js'
import {
  hasIncrementalEntry,
  incrementalDirectory,
  restoreIncrementalEntry,
  saveIncrementalAfterExactHit,
  saveIncrementalEntry,
  saveWithoutIncremental,
  stateChangedSince
} from './incremental-entry.js'
import {
  PLAN_ERROR,
  describeSelection,
  fileSha256,
  findOnPath,
  idleIncrementalEntry,
  prepareSelectiveRestore,
  recordPlanForSave,
  restoreLeavingOut,
  restorePlanIsRecorded,
  selectiveRestoreApplies,
  writeRestorePlan,
  type RestorePlan,
  type SelectiveRestore
} from './restore-plan.js'
import {
  clearSourceTimesEntry,
  copyManifestToEntry,
  describeRecord,
  describeStamp,
  directoryHasEntries,
  prepareSourceTimes,
  type PreparedSourceTimes,
  recordSourceTimes,
  runGit,
  sourceTimesEntryFile,
  sourceTimesEntryKey,
  sourceTimesEntryRestoreKeys,
  stampSourceTimes
} from './source-times.js'
import {
  archiveMemoryDirectory,
  defaultArchiveInMemoryDependencies,
  removeArchiveMemoryDirectory,
  restoreArchiveInMemory
} from './archive-in-memory.js'
import {
  defaultPrefetchDependencies,
  discardPrefetch,
  restoreFromPrefetch,
  startIncrementalPrefetch
} from './incremental-prefetch.js'
import {
  cacheArchiveBytes,
  type CacheRequest,
  defaultArchiveSizeDependencies
} from './archive-size.js'
import {
  assertObjectsBundleAbsent,
  assertIsolatedObjectsActionStore,
  createObjectsCachePaths,
  importObjectsBundle,
  pathsFromObjectsCacheRoot,
  reportObjectsResourcePhase,
  saveIsolatedObjectsBundle,
  withIsolatedObjectsPostCleanup,
  type ObjectsCachePaths
} from './objects-cache.js'
import {
  describeFallbackFailure,
  describeVolumeFallback,
  fallbackKeyScope,
  isMountedVolume,
  mbxCacheRoot,
  storeContents,
  volumeFacts,
  volumeFallbackDecision,
  type VolumeFacts,
  type VolumeFallbackDecision
} from './volume-fallback.js'
import {
  CARGO_METADATA_ARGS,
  MBX_TARGET_RECORDS,
  dehydrateMbxShimBinaries,
  hasReusableCargoTarget,
  hydrateMbxShimBinaries,
  pruneCargoTargetCache,
  prepareCarriedIncrementalState,
  reduceMbxCacheToIncremental,
  removeGitDownloadsSince,
  removeRegistryDownloadsSince,
  snapshotGitDownloads,
  snapshotRegistryDownloads,
  type GitDownloads,
  type RegistryDownloads
} from './target-cache.js'
import {
  describeSettledUnitUse,
  readUnitUse,
  recordUnitUse,
  removeUnitUse,
  settleUnitUse,
  tracksUnitUse,
  writeUnitUse,
  type UnitUse
} from './unit-use.js'

const POST_STATE = 'mbx-post'
const CACHE_KEY_STATE = 'mbx-cache-key'
const CACHE_HIT_STATE = 'mbx-cache-hit'
const CACHE_ARCHIVE_STATE = 'mbx-cache-archive'
const CACHE_EXPORT_GROUP_STATE = 'mbx-cache-export-group'
const CACHE_PATHS_STATE = 'mbx-cache-paths'
const CACHE_BUNDLE_FORM_STATE = 'mbx-cache-bundle-form'
const CACHE_ISOLATION_ROOT_STATE = 'mbx-cache-isolation-root'
const CLEAN_TARGET_BEFORE_EXPORT_STATE = 'mbx-clean-target-before-export'
const CARGO_WORKSPACE_STATE = 'mbx-cargo-workspace'
const MBX_STATE = 'mbx-bin'
const COMPILER_PAGES_DIRECTORY_STATE = 'mbx-compiler-pages-dir'
const COMPILER_PAGES_PREFIX_STATE = 'mbx-compiler-pages-prefix'
const COMPILER_PAGES_HASH_STATE = 'mbx-compiler-pages-hash'
const COMPILER_WARM_RESULT_STATE = 'mbx-compiler-warm-result'
const TARGET_MBX_CACHE_STATE = 'mbx-target-mbx-cache'
/** When the main step finished restoring the target directory, in milliseconds. */
const TARGET_RESTORED_AT_STATE = 'mbx-target-restored-at'
const SOURCE_TIMES_STATE = 'mbx-source-times'
/** The saved times whose generated files the main step put back and kept. */
const CARRIED_STATE = 'mbx-carried-files'
const SOURCE_TIMES_ENTRY_STATE = 'mbx-source-times-entry'
/** The revision the incremental state's own entry is saved under. */
const INCREMENTAL_REVISION_STATE = 'mbx-incremental-revision'
/** When the main step restored the incremental state's own entry, in milliseconds. */
const INCREMENTAL_RESTORED_AT_STATE = 'mbx-incremental-restored-at'
/** The large entry key the incremental state was restored beside. */
const INCREMENTAL_RESTORED_BESIDE_STATE = 'mbx-incremental-restored-beside'
/** The key of the entry the main step restored the incremental state from. */
const INCREMENTAL_RESTORED_FROM_STATE = 'mbx-incremental-restored-from'
/** How the main step got the incremental state, an `IncrementalRestore`. */
const INCREMENTAL_RESTORE_STATE = 'mbx-incremental-restore'
const CACHE_ARCHIVE_NAME = 'github-actions-cache-v1.tar'
// A directory rather than a tar. `actions/cache` archives whatever path it is
// given, so a tar inside its archive means every byte is written twice on
// restore: once when it unpacks, and again when `mbx cache import` does.
const CACHE_BUNDLE_NAME = 'github-actions-cache-v1'
/** Set when the local backend restored an empty volume from the GitHub Actions cache. */
const VOLUME_FALLBACK_STATE = 'mbx-volume-fallback'

interface MbxInstallation {
  bin: string
  version: string
}

async function leaveCallingCard(note: string, rows: CallingCardRow[]): Promise<void> {
  try {
    await core.summary
      .addDetails(
        '📦 <strong>Mr Boxington inspected the premises.</strong>',
        callingCard(note, rows)
      )
      .write()
  } catch (error) {
    core.debug(`Could not write Mr Boxington's run summary: ${String(error)}`)
  }
}

/**
 * Whether the local backend's fallback applies to mbx's cache directory
 * `store`. The filesystem facts are gathered only when the input allows the
 * fallback, and a directory the filesystem cannot describe is treated as not
 * being on a volume.
 */
function decideVolumeFallback(store: string): VolumeFallbackDecision {
  const enabled = core.getBooleanInput('empty-volume-fallback')
  if (!enabled) return 'disabled'
  let facts: VolumeFacts | undefined
  try {
    facts = volumeFacts(store, homedir())
  } catch (error) {
    core.debug(`Could not tell whether ${store} is on a mounted volume: ${String(error)}`)
  }
  const contents = storeContents(store)
  const runtimeAvailable = hasGithubCacheRuntime()
  const decision = volumeFallbackDecision({
    enabled,
    mountedVolume: facts ? isMountedVolume(facts) : false,
    storeEmpty: contents === 'empty',
    runtimeAvailable
  })
  core.debug(
    `empty-volume-fallback: store ${store}, checked ${facts?.checked ?? 'unknown'}, ` +
      `device ${String(facts?.device ?? 'unknown')}, home device ${String(facts?.homeDevice ?? 'unknown')}, ` +
      `store is a symlink ${facts?.storeIsSymlink ?? 'unknown'}, contents ${contents}, ` +
      `cache runtime ${runtimeAvailable ? 'found' : 'missing'}, decision ${decision}`
  )
  return decision
}

/**
 * Remove the objects bundle from an empty volume's store, which the volume
 * service snapshots. Only a path named as the bundle is removed.
 */
async function removeVolumeBundle(bundle: string): Promise<void> {
  if (!bundle || ![CACHE_BUNDLE_NAME, CACHE_ARCHIVE_NAME].includes(path.basename(bundle))) return
  try {
    await rm(bundle, {recursive: true, force: true})
  } catch (error) {
    core.warning(`Could not remove the mbx objects bundle ${bundle} from the volume: ${String(error)}`)
  }
}

async function capture(command: string, args: string[], cwd?: string): Promise<string> {
  let output = ''
  const exitCode = await exec.exec(command, args, {
    cwd,
    silent: true,
    listeners: {stdout: data => (output += data.toString())}
  })
  if (exitCode !== 0) throw new Error(`${command} exited with code ${exitCode}`)
  return output.trim()
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory()
  } catch {
    return false
  }
}

/**
 * The verbose rustc identity, or null when the toolchain cannot be probed.
 *
 * `toolchain` is the empty string unless the caller named one, in which case
 * that toolchain is asked rather than whichever one `rustc` on `PATH` resolves
 * to.
 */
async function rustcIdentity(toolchain: string): Promise<string | null> {
  try {
    return await capture('rustc', rustcIdentityArgs(toolchain))
  } catch (error) {
    core.debug(`rustc identity probe failed: ${String(error)}`)
    return null
  }
}

/**
 * Start the detached reader that pulls the compiler's pages into memory. It
 * outlives this step, so it is not awaited and its output is discarded.
 */
function spawnWarmReader(sysroot: string, directory: string, resultFile: string): void {
  const reader = path.join(__dirname, 'warm-reader.js')
  const child = spawn(process.execPath, [reader, sysroot, directory, resultFile], {
    detached: true,
    stdio: 'ignore'
  })
  child.on('error', error => core.debug(`Compiler warm reader failed to start: ${String(error)}`))
  child.unref()
}

async function resolveRelease(
  requested: string,
  archiveName: string,
  githubToken: string
): Promise<VerifiedReleaseAsset> {
  const endpoint =
    requested === 'latest'
      ? 'https://api.github.com/repos/jdx/mr-boxington/releases/latest'
      : `https://api.github.com/repos/jdx/mr-boxington/releases/tags/v${encodeURIComponent(requested)}`
  const response = await fetch(endpoint, {
    headers: githubApiHeaders(githubToken),
    redirect: 'error'
  })
  if (!response.ok) {
    throw new Error(`could not resolve mbx ${requested}: GitHub returned ${response.status}`)
  }
  return verifiedReleaseAsset((await response.json()) as GithubRelease, requested, archiveName)
}

async function installMbx(
  requested: string,
  githubToken: string
): Promise<MbxInstallation> {
  const requestedVersion = normalizedVersion(requested)
  const target = releaseTarget(process.platform, process.arch)
  const extension = process.platform === 'win32' ? 'zip' : 'tar.gz'
  const archiveName = `mbx-${target}.${extension}`
  const {version, sha256} = await resolveRelease(requestedVersion, archiveName, githubToken)
  const toolName = `mbx-${sha256}`
  const found = tc.find(toolName, version)
  if (found) {
    core.addPath(found)
    return {bin: path.join(found, process.platform === 'win32' ? 'mbx.exe' : 'mbx'), version}
  }

  const base = `https://github.com/jdx/mr-boxington/releases/download/v${version}`
  const archive = await tc.downloadTool(`${base}/${archiveName}`)
  const actual = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (actual !== sha256) throw new Error(`checksum mismatch for ${archiveName}`)

  const extracted =
    process.platform === 'win32' ? await tc.extractZip(archive) : await tc.extractTar(archive)
  const extractedBin = path.join(extracted, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
  if (process.platform !== 'win32') await chmod(extractedBin, 0o755)
  const rawVersion = await capture(extractedBin, ['--version'])
  const installedVersion = parsedMbxVersion(rawVersion)
  if (!installedVersion) throw new Error(`could not parse mbx version from ${JSON.stringify(rawVersion)}`)
  if (installedVersion !== version) {
    throw new Error(`mbx archive for ${version} contains version ${installedVersion}`)
  }
  const toolDir = await tc.cacheDir(extracted, toolName, installedVersion)
  core.addPath(toolDir)
  return {
    bin: path.join(toolDir, process.platform === 'win32' ? 'mbx.exe' : 'mbx'),
    version: installedVersion
  }
}

async function mbxOnPath(): Promise<MbxInstallation | undefined> {
  try {
    const names =
      process.platform === 'win32'
        ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(extension => `mbx${extension}`)
        : ['mbx']
    let bin = ''
    for (const directory of (process.env.PATH || '').split(path.delimiter)) {
      for (const name of names) {
        const candidate = path.resolve(directory, name)
        try {
          await access(candidate, constants.X_OK)
          bin = candidate
          break
        } catch {}
      }
      if (bin) break
    }
    if (!bin) throw new Error('mbx was not found on PATH')
    const rawVersion = await capture(bin, ['--version'])
    const version = parsedMbxVersion(rawVersion)
    if (!version) throw new Error(`could not parse mbx version from ${JSON.stringify(rawVersion)}`)
    return {bin, version}
  } catch (error) {
    core.debug(`mbx PATH probe failed: ${String(error)}`)
    return undefined
  }
}

async function setupMbx(
  requested: string,
  githubToken: string,
  cachedDirectory = ''
): Promise<MbxInstallation> {
  const found = requested ? undefined : await mbxOnPath()
  const release = mbxReleaseToInstall(requested, Boolean(found))
  if (!release && found) {
    core.info(`Using mbx ${found.version} from PATH`)
    return found
  }
  if (cachedDirectory && release && release !== 'latest') {
    const cached = path.join(cachedDirectory, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
    try {
      await access(cached, constants.X_OK)
      const version = parsedMbxVersion(await capture(cached, ['--version']))
      if (version && canReuseCachedMbx(release, version)) {
        core.info(`Using mbx ${version} from the restored target cache`)
        core.addPath(cachedDirectory)
        return {bin: cached, version}
      }
      core.debug(`Ignoring cached mbx ${version ?? 'with an unknown version'}; ${release} was requested`)
    } catch (error) {
      core.debug(`Cached mbx probe failed: ${String(error)}`)
    }
  }
  return installMbx(release ?? 'latest', githubToken)
}

async function stageTargetCacheMbx(
  installed: MbxInstallation,
  directory: string
): Promise<MbxInstallation> {
  const bin = path.join(directory, process.platform === 'win32' ? 'mbx.exe' : 'mbx')
  if (path.resolve(installed.bin) !== path.resolve(bin)) {
    await mkdir(directory, {recursive: true})
    await copyFile(installed.bin, bin)
    if (process.platform !== 'win32') await chmod(bin, 0o755)
  }
  core.addPath(directory)
  return {...installed, bin}
}

/**
 * Export the remote settings the inputs name, then ask mbx what it resolved.
 *
 * Inputs win over the environment, but a setting without an input is left as
 * an earlier step exported it. mbx's own report decides whether that adds up
 * to a usable remote, since only mbx knows every place a URL can come from.
 */
async function configureRemote(mbx: string): Promise<RemoteStatus> {
  const variables = remoteExports({
    url: aliasedInput('remote-url', core.getInput('remote-url'), 'server-url', core.getInput('server-url')),
    namespace: core.getInput('namespace'),
    token: core.getInput('token'),
    tokenFile: core.getInput('token-file'),
    oidcAudience: core.getInput('oidc-audience'),
    mode: aliasedInput(
      'remote-mode',
      core.getInput('remote-mode'),
      'server-mode',
      core.getInput('server-mode')
    )
  })
  if (variables.MBX_REMOTE_TOKEN) core.setSecret(variables.MBX_REMOTE_TOKEN)
  for (const [name, value] of Object.entries(variables)) core.exportVariable(name, value)

  let report = ''
  let spawnError = ''
  try {
    await exec.exec(mbx, ['doctor', '--json'], {
      ignoreReturnCode: true,
      silent: true,
      listeners: {stdout: data => (report += data.toString())}
    })
  } catch (error) {
    spawnError = String(error)
  }
  // A doctor that never started says why in the one warning the unknown state
  // already produces, rather than in a debug line nobody sees.
  const status = spawnError
    ? {state: 'unknown' as const, detail: `mbx doctor could not run: ${spawnError}`}
    : remoteStatus(report)
  switch (status.state) {
    case 'missing':
      throw new Error(
        'The remote backend found no remote cache to use. Set the remote-url and namespace ' +
          'inputs, export MBX_REMOTE_URL and MBX_REMOTE_NAMESPACE in an earlier step, or ' +
          "configure [remote] in mbx's user config file."
      )
    case 'invalid':
      throw new Error(`mbx rejects the remote cache configuration: ${status.detail}`)
    case 'unreachable':
      core.warning(`mbx could not reach the remote cache: ${status.detail}`)
      break
    case 'unknown':
      core.warning(`Could not confirm the remote cache configuration: ${status.detail}`)
      break
    case 'ready':
      core.info(`Remote cache: ${status.detail}`)
      break
  }
  return status
}

/**
 * The dependency digest that replaces the commit in the generated key of the
 * `target` payload, logged with what went into it.
 */
function describedDependencyKey(cargoWorkspace: string): string | undefined {
  const key = dependencyKey({cargoWorkspace, env: process.env, git: runGit})
  if ('manifestsUnlisted' in key) {
    core.warning(
      `Could not list the workspace's Cargo.toml files with git ` +
        `(${key.manifestsUnlisted}); keying the cache on the commit instead`
    )
    return undefined
  }
  core.info(
    `Keying the cache on dependencies (${key.segment}): ${key.files.length} files ` +
      `(${key.files.join(', ') || 'none'}) and the build's environment`
  )
  return key.segment
}

async function main(): Promise<void> {
  const backend = parseBackend(core.getInput('backend'))
  const requestedCacheMode = parseGithubCacheMode(core.getInput('github-cache-mode'))
  const isolateObjectsCache = core.getBooleanInput('isolate-objects-cache')
  const cleanTargetBeforeExport = core.getBooleanInput('clean-target-before-export')
  validateCleanTargetBeforeExport(cleanTargetBeforeExport, isolateObjectsCache)
  if (isolateObjectsCache && (backend !== 'github' || requestedCacheMode !== 'objects')) {
    throw new Error('isolate-objects-cache requires backend github and github-cache-mode objects')
  }
  // Before anything is downloaded or restored, and before any backend returns
  // early: mbx's own download and the build's writes benefit too.
  await raiseDirtyPageLimits({
    enabled: core.getBooleanInput('raise-dirty-page-limits'),
    platform: process.platform,
    env: process.env,
    readFile: file => readFile(file, 'utf8'),
    run: (command, args) => exec.exec(command, args, {silent: true, ignoreReturnCode: true}),
    uid: process.getuid?.(),
    info: message => core.info(message),
    debug: message => core.debug(message)
  })
  const targetCache = backend === 'github' && requestedCacheMode === 'target'
  if (backend === 'github') requireGithubCacheRuntime()
  const gcAuto = githubObjectGcDefault(backend, requestedCacheMode)
  if (gcAuto !== undefined) {
    core.exportVariable('MBX_GC_AUTO', gcAuto)
    core.info('Disabled automatic mbx cache GC for this GitHub-hosted object-cache job')
  }
  const shareOutDir = targetShareOutDirDefault(backend, requestedCacheMode)
  if (shareOutDir !== undefined) core.exportVariable('MBX_SHARE_OUT_DIR', shareOutDir)
  const githubToken = githubTokenValue(core.getInput('github-token'))
  if (githubToken) core.setSecret(githubToken)
  let installed = targetCache ? undefined : await setupMbx(core.getInput('version'), githubToken)
  const toolDirectory = targetToolDirectory(process.env, homedir())
  const incremental = core.getBooleanInput('incremental')
  const targetSettings = targetCache
    ? targetModeSettings(
        toolDirectory,
        core.getInput('cache-links'),
        process.platform,
        process.env,
        incremental
      )
    : undefined
  if (targetSettings) {
    for (const [name, value] of targetSettings.exports) core.exportVariable(name, value)
    if (targetSettings.skipped) {
      core.info(
        `Not carrying mbx incremental state in the target cache: ${targetSettings.skipped}`
      )
    }
  } else {
    const cacheLinks = cacheLinksValue(core.getInput('cache-links'), process.platform)
    if (cacheLinks !== undefined) core.exportVariable('MBX_CACHE_LINKS', cacheLinks)
    if (!incremental) {
      for (const [name, value] of incrementalOffExports(process.env)) core.exportVariable(name, value)
      core.info('Workspace crates keep no incremental state: the incremental input is false')
    }
  }

  if (backend === 'local') {
    if (!installed) throw new Error('mbx setup did not complete')
    const cacheDir = await capture(installed.bin, ['cache', 'dir'])
    // Before anything below creates a directory in the store.
    const volumeStore = mbxCacheRoot(cacheDir)
    const decision = decideVolumeFallback(volumeStore)
    const described = describeVolumeFallback(decision, volumeStore)
    if (described) core.info(described)
    core.exportVariable('MBX_REMOTE_URL', '')
    if (decision !== 'apply') return finishPlainLocal(installed, cacheDir)
    try {
      await runCacheBackend({
        backend,
        requestedCacheMode,
        installed,
        isolateObjectsCache,
        cleanTargetBeforeExport,
        targetCache,
        targetSettings,
        githubToken,
        toolDirectory,
        volumeFallback: true,
        volumeStore
      })
    } catch (error) {
      // Whatever failed before the restore, or after it outside the restore
      // and import, which only warn: the job goes on as plain local would.
      core.warning(describeFallbackFailure('prepare', error, volumeStore))
      core.saveState(VOLUME_FALLBACK_STATE, '')
      for (const name of [CACHE_BUNDLE_NAME, CACHE_ARCHIVE_NAME]) {
        await removeVolumeBundle(path.join(cacheDir, name))
      }
      await finishPlainLocal(installed, cacheDir)
    }
    return
  }

  if (backend === 'remote') {
    if (!installed) throw new Error('mbx setup did not complete')
    core.info(`Set up mbx ${installed.version}`)
    core.setOutput('mbx-version', installed.version)
    core.setOutput('volume-fallback', 'false')
    core.saveState(POST_STATE, backend)
    core.saveState(MBX_STATE, installed.bin)
    const remote = await configureRemote(installed.bin)
    await leaveCallingCard('I have made the necessary arrangements.', [
      {label: 'mbx', value: installed.version},
      {label: 'Backend', value: 'remote cache'},
      {label: 'Remote', value: remote.detail},
      ...(remote.policy ? [{label: 'Mode', value: remote.policy}] : [])
    ])
    return
  }

  await runCacheBackend({
    backend,
    requestedCacheMode,
    installed,
    isolateObjectsCache,
    cleanTargetBeforeExport,
    targetCache,
    targetSettings,
    githubToken,
    toolDirectory,
    volumeFallback: false,
    volumeStore: ''
  })
}

/** What `main` settled before the GitHub cache backend, or a local fallback to it, runs. */
interface CacheBackendSetup {
  backend: Backend
  requestedCacheMode: GithubCacheMode
  installed?: MbxInstallation
  isolateObjectsCache: boolean
  cleanTargetBeforeExport: boolean
  targetCache: boolean
  targetSettings?: TargetModeSettings
  githubToken: string
  toolDirectory: string
  /** Whether this is the local backend's fallback for an empty volume. */
  volumeFallback: boolean
  /** mbx's cache directory on that volume; empty otherwise. */
  volumeStore: string
}

/** What plain `local` does once mbx is installed: keep everything on the premises. */
async function finishPlainLocal(installed: MbxInstallation, cacheDir: string): Promise<void> {
  core.info(`Set up mbx ${installed.version}`)
  core.setOutput('mbx-version', installed.version)
  core.setOutput('volume-fallback', 'false')
  core.saveState(POST_STATE, 'local')
  core.saveState(MBX_STATE, installed.bin)
  await mkdir(cacheDir, {recursive: true})
  await leaveCallingCard('Everything is being kept on the premises.', [
    {label: 'mbx', value: installed.version},
    {label: 'Backend', value: 'local filesystem'},
    {label: 'Cache', value: cacheDir}
  ])
}

/** Restore, import and record the GitHub Actions cache for the post step. */
async function runCacheBackend(setup: CacheBackendSetup): Promise<void> {
  const {
    backend,
    requestedCacheMode,
    isolateObjectsCache,
    cleanTargetBeforeExport,
    targetCache,
    targetSettings,
    githubToken,
    toolDirectory,
    volumeFallback,
    volumeStore
  } = setup
  let installed = setup.installed
  // An empty volume's fallback is always the non-isolated objects payload:
  // the target payload keeps its own mbx store in its tool directory.
  const githubCacheMode: GithubCacheMode = volumeFallback ? 'objects' : requestedCacheMode
  let cacheArchive = ''
  let bundleForm: BundleForm = 'tar'
  let isolatedObjectsPaths: ObjectsCachePaths | undefined
  if (githubCacheMode === 'objects') {
    if (!installed) throw new Error('mbx setup did not complete')
    bundleForm = supportsDirectoryBundle(installed.version) ? 'directory' : 'tar'
    if (isolateObjectsCache) {
      const runnerTemp = process.env.RUNNER_TEMP
      if (!runnerTemp) throw new Error('RUNNER_TEMP is required by isolate-objects-cache')
      isolatedObjectsPaths = await createObjectsCachePaths(runnerTemp, bundleForm)
      core.exportVariable('MBX_CACHE_DIR', isolatedObjectsPaths.store)
      const isolatedActionStore = path.join(isolatedObjectsPaths.store, 'actions')
      const resolvedActionStore = await capture(installed.bin, ['cache', 'dir'])
      assertIsolatedObjectsActionStore(isolatedObjectsPaths, resolvedActionStore)
      await mkdir(isolatedActionStore, {recursive: true})
      cacheArchive = isolatedObjectsPaths.bundle
    } else {
      const cacheDir = await capture(installed.bin, ['cache', 'dir'])
      await mkdir(cacheDir, {recursive: true})
      cacheArchive = path.join(
        cacheDir,
        bundleForm === 'directory' ? CACHE_BUNDLE_NAME : CACHE_ARCHIVE_NAME
      )
    }
  }
  const exportGroup =
    githubCacheMode === 'objects'
      ? `github-actions-${context.runId}-${context.runAttempt}-${randomUUID()}`
      : ''
  // A fallback job exports it once the restore is done: a failure before
  // then leaves the job as plain local, which sets no group.
  if (exportGroup && !volumeFallback) core.exportVariable('MBX_CACHE_EXPORT_GROUP', exportGroup)
  if (githubCacheMode === 'target') {
    core.exportVariable('MBX_REMOTE_URL', '')
    core.exportVariable('MBX_TARGET_VIEWS', '0')
  }
  const generation = githubCacheGeneration(
    core.getInput('cache-generation'),
    githubCacheMode,
    bundleForm,
    volumeFallback
  )
  const requestedToolchain = core.getInput('toolchain')
  const toolchain = toolchainSegment(await rustcIdentity(requestedToolchain))
  if (toolchain === 'norust') {
    // A named toolchain that will not answer is a louder failure than no Rust
    // at all: the caller has said which compiler the build uses, and keying the
    // store as if it had none puts it back in the shared bucket the input was
    // reached for to escape.
    if (requestedToolchain) {
      core.warning(
        `Could not ask the ${requestedToolchain} toolchain for its identity; the generated ` +
          'cache key carries none. Install that toolchain before this action.'
      )
    } else {
      core.info(
        'No rustc found on PATH; the generated cache key carries no toolchain identity. ' +
          'Install the Rust toolchain before this action so a toolchain update starts a fresh cache.'
      )
    }
  }
  // Linux only, GitHub backend, and only where mbx's cache directory is known.
  // Started here and awaited after the main restore, which it runs beside.
  // Not for an empty volume's fallback, whose store is the volume.
  const warmDirectory =
    !volumeFallback &&
    process.platform === 'linux' &&
    toolchain !== 'norust' &&
    core.getBooleanInput('compiler-warm')
      ? compilerPagesDirectory(process.env, Boolean(isolatedObjectsPaths))
      : undefined
  const warmPrefix = compilerPagesRestorePrefix(process.platform, process.arch, toolchain)
  const warmResult = path.join(process.env.RUNNER_TEMP || homedir(), 'mbx-compiler-warm.json')
  const warm: Promise<WarmStart> | undefined = warmDirectory
    ? startCompilerWarm({
        directory: warmDirectory,
        prefix: warmPrefix,
        sysroot: () => capture('rustc', rustcSysrootArgs(requestedToolchain)),
        restore: (paths, key, keys) => cache.restoreCache(paths, key, keys),
        spawnReader: (sysroot, directory) => spawnWarmReader(sysroot, directory, warmResult),
        debug: message => core.debug(message)
      })
    : undefined
  const defaultBranch = (context.payload.repository as {default_branch?: string} | undefined)
    ?.default_branch
  const {save, reason: saveReason} = savePolicy(
    {
      eventName: context.eventName,
      ref: context.ref,
      defaultBranch,
      refProtected: process.env.GITHUB_REF_PROTECTED === 'true',
      cacheMode: process.env.ACTIONS_CACHE_MODE,
      sameRepository: isSameRepositoryPullRequest(
        context.payload.pull_request as PullRequestRepositories | undefined
      )
    },
    {
      workflowDispatch: core.getBooleanInput('save-on-workflow-dispatch'),
      pullRequest: core.getBooleanInput('save-on-pull-request'),
      protectedBranch: core.getBooleanInput('save-on-protected-branch')
    }
  )
  const targetDirectory = cargoTargetDirectory(core.getInput('working-directory'))
  const cargoWorkspace = path.dirname(targetDirectory)
  if (targetCache && !(await isDirectory(cargoWorkspace))) {
    throw new Error(`working-directory ${JSON.stringify(cargoWorkspace)} is not a directory`)
  }
  const cacheKeyInput = core.getInput('cache-key')
  // The target tree is saved again only when the dependencies change; the
  // incremental state, which keeps a newer tree's worth of compilation, has
  // an entry of its own keyed on the commit (see `incremental-entry.ts`).
  // An empty volume's fallback is keyed on the dependencies too, so its entry
  // is saved once per dependency set and an exact hit saves nothing.
  const dependencySegment =
    (targetCache || volumeFallback) && !cacheKeyInput
      ? describedDependencyKey(cargoWorkspace)
      : undefined
  const baseSha = context.payload.pull_request?.base.sha ?? context.sha
  const incrementalRevision = cacheRevision(
    context.eventName,
    baseSha,
    save,
    context.runId,
    context.runAttempt
  )
  const sha = cacheRevision(
    context.eventName,
    baseSha,
    save,
    context.runId,
    context.runAttempt,
    dependencySegment
  )
  // An empty volume's fallback entry holds what this job built, so its key
  // names the job; the GitHub backend's keys are unchanged.
  const keyScope = volumeFallback ? fallbackKeyScope(toolchain, process.env.GITHUB_JOB) : toolchain
  const primaryKey = primaryCacheKey(
    cacheKeyInput,
    core.getInput('cache-key-suffix'),
    generatedKey(process.platform, process.arch, generation, keyScope, sha)
  )
  const explicitRestoreKeys = core.getMultilineInput('restore-keys').filter(Boolean)
  const generatedRestoreKeys: string[] = []
  if (explicitRestoreKeys.length === 0) {
    if (save && context.eventName === 'pull_request' && !dependencySegment) {
      generatedRestoreKeys.push(
        pullRequestRestoreKey(process.platform, process.arch, generation, keyScope, baseSha)
      )
    }
    generatedRestoreKeys.push(
      generatedRestoreKey(process.platform, process.arch, generation, keyScope)
    )
    // A fallback job with no entry of its own takes the newest one another
    // job saved with the same compiler.
    if (keyScope !== toolchain) {
      generatedRestoreKeys.push(
        generatedRestoreKey(process.platform, process.arch, generation, toolchain)
      )
    }
  }
  const restoreKeys = effectiveRestoreKeys(explicitRestoreKeys, generatedRestoreKeys)
  const cargoHome = process.env.CARGO_HOME || path.join(homedir(), '.cargo')
  const targetPaths = [
    targetDirectory,
    path.join(cargoHome, 'registry'),
    path.join(cargoHome, 'git'),
    toolDirectory
  ]
  const cachePaths = githubCacheMode === 'target' ? targetPaths : [cacheArchive]
  if (isolatedObjectsPaths) {
    core.saveState(CACHE_ISOLATION_ROOT_STATE, isolatedObjectsPaths.root)
    await reportObjectsResourcePhase(
      isolatedObjectsPaths,
      'before-restore-import',
      targetDirectory,
      message => core.info(message)
    )
  }
  // Saved source times describe the restored tree, not one that was already here.
  const targetHadEntries = githubCacheMode === 'target' && directoryHasEntries(targetDirectory)
  // The saved times have a small entry of their own, restored first: with it
  // the times are set and the checkout read while the disk is idle. Extracting
  // the large entry keeps the disk busy for a while afterwards.
  let preparedSourceTimes: PreparedSourceTimes | undefined
  let sourceTimesEntry: string | undefined
  let carried: CarriedRestore | undefined
  if (githubCacheMode === 'target') {
    const enabled = core.getBooleanInput('restore-source-times')
    const entryDirectory = sourceTimesEntryDirectory()
    let savedTimesRestoreMs = 0
    if (enabled && !targetHadEntries) {
      const started = Date.now()
      try {
        clearSourceTimesEntry(entryDirectory)
        sourceTimesEntry = await cache.restoreCache(
          [entryDirectory],
          sourceTimesEntryKey(primaryKey),
          sourceTimesEntryRestoreKeys(restoreKeys)
        )
      } catch (error) {
        core.debug(`Could not restore the saved source times ahead of the cache: ${error}`)
      }
      savedTimesRestoreMs = Date.now() - started
    }
    // Files a build script generated beside its sources go back before the
    // checkout is read, so the directories are read as they will be built.
    if (sourceTimesEntry && core.getBooleanInput('restore-generated-files')) {
      carried = placeCarried({
        entryDirectory,
        cargoWorkspace,
        savedTimes: fileSha256(sourceTimesEntryFile(entryDirectory)),
        git: runGit
      })
    }
    preparedSourceTimes = prepareSourceTimes({
      enabled,
      cargoWorkspace,
      targetHadEntries,
      savedTimesFile: sourceTimesEntryFile(entryDirectory),
      savedTimesRestoreMs
    })
  }
  const restoreJob = {
    cacheMode: githubCacheMode,
    save,
    platform: process.platform,
    enabled: core.getBooleanInput('selective-restore'),
    sourceTimes: core.getBooleanInput('restore-source-times')
  }
  const planInputs = {
    entryDirectory: sourceTimesEntryDirectory(),
    prepared: preparedSourceTimes,
    carried: carried && restorePlanIsRecorded(restoreJob)
      ? {savedTimes: carried.records.savedTimes, ...carriedCheckout(carried)}
      : undefined
  }
  // Saving jobs need the entire target. On an exact hit they can leave a
  // separate incremental entry untouched if the plan predicts no rebuild.
  const idle =
    dependencySegment &&
    targetSettings?.cacheDirectory &&
    sourceTimesEntry === sourceTimesEntryKey(primaryKey)
      ? idleIncrementalEntry({...planInputs, job: restoreJob, key: primaryKey})
      : undefined
  let selective: SelectiveRestore | undefined
  if (selectiveRestoreApplies(restoreJob)) {
    const prepared = prepareSelectiveRestore({
      ...planInputs,
      workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
      targetDirectory,
      mbxCache: targetSettings?.cacheDirectory,
      tempDirectory: process.env.RUNNER_TEMP || tmpdir(),
      realTar: findOnPath('tar', process.env.PATH)
    })
    if (typeof prepared === 'string') {
      const message = `Selective restore: restoring everything because ${prepared}`
      // An error is worth a warning; a cache with nothing to leave out is not.
      if (prepared.startsWith(PLAN_ERROR)) core.warning(message)
      else core.info(message)
    } else {
      selective = prepared
      core.info(describeSelection(prepared.selection))
    }
  }
  // The warm's restore runs beside this one and may put its archive in the
  // memory directory too, so the directory goes only after the warm is in.
  const archiveDeps = defaultArchiveInMemoryDependencies(
    message => core.info(message),
    message => core.debug(message)
  )
  const memoryDirectory = await archiveMemoryDirectory(archiveDeps)
  const sizeDeps = defaultArchiveSizeDependencies(message => core.debug(message))
  const restoreCached = ({paths, key, restoreKeys}: CacheRequest): Promise<string | undefined> =>
    restoreArchiveInMemory(
      memoryDirectory,
      () => cache.restoreCache(paths, key, restoreKeys),
      archiveDeps,
      () => cacheArchiveBytes({paths, key, restoreKeys}, sizeDeps)
    )
  // With a key, that entry alone: a selective restore that restores whole
  // again must get the entry it already extracted, not a newer one.
  const restoreEntry = (key?: string): Promise<string | undefined> =>
    restoreCached(
      key === undefined
        ? {paths: cachePaths, key: primaryKey, restoreKeys}
        : {paths: cachePaths, key}
    )
  // The state's own entry is downloaded while the large one extracts when it
  // will be asked for, so its download does not wait for that extraction.
  const mbxCache = targetSettings?.cacheDirectory
  // Where `@actions/cache` puts the large archive: the memory directory, or
  // `RUNNER_TEMP` when it goes to disk. Unwatched, the restore's end starts it.
  const runnerTemp = process.env.RUNNER_TEMP
  const prefetchDeps = defaultPrefetchDependencies(
    message => core.info(message),
    message => core.debug(message),
    {
      tempDirectory: runnerTemp || tmpdir(),
      largeDirectories: [memoryDirectory, runnerTemp].filter(
        (directory): directory is string => !!directory
      ),
      memory: memoryDirectory ? archiveDeps : undefined
    }
  )
  const prefetch =
    mbxCache &&
    !idle &&
    !directoryHasEntries(incrementalDirectory(mbxCache)) &&
    !(selective && selective.selection.rebuilt === 0)
      ? startIncrementalPrefetch(
          {paths: cachePaths, key: primaryKey, restoreKeys},
          {paths: [incrementalDirectory(mbxCache)], revision: incrementalRevision},
          prefetchDeps
        )
      : undefined
  let restoredKey: string | undefined
  try {
    if (selective) {
      restoredKey = await restoreLeavingOut({
        selective,
        workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
        targetDirectory,
        env: process.env,
        restore: restoreEntry,
        info: message => core.info(message),
        warn: message => core.warning(message)
      })
    } else if (volumeFallback) {
      try {
        restoredKey = await restoreEntry()
      } catch (error) {
        core.warning(describeFallbackFailure('restore', error, volumeStore))
      }
    } else {
      restoredKey = await restoreEntry()
    }
    if (restoredKey && targetSettings?.cacheDirectory) {
      const largeKey = restoredKey
      const incrementalRestore = await restoreIncrementalEntry({
        mbxCache: targetSettings.cacheDirectory,
        restoredKey,
        revision: incrementalRevision,
        targetDirectory,
        selective,
        idle,
        env: process.env,
        restore: async (paths, key, keys) =>
          (await restoreFromPrefetch(
            prefetch,
            {largeKey, key, restoreKeys: keys},
            prefetchDeps
          )) ?? restoreCached({paths, key, restoreKeys: keys}),
        onRestored: key => core.saveState(INCREMENTAL_RESTORED_FROM_STATE, key),
        info: message => core.info(message),
        warn: message => core.warning(message)
      })
      // Only a state that came from its own entry can be one an entry holds.
      core.saveState(INCREMENTAL_RESTORE_STATE, incrementalRestore)
      if (incrementalRestore === 'restored') {
        core.saveState(INCREMENTAL_RESTORED_AT_STATE, String(Date.now()))
        core.saveState(INCREMENTAL_RESTORED_BESIDE_STATE, restoredKey)
      }
    }
    if (warm && warmDirectory) {
      const started = await warm
      core.saveState(COMPILER_PAGES_DIRECTORY_STATE, warmDirectory)
      core.saveState(COMPILER_PAGES_PREFIX_STATE, warmPrefix)
      core.saveState(COMPILER_PAGES_HASH_STATE, started.restoredHash)
      core.saveState(COMPILER_WARM_RESULT_STATE, warmResult)
      if (started.bytes > 0) {
        core.info(`Started warming the Rust toolchain (${Math.round(started.bytes / 1048576)} MiB)`)
      }
    }
  } finally {
    await discardPrefetch(prefetch, prefetchDeps)
    if (memoryDirectory) {
      if (warm) await warm.catch(() => undefined)
      await removeArchiveMemoryDirectory(memoryDirectory, archiveDeps)
    }
  }
  // Only now: the toolchain's restore ran beside the cache's and may have
  // looked `tar` up while the wrapper was first on PATH.
  selective?.wrapper.remove()
  if (targetCache) {
    installed = await stageTargetCacheMbx(
      await setupMbx(core.getInput('version'), githubToken, toolDirectory),
      toolDirectory
    )
  }
  if (!installed) throw new Error('mbx setup did not complete')
  core.info(`Set up mbx ${installed.version}`)
  core.setOutput('mbx-version', installed.version)
  core.saveState(POST_STATE, backend)
  core.saveState(MBX_STATE, installed.bin)
  if (restoredKey && githubCacheMode === 'objects') {
    if (isolatedObjectsPaths) {
      await importObjectsBundle(isolatedObjectsPaths, async bundlePath => {
        await reportObjectsResourcePhase(
          isolatedObjectsPaths!,
          'before-cache-import',
          targetDirectory,
          message => core.info(message)
        )
        await exec.exec(installed!.bin, ['cache', 'import', bundlePath])
      })
    } else {
      try {
        await exec.exec(installed.bin, ['cache', 'import', cacheArchive])
      } catch (error) {
        if (!volumeFallback) throw error
        core.warning(describeFallbackFailure('import', error, volumeStore))
      } finally {
        if (volumeFallback) await removeVolumeBundle(cacheArchive)
      }
    }
  } else if (isolatedObjectsPaths) {
    await assertObjectsBundleAbsent(isolatedObjectsPaths)
  } else if (restoredKey && githubCacheMode === 'target') {
    const hydrated = await hydrateMbxShimBinaries(targetDirectory, installed.bin)
    if (hydrated > 0) core.info(`Restored ${hydrated} mbx build-script shim binaries`)
  }
  if (githubCacheMode === 'target') {
    const stateFile = path.join(
      process.env.RUNNER_TEMP || homedir(),
      `mbx-source-times-${randomUUID()}.json`
    )
    core.saveState(SOURCE_TIMES_STATE, stateFile)
    const stampResult = stampSourceTimes({
      enabled: core.getBooleanInput('restore-source-times'),
      cargoWorkspace,
      targetDirectory,
      stateFile,
      targetHadEntries,
      prepared: preparedSourceTimes,
      info: message => core.info(message),
      warn: message => core.warning(message)
    })
    const stamped = describeStamp(stampResult)
    if (stamped) core.info(stamped)
    if (carried) {
      // After the times are set: a directory a script wrote into has no saved
      // time and was just given a new one.
      const finished = finishCarried(
        carried,
        stampResult.status === 'stamped'
          ? {savedTimes: stampResult.savedTimes, stamp: stampResult.stamp}
          : {}
      )
      const described = describeCarried(carried, finished)
      if (described) core.info(described)
      if (finished.applied) core.saveState(CARRIED_STATE, carried.records.savedTimes)
    }
    // A job that restores its exact key saves nothing, so a cache whose saved
    // times have no entry of their own would never get one. The post step adds it.
    if (
      stampResult.status === 'stamped' &&
      stampResult.savedTimes &&
      restoredKey === primaryKey &&
      sourceTimesEntry !== sourceTimesEntryKey(primaryKey)
    ) {
      core.saveState(SOURCE_TIMES_ENTRY_STATE, stampResult.savedTimes)
    }
  }
  // The volume keeps what was imported, not the bundle, whether or not this
  // job succeeds. A restore that failed part way can leave part of one.
  if (volumeFallback) {
    await removeVolumeBundle(cacheArchive)
    core.exportVariable('MBX_CACHE_EXPORT_GROUP', exportGroup)
  }
  const hit = restoredKey === primaryKey
  core.setOutput('volume-fallback', volumeFallback ? 'true' : 'false')
  core.setOutput('cache-hit', hit ? 'true' : 'false')
  core.setOutput('cache-primary-key', primaryKey)
  core.info(restoredKey ? `Restored mbx cache from ${restoredKey}` : 'No mbx cache found')

  core.saveState(CACHE_ARCHIVE_STATE, cacheArchive)
  core.saveState(CACHE_BUNDLE_FORM_STATE, bundleForm)
  if (isolatedObjectsPaths) core.saveState(CACHE_ISOLATION_ROOT_STATE, isolatedObjectsPaths.root)
  core.saveState(CACHE_EXPORT_GROUP_STATE, exportGroup)
  core.saveState(CACHE_PATHS_STATE, JSON.stringify(cachePaths))
  core.saveState(CARGO_WORKSPACE_STATE, cargoWorkspace)
  core.saveState(TARGET_MBX_CACHE_STATE, targetSettings?.cacheDirectory ?? '')
  // Last of all: everything this step read in the restored target directory
  // was read before this moment, so only the job's builds read it after.
  // Not for a directory that was already here, whose access times are its own.
  if (githubCacheMode === 'target' && restoredKey && !targetHadEntries) {
    core.saveState(TARGET_RESTORED_AT_STATE, String(Date.now()))
  }
  core.saveState(CACHE_KEY_STATE, primaryKey)
  core.saveState(CACHE_HIT_STATE, hit ? 'true' : 'false')
  if (volumeFallback) core.saveState(VOLUME_FALLBACK_STATE, 'true')
  core.saveState(INCREMENTAL_REVISION_STATE, incrementalRevision)
  core.saveState(CLEAN_TARGET_BEFORE_EXPORT_STATE, cleanTargetBeforeExport ? 'true' : 'false')
  core.saveState(
    POST_STATE,
    save ? 'github-save' : 'github-restore-only'
  )
  core.setOutput('cache-save-eligible', save ? 'true' : 'false')
  core.setOutput('cache-save-reason', saveReason)
  core.info(
    save
      ? `Will save the mbx cache after a successful job (${saveReason})`
      : `Restore only (${saveReason})`
  )
  const cacheResult = hit ? 'exact hit' : restoredKey ? 'warm start' : 'miss'
  if (volumeFallback) {
    await leaveCallingCard(
      restoredKey
        ? 'The new cupboard was bare, so I fetched the provisions from the GitHub Actions cache.'
        : 'The new cupboard was bare, and so was the GitHub Actions cache. How stimulating.',
      [
        {label: 'mbx', value: installed.version},
        {label: 'Backend', value: 'local filesystem with a GitHub Actions cache fallback'},
        {label: 'Cache', value: volumeStore},
        {label: 'Restored', value: restoredKey ? `${restoredKey} (${cacheResult})` : 'nothing'},
        {
          label: 'Policy',
          value: save
            ? `save after a successful job (${saveReason})`
            : `restore only (${saveReason})`
        }
      ]
    )
    return
  }
  const note = hit
    ? 'Just as I left it.'
    : restoredKey
      ? 'Not precisely what I ordered, but quite serviceable.'
      : 'The cupboard was bare. How stimulating.'
  await leaveCallingCard(note, [
    {label: 'mbx', value: installed.version},
    {label: 'Backend', value: 'GitHub Actions cache'},
    {
      label: 'Payload',
      value:
        githubCacheMode === 'target'
          ? 'Cargo target tree'
          : bundleForm === 'directory'
            ? 'mbx objects (directory)'
            : 'mbx objects (tar)'
    },
    {label: 'Cache', value: cacheResult},
    {
      label: 'Policy',
      value: save
        ? `save after a successful job (${saveReason})`
        : `restore only (${saveReason})`
    }
  ])
}

/** Prints what the reader did, in every job that started one. */
function reportWarm(): void {
  try {
    const resultFile = core.getState(COMPILER_WARM_RESULT_STATE)
    if (resultFile && existsSync(resultFile)) {
      core.info(`Compiler warm: ${readFileSync(resultFile, 'utf8').trim()}`)
    }
  } catch {}
}

async function saveWarmMap(): Promise<void> {
  const directory = core.getState(COMPILER_PAGES_DIRECTORY_STATE)
  if (!directory) return
  await saveCompilerPages({
    directory,
    prefix: core.getState(COMPILER_PAGES_PREFIX_STATE),
    restoredHash: core.getState(COMPILER_PAGES_HASH_STATE),
    saveAllowed: true,
    save: (paths, key) => cache.saveCache(paths, key),
    info: message => core.info(message),
    warn: message => core.warning(message)
  })
}

/**
 * Run `cargo metadata` and then remove the crates and git sources it
 * downloaded. It fetches every package in the lockfile for every platform and
 * feature, and those are not the build's to carry. A failure to tidy up only
 * costs entry size, so it warns rather than hiding the metadata result or
 * error.
 */
async function withoutMetadataDownloads(
  cargoHome: string,
  run: () => Promise<string>
): Promise<string> {
  let before: {registry: RegistryDownloads; git: GitDownloads} | undefined
  try {
    before = {
      registry: await snapshotRegistryDownloads(cargoHome),
      git: await snapshotGitDownloads(cargoHome)
    }
  } catch (error) {
    core.warning(`Could not list the downloads in ${cargoHome} before cargo metadata: ${String(error)}`)
  }
  try {
    return await run()
  } finally {
    if (before) {
      try {
        const crates = await removeRegistryDownloadsSince(cargoHome, before.registry)
        if (crates > 0) {
          core.info(
            `Removed ${crates} ${crates === 1 ? 'crate' : 'crates'} that cargo metadata downloaded and the build did not use`
          )
        }
        const sources = await removeGitDownloadsSince(cargoHome, before.git)
        if (sources > 0) {
          core.info(
            `Removed ${sources} git ${sources === 1 ? 'source' : 'sources'} that cargo metadata fetched and the build did not use`
          )
        }
      } catch (error) {
        core.warning(`Could not remove what cargo metadata downloaded: ${String(error)}`)
      }
    }
  }
}

interface UnitUseAtSave {
  /** The last uses the restored entry carried. */
  recorded: UnitUse
  /**
   * Whether this save judges the units by their last use: on Linux, where a
   * build's read of a restored file moves its access time.
   */
  tracked: boolean
  /**
   * When the main step finished restoring the target directory, in
   * milliseconds; undefined when the job restored nothing into it or it
   * already held files, and its units are then not collected.
   */
  restoredAt?: number
}

/**
 * Read what the restored entry says about when its build units were last
 * used, before the pruning removes the file. Never throws.
 */
function beginUnitUse(targetDirectory: string): UnitUseAtSave {
  try {
    const restoredAt = Number(core.getState(TARGET_RESTORED_AT_STATE))
    const tracked = tracksUnitUse(process.platform, targetDirectory)
    return {
      recorded: readUnitUse(targetDirectory),
      tracked,
      restoredAt: tracked && restoredAt > 0 ? restoredAt : undefined
    }
  } catch (error) {
    core.debug(`Could not read the build units' last use: ${String(error)}`)
    return {recorded: new Map(), tracked: false}
  }
}

/**
 * In a job that restored the target directory, give the units its builds did
 * not use the last use the entry carried, so that `mbx gc` sees how long each
 * has gone unused instead of the time of the restore. A failure only keeps
 * units longer.
 */
function settleRestoredUnitUse(targetDirectory: string, unitUse: UnitUseAtSave): void {
  const {restoredAt} = unitUse
  if (restoredAt === undefined) return
  try {
    const settled = settleUnitUse({targetDirectory, recorded: unitUse.recorded, restoredAt})
    if (settled.units > 0) core.info(describeSettledUnitUse(settled))
  } catch (error) {
    core.warning(`Could not tell which build units this job used: ${String(error)}`)
  }
}

/**
 * Record each remaining unit's last use for the job that restores this entry.
 * Where last uses are not tracked there is nothing true to say, and an entry
 * without the file starts its units from the next restore.
 */
function finishUnitUse(targetDirectory: string, unitUse: UnitUseAtSave): void {
  try {
    if (unitUse.tracked) writeUnitUse(targetDirectory, recordUnitUse(targetDirectory))
    else removeUnitUse(targetDirectory)
  } catch (error) {
    core.warning(`Could not record when the build units were last used: ${String(error)}`)
  }
}

async function post(): Promise<void> {
  if (core.getState(VOLUME_FALLBACK_STATE) !== 'true') return postCache()
  // An empty volume's fallback exported its bundle into the volume's store,
  // which the volume service snapshots; it goes once the save has had it,
  // whether the save happened, was skipped or failed.
  try {
    await postCache()
  } catch (error) {
    core.warning(
      describeFallbackFailure('post', error, mbxCacheRoot(path.dirname(core.getState(CACHE_ARCHIVE_STATE))))
    )
  } finally {
    await removeVolumeBundle(core.getState(CACHE_ARCHIVE_STATE))
  }
}

async function postCache(): Promise<void> {
  const postState = core.getState(POST_STATE)
  // A job that only restores saves no map, and still says what its read did.
  reportWarm()
  const isolationRoot = core.getState(CACHE_ISOLATION_ROOT_STATE)
  if (isolationRoot && (postState === 'github-save' || postState === 'github-restore-only')) {
    const savedForm = core.getState(CACHE_BUNDLE_FORM_STATE)
    if (savedForm !== 'directory' && savedForm !== 'tar') {
      throw new Error('isolated objects cache has an invalid bundle form in action state')
    }
    const form: BundleForm = savedForm
    const runnerTemp = process.env.RUNNER_TEMP
    if (!runnerTemp) throw new Error('RUNNER_TEMP is required by isolate-objects-cache post step')
    const isolatedPaths = await pathsFromObjectsCacheRoot(runnerTemp, isolationRoot, form)
    const result = await withIsolatedObjectsPostCleanup(
      isolatedPaths,
      async () => {
        if (core.getState(CACHE_ARCHIVE_STATE) !== isolatedPaths.bundle) {
          throw new Error('isolated objects cache bundle path does not match action state')
        }
        const primaryKey = core.getState(CACHE_KEY_STATE)
        if (!primaryKey) throw new Error('isolated objects cache is missing its primary key')
        const cargoWorkspace = core.getState(CARGO_WORKSPACE_STATE) || process.cwd()
        const targetDirectory = path.join(cargoWorkspace, 'target')
        return saveIsolatedObjectsBundle({
          paths: isolatedPaths,
          primaryKey,
          saveEligible: postState === 'github-save',
          exactHit: core.getState(CACHE_HIT_STATE) === 'true',
          cargoTarget: targetDirectory,
          prepareExport:
            core.getState(CLEAN_TARGET_BEFORE_EXPORT_STATE) === 'true'
              ? async () => {
                  const mbx = core.getState(MBX_STATE)
                  if (!mbx) throw new Error('isolated objects cache is missing its mbx executable')
                  core.info(`Removing the managed Cargo target at ${cargoWorkspace} before object export`)
                  const exitCode = await exec.exec(mbx, ['clean'], {cwd: cargoWorkspace})
                  if (exitCode !== 0) throw new Error(`mbx clean exited with code ${exitCode}`)
                }
              : undefined,
          exportBundle: async bundlePath => {
            const mbx = core.getState(MBX_STATE)
            if (!mbx) throw new Error('isolated objects cache is missing its mbx executable')
            const resolvedActionStore = await capture(mbx, ['cache', 'dir'])
            assertIsolatedObjectsActionStore(isolatedPaths, resolvedActionStore)
            const group = core.getState(CACHE_EXPORT_GROUP_STATE)
            if (!group) throw new Error('isolated objects cache is missing its export group')
            const exportArgs =
              form === 'directory'
                ? ['cache', 'export', '--group', group, '--format', 'directory', bundlePath]
                : ['cache', 'export', '--group', group, bundlePath]
            let output = ''
            const exitCode = await exec.exec(mbx, exportArgs, {
              ignoreReturnCode: true,
              listeners: {
                stdout: data => (output += data.toString()),
                stderr: data => (output += data.toString())
              }
            })
            return {exitCode, output}
          },
          isEmptyExport,
          saveCache: (paths, key) => cache.saveCache(paths, key),
          emit: message => core.info(message),
          warn: message => core.warning(message)
        })
      },
      message => core.warning(message)
    )
    if (result === 'exact-hit') {
      core.info(`Exact cache ${core.getState(CACHE_KEY_STATE)} already exists; not saving it again`)
    }
    return
  }
  if (postState !== 'github-save') return
  // Before anything below prunes the cache directory the map lives in.
  await saveWarmMap()
  const primaryKey = core.getState(CACHE_KEY_STATE)
  if (core.getState(CACHE_HIT_STATE) === 'true') {
    core.info(`Exact cache ${primaryKey} already exists; not saving it again`)
    const savedTimes = core.getState(SOURCE_TIMES_ENTRY_STATE)
    if (savedTimes) {
      // This cache had lost the small entry with its saved times, and with it
      // its restore plan. The times are saved again, since the manifest the
      // cache restored still says what they are. A plan is not: it lists what
      // the saved tree holds, and this job has built on that tree since, so a
      // plan read from it now would describe a tree the cache does not hold.
      // Jobs restoring this cache restore all of it.
      const cargoWorkspace = core.getState(CARGO_WORKSPACE_STATE) || process.cwd()
      await saveSourceTimesEntry(path.join(cargoWorkspace, 'target'), primaryKey, savedTimes)
    }
    // The target tree is the one the entry holds, but the incremental state
    // has moved on with every crate this job compiled.
    const mbxCache = core.getState(TARGET_MBX_CACHE_STATE)
    if (mbxCache) await saveIncrementalAfterHit(primaryKey, mbxCache)
    return
  }
  const mbx = core.getState(MBX_STATE)
  const archive = core.getState(CACHE_ARCHIVE_STATE)
  const group = core.getState(CACHE_EXPORT_GROUP_STATE)
  const paths = JSON.parse(core.getState(CACHE_PATHS_STATE)) as string[]
  if (!group) {
    const cargoWorkspace = core.getState(CARGO_WORKSPACE_STATE) || process.cwd()
    const targetDirectory = path.join(cargoWorkspace, 'target')
    if (!(await hasReusableCargoTarget(targetDirectory))) {
      core.info('No reusable Cargo target state was produced; not saving a registry-only cache')
      return
    }
    const cargoHome = process.env.CARGO_HOME || path.join(homedir(), '.cargo')
    const started = Date.now()
    const metadata = await withoutMetadataDownloads(cargoHome, async () => {
      try {
        return await capture('cargo', CARGO_METADATA_ARGS, cargoWorkspace)
      } catch (error) {
        // Listing every feature can need a crate the build never fetched, from
        // a registry this job cannot reach. The default features are what the
        // save listed before, and a save that keeps less beats no save.
        core.warning(
          `cargo metadata --all-features failed (${String(error)}); ` +
            'keeping only the dependencies of the default features, so a build with other features compiles theirs again after a restore'
        )
        return capture(
          'cargo',
          CARGO_METADATA_ARGS.filter(argument => argument !== '--all-features'),
          cargoWorkspace
        )
      }
    })
    const listed = Date.now()
    // Before pruning, which removes every file at the target root.
    const unitUse = beginUnitUse(targetDirectory)
    // Before `mbx gc`, which judges each unit by when a build last used it.
    settleRestoredUnitUse(targetDirectory, unitUse)
    // The collection comes before the pruning: mbx takes Cargo's lock on a
    // profile before it removes a unit from it, and the pruning removes the
    // lock file with the rest of what Cargo left beside `build`. mbx finds
    // the target directory through the record a build left of it, which stays
    // for the collection only in a job that restored the directory and can
    // trust its units' last uses; without it the collection leaves the target
    // directory alone, as it always did.
    const mbxCache = core.getState(TARGET_MBX_CACHE_STATE)
    if (mbxCache) {
      const toolDirectory = targetToolDirectory(process.env, homedir())
      await prepareCarriedIncrementalState({
        reduce: pass =>
          reduceMbxCacheToIncremental(
            mbxCache,
            toolDirectory,
            process.platform,
            pass === 'before-collection' && unitUse.restoredAt !== undefined
              ? [MBX_TARGET_RECORDS]
              : []
          ),
        collect: async () => {
          if (!mbx) throw new Error('the action recorded no mbx executable')
          const env = carriedStateCollectionEnv(process.env, mbxCache)
          return exec.exec(mbx, ['gc'], {cwd: cargoWorkspace, env, ignoreReturnCode: true})
        },
        warn: message => core.warning(message)
      })
      core.info(`Kept only mbx incremental state from ${mbxCache}`)
    }
    await pruneCargoTargetCache(targetDirectory, cargoHome, metadata)
    const dehydrated = await dehydrateMbxShimBinaries(targetDirectory)
    if (dehydrated > 0) core.info(`Omitted ${dehydrated} mbx build-script shim binaries`)
    // After the collection and the pruning, for the units they left, and
    // before anything below reads the target directory.
    finishUnitUse(targetDirectory, unitUse)
    // After pruning, which removes every file at the target root, including a
    // manifest restored with the cache.
    // What the main step put back and kept, which may be carried again.
    const carriedBefore = readCarried(sourceTimesEntryDirectory())
    const carriedState = core.getState(CARRIED_STATE)
    let carryPlan: CarryPlan | undefined
    const recordResult = recordSourceTimes({
      enabled: core.getBooleanInput('restore-source-times'),
      cargoWorkspace,
      targetDirectory,
      stateFile: core.getState(SOURCE_TIMES_STATE),
      ignoredDirectories: [process.env.CARGO_HOME || path.join(homedir(), '.cargo')],
      carry: core.getBooleanInput('restore-generated-files')
        ? context => {
            carryPlan = planCarried({
              ...context,
              restored:
                carriedState && carriedBefore?.savedTimes === carriedState ? carriedBefore : undefined
            })
            return carryPlan.covered
          }
        : undefined,
      info: message => core.info(message),
      warn: message => core.warning(message)
    })
    if (recordResult.status !== 'recorded') carryPlan = undefined
    const recorded = describeRecord(recordResult)
    if (recorded) core.info(recorded)
    const carrying = describeCarryPlan(carryPlan)
    if (carrying) core.info(carrying)
    // What future jobs can leave out, read from the tree as it is saved.
    const plan =
      recordResult.status === 'recorded' &&
      restorePlanIsRecorded({
        platform: process.platform,
        enabled: core.getBooleanInput('selective-restore')
      })
        ? recordPlanForSave({
            cargoWorkspace,
            targetDirectory,
            mbxCache: mbxCache || undefined,
            ignoredDirectories: [process.env.CARGO_HOME || path.join(homedir(), '.cargo')]
          })
        : undefined
    const prepared = Date.now()
    const cacheId = await withCompressionWrapper(
      writeCompressionWrapper({
        platform: process.platform,
        processors: availableParallelism(),
        zstd: findOnPath('zstd', process.env.PATH),
        parent: process.env.RUNNER_TEMP || tmpdir()
      }),
      process.env,
      () => saveTargetEntries(paths, primaryKey, mbxCache, core.getState(INCREMENTAL_REVISION_STATE))
    )
    core.info(`Saved mbx target cache ${primaryKey} (ID ${cacheId})`)
    core.info(describeSaveTimes({started, listed, prepared, saved: Date.now()}))
    // Not when another job's entry took the key: these times are not its times.
    if (recordResult.status === 'recorded' && cacheId !== -1) {
      await saveSourceTimesEntry(targetDirectory, primaryKey, undefined, plan, carryPlan)
    }
    return
  }
  const bundleForm = (core.getState(CACHE_BUNDLE_FORM_STATE) || 'tar') as BundleForm
  const exportArgs =
    bundleForm === 'directory'
      ? ['cache', 'export', '--group', group, '--format', 'directory', archive]
      : ['cache', 'export', '--group', group, archive]
  let output = ''
  const exportExitCode = await exec.exec(mbx, exportArgs, {
    ignoreReturnCode: true,
    listeners: {
      stdout: data => (output += data.toString()),
      stderr: data => (output += data.toString())
    }
  })
  if (exportExitCode !== 0) {
    if (isEmptyExport(output)) {
      core.info('No completed mbx build was recorded; not saving an empty cache')
      return
    }
    throw new Error(`mbx cache export exited with code ${exportExitCode}`)
  }
  const cacheId = await cache.saveCache([archive], primaryKey)
  // The toolkit reports a key another job holds, or a failed upload, as a
  // warning and the ID -1.
  if (cacheId === -1) core.info(`Did not save mbx cache ${primaryKey}`)
  else core.info(`Saved mbx cache ${primaryKey} (ID ${cacheId})`)
}

/**
 * Saves the target cache, and the incremental state it carries as an entry of
 * its own, so that a job that compiles no workspace crate can leave it. Returns
 * the large entry's cache ID.
 */
async function saveTargetEntries(
  paths: string[],
  key: string,
  mbxCache: string,
  revision: string
): Promise<number> {
  if (!mbxCache) return cache.saveCache(paths, key)
  const {saved, apart} = await saveWithoutIncremental({
    mbxCache,
    key,
    revision,
    parent: process.env.RUNNER_TEMP || tmpdir(),
    save: () => cache.saveCache(paths, key),
    warn: message => core.warning(message)
  })
  // Also when another job's entry took the key: mbx names a crate's state by
  // its rustc invocation, which the target tree does not decide, so this
  // job's state serves a job that restores the other one's tree.
  if (apart && !incrementalStateUnchanged(mbxCache, key)) {
    await saveIncrementalEntry({
      mbxCache,
      key,
      revision,
      save: (statePaths, stateKey) => cache.saveCache(statePaths, stateKey),
      info: message => core.info(message)
    })
  }
  return saved
}

/**
 * Whether the incremental state is the one this job restored from its own
 * entry beside the large entry `key`, with nothing compiled or collected
 * since: a later job restoring `key` finds that entry already. State restored
 * beside another key, as when the dependencies changed, is saved beside this
 * one, which a later job looks under.
 */
function incrementalStateUnchanged(mbxCache: string, key: string): boolean {
  const restoredAt = Number(core.getState(INCREMENTAL_RESTORED_AT_STATE))
  if (!restoredAt || core.getState(INCREMENTAL_RESTORED_BESIDE_STATE) !== key) return false
  if (stateChangedSince(incrementalDirectory(mbxCache), restoredAt)) return false
  core.info('The incremental state is as it was restored; not saving it again')
  return true
}

/**
 * After an exact hit on the target tree, saves the incremental state on its
 * own, as a save that misses would: collected first, so state no build used
 * for a week is not carried on.
 */
async function saveIncrementalAfterHit(key: string, mbxCache: string): Promise<void> {
  // Even if an unexpected compilation produced state, publishing that subset
  // as the newest entry would hide the complete state we skipped.
  if (core.getState(INCREMENTAL_RESTORE_STATE) === 'not-needed') return
  const revision = core.getState(INCREMENTAL_REVISION_STATE)
  const directory = incrementalDirectory(mbxCache)
  if (!revision || !directoryHasEntries(directory)) return
  // The exact entry carries the state itself, as an earlier version saved
  // it, or the state's own key would be too long. Then the state is not
  // saved, whether or not this job changed it: GitHub never replaces an
  // entry, so the exact one keeps the state it was saved with, and a job
  // restoring it finds that state inside and never looks for an entry of the
  // state's own. Only a new large entry, after the dependencies change,
  // carries newer state; until then such a job redoes the same incremental
  // work, as every exact hit did before the state had an entry of its own.
  if (core.getState(INCREMENTAL_RESTORE_STATE) === 'carried' || !hasIncrementalEntry(key, revision)) {
    core.info('The exact cache carries the incremental state; not saving it on its own')
    return
  }
  const mbx = core.getState(MBX_STATE)
  const cargoWorkspace = core.getState(CARGO_WORKSPACE_STATE) || process.cwd()
  const toolDirectory = targetToolDirectory(process.env, homedir())
  await saveIncrementalAfterExactHit({
    mbxCache,
    key,
    revision,
    restoredFrom: core.getState(INCREMENTAL_RESTORED_FROM_STATE) || undefined,
    // The target directory is not saved, so its records are not kept for the
    // collection, which then leaves its build units alone.
    prepare: () =>
      prepareCarriedIncrementalState({
        reduce: () => reduceMbxCacheToIncremental(mbxCache, toolDirectory, process.platform),
        collect: async () => {
          if (!mbx) throw new Error('the action recorded no mbx executable')
          const env = carriedStateCollectionEnv(process.env, mbxCache)
          return exec.exec(mbx, ['gc'], {cwd: cargoWorkspace, env, ignoreReturnCode: true})
        },
        warn: message => core.warning(message)
      }),
    unchanged: () => incrementalStateUnchanged(mbxCache, key),
    save: (paths, stateKey) =>
      withCompressionWrapper(
        writeCompressionWrapper({
          platform: process.platform,
          processors: availableParallelism(),
          zstd: findOnPath('zstd', process.env.PATH),
          parent: process.env.RUNNER_TEMP || tmpdir()
        }),
        process.env,
        () => cache.saveCache(paths, stateKey)
      ),
    info: message => core.info(message)
  })
}

/**
 * Saves a copy of the saved times as a small entry of its own, which the next
 * job restores before the large one to set times while its disk is idle.
 * Losing it only makes that job slower. With `expected`, only a manifest with
 * that SHA-256 is saved: the one the cache restored.
 */
async function saveSourceTimesEntry(
  targetDirectory: string,
  key: string,
  expected?: string,
  plan?: RestorePlan,
  carry?: CarryPlan
): Promise<void> {
  const started = Date.now()
  try {
    const entryDirectory = sourceTimesEntryDirectory()
    if (!copyManifestToEntry(targetDirectory, entryDirectory, expected)) return
    if (plan) writeRestorePlan(entryDirectory, plan)
    // Also when nothing is carried: an entry restored by this job may hold
    // another save's files, which must not go out under these times.
    writeCarried(
      entryDirectory,
      carry ?? {root: '', files: new Map(), dirs: new Map(), covered: new Set()},
      fileSha256(sourceTimesEntryFile(entryDirectory)) ?? ''
    )
    const cacheId = await cache.saveCache([entryDirectory], sourceTimesEntryKey(key))
    if (cacheId !== -1) {
      core.info(
        `Saved the source times as an entry of their own in ` +
          `${((Date.now() - started) / 1000).toFixed(2)} s`
      )
    }
  } catch (error) {
    core.info(`Did not save the source times as an entry of their own: ${error}`)
  }
}

/** Where the saved times' own cache entry is restored to and saved from. */
function sourceTimesEntryDirectory(): string {
  return path.join(
    process.env.RUNNER_TEMP || path.join(homedir(), '.cache'),
    'mbx-saved-source-times'
  )
}

const isPost = Boolean(core.getState(POST_STATE))
void runStep(isPost ? post : main, {
  setFailed: core.setFailed,
  flush: async () => {
    await Promise.all([flushed(process.stdout), flushed(process.stderr)])
  },
  // No argument: keep the failure code `core.setFailed` may have set.
  exit: () => process.exit()
})
