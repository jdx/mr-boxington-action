import {execFileSync} from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it, vi} from 'vitest'
import {checkoutOf, selectExclusions, type RestorePlan} from '../src/restore-plan.js'
import {
  copyManifestToEntry,
  describeRecord,
  describeStamp,
  fileDigest,
  listTrackedPaths,
  MAX_SECONDS_AHEAD,
  prepareSourceTimes,
  recordSourceTimes,
  runGit,
  SOURCE_TIMES_MANIFEST,
  sourceTimesEntryFile,
  sourceTimesEntryKey,
  sourceTimesEntryRestoreKeys,
  stampSourceTimes,
  trackedDirectories,
  type SourceTimesDependencies
} from '../src/source-times.js'

const posix = process.platform !== 'win32'
const SAVED = 1_700_000_000
const LATER = 1_900_000_000
const CHECKOUT = 1_800_000_000.5
const SPACED = 'dir with space/naïve é.rs'

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    {cwd, encoding: 'utf8'}
  )
}

function write(root: string, file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), {recursive: true})
  writeFileSync(path.join(root, file), content)
}

/** A committed repository with an untracked, ignored `target/`. */
function repository(): {base: string; repo: string; target: string} {
  const base = mkdtempSync(path.join(tmpdir(), 'mbx-source-times-'))
  const repo = path.join(base, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  write(repo, '.gitignore', 'target/\n')
  write(repo, 'Cargo.toml', '[package]\n')
  write(repo, 'src/lib.rs', 'a\n')
  write(repo, 'src/nested/mod.rs', 'mod nested;\n')
  write(repo, SPACED, 'fn main() {}\n')
  if (posix) {
    write(repo, 'run.sh', '#!/bin/sh\n')
    chmodSync(path.join(repo, 'run.sh'), 0o755)
    write(repo, 'tool.sh', '#!/bin/sh\n')
    symlinkSync('src/lib.rs', path.join(repo, 'link'))
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'initial')
  const target = path.join(repo, 'target')
  mkdirSync(target)
  write(target, 'sentinel', 'not tracked\n')
  return {base, repo, target}
}

function dependencies(
  repo: string,
  nowSeconds: number,
  overrides: Partial<SourceTimesDependencies> = {}
) {
  const info = vi.fn()
  const warn = vi.fn()
  const deps: SourceTimesDependencies = {
    enabled: true,
    cargoWorkspace: repo,
    targetDirectory: path.join(repo, 'target'),
    stateFile: stateFile(repo),
    now: () => nowSeconds * 1000 + 500,
    info,
    warn,
    ...overrides
  }
  return {deps, info, warn}
}

/** One state file per repository, beside it. */
function stateFile(repo: string): string {
  return path.join(path.dirname(repo), 'source-times-state.json')
}

function mtimeNs(file: string): bigint {
  return lstatSync(file, {bigint: true}).mtimeNs
}

function ns(seconds: number): bigint {
  return BigInt(seconds) * 1_000_000_000n
}

function trackedPaths(repo: string): {files: string[]; dirs: string[]} {
  const files = git(repo, 'ls-files', '-z').split('\0').filter(Boolean)
  return {files, dirs: [...trackedDirectories(files)]}
}

/** Gives every tracked path a later fractional time, as a fresh checkout would. */
function checkout(repo: string): void {
  const {files, dirs} = trackedPaths(repo)
  for (const key of [...files, ...dirs]) {
    lutimesSync(path.join(repo, key), CHECKOUT, CHECKOUT)
  }
}

function readManifest(target: string): {
  version: number
  savedAt: number
  files: Record<string, [string, number, number]>
  dirs: Record<string, [string, number]>
} {
  return JSON.parse(readFileSync(path.join(target, SOURCE_TIMES_MANIFEST), 'utf8'))
}

describe('restoring source times', () => {
  it('stamps every tracked file and directory with the whole second when nothing was saved', () => {
    const {repo} = repository()
    checkout(repo)
    const {deps, warn} = dependencies(repo, SAVED)
    const result = stampSourceTimes(deps)
    expect(warn).not.toHaveBeenCalled()
    const {files, dirs} = trackedPaths(repo)
    expect(dirs).toEqual(expect.arrayContaining(['.', 'src', 'src/nested', 'dir with space']))
    for (const key of [...files, ...dirs]) {
      expect(mtimeNs(path.join(repo, key)), key).toBe(ns(SAVED))
    }
    expect(result).toMatchObject({
      status: 'stamped',
      manifest: false,
      stamp: SAVED,
      filesKept: 0,
      filesStamped: files.length,
      dirsKept: 0,
      dirsStamped: dirs.length,
      left: 0
    })
    expect(describeStamp(result)).toBe(
      `Source times: stamped ${files.length} files and ${dirs.length} directories; ` +
        'no saved times in the restored cache'
    )
  })

  it('gives unchanged paths their recorded times and changed paths the new stamp', () => {
    const {repo, target} = repository()
    checkout(repo)
    expect(stampSourceTimes(dependencies(repo, SAVED).deps).status).toBe('stamped')
    expect(recordSourceTimes(dependencies(repo, SAVED).deps).status).toBe('recorded')
    const recorded = readManifest(target)
    expect(recorded.version).toBe(1)
    expect(recorded.savedAt).toBe(SAVED)
    expect(recorded.files[SPACED]![2]).toBe(SAVED)
    expect(recorded.dirs['.']![1]).toBe(SAVED)

    checkout(repo)
    write(repo, 'src/lib.rs', 'b\n')
    write(repo, 'Cargo.toml', '[package]\nname = "x"\n')
    write(repo, 'src/new.rs', 'new\n')
    git(repo, 'add', 'src/new.rs')
    write(repo, 'src/nested/untracked.rs', 'untracked\n')
    const sentinel = path.join(target, 'sentinel')
    lutimesSync(sentinel, CHECKOUT, CHECKOUT)
    const sentinelTime = mtimeNs(sentinel)
    if (posix) {
      chmodSync(path.join(repo, 'tool.sh'), 0o755)
      rmSync(path.join(repo, 'link'))
      symlinkSync('target/sentinel', path.join(repo, 'link'))
    }

    const {deps, warn} = dependencies(repo, LATER)
    const result = stampSourceTimes(deps)
    expect(warn).not.toHaveBeenCalled()

    const kept = ['.gitignore', 'src/nested/mod.rs', SPACED, '.', 'dir with space']
    const stamped = ['src/lib.rs', 'Cargo.toml', 'src/new.rs', 'src', 'src/nested']
    if (posix) {
      kept.push('run.sh')
      stamped.push('tool.sh', 'link')
    }
    for (const key of kept) expect(mtimeNs(path.join(repo, key)), key).toBe(ns(SAVED))
    for (const key of stamped) expect(mtimeNs(path.join(repo, key)), key).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'src/nested/untracked.rs'))).not.toBe(ns(LATER))
    expect(mtimeNs(sentinel)).toBe(sentinelTime)

    expect(result).toMatchObject({
      status: 'stamped',
      manifest: true,
      filesKept: posix ? 4 : 3,
      filesStamped: posix ? 5 : 3,
      dirsKept: 2,
      dirsStamped: 2
    })
    const summary = `kept ${posix ? 4 : 3} of ${posix ? 9 : 6} files and 2 of 4 directories`
    expect(describeStamp(result)).toMatch(
      new RegExp(
        `^Source times: ${summary} from the restored cache in \\d+\\.\\d\\d s ` +
          '\\(before the restore: 0\\.00 s restoring the saved times, 0\\.00 s on the checkout, ' +
          "0\\.00 s in git's index; after it: \\d+\\.\\d\\d s reading the saved times, " +
          "\\d+\\.\\d\\d s on the checkout, \\d+\\.\\d\\d s in git's index; " +
          `${posix ? 13 : 10} paths read after the restore\\)$`
      )
    )
  })

  it('uses what was read before the restore for paths that did not change since', () => {
    const {repo, target} = repository()
    checkout(repo)
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readFileSync(path.join(target, SOURCE_TIMES_MANIFEST))

    // The next job: a fresh checkout with one edit and no target directory.
    rmSync(target, {recursive: true})
    checkout(repo)
    write(repo, 'src/lib.rs', 'b\n')
    const digest = vi.fn(fileDigest)
    const {deps, warn} = dependencies(repo, LATER, {digest})
    const prepared = prepareSourceTimes(deps)
    expect(prepared).toBeDefined()
    const {files, dirs} = trackedPaths(repo)
    expect(digest).toHaveBeenCalledTimes(files.length)
    expect(prepared!.files.size).toBe(files.length)
    expect(prepared!.dirs.size).toBe(dirs.length)

    // The restore: the target directory appears, and so the root changes.
    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest)
    // A later step rewrites a file with the same size and puts its time back.
    const rewritten = path.join(repo, SPACED)
    const before = lstatSync(rewritten)
    writeFileSync(rewritten, 'fn mane() {}\n')
    lutimesSync(rewritten, before.atime, before.mtime)
    expect(lstatSync(rewritten).size).toBe(before.size)

    digest.mockClear()
    const result = stampSourceTimes({...deps, prepared})
    expect(warn).not.toHaveBeenCalled()
    // Only the rewritten file is read again, and the root directory listed again.
    expect(digest).toHaveBeenCalledTimes(1)
    expect(digest.mock.calls[0]![0]).toBe(rewritten)
    expect(result).toMatchObject({status: 'stamped', manifest: true, readAfter: 2})
    expect(mtimeNs(rewritten)).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'src/nested/mod.rs'))).toBe(ns(SAVED))
    expect(mtimeNs(repo)).toBe(ns(SAVED))
    expect(describeStamp(result)).toMatch(/; 2 paths read after the restore\)$/)

    // The same times as a job that prepared nothing.
    const expected = new Map(
      [...files, ...dirs].map(key => [key, mtimeNs(path.join(repo, key))] as const)
    )
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    for (const [key, time] of expected) expect(mtimeNs(path.join(repo, key)), key).toBe(time)
  })

  /**
   * A job that saved at `SAVED`, then the start of the next one: a fresh
   * checkout with no target directory, and the saved times in their own entry.
   */
  function nextJobWithEntry(): {
    repo: string
    target: string
    manifest: Buffer
    savedTimesFile: string
  } {
    const {base, repo, target} = repository()
    checkout(repo)
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    const entry = path.join(base, 'entry')
    expect(copyManifestToEntry(target, entry)).toBe(true)
    const manifest = readFileSync(path.join(target, SOURCE_TIMES_MANIFEST))
    rmSync(target, {recursive: true})
    checkout(repo)
    return {repo, target, manifest, savedTimesFile: sourceTimesEntryFile(entry)}
  }

  /** A git runner that counts the index refreshes it is asked for. */
  function countingGit(): {git: (args: string[]) => string; refreshes: () => number} {
    let count = 0
    return {
      git: args => {
        if (args.includes('update-index')) count++
        return runGit(args)
      },
      refreshes: () => count
    }
  }

  function allTimes(repo: string): Map<string, bigint> {
    const {files, dirs} = trackedPaths(repo)
    return new Map([...files, ...dirs].map(key => [key, mtimeNs(path.join(repo, key))] as const))
  }

  it('names the saved paths the checkout no longer has', () => {
    const {repo, savedTimesFile} = nextJobWithEntry()
    const before = prepareSourceTimes(dependencies(repo, LATER, {savedTimesFile}).deps)
    expect(before!.early!.gone).toEqual({files: [], dirs: []})
    git(repo, 'rm', '-q', 'src/nested/mod.rs')
    const prepared = prepareSourceTimes(dependencies(repo, LATER, {savedTimesFile}).deps)
    expect(prepared!.early!.gone).toEqual({files: ['src/nested/mod.rs'], dirs: ['src/nested']})
  })

  it('keeps the restore plan when a deletion stamps unchanged Cargo files', () => {
    const {repo, target} = repository()
    write(repo, 'Cargo.lock', 'version = 4\n')
    write(repo, 'cliff.toml', '# old\n')
    git(repo, 'add', 'Cargo.lock', 'cliff.toml')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    git(repo, 'rm', '-q', '-f', 'cliff.toml')
    checkout(repo)
    const savedTimesFile = path.join(target, SOURCE_TIMES_MANIFEST)
    const restore = () => checkoutOf(prepareSourceTimes(dependencies(repo, LATER, {savedTimesFile}).deps)!)!
    const tree = restore()
    for (const file of ['Cargo.toml', 'Cargo.lock']) {
      expect(mtimeNs(path.join(repo, file))).toBe(ns(LATER))
      expect(tree.files.get(file)).toBe(false)
    }
    const plan: RestorePlan = {
      version: 1, manifest: '', state: [],
      units: [{dir: 'script', crates: [], hashes: [], deps: [], inputs: [], watch: [], outputs: []}]
    }
    expect(selectExclusions(plan, tree)).toMatchObject({rebuilt: 0})
    expect(selectExclusions(plan, tree).reason).toBeUndefined()
    // A script watching a retimed file still observes the deletion.
    plan.units[0]!.watch = ['Cargo.toml']
    expect(selectExclusions(plan, tree).rebuilt).toBe(1)
    // A real, same-length edit beside a deletion must still restore everything.
    write(repo, 'Cargo.lock', 'version = 3\n')
    expect(selectExclusions(plan, restore()).reason).toBe('Cargo.lock changed')
  })

  it('sets times before the restore from the saved times entry and only checks after it', () => {
    const {repo, target, manifest, savedTimesFile} = nextJobWithEntry()
    write(repo, 'src/lib.rs', 'b\n')
    const digest = vi.fn(fileDigest)
    const {git: counted, refreshes} = countingGit()
    const {deps, warn, info} = dependencies(repo, LATER, {
      digest,
      git: counted,
      savedTimesFile,
      savedTimesRestoreMs: 1230
    })
    const prepared = prepareSourceTimes(deps)
    expect(prepared!.early).toMatchObject({stamp: LATER})
    // The times are already set, and git has taken note of them.
    expect(mtimeNs(path.join(repo, 'src/nested/mod.rs'))).toBe(ns(SAVED))
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(LATER))
    expect(refreshes()).toBe(1)
    expect(git(repo, 'diff-files', '--name-only').trim()).toBe('src/lib.rs')

    // The restore: the target directory appears, holding the same manifest.
    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest)
    digest.mockClear()
    // A later clock: the new time chosen before the restore is the one that stands.
    const result = stampSourceTimes({...deps, now: () => (LATER + 7) * 1000, prepared})
    expect(warn).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
    expect(digest).not.toHaveBeenCalled()
    expect(refreshes()).toBe(1)
    // Only the root directory, which the restore changed, is listed again.
    expect(result).toMatchObject({
      status: 'stamped',
      manifest: true,
      early: 'used',
      stamp: LATER,
      readAfter: 1
    })
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(LATER))
    expect(mtimeNs(repo)).toBe(ns(SAVED))
    expect(describeStamp(result)).toMatch(
      /\(before the restore: 1\.23 s restoring the saved times, .*; 1 paths read after the restore\)$/
    )
    expect(git(repo, 'diff-files', '--name-only').trim()).toBe('src/lib.rs')

    // The same times as a job that had no such entry, and the same record.
    const expected = allTimes(repo)
    expect(recordSourceTimes(dependencies(repo, LATER + 9).deps).status).toBe('recorded')
    const recorded = readManifest(target)
    checkout(repo)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(allTimes(repo)).toEqual(expected)
    recordSourceTimes(dependencies(repo, LATER + 9).deps)
    expect(readManifest(target)).toEqual(recorded)
    expect(recorded.files['src/lib.rs']).toEqual([fileDigest(path.join(repo, 'src/lib.rs'), lstatSync(path.join(repo, 'src/lib.rs'), {bigint: true})), 2, LATER])
  })

  it('decides every time again when the restored tree holds other saved times', () => {
    const {repo, target, manifest, savedTimesFile} = nextJobWithEntry()
    // A second job restores the first one's tree, builds an edit and saves:
    // its manifest gives the edited file its own time.
    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest)
    write(repo, 'src/lib.rs', 'b\n')
    stampSourceTimes(dependencies(repo, SAVED + 100).deps)
    recordSourceTimes(dependencies(repo, SAVED + 100).deps)
    const second = readFileSync(path.join(target, SOURCE_TIMES_MANIFEST))
    expect(second.equals(manifest)).toBe(false)

    // The third job finds the first job's times entry and the second job's tree.
    rmSync(target, {recursive: true})
    checkout(repo)
    const {git: counted, refreshes} = countingGit()
    const {deps, warn, info} = dependencies(repo, LATER, {git: counted, savedTimesFile})
    const prepared = prepareSourceTimes(deps)
    expect(prepared!.early).toBeDefined()
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(LATER))
    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), second)
    const result = stampSourceTimes({...deps, prepared})
    expect(warn).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(expect.stringContaining('holds other saved times'))
    expect(result).toMatchObject({status: 'stamped', manifest: true, early: 'replaced'})
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(SAVED + 100))
    expect(refreshes()).toBe(2)
    expect(() => git(repo, 'diff-index', '--quiet', 'HEAD', '--')).toThrow()
    expect(git(repo, 'diff-files', '--name-only').trim()).toBe('src/lib.rs')

    const expected = allTimes(repo)
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(allTimes(repo)).toEqual(expected)
  })

  it('reads again a path that changed after its time was set before the restore', () => {
    const {repo, target, manifest, savedTimesFile} = nextJobWithEntry()
    const digest = vi.fn(fileDigest)
    const {git: counted, refreshes} = countingGit()
    const {deps} = dependencies(repo, LATER, {digest, git: counted, savedTimesFile})
    const prepared = prepareSourceTimes(deps)
    const rewritten = path.join(repo, SPACED)
    expect(mtimeNs(rewritten)).toBe(ns(SAVED))
    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest)
    // Something rewrites a file with the same size and puts its old time back.
    writeFileSync(rewritten, 'fn mane() {}\n')
    lutimesSync(rewritten, SAVED, SAVED)
    digest.mockClear()
    const result = stampSourceTimes({...deps, prepared})
    expect(digest).toHaveBeenCalledTimes(1)
    expect(digest.mock.calls[0]![0]).toBe(rewritten)
    expect(result).toMatchObject({status: 'stamped', early: 'used', readAfter: 2})
    expect(mtimeNs(rewritten)).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'src/nested/mod.rs'))).toBe(ns(SAVED))
    expect(refreshes()).toBe(2)
  })

  it('stamps everything when the saved times entry was found and the cache was not', () => {
    const {repo, target, savedTimesFile} = nextJobWithEntry()
    const {deps, info} = dependencies(repo, LATER, {savedTimesFile})
    const prepared = prepareSourceTimes(deps)
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(SAVED))
    mkdirSync(target)
    const result = stampSourceTimes({...deps, now: () => (LATER + 3) * 1000, prepared})
    expect(info).not.toHaveBeenCalled()
    expect(result).toMatchObject({status: 'stamped', manifest: false, early: 'replaced'})
    for (const [key, time] of allTimes(repo)) expect(time, key).toBe(ns(LATER + 3))
    expect(() => git(repo, 'diff-index', '--quiet', 'HEAD', '--')).not.toThrow()
  })

  it('only reads the checkout when the saved times entry is missing or unusable', () => {
    const {repo, savedTimesFile} = nextJobWithEntry()
    const before = allTimes(repo)
    const {git: counted, refreshes} = countingGit()
    const {deps} = dependencies(repo, LATER, {git: counted})
    for (const content of [undefined, 'not json', '{"version":2}']) {
      if (content === undefined) rmSync(savedTimesFile)
      else writeFileSync(savedTimesFile, content)
      const prepared = prepareSourceTimes({...deps, savedTimesFile})
      expect(prepared!.early).toBeUndefined()
      expect(prepared!.files.size).toBe(trackedPaths(repo).files.length)
    }
    // Saved further ahead of this runner's clock than is believable.
    const ahead = JSON.stringify({version: 1, savedAt: LATER + MAX_SECONDS_AHEAD + 1, files: {}, dirs: {}})
    writeFileSync(savedTimesFile, ahead)
    expect(prepareSourceTimes({...deps, savedTimesFile})!.early).toBeUndefined()
    expect(allTimes(repo)).toEqual(before)
    expect(refreshes()).toBe(0)
  })

  it('names the saved times entry after the entry it describes', () => {
    expect(sourceTimesEntryKey('mbx-linux-abc')).toBe('mbx-linux-abc-source-times')
    expect(sourceTimesEntryRestoreKeys(['mbx-linux-base', 'mbx-linux-'])).toEqual([
      'mbx-linux-base-source-times',
      'mbx-linux--source-times',
      'mbx-linux-base',
      'mbx-linux-'
    ])
    expect(sourceTimesEntryRestoreKeys([])).toEqual([])
  })

  it('copies no saved times entry when no manifest was recorded', () => {
    const {base, target} = repository()
    const entry = path.join(base, 'entry')
    mkdirSync(entry)
    writeFileSync(sourceTimesEntryFile(entry), 'stale')
    expect(copyManifestToEntry(target, entry)).toBe(false)
    expect(copyManifestToEntry(path.join(base, 'missing'), entry)).toBe(false)
  })

  it('copies the saved times a restore found only while they are still the same', () => {
    const {base, repo, target} = repository()
    checkout(repo)
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readFileSync(path.join(target, SOURCE_TIMES_MANIFEST))
    // The next job: an exact hit, whose stamp reports what the cache held.
    checkout(repo)
    const result = stampSourceTimes(dependencies(repo, LATER).deps)
    if (result.status !== 'stamped') throw new Error('not stamped')
    expect(result.savedTimes).toMatch(/^[0-9a-f]{64}$/)
    const entry = path.join(base, 'entry')
    expect(copyManifestToEntry(target, entry, result.savedTimes)).toBe(true)
    expect(readFileSync(sourceTimesEntryFile(entry)).equals(manifest)).toBe(true)
    // The entry is the one a later job's times are set from.
    rmSync(target, {recursive: true})
    checkout(repo)
    const {deps} = dependencies(repo, LATER, {savedTimesFile: sourceTimesEntryFile(entry)})
    expect(prepareSourceTimes(deps)!.early!.manifest).toBe(result.savedTimes)

    mkdirSync(target)
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), manifest.toString().replace('"version":1', '"version":1 '))
    rmSync(entry, {recursive: true})
    expect(copyManifestToEntry(target, entry, result.savedTimes)).toBe(false)
    expect(existsSync(entry)).toBe(false)
  })

  it('reads again a path that changed just before it was first read', () => {
    // Read before anything is written, so by this clock every path changed
    // at the moment of the first read, however long the test waits to run.
    const written = Date.now()
    const {repo, target} = repository()
    rmSync(target, {recursive: true})
    const digest = vi.fn(fileDigest)
    const {files, dirs} = trackedPaths(repo)
    const {deps} = dependencies(repo, LATER, {digest, now: () => written})
    const prepared = prepareSourceTimes(deps)
    mkdirSync(target)
    digest.mockClear()
    const result = stampSourceTimes({...deps, prepared})
    expect(digest).toHaveBeenCalledTimes(files.length)
    expect(result).toMatchObject({status: 'stamped', readAfter: files.length + dirs.length})
  })

  it('prepares nothing when it will set no times', () => {
    const {repo, base} = repository()
    const {deps} = dependencies(repo, LATER)
    expect(prepareSourceTimes({...deps, enabled: false})).toBeUndefined()
    expect(prepareSourceTimes({...deps, targetHadEntries: true})).toBeUndefined()
    expect(prepareSourceTimes({...deps, cargoWorkspace: base})).toBeUndefined()
    const failing = prepareSourceTimes({
      ...deps,
      digest: () => {
        throw new Error('unreadable')
      }
    })
    expect(failing!.files.size).toBe(0)
  })

  it('does not record paths whose time changed after the job started', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    lutimesSync(path.join(repo, 'src/lib.rs'), CHECKOUT, CHECKOUT)
    lutimesSync(path.join(repo, 'src/nested'), CHECKOUT, CHECKOUT)
    const result = recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readManifest(target)
    // Listed without a time, so the next job notices if it is deleted.
    expect(manifest.files['src/lib.rs']).toEqual(['', 0, 0])
    expect(manifest.dirs['src/nested']).toBeUndefined()
    expect(manifest.files['Cargo.toml']![2]).toBe(SAVED)
    expect(manifest.dirs['src']![1]).toBe(SAVED)
    const {files, dirs} = trackedPaths(repo)
    expect(result).toMatchObject({
      status: 'recorded',
      files: files.length - 1,
      filesTotal: files.length,
      dirs: dirs.length - 1,
      dirsTotal: dirs.length,
      withheld: 0
    })
  })

  it('records no time for the sources of a crate that also read an untracked file', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    write(repo, 'generated.txt', 'one\n')
    const unit = (name: string): string => path.join(target, 'debug', 'deps', name)
    write(target, 'debug/deps/x-1.d', `${unit('x-1.d')}: src/lib.rs generated.txt\n`)
    write(target, 'debug/deps/y-1.d', `${unit('y-1.d')}: src/nested/mod.rs\n`)
    const result = recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readManifest(target)
    expect(manifest.files['src/lib.rs']).toEqual(['', 0, 0])
    expect(manifest.files['src/nested/mod.rs']![2]).toBe(SAVED)
    expect(result).toMatchObject({status: 'recorded', withheld: 1})
    expect(describeRecord(result)).toMatch(
/for the next restore in \d+\.\d\d s; 1 file was built together with files git does not track/
    )

    // The next job gives that source a new time, so Cargo checks the crate again.
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'src/nested/mod.rs'))).toBe(ns(SAVED))
  })

  it('sees an untracked file in a submodule whose build script watches its whole package', () => {
    const {base, repo, target} = repository()
    const lib = path.join(base, 'lib')
    mkdirSync(lib)
    git(lib, 'init', '-q')
    write(lib, 'Cargo.toml', '[package]\n')
    write(lib, 'build.rs', 'fn main() {}\n')
    git(lib, 'add', '-A')
    git(lib, 'commit', '-q', '-m', 'lib')
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib')
    git(repo, 'commit', '-q', '-m', 'submodule')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    const compiled = path.join(target, 'debug/build/lib/1111111111111111/out/build_script_build.d')
    write(target, path.relative(target, compiled), `${compiled}: vendor/lib/build.rs\n`)
    write(target, 'debug/build/lib/2222222222222222/run/stdout', 'cargo:rustc-cfg=x\n')
    expect(recordSourceTimes(dependencies(repo, SAVED).deps)).toMatchObject({withheld: 0})
    expect(readManifest(target).files['vendor/lib/build.rs']![2]).toBe(SAVED)

    write(repo, 'vendor/lib/local.txt', 'made by an earlier step\n')
    expect(recordSourceTimes(dependencies(repo, SAVED).deps)).toMatchObject({withheld: 1})
    expect(readManifest(target).files['vendor/lib/build.rs']).toEqual(['', 0, 0])
  })

  it('records nothing when a build script ran and its sources are not in the target', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    expect(existsSync(path.join(target, SOURCE_TIMES_MANIFEST))).toBe(true)
    write(target, 'debug/build/x/0123456789abcdef/run/stdout', 'cargo:rerun-if-changed=a\n')
    const {deps, info} = dependencies(repo, SAVED)
    expect(recordSourceTimes(deps)).toEqual({status: 'skipped'})
    expect(existsSync(path.join(target, SOURCE_TIMES_MANIFEST))).toBe(false)
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(/^Source times: not recorded because the build script that wrote /)
    )
  })

  it('treats a manifest it cannot use as no manifest', () => {
    const {repo, target} = repository()
    const bad = [
      '{not json',
      JSON.stringify({version: 2, savedAt: SAVED, files: {}, dirs: {}}),
      JSON.stringify({version: 1, savedAt: SAVED, files: [], dirs: {}}),
      JSON.stringify({version: 1, savedAt: SAVED, files: {'Cargo.toml': ['d', 1]}, dirs: {}}),
      JSON.stringify({version: 1, files: {}, dirs: {}}),
      JSON.stringify({version: 1, savedAt: SAVED + 0.5, files: {}, dirs: {}}),
      JSON.stringify({version: 1, savedAt: LATER + MAX_SECONDS_AHEAD + 1, files: {}, dirs: {}}),
      JSON.stringify(null)
    ]
    for (const text of bad) {
      writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), text)
      checkout(repo)
      const {deps, info, warn} = dependencies(repo, LATER)
      const result = stampSourceTimes(deps)
      expect(warn).not.toHaveBeenCalled()
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Source times: ignoring the saved times in the restored cache because /
        )
      )
      expect(result).toMatchObject({status: 'stamped', manifest: false, filesKept: 0, dirsKept: 0})
      expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(LATER))
    }
  })

  it('stamps a path whose recorded time is after the save, negative or fractional', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readManifest(target)
    manifest.files['Cargo.toml']![2] = manifest.savedAt + 1
    manifest.files['src/lib.rs']![2] = -5
    manifest.files['.gitignore']![2] = SAVED + 0.5
    manifest.dirs['src']![1] = 0
    writeFileSync(path.join(target, SOURCE_TIMES_MANIFEST), JSON.stringify(manifest))
    checkout(repo)
    const {deps, warn} = dependencies(repo, LATER)
    stampSourceTimes(deps)
    expect(warn).not.toHaveBeenCalled()
    for (const key of ['Cargo.toml', 'src/lib.rs', '.gitignore', 'src']) {
      expect(mtimeNs(path.join(repo, key)), key).toBe(ns(LATER))
    }
    expect(mtimeNs(path.join(repo, SPACED))).toBe(ns(SAVED))
  })

  it('never touches a path the manifest names outside the tracked files', () => {
    const {base, repo, target} = repository()
    const outside = path.join(base, 'outside.txt')
    writeFileSync(outside, 'outside\n')
    lutimesSync(outside, CHECKOUT, CHECKOUT)
    const before = mtimeNs(outside)
    const record: [string, number, number] = [
      fileDigest(outside, lstatSync(outside, {bigint: true})),
      8,
      SAVED
    ]
    writeFileSync(
      path.join(target, SOURCE_TIMES_MANIFEST),
      JSON.stringify({
        version: 1,
        savedAt: SAVED,
        files: {'../outside.txt': record, [outside]: record},
        dirs: {'..': ['d:0', SAVED], [base]: ['d:0', SAVED]}
      })
    )
    const {deps, warn} = dependencies(repo, LATER)
    expect(stampSourceTimes(deps).status).toBe('stamped')
    expect(warn).not.toHaveBeenCalled()
    expect(mtimeNs(outside)).toBe(before)
  })

  it('never touches untracked files', () => {
    const {repo} = repository()
    write(repo, 'notes.txt', 'mine\n')
    write(repo, 'src/scratch.rs', 'mine\n')
    for (const key of ['notes.txt', 'src/scratch.rs']) {
      lutimesSync(path.join(repo, key), CHECKOUT, CHECKOUT)
    }
    const before = ['notes.txt', 'src/scratch.rs'].map(key => mtimeNs(path.join(repo, key)))
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(['notes.txt', 'src/scratch.rs'].map(key => mtimeNs(path.join(repo, key)))).toEqual(
      before
    )
  })

  it('leaves times alone outside a git repository and removes a stale manifest at save', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'mbx-source-times-plain-'))
    const workspace = path.join(base, 'plain')
    const target = path.join(workspace, 'target')
    mkdirSync(target, {recursive: true})
    write(workspace, 'Cargo.toml', '[package]\n')
    lutimesSync(path.join(workspace, 'Cargo.toml'), CHECKOUT, CHECKOUT)
    const before = mtimeNs(path.join(workspace, 'Cargo.toml'))
    const manifest = path.join(target, SOURCE_TIMES_MANIFEST)
    writeFileSync(manifest, JSON.stringify({version: 1, files: {}, dirs: {}}))
    // Keeps git from finding a repository above the temporary directory.
    const outsideRepository = (args: string[]) => {
      const previous = process.env.GIT_CEILING_DIRECTORIES
      process.env.GIT_CEILING_DIRECTORIES = base
      try {
        return runGit(args)
      } finally {
        if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES
        else process.env.GIT_CEILING_DIRECTORIES = previous
      }
    }

    const stamped = dependencies(workspace, LATER, {git: outsideRepository})
    expect(stampSourceTimes(stamped.deps)).toEqual({status: 'skipped'})
    expect(stamped.info).toHaveBeenCalledTimes(1)
    expect(stamped.info.mock.calls[0]![0]).toMatch(/^Source times: left alone because /)
    expect(stamped.warn).not.toHaveBeenCalled()
    expect(mtimeNs(path.join(workspace, 'Cargo.toml'))).toBe(before)

    const recorded = dependencies(workspace, LATER, {git: outsideRepository})
    writeFileSync(
      recorded.deps.stateFile,
      JSON.stringify({version: 1, stamp: SAVED, files: {}, dirs: {}})
    )
    expect(recordSourceTimes(recorded.deps)).toEqual({status: 'skipped'})
    expect(recorded.info.mock.calls[0]![0]).toMatch(/^Source times: not recorded because could not/)
    expect(recorded.warn).not.toHaveBeenCalled()
    expect(existsSync(manifest)).toBe(false)
  })

  it('leaves times alone when git is missing', () => {
    const {repo} = repository()
    const missing = () => {
      throw Object.assign(new Error('spawnSync git ENOENT'), {code: 'ENOENT'})
    }
    checkout(repo)
    const before = mtimeNs(path.join(repo, 'Cargo.toml'))
    const {deps, info, warn} = dependencies(repo, LATER, {git: missing})
    expect(stampSourceTimes(deps)).toEqual({status: 'skipped'})
    expect(info.mock.calls[0]![0]).toMatch(/ENOENT/)
    expect(warn).not.toHaveBeenCalled()
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(before)
  })

  it('lists without --recurse-submodules when git refuses it', () => {
    const {repo} = repository()
    const calls: string[][] = []
    const oldGit = (args: string[]) => {
      calls.push(args)
      if (args.includes('--recurse-submodules')) throw new Error('unknown option')
      return runGit(args)
    }
    const listed = listTrackedPaths(repo, oldGit)
    expect(typeof listed).toBe('object')
    expect((listed as {paths: string[]}).paths).toContain(SPACED)
    expect(calls.at(-1)).toEqual(['-C', expect.any(String), 'ls-files', '-z'])
  })

  it('removes a restored manifest and records nothing when the input is false', () => {
    const {repo, target} = repository()
    const manifest = path.join(target, SOURCE_TIMES_MANIFEST)
    writeFileSync(manifest, JSON.stringify({version: 1, files: {}, dirs: {}}))
    const {deps, warn} = dependencies(repo, LATER, {enabled: false})
    expect(recordSourceTimes(deps)).toEqual({status: 'disabled'})
    expect(warn).not.toHaveBeenCalled()
    expect(existsSync(manifest)).toBe(false)
  })

  it('touches nothing when the input is false', () => {
    const {repo} = repository()
    checkout(repo)
    const before = mtimeNs(path.join(repo, 'Cargo.toml'))
    const {deps, info} = dependencies(repo, LATER, {enabled: false})
    expect(stampSourceTimes(deps)).toEqual({status: 'disabled'})
    expect(info).toHaveBeenCalledWith(
      'Left source modification times alone because restore-source-times is false'
    )
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(before)
  })

  it('warns instead of throwing when the manifest cannot be written', () => {
    const {repo} = repository()
    const {deps, warn} = dependencies(repo, SAVED, {
      targetDirectory: path.join(repo, 'missing', 'target')
    })
    expect(stampSourceTimes(deps).status).toBe('stamped')
    expect(recordSourceTimes(deps)).toEqual({status: 'failed'})
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toMatch(/^Could not record source modification times: /)
  })

  it('keeps the recorded time of a path with a space and a non-ASCII name', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    expect(Object.keys(readManifest(target).files)).toContain(SPACED)
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(mtimeNs(path.join(repo, SPACED))).toBe(ns(SAVED))
    expect(mtimeNs(path.join(repo, 'dir with space'))).toBe(ns(SAVED))
  })

  it('gives a changed file a time after the save when this runner clock is behind', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, LATER).deps)
    recordSourceTimes(dependencies(repo, LATER).deps)
    const savedAt = readManifest(target).savedAt
    expect(savedAt).toBe(LATER)
    checkout(repo)
    write(repo, 'src/lib.rs', 'b\n')
    // This runner believes it is ten minutes before the tree was saved.
    const result = stampSourceTimes(dependencies(repo, LATER - 600).deps)
    expect(result).toMatchObject({status: 'stamped', manifest: true, stamp: savedAt + 1})
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(savedAt + 1))
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(LATER))
    // The next save is no earlier than any time it records.
    recordSourceTimes(dependencies(repo, LATER - 600).deps)
    const next = readManifest(target)
    expect(next.files['src/lib.rs']![2]).toBe(savedAt + 1)
    expect(next.savedAt).toBe(savedAt + 1)
  })

  it('gives a changed file a later second when restored in the second it was saved', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    checkout(repo)
    write(repo, 'src/lib.rs', 'b\n')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(readManifest(target).savedAt + 1))
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(SAVED))
  })

  it('does not record a file edited after the job started, whatever time it was given', () => {
    const {repo, target} = repository()
    stampSourceTimes(dependencies(repo, SAVED).deps)
    // An old whole-second time, as an archive extraction would give.
    write(repo, 'src/lib.rs', 'b\n')
    lutimesSync(path.join(repo, 'src/lib.rs'), SAVED - 100, SAVED - 100)
    // The very time the main step set.
    write(repo, 'Cargo.toml', '[package]\nname = "x"\n')
    lutimesSync(path.join(repo, 'Cargo.toml'), SAVED, SAVED)
    write(repo, 'src/nested/mod.rs', 'mod other;\n')
    lutimesSync(path.join(repo, 'src/nested/mod.rs'), SAVED, SAVED)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    const manifest = readManifest(target)
    for (const key of ['src/lib.rs', 'Cargo.toml', 'src/nested/mod.rs']) {
      expect(manifest.files[key], key).toEqual(['', 0, 0])
    }
    expect(manifest.files['.gitignore']![2]).toBe(SAVED)

    // A later job whose checkout has exactly the edited content.
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    for (const key of ['src/lib.rs', 'Cargo.toml', 'src/nested/mod.rs']) {
      expect(mtimeNs(path.join(repo, key)), key).toBe(ns(LATER))
    }
    expect(mtimeNs(path.join(repo, '.gitignore'))).toBe(ns(SAVED))
  })

  it('stamps the tracked files beside a deleted one', () => {
    const {repo} = repository()
    write(repo, 'pkg/Cargo.toml', '[package]\n')
    write(repo, 'pkg/assets/a.txt', 'a\n')
    write(repo, 'pkg/assets/b.txt', 'b\n')
    write(repo, 'data/x/only.txt', 'only\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'more')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)

    git(repo, 'rm', '-q', 'pkg/assets/b.txt', 'data/x/only.txt')
    expect(existsSync(path.join(repo, 'data'))).toBe(false)
    checkout(repo)
    const {deps, warn} = dependencies(repo, LATER)
    stampSourceTimes(deps)
    expect(warn).not.toHaveBeenCalled()
    // Beside the deleted file.
    expect(mtimeNs(path.join(repo, 'pkg/assets/a.txt'))).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'pkg/assets'))).toBe(ns(LATER))
    // `data` is gone, so the nearest directory holding a tracked file is the root.
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, '.gitignore'))).toBe(ns(LATER))
    // The manifest of the package `b.txt` was deleted from.
    expect(mtimeNs(path.join(repo, 'pkg/Cargo.toml'))).toBe(ns(LATER))
    // Elsewhere nothing changed.
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(ns(SAVED))
    expect(mtimeNs(path.join(repo, 'src'))).toBe(ns(SAVED))
  })

  it("stamps the manifest of the package a file was deleted from, even far above it", () => {
    const {repo} = repository()
    write(repo, 'pkg/Cargo.toml', '[package]\n')
    write(repo, 'pkg/build.rs', 'fn main() {}\n')
    write(repo, 'pkg/assets/deep/a.txt', 'a\n')
    write(repo, 'pkg/assets/deep/b.txt', 'b\n')
    write(repo, 'other/Cargo.toml', '[package]\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'more')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)

    git(repo, 'rm', '-q', 'pkg/assets/deep/b.txt')
    checkout(repo)
    const {deps, warn} = dependencies(repo, LATER)
    stampSourceTimes(deps)
    expect(warn).not.toHaveBeenCalled()
    // `exclude` or `include` can leave `a.txt` out of Cargo's list of the
    // package's files, but never its manifest.
    expect(mtimeNs(path.join(repo, 'pkg/assets/deep/a.txt'))).toBe(ns(LATER))
    expect(mtimeNs(path.join(repo, 'pkg/Cargo.toml'))).toBe(ns(LATER))
    // Only the nearest manifest, and nothing else in the package.
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(SAVED))
    expect(mtimeNs(path.join(repo, 'pkg/build.rs'))).toBe(ns(SAVED))
    expect(mtimeNs(path.join(repo, 'other/Cargo.toml'))).toBe(ns(SAVED))
  })

  it('touches nothing when the target directory held files before the restore', () => {
    const {repo, target} = repository()
    const manifest = path.join(target, SOURCE_TIMES_MANIFEST)
    writeFileSync(manifest, JSON.stringify({version: 1, savedAt: SAVED, files: {}, dirs: {}}))
    checkout(repo)
    const before = mtimeNs(path.join(repo, 'Cargo.toml'))
    const {deps, info, warn} = dependencies(repo, LATER, {targetHadEntries: true})
    expect(stampSourceTimes(deps)).toEqual({status: 'skipped'})
    expect(info.mock.calls[0]![0]).toMatch(/^Source times: left alone because the target directory/)
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(before)
    expect(existsSync(deps.stateFile)).toBe(false)
    // With nothing set, the save records nothing and drops the old manifest.
    expect(recordSourceTimes(deps)).toEqual({status: 'skipped'})
    expect(info.mock.calls.at(-1)![0]).toBe(
      'Source times: not recorded because none were set when the job started'
    )
    expect(warn).not.toHaveBeenCalled()
    expect(existsSync(manifest)).toBe(false)
  })

  it('forgets an earlier state when it sets nothing', () => {
    const {repo, target} = repository()
    const first = dependencies(repo, SAVED)
    stampSourceTimes(first.deps)
    expect(existsSync(first.deps.stateFile)).toBe(true)
    stampSourceTimes(dependencies(repo, SAVED, {targetHadEntries: true}).deps)
    expect(existsSync(first.deps.stateFile)).toBe(false)
    expect(recordSourceTimes(dependencies(repo, SAVED).deps)).toEqual({status: 'skipped'})
    expect(existsSync(path.join(target, SOURCE_TIMES_MANIFEST))).toBe(false)
  })

  it('leaves git seeing a clean checkout', () => {
    const {repo} = repository()
    const clean = () => git(repo, 'diff-index', '--quiet', 'HEAD', '--')
    // Without the refresh, plumbing reports the stamped files as modified.
    const withoutRefresh = (args: string[]) => (args.includes('update-index') ? '' : runGit(args))
    stampSourceTimes(dependencies(repo, SAVED, {git: withoutRefresh}).deps)
    expect(clean).toThrow()
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(clean).not.toThrow()
  })

  it('leaves a path it cannot read alone and does not record it', () => {
    const {repo, target} = repository()
    checkout(repo)
    const before = mtimeNs(path.join(repo, 'src/lib.rs'))
    const digest = (file: string, stats: Parameters<typeof fileDigest>[1]) => {
      if (file.endsWith('lib.rs')) throw new Error('unreadable')
      return fileDigest(file, stats)
    }
    const {deps, warn} = dependencies(repo, SAVED, {digest})
    const result = stampSourceTimes(deps)
    expect(result).toMatchObject({status: 'stamped', left: 1})
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toBe(
      'Source times: could not set 1 paths, the first being src/lib.rs: unreadable'
    )
    expect(mtimeNs(path.join(repo, 'src/lib.rs'))).toBe(before)
    expect(mtimeNs(path.join(repo, 'Cargo.toml'))).toBe(ns(SAVED))
    recordSourceTimes(dependencies(repo, SAVED).deps)
    expect(readManifest(target).files['src/lib.rs']).toEqual(['', 0, 0])
  })

  it('handles a tracked file named __proto__', () => {
    const {repo, target} = repository()
    write(repo, '__proto__', 'x\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'proto')
    stampSourceTimes(dependencies(repo, SAVED).deps)
    recordSourceTimes(dependencies(repo, SAVED).deps)
    expect(readFileSync(path.join(target, SOURCE_TIMES_MANIFEST), 'utf8')).toContain(
      '"__proto__":["f:'
    )
    checkout(repo)
    stampSourceTimes(dependencies(repo, LATER).deps)
    expect(mtimeNs(path.join(repo, '__proto__'))).toBe(ns(SAVED))
  })
})
