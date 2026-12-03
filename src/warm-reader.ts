// Entry point of the detached reader the action starts before the cache
// restore: `node warm-reader.js <sysroot> <map directory> [result file]`.
// It needs no mbx, always exits 0, and writes a one-line JSON result when
// given a path.
import {writeFileSync} from 'node:fs'
import {executePlan, planFromDirectory} from './warm-plan.js'

function main(): void {
  const [sysroot, directory, resultFile] = process.argv.slice(2)
  if (!sysroot || !directory) return
  const plan = planFromDirectory(sysroot, directory)
  if (!plan) return
  const result = executePlan(plan)
  if (resultFile) writeFileSync(resultFile, `${JSON.stringify(result)}\n`)
}

try {
  main()
} catch {}
process.exit(0)
