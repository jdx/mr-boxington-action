import {PassThrough} from 'node:stream'
import {describe, expect, it} from 'vitest'
import {flushed, runStep, type StepExit} from '../src/exit.js'

function recorder(events: string[], overrides: Partial<StepExit> = {}): StepExit {
  return {
    setFailed: error => {
      events.push(`failed: ${error instanceof Error ? error.message : error}`)
    },
    flush: async () => {
      events.push('flush')
    },
    exit: () => {
      events.push('exit')
    },
    ...overrides
  }
}

describe('runStep', () => {
  it('exits after the step finishes and its output is flushed', async () => {
    const events: string[] = []
    await runStep(async () => {
      events.push('step')
    }, recorder(events))
    expect(events).toEqual(['step', 'flush', 'exit'])
  })

  it('does not exit while the step is still running', async () => {
    const events: string[] = []
    let finish!: () => void
    const running = runStep(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
      recorder(events)
    )
    await new Promise(resolve => setImmediate(resolve))
    expect(events).toEqual([])
    finish()
    await running
    expect(events).toEqual(['flush', 'exit'])
  })

  it('reports a failed step before exiting', async () => {
    const events: string[] = []
    await runStep(async () => {
      throw new Error('restore refused')
    }, recorder(events))
    expect(events).toEqual(['failed: restore refused', 'flush', 'exit'])
  })

  it('reports a thrown value that is not an Error as text', async () => {
    const events: string[] = []
    await runStep(async () => {
      throw 42
    }, recorder(events))
    expect(events).toEqual(['failed: 42', 'flush', 'exit'])
  })

  it('still exits when flushing fails', async () => {
    const events: string[] = []
    await runStep(
      async () => {},
      recorder(events, {
        flush: async () => {
          throw new Error('stream closed')
        }
      })
    )
    expect(events).toEqual(['exit'])
  })
})

describe('flushed', () => {
  it('resolves after earlier writes have been handed off', async () => {
    const stream = new PassThrough()
    const chunks: string[] = []
    stream.on('data', chunk => chunks.push(String(chunk)))
    stream.write('first\n')
    stream.write('second\n')
    await flushed(stream)
    expect(chunks.join('')).toBe('first\nsecond\n')
  })
})
