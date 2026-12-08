import {chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {
  describeFallbackFailure,
  describeVolumeFallback,
  fallbackFailureOutcome,
  fallbackKeyScope,
  isMountedVolume,
  mbxCacheRoot,
  storeContents,
  volumeFacts,
  volumeFallbackDecision,
  type VolumeProbe
} from '../src/volume-fallback.js'
import {generatedKey, generatedRestoreKey} from '../src/lib.js'

const temporaryRoots: string[] = []

async function makeTemp(): Promise<string> {
  // Resolved, so a temporary directory that is itself reached through a
  // symlink (as on macOS) does not look like a volume.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mbx-volume-test-')))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, {recursive: true, force: true})))
})

/** A probe over a fixed set of directories, each with a device and whether its own path is a link. */
function fakeProbe(directories: Record<string, {device: number; link?: boolean}>): VolumeProbe {
  const entry = (directory: string): {device: number; link?: boolean} => {
    const found = directories[directory]
    if (!found) throw new Error(`ENOENT: ${directory}`)
    return found
  }
  return {
    exists: directory => directory in directories,
    isSymlink: directory => directories[directory]?.link ?? false,
    device: directory => entry(directory).device
  }
}

describe('mounted volume test', () => {
  const home = path.resolve('/home/runner')
  const store = path.join(home, '.cache', 'mbx')

  it('finds a store on another filesystem from the home directory', () => {
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [store]: {device: 2}}))
    expect(facts).toEqual({checked: store, device: 2, homeDevice: 1, storeIsSymlink: false})
    expect(isMountedVolume(facts)).toBe(true)
  })

  it('finds a store whose own path is a symlink on the same filesystem', () => {
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [store]: {device: 1, link: true}}))
    expect(facts.storeIsSymlink).toBe(true)
    expect(isMountedVolume(facts)).toBe(true)
  })

  it('leaves a store on the home directory filesystem alone', () => {
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [store]: {device: 1}}))
    expect(isMountedVolume(facts)).toBe(false)
  })

  it('leaves a store alone when only the home directory is reached through a symlink', () => {
    // The home directory is a link on the same filesystem; the store below it is not.
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1, link: true}, [store]: {device: 1}}))
    expect(facts.storeIsSymlink).toBe(false)
    expect(isMountedVolume(facts)).toBe(false)
  })

  it('judges a store that does not exist yet by its nearest existing ancestor', () => {
    const cache = path.join(home, '.cache')
    const plain = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [cache]: {device: 1}}))
    expect(plain.checked).toBe(cache)
    expect(isMountedVolume(plain)).toBe(false)
    const mounted = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [cache]: {device: 3}}))
    expect(mounted.checked).toBe(cache)
    expect(isMountedVolume(mounted)).toBe(true)
  })

  it('compares device IDs of either type as given', () => {
    const facts = {checked: store, storeIsSymlink: false}
    expect(isMountedVolume({...facts, device: 5n, homeDevice: 5n})).toBe(false)
    expect(isMountedVolume({...facts, device: 5n, homeDevice: 6n})).toBe(true)
  })

  it('on disk, sees a linked store, and not a store below a linked home', async () => {
    const root = await makeTemp()
    const realHome = path.join(root, 'real-home')
    const target = path.join(root, 'volume')
    await mkdir(path.join(realHome, '.cache'), {recursive: true})
    await mkdir(target)
    const linked = path.join(realHome, '.cache', 'mbx')
    await symlink(target, linked, 'dir')
    expect(isMountedVolume(volumeFacts(linked, realHome))).toBe(true)
    // A home directory reached through a link, with a plain store below it.
    const linkedHome = path.join(root, 'home')
    await symlink(realHome, linkedHome, 'dir')
    await mkdir(path.join(realHome, 'plain'))
    expect(isMountedVolume(volumeFacts(path.join(linkedHome, 'plain'), linkedHome))).toBe(false)
    // And a store that does not exist yet below it.
    expect(isMountedVolume(volumeFacts(path.join(linkedHome, 'missing', 'mbx'), linkedHome))).toBe(false)
  })
})

describe('mbx cache root', () => {
  it('is the directory holding the action store mbx cache dir prints', () => {
    expect(mbxCacheRoot(path.join('/home/runner/.cache/mbx', 'actions'))).toBe(
      path.join('/home/runner/.cache/mbx')
    )
    expect(mbxCacheRoot('/home/runner/.cache/mbx')).toBe('/home/runner/.cache/mbx')
  })
})

describe('empty volume fallback decision', () => {
  const applies = {enabled: true, mountedVolume: true, storeEmpty: true, runtimeAvailable: true}

  it('applies to an empty store on a volume when the GitHub Actions cache is there', () => {
    expect(volumeFallbackDecision(applies)).toBe('apply')
  })

  it('stays plain local when the input is off', () => {
    expect(volumeFallbackDecision({...applies, enabled: false})).toBe('disabled')
  })

  it('stays plain local when the store is not on a volume', () => {
    expect(volumeFallbackDecision({...applies, mountedVolume: false})).toBe('not-volume')
    expect(volumeFallbackDecision({...applies, mountedVolume: false, runtimeAvailable: false})).toBe(
      'not-volume'
    )
  })

  it('stays plain local when the store already holds anything', () => {
    expect(volumeFallbackDecision({...applies, storeEmpty: false})).toBe('not-empty')
    expect(volumeFallbackDecision({...applies, storeEmpty: false, runtimeAvailable: false})).toBe(
      'not-empty'
    )
  })

  it('stays plain local without the GitHub Actions cache runtime', () => {
    expect(volumeFallbackDecision({...applies, runtimeAvailable: false})).toBe('no-runtime')
  })

  it('logs a line only for an empty store on a volume', () => {
    const store = '/home/runner/.cache/mbx'
    expect(describeVolumeFallback('apply', store)).toBe(
      "mbx's store at /home/runner/.cache/mbx is on a mounted volume and is empty; restoring " +
        'portable mbx objects from the GitHub Actions cache into it ' +
        '(set empty-volume-fallback: false to turn this off)'
    )
    expect(describeVolumeFallback('no-runtime', store)).toMatch(
      /is on a mounted volume and is empty, and no GitHub Actions cache is available/
    )
    expect(describeVolumeFallback('disabled', store)).toBeUndefined()
    expect(describeVolumeFallback('not-volume', store)).toBeUndefined()
    expect(describeVolumeFallback('not-empty', store)).toBeUndefined()
  })
})

describe('empty volume fallback failures', () => {
  const store = '/home/runner/.cache/mbx'

  it('leaves the job as plain local only for a failure before the restore', () => {
    expect(fallbackFailureOutcome('prepare')).toBe('plain-local')
    expect(fallbackFailureOutcome('restore')).toBe('continue')
    expect(fallbackFailureOutcome('import')).toBe('continue')
    expect(fallbackFailureOutcome('post')).toBe('continue')
  })

  it('names what failed and says the build goes on from the store', () => {
    expect(describeFallbackFailure('import', new Error('mbx exited with code 1'), store)).toBe(
      'The empty-volume fallback could not import the restored objects with mbx cache import ' +
        "(mbx exited with code 1); the build continues from whatever is in mbx's store at " +
        '/home/runner/.cache/mbx'
    )
    expect(describeFallbackFailure('prepare', 'no key', store)).toMatch(
      /could not be set up \(no key\); continuing as the plain local backend; the build continues/
    )
    expect(describeFallbackFailure('restore', new Error('x'), store)).toMatch(/could not restore from the GitHub Actions cache/)
    expect(describeFallbackFailure('post', new Error('x'), store)).toMatch(/could not export and save the objects/)
  })
})

describe('empty volume fallback key scope', () => {
  const toolchain = 'rust-0123456789ab'

  it('names the job after the toolchain so each job saves its own entry', () => {
    expect(fallbackKeyScope(toolchain, 'build')).toBe('rust-0123456789ab-job-build.')
    expect(fallbackKeyScope(toolchain, 'ci-other')).toBe('rust-0123456789ab-job-ci-other.')
    // The toolchain's own prefix still matches every job's scope.
    expect(fallbackKeyScope(toolchain, 'build').startsWith(`${toolchain}-`)).toBe(true)
  })

  it('keeps the toolchain segment alone when the runner names no job', () => {
    expect(fallbackKeyScope(toolchain, undefined)).toBe(toolchain)
    expect(fallbackKeyScope('norust', '')).toBe('norust')
  })

  it('gives a job a restore prefix no other job\'s keys begin with', () => {
    const key = (job: string) =>
      generatedKey('linux', 'x64', 'v2-volume-dir', fallbackKeyScope(toolchain, job), 'deps-1')
    const prefix = (job: string) =>
      generatedRestoreKey('linux', 'x64', 'v2-volume-dir', fallbackKeyScope(toolchain, job))
    expect(key('build').startsWith(prefix('build'))).toBe(true)
    expect(key('build-test').startsWith(prefix('build'))).toBe(false)
    expect(key('build-').startsWith(prefix('build'))).toBe(false)
    expect(key('build').startsWith(prefix('build-'))).toBe(false)
  })

  it('never gives two job IDs the same segment', () => {
    const ids = ['build', 'build-', '-build', 'build_', 'Build', 'a'.repeat(64), 'a'.repeat(65), 'a'.repeat(66)]
    const scopes = new Set(ids.map(id => fallbackKeyScope('norust', id)))
    expect(scopes.size).toBe(ids.length)
  })

  it('replaces a name that is not a job ID, or is too long, with a digest', () => {
    expect(fallbackKeyScope('norust', 'unit tests, linux')).toMatch(/^norust-job-\.[0-9a-f]{16}\.$/)
    expect(fallbackKeyScope('norust', 'a'.repeat(65))).toMatch(/^norust-job-\.[0-9a-f]{16}\.$/)
    expect(fallbackKeyScope('norust', 'a'.repeat(64))).toBe(`norust-job-${'a'.repeat(64)}.`)
  })
})

describe('store contents', () => {
  async function volume(): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mbx-store-contents-'))
    temporaryRoots.push(root)
    return root
  }

  it('calls a missing or bare directory empty', async () => {
    const root = await volume()
    expect(storeContents(path.join(root, 'absent'))).toBe('empty')
    expect(storeContents(root)).toBe('empty')
  })

  it('does not count directories alone, such as lost+found or a failed job\'s skeleton', async () => {
    const root = await volume()
    await mkdir(path.join(root, 'lost+found'))
    await chmod(path.join(root, 'lost+found'), 0o000)
    await mkdir(path.join(root, 'actions', 'cas', 'v1'), {recursive: true})
    try {
      expect(storeContents(root)).toBe('empty')
    } finally {
      await chmod(path.join(root, 'lost+found'), 0o700)
    }
  })

  it('counts a file at any depth, and a link', async () => {
    const root = await volume()
    await mkdir(path.join(root, 'actions', 'cas', 'v1'), {recursive: true})
    await writeFile(path.join(root, 'actions', 'cas', 'v1', 'object'), 'x')
    expect(storeContents(root)).toBe('occupied')
    const linked = await volume()
    await symlink(root, path.join(linked, 'link'))
    expect(storeContents(linked)).toBe('occupied')
  })

  it('does not call a directory it cannot read empty', async () => {
    // Root reads any directory, so there is nothing to see as root.
    if (process.getuid?.() === 0 || process.platform === 'win32') return
    const root = await volume()
    await mkdir(path.join(root, 'actions'))
    await writeFile(path.join(root, 'actions', 'object'), 'x')
    await chmod(path.join(root, 'actions'), 0o000)
    try {
      expect(storeContents(root)).toBe('unreadable')
    } finally {
      await chmod(path.join(root, 'actions'), 0o700)
    }
  })

  it('gives up on a deep tree without files instead of walking all of it', async () => {
    const root = await volume()
    await mkdir(path.join(root, 'a', 'b', 'c', 'd'), {recursive: true})
    expect(storeContents(root, 3)).toBe('occupied')
    expect(storeContents(root, 5)).toBe('empty')
  })
})
