import {mkdtemp, mkdir, realpath, rm, symlink} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {
  describeVolumeFallback,
  isMountedVolume,
  mbxCacheRoot,
  volumeFacts,
  volumeFallbackDecision,
  type VolumeProbe
} from '../src/volume-fallback.js'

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

/** A probe over a fixed set of directories, each with a device and a real path. */
function fakeProbe(directories: Record<string, {device: number; real?: string}>): VolumeProbe {
  const entry = (directory: string): {device: number; real?: string} => {
    const found = directories[directory]
    if (!found) throw new Error(`ENOENT: ${directory}`)
    return found
  }
  return {
    exists: directory => directory in directories,
    realpath: directory => entry(directory).real ?? directory,
    device: directory => entry(directory).device
  }
}

describe('mounted volume test', () => {
  const home = path.resolve('/home/runner')
  const store = path.join(home, '.cache', 'mbx')

  it('finds a store on another filesystem from the home directory', () => {
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [store]: {device: 2}}))
    expect(facts).toEqual({checked: store, real: store, device: 2, homeDevice: 1})
    expect(isMountedVolume(facts)).toBe(true)
  })

  it('finds a store reached through a symlink on the same filesystem', () => {
    const facts = volumeFacts(
      store,
      home,
      fakeProbe({[home]: {device: 1}, [store]: {device: 1, real: path.resolve('/mnt/volume/mbx')}})
    )
    expect(isMountedVolume(facts)).toBe(true)
  })

  it('leaves a store on the home directory filesystem alone', () => {
    const facts = volumeFacts(store, home, fakeProbe({[home]: {device: 1}, [store]: {device: 1}}))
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
    expect(isMountedVolume({checked: store, real: store, device: 5n, homeDevice: 5n})).toBe(false)
    expect(isMountedVolume({checked: store, real: store, device: 5n, homeDevice: 6n})).toBe(true)
  })

  it('sees a real symlink, and a real directory as no volume', async () => {
    const root = await makeTemp()
    const fakeHome = path.join(root, 'home')
    const target = path.join(root, 'volume')
    await mkdir(fakeHome)
    await mkdir(target)
    await mkdir(path.join(fakeHome, '.cache'))
    const linked = path.join(fakeHome, '.cache', 'mbx')
    await symlink(target, linked, 'dir')
    expect(isMountedVolume(volumeFacts(linked, fakeHome))).toBe(true)
    // A missing store below the link is judged by the link.
    expect(isMountedVolume(volumeFacts(path.join(linked, 'actions'), fakeHome))).toBe(true)
    const plain = path.join(fakeHome, 'plain', 'mbx')
    expect(isMountedVolume(volumeFacts(plain, fakeHome))).toBe(false)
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
