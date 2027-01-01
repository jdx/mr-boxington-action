import {createHash} from 'node:crypto'
import path from 'node:path'

export type Backend = 'local' | 'github' | 'remote'
export type GithubCacheMode = 'objects' | 'target'
export type BundleForm = 'tar' | 'directory'

export function validateCleanTargetBeforeExport(
  cleanTargetBeforeExport: boolean,
  isolateObjectsCache: boolean
): void {
  if (cleanTargetBeforeExport && !isolateObjectsCache) {
    throw new Error('clean-target-before-export requires isolate-objects-cache')
  }
}

/** Keep a restored object bundle available for the lifetime of a hosted job. */
export function githubObjectGcDefault(
  backend: Backend,
  mode: GithubCacheMode,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (
    backend === 'github' &&
    mode === 'objects' &&
    env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.MBX_GC_AUTO === undefined
  ) return '0'
  return undefined
}

/**
 * Keep build-script output inside `target` when the cache carries `target`.
 *
 * mbx otherwise gives rustc a shared `OUT_DIR` in its own cache directory,
 * which this payload leaves behind. A job that restores the payload then finds
 * the generated sources missing, and Cargo recompiles every crate that
 * includes them, with everything downstream.
 */
export function targetShareOutDirDefault(
  backend: Backend,
  mode: GithubCacheMode,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (backend === 'github' && mode === 'target' && env.MBX_SHARE_OUT_DIR === undefined) return '0'
  return undefined
}

export interface CallingCardRow {
  label: string
  value: string
}

export interface GithubRelease {
  tag_name: string
  immutable: boolean
  assets: {
    name: string
    digest: string | null
  }[]
}

export interface VerifiedReleaseAsset {
  version: string
  sha256: string
}

export function parsedMbxVersion(value: string): string | undefined {
  return value.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/)?.[0]
}

export function mbxReleaseToInstall(requested: string, foundOnPath: boolean): string | undefined {
  if (requested) return normalizedVersion(requested)
  return foundOnPath ? undefined : 'latest'
}

export function githubApiHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export function githubTokenValue(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.GITHUB_TOKEN || input
}

/** The GitHub Actions cache runtime variables this step lacks; empty when it has them all. */
function missingGithubCacheRuntime(env: NodeJS.ProcessEnv): string[] {
  const missing: string[] = []
  if (!env.ACTIONS_RUNTIME_TOKEN) missing.push('ACTIONS_RUNTIME_TOKEN')
  if (env.ACTIONS_CACHE_SERVICE_V2) {
    if (!env.ACTIONS_RESULTS_URL) missing.push('ACTIONS_RESULTS_URL')
  } else if (!env.ACTIONS_CACHE_URL && !env.ACTIONS_RESULTS_URL) {
    missing.push('ACTIONS_CACHE_URL or ACTIONS_RESULTS_URL')
  }
  return missing
}

/** Whether this step can reach the GitHub Actions cache; `requireGithubCacheRuntime` without the error. */
export function hasGithubCacheRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return missingGithubCacheRuntime(env).length === 0
}

export function requireGithubCacheRuntime(env: NodeJS.ProcessEnv = process.env): void {
  const missing = missingGithubCacheRuntime(env)
  if (missing.length === 0) return

  throw new Error(
    `GitHub Actions cache runtime credentials are unavailable (missing ${missing.join(', ')}). ` +
      'The GitHub backend must run through a uses: action step; invoking the distribution ' +
      'bundle from a shell step is unsupported.'
  )
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function callingCard(note: string, rows: CallingCardRow[]): string {
  const tableRows = rows
    .map(
      ({label, value}) =>
        `<tr><th align="left">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`
    )
    .join('')
  return [
    `<blockquote>${escapeHtml(note)}</blockquote>`,
    `<table>${tableRows}</table>`
  ].join('')
}

export function parseBackend(value: string): Backend {
  if (value === 'local' || value === 'github' || value === 'remote') return value
  // `server` named this backend before an s3:// bucket could stand in for a
  // cache server, and existing workflows still spell it that way.
  if (value === 'server') return 'remote'
  throw new Error(`backend must be "local", "github", or "remote", got ${JSON.stringify(value)}`)
}

/** One setting under two input names, which must agree when both are given. */
export function aliasedInput(
  name: string,
  value: string,
  alias: string,
  aliasValue: string
): string {
  if (value && aliasValue && value !== aliasValue) {
    throw new Error(`${name} and ${alias} name the same setting with different values; set only ${name}`)
  }
  return value || aliasValue
}

export interface RemoteInputs {
  url: string
  namespace: string
  token: string
  tokenFile: string
  oidcAudience: string
  mode: string
}

/**
 * The `MBX_REMOTE_*` variables the remote backend exports: one per input that
 * was given, and nothing else.
 *
 * A setting without an input keeps whatever an earlier step exported, such as
 * a runner action that points mbx at its own bucket, and mbx applies its own
 * default when nothing set it. Exporting an empty or default value here would
 * overwrite that step's choice.
 */
export function remoteExports(inputs: RemoteInputs): Record<string, string> {
  if (inputs.mode && !['read-write', 'read-only', 'write-only'].includes(inputs.mode)) {
    throw new Error(`invalid remote-mode ${JSON.stringify(inputs.mode)}`)
  }
  if ([inputs.token, inputs.tokenFile, inputs.oidcAudience].filter(Boolean).length > 1) {
    throw new Error('set only one of token, token-file, or oidc-audience')
  }
  const variables: [string, string][] = [
    ['MBX_REMOTE_URL', inputs.url],
    ['MBX_REMOTE_NAMESPACE', inputs.namespace],
    ['MBX_REMOTE_MODE', inputs.mode],
    ['MBX_REMOTE_TOKEN', inputs.token],
    ['MBX_REMOTE_TOKEN_FILE', inputs.tokenFile],
    ['MBX_REMOTE_OIDC_AUDIENCE', inputs.oidcAudience]
  ]
  return Object.fromEntries(variables.filter(([, value]) => value))
}

export interface RemoteStatus {
  /**
   * `ready` when mbx built a client and reached the remote, or its write
   * policy disables the remote for this run; `unreachable` when the
   * configuration is sound but the connection check failed; `missing` when no
   * URL is configured anywhere mbx looks; `invalid` when mbx rejects the
   * configuration, which fails every build that uses it; `unknown` when mbx
   * gave no report.
   */
  state: 'ready' | 'unreachable' | 'missing' | 'invalid' | 'unknown'
  detail: string
  /** Configured and effective mode, when a URL is configured. */
  policy?: string
}

interface DoctorCheck {
  severity: string
  name: string
  detail: string
}

/**
 * What `mbx doctor --json` says about the remote cache.
 *
 * mbx resolves the remote from the environment and its user config file, so
 * asking it covers every place a URL can come from and applies the same checks
 * a build does before its first compilation.
 */
export function remoteStatus(doctorOutput: string): RemoteStatus {
  let checks: DoctorCheck[]
  try {
    const report = JSON.parse(doctorOutput) as {checks?: DoctorCheck[]}
    if (!Array.isArray(report.checks)) throw new Error('no checks')
    checks = report.checks
  } catch {
    return {state: 'unknown', detail: 'mbx doctor --json produced no report'}
  }
  const config = checks.find(check => check.name === 'config')
  if (config?.severity === 'fail') return {state: 'invalid', detail: config.detail}
  const remote = checks.find(check => check.name === 'remote')
  if (!remote) return {state: 'unknown', detail: 'mbx doctor reported no remote check'}
  const policy = checks.find(check => check.name === 'policy')?.detail
  if (remote.severity === 'fail') {
    // mbx wraps only a failed probe of a client it could build this way; any
    // other failure is a configuration the build would refuse too.
    const state = remote.detail.startsWith('connection check failed') ? 'unreachable' : 'invalid'
    return {state, detail: remote.detail, policy}
  }
  if (remote.detail.startsWith('not configured')) {
    return {state: 'missing', detail: remote.detail}
  }
  return {state: 'ready', detail: remote.detail, policy}
}

export function parseGithubCacheMode(value: string): GithubCacheMode {
  if (value === 'objects' || value === 'target') return value
  throw new Error(
    `github-cache-mode must be "objects" or "target", got ${JSON.stringify(value)}`
  )
}

export function cacheLinksValue(value: string, platform: NodeJS.Platform): string | undefined {
  if (value === 'auto') return platform === 'linux' ? '1' : undefined
  if (value === 'true') return '1'
  if (value === 'false') return '0'
  throw new Error(`cache-links must be "auto", "true", or "false", got ${JSON.stringify(value)}`)
}

/** The `target` payload's tool directory, which its cache entry carries. */
export const TARGET_TOOL_DIRECTORY = 'mbx-target-tool'

/** mbx's cache directory inside the tool directory, while state is carried. */
export const TARGET_MBX_CACHE_DIRECTORY = 'mbx-cache'

export function targetToolDirectory(
  env: NodeJS.ProcessEnv,
  home: string
): string {
  return path.join(env.RUNNER_TEMP || path.join(home, '.cache'), TARGET_TOOL_DIRECTORY)
}

export interface TargetModeSettings {
  /** Variables to export, in order. */
  exports: [string, string][]
  /**
   * mbx's cache directory when incremental state travels with the target, or
   * undefined when the caller's own settings leave it alone.
   */
  cacheDirectory?: string
  /** Why incremental state is not carried, when it is not. */
  skipped?: string
}

/**
 * What `incremental: false` exports: workspace crates keep no incremental
 * state. mbx turns shared incremental state on by itself in CI, which also
 * turns on eager incremental compilation, so both are turned off. A value the
 * job already set for either is kept.
 */
export function incrementalOffExports(env: NodeJS.ProcessEnv): [string, string][] {
  return ['MBX_EAGER_INCREMENTAL', 'MBX_SHARED_INCREMENTAL']
    .filter(name => env[name] === undefined)
    .map(name => [name, '0'])
}

/**
 * The variables the `target` payload exports beyond the remote and view
 * settings.
 *
 * Every one is skipped when the caller already set it, which is how a
 * workflow opts out. `targetShareOutDirDefault` has already kept build-script
 * output inside `target`. Workspace crates keep rustc's incremental state
 * from their first compilation, in an mbx cache directory inside the tool
 * directory the entry
 * already saves, so a fresh checkout compiles them incrementally instead of
 * from nothing. A caller that names mbx's cache directory or decides eager
 * incremental compilation itself keeps that choice, and the payload then
 * keeps link caching off as it always has, since nothing of it would be
 * saved.
 *
 * With the `incremental` input off, the workspace crates keep no incremental
 * state at all: mbx would otherwise turn it on by itself in CI, through
 * shared incremental state, and write it into a cache directory the entry
 * does not save. A value the caller set for either variable is kept.
 */
export function targetModeSettings(
  toolDirectory: string,
  cacheLinksInput: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  incremental = true
): TargetModeSettings {
  const exports: [string, string][] = []
  if (!incremental) {
    exports.push(...incrementalOffExports(env), ['MBX_CACHE_LINKS', '0'])
    return {exports, skipped: 'the incremental input is false'}
  }
  const owned = ['MBX_CACHE_DIR', 'MBX_EAGER_INCREMENTAL'].filter(name => env[name] !== undefined)
  if (owned.length > 0) {
    exports.push(['MBX_CACHE_LINKS', '0'])
    return {
      exports,
      skipped: `${owned.join(' and ')} ${owned.length > 1 ? 'are' : 'is'} already set`
    }
  }
  const cacheDirectory = path.join(toolDirectory, TARGET_MBX_CACHE_DIRECTORY)
  exports.push(['MBX_CACHE_DIR', cacheDirectory], ['MBX_EAGER_INCREMENTAL', '1'])
  // Keeps a newer mbx from packing incremental state into its shared store,
  // which this payload never saves.
  if (env.MBX_SHARED_INCREMENTAL === undefined) exports.push(['MBX_SHARED_INCREMENTAL', '0'])
  // The post step collects once before saving; a background sweep could still
  // be writing into the directory while it is reduced and archived.
  if (env.MBX_GC_AUTO === undefined) exports.push(['MBX_GC_AUTO', '0'])
  // A binary crate keeps incremental state only while its link is cached.
  const cacheLinks = cacheLinksValue(cacheLinksInput, platform)
  if (cacheLinks !== undefined) exports.push(['MBX_CACHE_LINKS', cacheLinks])
  return {exports, cacheDirectory}
}

/**
 * How long carried incremental state may go unused before the post step's
 * collection drops it. A dependency update, a toolchain update, or a change
 * of flags renames a crate's state directory, and the old one would otherwise
 * ride along in every later entry for mbx's default of thirty days. A week is
 * how long GitHub keeps a cache entry nothing reads.
 */
export const CARRIED_STATE_MAX_AGE = '7d'

/**
 * The environment for the post step's `mbx gc` over the carried directory:
 * the job's own, pointed at that directory, with the shorter age limit unless
 * the job chose one.
 */
export function carriedStateCollectionEnv(
  env: NodeJS.ProcessEnv,
  cacheDirectory: string
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) result[name] = value
  }
  result.MBX_CACHE_DIR = cacheDirectory
  if (env.MBX_GC_INCREMENTAL_MAX_AGE === undefined) {
    result.MBX_GC_INCREMENTAL_MAX_AGE = CARRIED_STATE_MAX_AGE
  }
  return result
}

export function releaseTarget(platform: NodeJS.Platform, arch: string): string {
  const targets: Record<string, string> = {
    'linux:x64': 'x86_64-unknown-linux-musl',
    'linux:arm64': 'aarch64-unknown-linux-musl',
    'darwin:x64': 'x86_64-apple-darwin',
    'darwin:arm64': 'aarch64-apple-darwin',
    'win32:x64': 'x86_64-pc-windows-msvc',
    'win32:arm64': 'aarch64-pc-windows-msvc'
  }
  const target = targets[`${platform}:${arch}`]
  if (!target) throw new Error(`mbx does not publish a binary for ${platform}/${arch}`)
  return target
}

export function normalizedVersion(value: string): string {
  const version = value.trim()
  if (version === 'latest') return version
  if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid mbx version ${JSON.stringify(value)}`)
  }
  return version.replace(/^v/, '')
}

/** A pinned release can be reused without asking GitHub whether "latest" moved. */
export function canReuseCachedMbx(requested: string, installed: string | undefined): boolean {
  const version = normalizedVersion(requested)
  return version !== 'latest' && installed === version
}

export function verifiedReleaseAsset(
  release: GithubRelease,
  requested: string,
  archiveName: string
): VerifiedReleaseAsset {
  const version = normalizedVersion(release.tag_name)
  if (requested !== 'latest' && version !== requested) {
    throw new Error(`GitHub returned mbx ${version} when ${requested} was requested`)
  }
  if (release.immutable !== true) {
    throw new Error(`mbx ${version} is not an immutable GitHub release`)
  }
  const asset = release.assets.find(candidate => candidate.name === archiveName)
  const sha256 = asset?.digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1]
  if (!sha256) {
    throw new Error(`${archiveName} has no valid SHA-256 digest in the mbx ${version} release`)
  }
  return {version, sha256}
}

export function generatedKey(
  os: string,
  arch: string,
  generation: string,
  toolchain: string,
  sha: string
): string {
  return `${os}-${arch}-mbx-${generation}-${toolchain}-${sha}`
}

export const MAX_CACHE_KEY_LENGTH = 512

/** Resolve the primary key while keeping generated restore prefixes shareable. */
export function primaryCacheKey(
  cacheKeyOverride: string,
  suffix: string,
  generated: string
): string {
  if (cacheKeyOverride && suffix) {
    throw new Error('cache-key and cache-key-suffix cannot be used together')
  }
  if (cacheKeyOverride) return cacheKeyOverride
  if (!suffix) return generated

  if (!/^[A-Za-z0-9._-]+$/.test(suffix)) {
    throw new Error('cache-key-suffix may contain only ASCII letters, numbers, ., _, and -')
  }
  const scoped = `${generated}-${suffix}`
  if (scoped.length > MAX_CACHE_KEY_LENGTH) {
    throw new Error(
      `generated cache key with cache-key-suffix must be at most ${MAX_CACHE_KEY_LENGTH} characters`
    )
  }
  return scoped
}

export function generatedRestoreKey(
  os: string,
  arch: string,
  generation: string,
  toolchain: string
): string {
  return `${os}-${arch}-mbx-${generation}-${toolchain}-`
}

/**
 * Prefer this job's previous target after a dependency change. Put the job
 * before the digest so GitHub can match it by prefix. ':' cannot occur in a
 * suffix, so 'test' cannot pick 'test-worker' ahead of its own older tree.
 * Replacing the old separator keeps the key's length (and room for sidecars).
 */
export function targetJobKeys(prefix: string, digest: string, suffix: string) {
  const legacy = primaryCacheKey('', suffix, prefix + digest)
  const job = `${prefix}${suffix}:`
  return {
    key: job + digest,
    legacy,
    // The service prefers an exact match, including the previous layout,
    // over all prefixes. A new job can still warm up from a sibling.
    restoreKeys: [job, legacy, prefix]
  }
}

/** Use caller prefixes as given, or the generated defaults when none were provided. */
export function effectiveRestoreKeys(
  explicit: string[],
  generated: string[]
): string[] {
  return explicit.length > 0 ? explicit : generated
}

/**
 * The restore key that leads a saving pull request back to its own latest
 * entry on its base commit.
 *
 * Its primary key is unique to the run, so it never matches. GitHub's cache
 * service takes a restore key that matches an entry exactly over every prefix
 * match, whichever order the keys were given in. Listing the base commit's own
 * key would therefore restore the base branch's entry on every revision and
 * never the pull request's own. This prefix cannot match any entry exactly. It
 * reaches the pull request's runs on that base, which GitHub finds in the pull
 * request's own scope, and the generated restore key after it falls back to
 * the pull request's newest entry and then the base branch's.
 */
export function pullRequestRestoreKey(
  os: string,
  arch: string,
  generation: string,
  toolchain: string,
  baseSha: string
): string {
  return `${generatedKey(os, arch, generation, toolchain, baseSha)}-run-`
}

/**
 * Whether an installed mbx can read and write directory-form bundles.
 *
 * `mbx cache export --format directory` arrived in mbx 1.12.0, and an older
 * binary rejects the flag outright. The form has to follow the version that is
 * actually installed, which the action learns before it builds a cache key.
 * Anything that does not parse is treated as too old: falling back to a tar
 * costs a slower restore, while guessing wrong fails the export.
 */
export function supportsDirectoryBundle(version: string): boolean {
  const parsed = /^(\d+)\.(\d+)\./.exec(version.trim().replace(/^v/, ''))
  if (!parsed) return false
  const major = Number(parsed[1])
  const minor = Number(parsed[2])
  return major > 1 || (major === 1 && minor >= 12)
}

/**
 * Generation segment of a generated key, scoped by payload so no two cache
 * formats can restore each other. `objects` keeps the bare generation because
 * that is the key space its entries were saved under before `target` became
 * the default; a directory bundle is a third payload and takes its own.
 *
 * A local backend's empty-volume fallback saves `objects` entries keyed on
 * dependencies rather than the commit, and they hold whatever that job built,
 * so `volume` gives them a key space of their own that a GitHub backend job
 * never restores and never saves over.
 */
export function githubCacheGeneration(
  generation: string,
  mode: GithubCacheMode,
  bundle: BundleForm = 'tar',
  volume = false
): string {
  if (mode !== 'objects') return `${generation}-${mode}`
  const base = volume ? `${generation}-volume` : generation
  return bundle === 'directory' ? `${base}-dir` : base
}

/** The export error that means a job completed without running an mbx build. */
export function isEmptyExport(output: string): boolean {
  return output.includes('no completed mbx builds are recorded for export group')
}

/**
 * `rustc` arguments that probe the identity of the toolchain a build will use.
 *
 * Bare `rustc` on `PATH` is rustup's shim, so it already answers for a
 * `rust-toolchain.toml` or a directory override. What it cannot see is a
 * toolchain named on the build's own command line — `mbx +1.91 check` compiles
 * with 1.91 while the shim still reports the default — and keying on the
 * default there files the 1.91 store under stable's identity, where the two
 * toolchains share one cache entry and neither restores cleanly.
 *
 * The name is the one rustup takes after a `+`, so a caller who writes the
 * sigil out the way the build spells it means the same toolchain as one who
 * does not.
 */
export function rustcIdentityArgs(toolchain: string): string[] {
  const name = toolchain.trim().replace(/^\+/, '')
  return name ? [`+${name}`, '-vV'] : ['-vV']
}

/** The `rustc` arguments that print the sysroot of the toolchain `rustcIdentityArgs` asks. */
export function rustcSysrootArgs(toolchain: string): string[] {
  const name = toolchain.trim().replace(/^\+/, '')
  return name ? [`+${name}`, '--print', 'sysroot'] : ['--print', 'sysroot']
}

/**
 * Cache-key segment naming the Rust toolchain the cache was built by.
 *
 * mbx keys every cached compilation on the compiler's identity, so a store
 * built by one toolchain matches nothing once the toolchain changes — which
 * happens under a workflow whenever a runner image updates its preinstalled
 * Rust. Scoping the generated cache key by `rustc -vV` (the same identity
 * Swatinem/rust-cache keys on) keeps each toolchain's store on its own key
 * instead of restoring hundreds of megabytes that can no longer match.
 *
 * Without a `rustc` on `PATH` the segment is the literal `norust`: the cache
 * may still hold C/C++ compilations, and a stable fallback keeps those keyed
 * consistently rather than failing the job.
 */
export function toolchainSegment(rustcIdentity: string | null): string {
  const identity = rustcIdentity?.trim()
  if (!identity) return 'norust'
  return `rust-${createHash('sha256').update(identity).digest('hex').slice(0, 12)}`
}

/**
 * Give saving runs other than pushes a fresh primary key. A dispatch or a pull
 * request can save many times against one commit, and GitHub's immutable cache
 * would otherwise keep only the first entry and drop what later runs learned
 * after restoring it.
 *
 * The `target` payload's key ends in the dependency digest instead, for every
 * run: a run whose digest has an entry restores it as an exact hit and saves
 * only its incremental state, keyed on this revision without the digest.
 */
export function cacheRevision(
  eventName: string,
  sha: string,
  save: boolean,
  runId: number,
  runAttempt: number,
  dependencySegment?: string
): string {
  if (dependencySegment) return dependencySegment
  return save && eventName !== 'push' ? `${sha}-run-${runId}-${runAttempt}` : sha
}

export interface SaveOptions {
  workflowDispatch?: boolean
  pullRequest?: boolean
  protectedBranch?: boolean
}

export interface SaveContext {
  eventName: string
  ref: string
  defaultBranch?: string | null
  /** `GITHUB_REF_PROTECTED`: the ref has branch protection or rulesets. */
  refProtected?: boolean
  /** Whether a pull request's head branch lives in the base repository. */
  sameRepository?: boolean
  /** `ACTIONS_CACHE_MODE`: the cache access GitHub granted this job. */
  cacheMode?: string
}

export interface SaveDecision {
  save: boolean
  reason: string
}

/**
 * Whether a successful job saves the GitHub cache, and why.
 *
 * Default-branch pushes always save. Protected-branch pushes, same-repository
 * pull requests, and dispatches save only when opted in. A fork pull request
 * never saves: GitHub would accept its write into the pull request's own
 * scope, but nothing about the run is trusted.
 *
 * A save the policy allows is still skipped when GitHub's `cache-mode` for
 * the job denies writes, so the decision says so up front instead of pruning
 * and exporting a payload the cache library would then drop.
 */
export function savePolicy(run: SaveContext, options: SaveOptions = {}): SaveDecision {
  const decision = eventSavePolicy(run, options)
  const mode = run.cacheMode?.trim().toLowerCase() ?? ''
  if (decision.save && !cacheModePermitsWrites(mode)) {
    return {save: false, reason: `${decision.reason}; cache-mode ${mode} does not permit writes`}
  }
  return decision
}

/**
 * The same lattice `@actions/cache` applies: an unset or unrecognized mode is
 * permissive, so runners that do not export one keep today's behavior.
 */
export function cacheModePermitsWrites(mode: string): boolean {
  if (!['none', 'read', 'write', 'write-only'].includes(mode)) return true
  return mode === 'write' || mode === 'write-only'
}

function eventSavePolicy(run: SaveContext, options: SaveOptions): SaveDecision {
  const {eventName, ref, defaultBranch} = run
  if (eventName === 'push' && ref.startsWith('refs/heads/')) {
    if (defaultBranch && ref === `refs/heads/${defaultBranch}`) {
      return {save: true, reason: 'default-branch push'}
    }
    if (!run.refProtected) return {save: false, reason: 'unprotected-branch push'}
    return options.protectedBranch
      ? {save: true, reason: 'protected-branch push'}
      : {save: false, reason: 'protected-branch push; save-on-protected-branch is off'}
  }
  if (eventName === 'pull_request') {
    if (!run.sameRepository) return {save: false, reason: 'fork pull request'}
    // Once a pull request is merged, its `closed` run reports the branch it
    // merged into, and a save there would land in that branch's scope.
    if (!/^refs\/pull\/\d+\/merge$/.test(ref)) {
      return {save: false, reason: 'pull request outside its merge ref'}
    }
    return options.pullRequest
      ? {save: true, reason: 'same-repository pull request'}
      : {save: false, reason: 'pull request; save-on-pull-request is off'}
  }
  if (eventName === 'workflow_dispatch') {
    return options.workflowDispatch
      ? {save: true, reason: 'workflow_dispatch'}
      : {save: false, reason: 'workflow_dispatch; save-on-workflow-dispatch is off'}
  }
  return {save: false, reason: `${eventName} event`}
}

export interface PullRequestRepositories {
  head?: {repo?: {full_name?: string} | null}
  base?: {repo?: {full_name?: string} | null}
}

/** A pull request whose head repository is gone is treated as a fork. */
export function isSameRepositoryPullRequest(pullRequest?: PullRequestRepositories): boolean {
  const head = pullRequest?.head?.repo?.full_name
  return Boolean(head && head === pullRequest?.base?.repo?.full_name)
}

/**
 * The Cargo target tree the `target` payload transports: `target` beside the
 * workspace named by `working-directory`, resolved against the job's working
 * directory so a workspace below the checkout root is found.
 */
export function cargoTargetDirectory(workingDirectory: string, cwd = process.cwd()): string {
  return path.resolve(cwd, workingDirectory.trim() || '.', 'target')
}

/** When each part of saving the `target` payload ended, in milliseconds. */
export interface SaveTimes {
  started: number
  /** Cargo's packages are known. */
  listed: number
  /** The tree is pruned and its records are written. */
  prepared: number
  /** The archive is made and uploaded. */
  saved: number
}

/** A line for the log saying where the save step's time went. */
export function describeSaveTimes(times: SaveTimes): string {
  const seconds = (from: number, to: number): string => `${(Math.max(0, to - from) / 1000).toFixed(1)} s`
  return (
    `Save step: ${seconds(times.started, times.listed)} listing Cargo's packages, ` +
    `${seconds(times.listed, times.prepared)} preparing the cache, ` +
    `${seconds(times.prepared, times.saved)} archiving and uploading it`
  )
}
