import {createHash} from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
  CARRIED_DIRECTORY,
  CARRIED_FILE,
  MAX_CARRIED_FILE_BYTES,
  carriedCheckout,
  finishCarried,
  placeCarried,
  planCarried,
  readCarried,
  writeCarried,
  type CarriedRecords,
  type CarryPlan
} from '../src/carried.js'
import type {ScriptRun} from '../src/source-inputs.js'
import {directoryDigest, type GitRunner} from '../src/source-times.js'

const posix = process.platform !== 'win32'
/** When the build script started and when Cargo wrote down that it had finished. */
const STARTED = 1_800_000_000.5
const FINISHED = 1_800_000_010.25
const DURING = 1_800_000_005.75
const BEFORE = 1_799_999_000
const STAMP = 1_900_000_000
const GENERATED = 'crates/a/data/primer.bin'
const SAVED_TIMES = 'a'.repeat(64)

function write(file: string, content: string, seconds?: number): void {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, content)
  if (seconds !== undefined) utimesSync(file, seconds, seconds)
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function seconds(file: string): number {
  return Number(lstatSync(file, {bigint: true}).mtimeNs) / 1e9
}

interface Tree {
  root: string
  entry: string
  runs: ScriptRun[]
  trackedDirs: Set<string>
  /** Adds a build script run that watched `watched` and the paths in `untracked`. */
  run: (name: string, started: number, finished: number, watched: string[], untracked: string[]) => void
  git: (ignored?: string[], tracked?: string[]) => GitRunner
}

/** A repository whose package `crates/a` has a build script that wrote `GENERATED` while it ran. */
function tree(): Tree {
  const base = mkdtempSync(path.join(tmpdir(), 'mbx-carried-'))
  const root = path.join(base, 'repo')
  for (const file of ['Cargo.toml', 'crates/a/Cargo.toml', 'crates/a/build.rs', 'crates/a/src/lib.rs']) {
    write(path.join(root, file), file, BEFORE)
  }
  const t: Tree = {
    root,
    entry: path.join(base, 'entry'),
    runs: [],
    trackedDirs: new Set(['.', 'crates', 'crates/a', 'crates/a/src']),
    run: (name, started, finished, watched, untracked) => {
      const directory = path.join(root, 'target', 'debug', 'build', name, '0123456789abcdef', 'run')
      write(path.join(directory, 'stdout'), '', started)
      write(path.join(directory, 'stderr'), '', finished)
      t.runs.push({output: path.join(directory, 'stdout'), watched, untracked})
    },
    git:
      (ignored = [GENERATED], tracked = []) =>
      args => {
        if (args.includes('--show-toplevel')) return `${root}\n`
        const keys = args.slice(args.indexOf('--') + 1)
        if (args.includes('check-ignore')) {
          const found = keys.filter(key => ignored.includes(key))
          if (found.length === 0) throw new Error('git check-ignore exited with 1')
          return found.map(key => `${key}\n`).join('')
        }
        if (args.includes('ls-files')) return keys.filter(key => tracked.includes(key)).map(key => `${key}\0`).join('')
        throw new Error(`unexpected git ${args.join(' ')}`)
      }
  }
  write(path.join(root, GENERATED), 'primer', DURING)
  utimesSync(path.join(root, 'crates/a/data'), DURING, DURING)
  utimesSync(path.join(root, 'crates/a'), DURING, DURING)
  mkdirSync(t.entry, {recursive: true})
  return t
}

/** The run aube's resolver has: it watched its package, the file and the file's directory. */
function ownRun(t: Tree): void {
  t.run('a', STARTED, FINISHED, ['crates/a', GENERATED, 'crates/a/data'], ['crates/a/data', GENERATED])
}

function plan(t: Tree, overrides: Partial<Parameters<typeof planCarried>[0]> = {}): CarryPlan {
  return planCarried({root: t.root, runs: t.runs, trackedDirs: t.trackedDirs, git: t.git(), ...overrides})
}

/** A tree whose file was planned and written to the entry, as a save leaves it. */
function saved(): {t: Tree; records: CarriedRecords} {
  const t = tree()
  ownRun(t)
  expect(writeCarried(t.entry, plan(t), SAVED_TIMES)).toBe(true)
  const records = readCarried(t.entry)
  if (!records) throw new Error('no records were written')
  return {t, records}
}

/** A fresh checkout of the same repository beside a saved entry. */
function checkout(t: Tree): string {
  const root = path.join(path.dirname(t.root), 'fresh')
  for (const file of ['Cargo.toml', 'crates/a/Cargo.toml', 'crates/a/build.rs', 'crates/a/src/lib.rs']) {
    write(path.join(root, file), file, STAMP)
  }
  return root
}

function place(t: Tree, root: string, savedTimes: string | null = SAVED_TIMES, tracked: string[] = []) {
  const git = t.git([GENERATED], tracked)
  return placeCarried({
    entryDirectory: t.entry,
    cargoWorkspace: root,
    savedTimes: savedTimes ?? undefined,
    git: args => (args.includes('--show-toplevel') ? `${root}\n` : git(args))
  })
}

describe('planning what to carry', () => {
  it('carries a file a build script wrote while it ran, with the directories it changed', () => {
    const t = tree()
    ownRun(t)
    const carry = plan(t)
    expect([...carry.files]).toEqual([
      [GENERATED, {sha256: sha256('primer'), size: 6, seconds: 1_800_000_000, executable: false}]
    ])
    expect([...carry.dirs.keys()].sort()).toEqual(['crates/a', 'crates/a/data'])
    expect(carry.dirs.get('crates/a')).toEqual({
      digest: directoryDigest(path.join(t.root, 'crates/a')),
      seconds: 1_800_000_000
    })
    expect([...carry.covered].sort()).toEqual(['crates/a/data', GENERATED])
  })

  it('leaves a file that was there before the script started to the step that supplied it', () => {
    const t = tree()
    ownRun(t)
    utimesSync(path.join(t.root, GENERATED), BEFORE, BEFORE)
    const carry = plan(t)
    expect(carry.files.size).toBe(0)
    expect(carry.covered.size).toBe(0)
  })

  it('does not carry a file written after the script finished', () => {
    const t = tree()
    ownRun(t)
    utimesSync(path.join(t.root, GENERATED), FINISHED + 1, FINISHED + 1)
    expect(plan(t).files.size).toBe(0)
  })

  it('does not carry a file git does not ignore', () => {
    const t = tree()
    ownRun(t)
    expect(plan(t, {git: t.git([])}).files.size).toBe(0)
  })

  it('does not carry a file a compiled unit read', () => {
    const t = tree()
    ownRun(t)
    expect(plan(t, {readByUnits: new Set([GENERATED])}).files.size).toBe(0)
  })

  it('does not carry a file over the size limit', () => {
    const t = tree()
    ownRun(t)
    truncateSync(path.join(t.root, GENERATED), MAX_CARRIED_FILE_BYTES + 1)
    utimesSync(path.join(t.root, GENERATED), DURING, DURING)
    expect(plan(t).files.size).toBe(0)
  })

  it('carries a directory whole or not at all', () => {
    const t = tree()
    ownRun(t)
    write(path.join(t.root, 'crates/a/data/notes.txt'), 'mine', BEFORE)
    const carry = plan(t, {git: t.git([GENERATED, 'crates/a/data/notes.txt'])})
    // The file itself was watched by name, so it is still carried; the
    // directory holding a file nobody generated is not covered.
    expect([...carry.files.keys()]).toEqual([GENERATED])
    expect([...carry.covered]).toEqual([GENERATED])
  })

  it.runIf(posix)('does not carry a directory that holds a symbolic link', () => {
    const t = tree()
    t.run('a', STARTED, FINISHED, ['crates/a/data'], ['crates/a/data'])
    symlinkSync('primer.bin', path.join(t.root, 'crates/a/data/latest'))
    expect(plan(t).files.size).toBe(0)
  })

  it('does not carry a file two scripts could each have written', () => {
    const t = tree()
    ownRun(t)
    t.run('b', STARTED + 1, FINISHED, [GENERATED], [GENERATED])
    expect(plan(t).files.size).toBe(0)
  })

  it('gives a file two scripts watch a time before the earlier one started', () => {
    const t = tree()
    ownRun(t)
    // Started after the file was written: it only read it.
    t.run('b', FINISHED + 5, FINISHED + 6, [GENERATED], [GENERATED])
    expect(plan(t).files.get(GENERATED)?.seconds).toBe(1_800_000_000)
  })

  it('carries nothing a run without a readable finish time watches', () => {
    const t = tree()
    const directory = path.join(t.root, 'target', 'debug', 'build', 'a', 'ffff', 'run')
    write(path.join(directory, 'stdout'), '', STARTED)
    t.runs.push({output: path.join(directory, 'stdout'), watched: [GENERATED], untracked: [GENERATED]})
    expect(plan(t).files.size).toBe(0)
  })

  it('carries again what this action put back and nobody changed', () => {
    const {t, records} = saved()
    // The next job: the script did not run, and the paths have the times they were given.
    const {seconds: given} = records.files[GENERATED]!
    for (const key of [GENERATED, 'crates/a/data', 'crates/a']) {
      utimesSync(path.join(t.root, key), given, given)
    }
    expect(plan(t).files.size).toBe(0)
    const again = plan(t, {restored: records})
    expect(again.files.get(GENERATED)).toEqual(records.files[GENERATED])
    expect([...again.dirs.keys()].sort()).toEqual(['crates/a', 'crates/a/data'])
    // Edited since: not the file this action put back.
    write(path.join(t.root, GENERATED), 'edited', given)
    expect(plan(t, {restored: records}).files.size).toBe(0)
  })
})

describe('saving what is carried', () => {
  it('writes the files and a record tied to the saved times', () => {
    const {t, records} = saved()
    expect(records.savedTimes).toBe(SAVED_TIMES)
    expect(Object.keys(records.files)).toEqual([GENERATED])
    expect(readFileSync(path.join(t.entry, CARRIED_DIRECTORY, GENERATED), 'utf8')).toBe('primer')
  })

  it('writes nothing when a file changed after it was planned', () => {
    const t = tree()
    ownRun(t)
    const carry = plan(t)
    write(path.join(t.root, GENERATED), 'changed')
    expect(writeCarried(t.entry, carry, SAVED_TIMES)).toBe(false)
    expect(existsSync(path.join(t.entry, CARRIED_FILE))).toBe(false)
    expect(existsSync(path.join(t.entry, CARRIED_DIRECTORY))).toBe(false)
  })

  it('removes an earlier record when nothing is carried', () => {
    const {t} = saved()
    expect(writeCarried(t.entry, {root: t.root, files: new Map(), dirs: new Map(), covered: new Set()}, SAVED_TIMES)).toBe(false)
    expect(readCarried(t.entry)).toBeUndefined()
  })

  it('does not read a record that names a path outside the repository', () => {
    const {t, records} = saved()
    const file = records.files[GENERATED]!
    for (const key of ['../outside', '/etc/passwd', 'a//b', 'a/./b', '']) {
      writeFileSync(path.join(t.entry, CARRIED_FILE), JSON.stringify({...records, files: {[key]: file}}))
      expect(readCarried(t.entry)).toBeUndefined()
    }
    writeFileSync(path.join(t.entry, CARRIED_FILE), JSON.stringify({...records, version: 2}))
    expect(readCarried(t.entry)).toBeUndefined()
    writeFileSync(path.join(t.entry, CARRIED_FILE), '{')
    expect(readCarried(t.entry)).toBeUndefined()
  })
})

describe('putting carried files back', () => {
  it('puts back a file the checkout does not have and gives it the old time after the restore', () => {
    const {t, records} = saved()
    const root = checkout(t)
    const restore = place(t, root)
    expect(restore && [...restore.files]).toEqual([[GENERATED, 'placed']])
    expect(restore?.made).toEqual(['crates/a/data'])
    expect(readFileSync(path.join(root, GENERATED), 'utf8')).toBe('primer')
    expect(carriedCheckout(restore!)).toEqual({
      files: new Map([[GENERATED, true]]),
      dirs: new Map([
        ['crates/a/data', true],
        ['crates/a', true]
      ])
    })
    const result = finishCarried(restore!, {savedTimes: SAVED_TIMES, stamp: STAMP})
    expect(result).toEqual({applied: true, filesKept: 1, dirsKept: 2, filesChanged: 0, removed: 0})
    const given = records.files[GENERATED]!.seconds
    expect(given).toBeLessThanOrEqual(STARTED)
    for (const key of [GENERATED, 'crates/a/data', 'crates/a']) {
      expect(seconds(path.join(root, key))).toBe(given)
    }
  })

  it('never overwrites a file: the same content keeps the old time, other content gets a new one', () => {
    const {t, records} = saved()
    const same = checkout(t)
    write(path.join(same, GENERATED), 'primer', STAMP + 5)
    const kept = place(t, same)
    expect(kept && [...kept.files]).toEqual([[GENERATED, 'same']])
    finishCarried(kept!, {savedTimes: SAVED_TIMES, stamp: STAMP})
    expect(seconds(path.join(same, GENERATED))).toBe(records.files[GENERATED]!.seconds)

    const other = path.join(path.dirname(t.root), 'other')
    write(path.join(other, GENERATED), 'newer primer', BEFORE)
    const differs = place(t, other)
    expect(differs && [...differs.files]).toEqual([[GENERATED, 'differs']])
    expect(carriedCheckout(differs!).files.get(GENERATED)).toBe(false)
    const result = finishCarried(differs!, {savedTimes: SAVED_TIMES, stamp: STAMP})
    expect(result).toMatchObject({applied: true, filesKept: 0, filesChanged: 1})
    expect(readFileSync(path.join(other, GENERATED), 'utf8')).toBe('newer primer')
    // An old time on other content would hide the change from Cargo.
    expect(seconds(path.join(other, GENERATED))).toBe(STAMP)
  })

  it('does not give a directory the old time when it lists other names', () => {
    const {t, records} = saved()
    const root = checkout(t)
    write(path.join(root, 'crates/a/new.rs'), 'new', STAMP)
    const restore = place(t, root)
    expect(carriedCheckout(restore!).dirs).toEqual(
      new Map([
        ['crates/a/data', true],
        ['crates/a', false]
      ])
    )
    utimesSync(path.join(root, 'crates/a'), STAMP, STAMP)
    expect(finishCarried(restore!, {savedTimes: SAVED_TIMES, stamp: STAMP}).dirsKept).toBe(1)
    expect(seconds(path.join(root, 'crates/a'))).toBe(STAMP)
    expect(seconds(path.join(root, 'crates/a/data'))).toBe(records.dirs['crates/a/data']!.seconds)
  })

  it('takes the files back when another tree was restored than the one they were saved with', () => {
    const {t} = saved()
    for (const restored of [{savedTimes: 'b'.repeat(64), stamp: STAMP}, {stamp: STAMP}, {}]) {
      const root = mkdtempSync(path.join(tmpdir(), 'mbx-carried-fresh-'))
      write(path.join(root, 'crates/a/build.rs'), 'build', STAMP)
      const restore = place(t, root)
      expect(existsSync(path.join(root, GENERATED))).toBe(true)
      const result = finishCarried(restore!, restored)
      expect(result).toEqual({applied: false, filesKept: 0, dirsKept: 0, filesChanged: 0, removed: 1})
      expect(existsSync(path.join(root, 'crates/a/data'))).toBe(false)
      expect(existsSync(path.join(root, 'crates/a/build.rs'))).toBe(true)
    }
  })

  it('takes back only what it put there', () => {
    const {t} = saved()
    const root = checkout(t)
    write(path.join(root, GENERATED), 'primer', STAMP + 5)
    const restore = place(t, root)
    expect(finishCarried(restore!, {}).removed).toBe(0)
    expect(seconds(path.join(root, GENERATED))).toBe(STAMP + 5)

    // Replaced between the two steps: not the file this action made.
    const replaced = path.join(path.dirname(t.root), 'replaced')
    mkdirSync(replaced)
    const placed = place(t, replaced)
    write(path.join(replaced, GENERATED), 'someone else wrote this')
    expect(finishCarried(placed!, {}).removed).toBe(0)
    expect(existsSync(path.join(replaced, GENERATED))).toBe(true)
  })

  it('puts nothing back when the record belongs to other saved times', () => {
    const {t} = saved()
    const root = checkout(t)
    expect(place(t, root, 'b'.repeat(64))).toBeUndefined()
    expect(place(t, root, null)).toBeUndefined()
    expect(existsSync(path.join(root, 'crates/a/data'))).toBe(false)
  })

  it('leaves a path the repository now tracks to the repository', () => {
    const {t} = saved()
    const root = checkout(t)
    write(path.join(root, GENERATED), 'primer', BEFORE)
    const restore = place(t, root, SAVED_TIMES, [GENERATED])
    expect(restore && [...restore.files]).toEqual([[GENERATED, 'differs']])
  })

  it('does not put back a file whose saved copy was altered', () => {
    const {t} = saved()
    writeFileSync(path.join(t.entry, CARRIED_DIRECTORY, GENERATED), 'tampered')
    const root = checkout(t)
    const restore = place(t, root)
    expect(restore && [...restore.files]).toEqual([[GENERATED, 'failed']])
    expect(existsSync(path.join(root, GENERATED))).toBe(false)
    expect(carriedCheckout(restore!).files.get(GENERATED)).toBe(false)
  })

  it.runIf(posix)('does not write through a symbolic link', () => {
    const {t} = saved()
    const root = checkout(t)
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'mbx-carried-elsewhere-'))
    symlinkSync(elsewhere, path.join(root, 'crates/a/data'))
    const restore = place(t, root)
    expect(restore && [...restore.files]).toEqual([[GENERATED, 'failed']])
    expect(existsSync(path.join(elsewhere, 'primer.bin'))).toBe(false)
  })
})
