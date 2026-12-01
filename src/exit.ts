export interface StepExit {
  /** Mark the step failed; the process then exits with a failure code. */
  setFailed(error: Error | string): void
  /** Resolve once everything already written to the step's log has left the process. */
  flush(): Promise<void>
  /** End the process with the exit code set so far. */
  exit(): void
}

/**
 * Run one of the action's steps, then end the process.
 *
 * Node keeps a process alive while any timer or socket is pending, and a
 * dependency can leave one behind. `@actions/cache` guards each download with
 * a timeout that it clears only when the download succeeds, so a refused
 * download left the restore step idle for ten minutes after it had already
 * reported the failure and moved on. Ending the process once the step has
 * settled means nothing left pending can hold the job.
 */
export async function runStep(step: () => Promise<void>, deps: StepExit): Promise<void> {
  try {
    await step()
  } catch (error) {
    deps.setFailed(error instanceof Error ? error : String(error))
  }
  try {
    await deps.flush()
  } catch {
    // A log stream that is already closed has nothing left to deliver.
  }
  deps.exit()
}

/** Resolve when the stream has handed off everything written to it so far. */
export function flushed(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise(resolve => {
    stream.write('', () => resolve())
  })
}
