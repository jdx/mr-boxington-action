import {lstat, mkdir, mkdtemp, readFile, readdir, utimes, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {
  UNIT_USE_FILE,
  accessTimesRecorded,
  describeSettledUnitUse,
  fingerprintDirectories,
  lastUse,
  readUnitUse,
  recordUnitUse,
  removeUnitUse,
  settleUnitUse,
  tracksUnitUse,
  writeUnitUse
} from '../src/unit-use.js'

const DAY_MS = 24 * 60 * 60 * 1000
/** Whole seconds, so every filesystem hands the times back as they were set. */
const NOW = Math.floor(Date.now() / 1000) * 1000

async function target(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'mbx-unit-use-'))
}

/** A unit's fingerprint directory whose files and directory all carry `use`. */
async function unit(
  targetDirectory: string,
  relative: string,
  use: number,
  modified: number = use
): Promise<string> {
  const directory = path.join(targetDirectory, ...relative.split('/'))
  await mkdir(directory, {recursive: true})
  for (const name of ['invoked.timestamp', 'lib-crate', 'lib-crate.json', 'dep-lib-crate']) {
    const file = path.join(directory, name)
    await writeFile(file, name)
    await utimes(file, use / 1000, modified / 1000)
  }
  await utimes(directory, modified / 1000, modified / 1000)
  return directory
}

async function times(directory: string): Promise<{atime: number; mtime: number}[]> {
  const found = []
  for (const name of (await readdir(directory)).sort()) {
    const metadata = await lstat(path.join(directory, name))
    found.push({atime: metadata.atimeMs, mtime: metadata.mtimeMs})
  }
  return found
}

describe('finding build units', () => {
  it('finds units in both of Cargo’s layouts and under target triples', async () => {
    const root = await target()
    await unit(root, 'debug/build/serde/0123abcd/fingerprint', NOW)
    await unit(root, 'debug/build/serde/4567ef01/fingerprint', NOW)
    await unit(root, 'release/.fingerprint/serde-89ab', NOW)
    await unit(root, 'x86_64-unknown-linux-gnu/release/build/app/cdef/fingerprint', NOW)
    // Not units: a unit directory without fingerprints, and outputs.
    await mkdir(path.join(root, 'debug', 'build', 'serde', 'ffff', 'out'), {recursive: true})
    await mkdir(path.join(root, 'debug', 'deps'), {recursive: true})
    await mkdir(path.join(root, 'release', 'build', 'serde-89ab', 'out'), {recursive: true})
    await writeFile(path.join(root, 'CACHEDIR.TAG'), 'tag')

    expect(fingerprintDirectories(root)).toEqual([
      'debug/build/serde/0123abcd/fingerprint',
      'debug/build/serde/4567ef01/fingerprint',
      'release/.fingerprint/serde-89ab',
      'x86_64-unknown-linux-gnu/release/build/app/cdef/fingerprint'
    ])
  })

  it('finds nothing in a directory that is missing or holds no profile', async () => {
    const root = await target()
    expect(fingerprintDirectories(path.join(root, 'absent'))).toEqual([])
    await mkdir(path.join(root, 'doc', 'crate'), {recursive: true})
    expect(fingerprintDirectories(root)).toEqual([])
  })
})

describe('a unit’s last use', () => {
  it('is the latest access or modification time in its fingerprint directory', async () => {
    const root = await target()
    const directory = await unit(root, 'debug/build/a/1/fingerprint', NOW - 9 * DAY_MS, NOW - 12 * DAY_MS)
    expect(lastUse(directory)).toBe(NOW - 9 * DAY_MS)

    // One file a build read later.
    await utimes(path.join(directory, 'lib-crate'), (NOW - 2 * DAY_MS) / 1000, (NOW - 12 * DAY_MS) / 1000)
    expect(lastUse(directory)).toBe(NOW - 2 * DAY_MS)

    // A build that wrote into the directory.
    await utimes(directory, (NOW - DAY_MS) / 1000, (NOW - DAY_MS) / 1000)
    expect(lastUse(directory)).toBe(NOW - DAY_MS)
  })

  it('is unknown for a directory that cannot be read', async () => {
    const root = await target()
    expect(lastUse(path.join(root, 'absent'))).toBeUndefined()
  })
})

describe('the recorded last uses', () => {
  it('round-trips through the file at the top of the target directory', async () => {
    const root = await target()
    await unit(root, 'debug/build/a/1/fingerprint', NOW - 9 * DAY_MS)
    await unit(root, 'debug/build/a/2/fingerprint', NOW - DAY_MS)

    const recorded = recordUnitUse(root)
    expect([...recorded]).toEqual([
      ['debug/build/a/1/fingerprint', NOW - 9 * DAY_MS],
      ['debug/build/a/2/fingerprint', NOW - DAY_MS]
    ])
    writeUnitUse(root, recorded)

    expect(JSON.parse(await readFile(path.join(root, UNIT_USE_FILE), 'utf8'))).toEqual({
      version: 1,
      units: {
        'debug/build/a/1/fingerprint': NOW - 9 * DAY_MS,
        'debug/build/a/2/fingerprint': NOW - DAY_MS
      }
    })
    expect([...readUnitUse(root)]).toEqual([...recorded])

    removeUnitUse(root)
    expect(readUnitUse(root).size).toBe(0)
    // Removing a file that is not there is not an error.
    removeUnitUse(root)
  })

  it('reads nothing from a missing, malformed or unknown file', async () => {
    const root = await target()
    expect(readUnitUse(root).size).toBe(0)
    for (const contents of [
      'not json',
      'null',
      '[]',
      '{"version":2,"units":{"debug/build/a/1/fingerprint":1}}',
      '{"version":1,"units":null}',
      '{"version":1}'
    ]) {
      await writeFile(path.join(root, UNIT_USE_FILE), contents)
      expect(readUnitUse(root).size).toBe(0)
    }
  })

  it('drops entries that are not a positive time', async () => {
    const root = await target()
    await writeFile(
      path.join(root, UNIT_USE_FILE),
      JSON.stringify({
        version: 1,
        units: {good: 1700000000000, text: '1700000000000', negative: -1, zero: 0, nested: {a: 1}, nothing: null}
      })
    )
    expect([...readUnitUse(root)]).toEqual([['good', 1700000000000]])
  })
})

// The times are set with `touch -a -d @seconds`, as GNU and BusyBox read it.
describe.skipIf(process.platform !== 'linux')('settling last uses after a restore', () => {
  // A restore gives every file the time of the extraction as its access time
  // and hands the modification times back as they were saved.
  const extracted = NOW - 60_000
  const restoredAt = NOW - 30_000
  const built = NOW - 12 * DAY_MS

  it('gives an unused unit the last use the entry recorded and keeps its modification times', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = await unit(root, relative, extracted, built)

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([[relative, NOW - 9 * DAY_MS]]),
      restoredAt
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 1})
    expect(await times(directory)).toEqual(
      Array.from({length: 4}, () => ({atime: NOW - 9 * DAY_MS, mtime: built}))
    )
    expect(lastUse(directory)).toBe(NOW - 9 * DAY_MS)
    expect((await lstat(directory)).mtimeMs).toBe(built)
  })

  it('does not write modification times, down to the nanosecond', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = path.join(root, ...relative.split('/'))
    await mkdir(directory, {recursive: true})
    // Written now, so the times are whatever the filesystem keeps.
    const file = path.join(directory, 'dep-lib-crate')
    await writeFile(file, 'dep-info')
    const before = await lstat(file, {bigint: true})

    const settled = settleUnitUse({
      targetDirectory: root,
      // A recorded time with a fraction of a second, which is dropped.
      recorded: new Map([[relative, NOW - 9 * DAY_MS + 678]]),
      restoredAt: Date.now() + 60_000
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 1})
    const after = await lstat(file, {bigint: true})
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect(after.atimeNs).toBe(BigInt(NOW - 9 * DAY_MS) * 1_000_000n)
  })

  it('sets the access time of regular files only, once for each unit', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = await unit(root, relative, extracted, built)
    await mkdir(path.join(directory, 'nested'))
    await utimes(path.join(directory, 'nested'), extracted / 1000, built / 1000)
    await utimes(directory, built / 1000, built / 1000)
    const calls: {files: string[]; seconds: number}[] = []

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([[relative, NOW - 9 * DAY_MS]]),
      restoredAt,
      setAccessTime: (files, seconds) => calls.push({files: files.map(file => path.basename(file)).sort(), seconds})
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 1})
    expect(calls).toEqual([
      {
        files: ['dep-lib-crate', 'invoked.timestamp', 'lib-crate', 'lib-crate.json'],
        seconds: (NOW - 9 * DAY_MS) / 1000
      }
    ])
  })

  it('leaves a unit whose times cannot be set looking recently used', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = await unit(root, relative, extracted, built)
    const before = await times(directory)

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([[relative, NOW - 9 * DAY_MS]]),
      restoredAt,
      setAccessTime: () => {
        throw new Error('touch: not found')
      }
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 0})
    expect(await times(directory)).toEqual(before)
  })

  it('leaves a unit a build read or wrote after the restore', async () => {
    const root = await target()
    const read = 'debug/build/a/1/fingerprint'
    const written = 'debug/build/a/2/fingerprint'
    const readDirectory = await unit(root, read, extracted, built)
    // Cargo reads the unit's hash on every build, fresh or not.
    await utimes(path.join(readDirectory, 'lib-crate'), NOW / 1000, built / 1000)
    const writtenDirectory = await unit(root, written, NOW, NOW)
    const before = [await times(readDirectory), await times(writtenDirectory)]

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([
        [read, NOW - 9 * DAY_MS],
        [written, NOW - 9 * DAY_MS]
      ]),
      restoredAt
    })

    expect(settled).toEqual({units: 2, unused: 0, aged: 0})
    expect([await times(readDirectory), await times(writtenDirectory)]).toEqual(before)
  })

  it('starts an unused unit the entry says nothing about from this restore', async () => {
    const root = await target()
    const directory = await unit(root, 'debug/build/a/1/fingerprint', extracted, built)
    const before = await times(directory)

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([['debug/build/b/1/fingerprint', NOW - 9 * DAY_MS]]),
      restoredAt
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 0})
    expect(await times(directory)).toEqual(before)
  })

  it('never moves a time forward', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = await unit(root, relative, extracted, built)
    const before = await times(directory)

    const settled = settleUnitUse({
      targetDirectory: root,
      recorded: new Map([[relative, NOW + DAY_MS]]),
      restoredAt
    })

    expect(settled).toEqual({units: 1, unused: 1, aged: 0})
    expect(await times(directory)).toEqual(before)
  })

  it('carries a last use through any number of jobs that do not use the unit', async () => {
    const root = await target()
    const relative = 'debug/build/a/1/fingerprint'
    const directory = await unit(root, relative, NOW - 9 * DAY_MS, built)
    // The save of the job that last used it.
    let recorded = recordUnitUse(root)

    for (let job = 0; job < 3; job += 1) {
      // The restore.
      for (const name of await readdir(directory)) {
        await utimes(path.join(directory, name), extracted / 1000, built / 1000)
      }
      settleUnitUse({targetDirectory: root, recorded, restoredAt})
      recorded = recordUnitUse(root)
      expect([...recorded]).toEqual([[relative, NOW - 9 * DAY_MS]])
    }
  })
})

describe('describing what a job used', () => {
  it('says how many units the job left unused', () => {
    expect(describeSettledUnitUse({units: 606, unused: 25, aged: 25})).toBe(
      'This job did not use 25 of the 606 build units in the target directory; ' +
        'mbx removes a unit once a newer build has replaced it and no job has used it for a week'
    )
    expect(describeSettledUnitUse({units: 1, unused: 0, aged: 0})).toBe(
      'This job used all 1 build unit in the target directory'
    )
  })
})

describe('probing for access times', () => {
  it('leaves nothing behind', async () => {
    const root = await target()
    expect(typeof accessTimesRecorded(root)).toBe('boolean')
    expect(await readdir(root)).toEqual([])
  })

  it('reports none for a directory it cannot write', async () => {
    const root = await target()
    expect(accessTimesRecorded(path.join(root, 'absent'))).toBe(false)
  })
})

describe('where last uses are tracked', () => {
  it('is nowhere but Linux, and leaves other platforms’ directories untouched', async () => {
    const root = await target()
    expect(tracksUnitUse('darwin', root)).toBe(false)
    expect(tracksUnitUse('win32', root)).toBe(false)
    expect(tracksUnitUse('linux', path.join(root, 'absent'))).toBe(false)
    expect(tracksUnitUse('linux', root)).toBe(accessTimesRecorded(root))
    expect(await readdir(root)).toEqual([])
  })
})
