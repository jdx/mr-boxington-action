import {execFileSync} from 'node:child_process'
import {chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {describe, expect, it} from 'vitest'
import {withCompressionWrapper, writeCompressionWrapper} from '../src/compression-threads.js'

function parent(): string {
  return mkdtempSync(path.join(tmpdir(), 'mbx-compression-'))
}

describe('compressing the saved cache on every processor', () => {
  it('writes a zstdmt that names the worker count', () => {
    const wrapper = writeCompressionWrapper({
      platform: 'linux',
      processors: 4,
      zstd: "/opt/it's here/zstd",
      parent: path.join(parent(), 'not', 'made', 'yet')
    })

    expect(wrapper).toBeDefined()
    const script = path.join(wrapper!.directory, 'zstdmt')
    expect(readFileSync(script, 'utf8')).toBe(
      `#!/bin/sh\nexec '/opt/it'\\''s here/zstd' -T4 "$@"\n`
    )
    if (process.platform !== 'win32') expect(statSync(script).mode & 0o111).toBe(0o111)
    wrapper!.remove()
    expect(existsSync(wrapper!.directory)).toBe(false)
  })

  it.each([
    ['off Linux', {platform: 'darwin' as const, processors: 8, zstd: '/usr/bin/zstd'}],
    ['on Windows', {platform: 'win32' as const, processors: 8, zstd: 'C:\\zstd.exe'}],
    ['with one processor', {platform: 'linux' as const, processors: 1, zstd: '/usr/bin/zstd'}],
    ['with no zstd', {platform: 'linux' as const, processors: 8, zstd: undefined}],
    ['with no count', {platform: 'linux' as const, processors: Number.NaN, zstd: '/usr/bin/zstd'}]
  ])('writes nothing %s', (_, options) => {
    const directory = parent()
    expect(writeCompressionWrapper({...options, parent: directory})).toBeUndefined()
  })

  it('does not ask zstd for more workers than it takes', () => {
    const wrapper = writeCompressionWrapper({
      platform: 'linux',
      processors: 512,
      zstd: '/usr/bin/zstd',
      parent: parent()
    })
    expect(readFileSync(path.join(wrapper!.directory, 'zstdmt'), 'utf8')).toContain(' -T64 ')
  })

  it('writes nothing where the directory cannot be made', () => {
    const directory = parent()
    writeFileSync(path.join(directory, 'file'), '')
    expect(
      writeCompressionWrapper({
        platform: 'linux',
        processors: 4,
        zstd: '/usr/bin/zstd',
        parent: path.join(directory, 'file', 'below')
      })
    ).toBeUndefined()
  })

  it('puts the wrapper first on PATH only while the save runs', async () => {
    const wrapper = writeCompressionWrapper({
      platform: 'linux',
      processors: 4,
      zstd: '/usr/bin/zstd',
      parent: parent()
    })!
    const env: NodeJS.ProcessEnv = {PATH: '/usr/bin'}

    const during = await withCompressionWrapper(wrapper, env, async () => env.PATH)

    expect(during).toBe(`${wrapper.directory}${path.delimiter}/usr/bin`)
    expect(env.PATH).toBe('/usr/bin')
    expect(existsSync(wrapper.directory)).toBe(false)
  })

  it('puts PATH back when the save fails, and leaves an unset PATH unset', async () => {
    const wrapper = writeCompressionWrapper({
      platform: 'linux',
      processors: 4,
      zstd: '/usr/bin/zstd',
      parent: parent()
    })!
    const env: NodeJS.ProcessEnv = {}

    await expect(
      withCompressionWrapper(wrapper, env, async () => {
        throw new Error('upload failed')
      })
    ).rejects.toThrow('upload failed')

    expect('PATH' in env).toBe(false)
    expect(existsSync(wrapper.directory)).toBe(false)
  })

  it('only runs the save when there is no wrapper', async () => {
    const env: NodeJS.ProcessEnv = {PATH: '/usr/bin'}
    await expect(withCompressionWrapper(undefined, env, async () => env.PATH)).resolves.toBe('/usr/bin')
  })

  it.skipIf(process.platform === 'win32')('passes its arguments and input to zstd', () => {
    const directory = parent()
    const fake = path.join(directory, 'zstd')
    writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@"\ncat\n')
    chmodSync(fake, 0o755)
    const wrapper = writeCompressionWrapper({platform: 'linux', processors: 4, zstd: fake, parent: directory})!

    const output = execFileSync(path.join(wrapper.directory, 'zstdmt'), ['-d', '--long=30'], {
      input: 'archive bytes'
    }).toString()

    expect(output).toBe('-T4\n-d\n--long=30\narchive bytes')
  })
})
