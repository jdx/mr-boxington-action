// Acts out the two jobs a selective restore lies between, on a real runner.
//
//   edit   the saving job: change `seltop` before the build, so the tree that
//          is saved was built from a source the restoring job does not have.
//   check  the restoring job, after the action restored and before any build:
//          look at what the restore brought back, build, and run the result.
//          Then build twice more with a changed environment variable that the
//          unchanged crate reads when it is compiled: a rebuild nothing in the
//          checkout announces, of a crate whose incremental state a selective
//          restore left out.
//   unchanged  a restoring job whose checkout is the saved one (it ran `edit`
//          too): on Linux the incremental state must not have been downloaded,
//          and the build must compile neither crate without it.
//   clean  delete the cache entries this workflow run saved.
//
// Only a Linux job that will not save can extract a partial tree. A saving
// job with an unchanged checkout can skip the separate state on an exact hit.
import {spawnSync} from 'node:child_process'
import {existsSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const workspace = path.join(
  process.env.GITHUB_WORKSPACE ?? process.cwd(),
  '.github',
  'e2e',
  'selective'
)
const profile = path.join(workspace, 'target', 'debug')
const source = path.join(workspace, 'seltop', 'src', 'main.rs')
/** What `selbase` reads with `option_env!` when it is compiled. */
const GREETING = 'SELBASE_GREETING'

function fail(message) {
  console.error(`::error::${message}`)
  process.exit(1)
}

function entries(directory) {
  try {
    return readdirSync(directory, {withFileTypes: true})
  } catch {
    return []
  }
}

/** Every regular file below a directory. */
function files(directory) {
  return entries(directory).flatMap(entry => {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) return files(full)
    return entry.isFile() ? [full] : []
  })
}

/** Where Cargo keeps one package's fingerprints and outputs, in either layout. */
function packageTree(name) {
  const units = entries(path.join(profile, 'build', name))
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(profile, 'build', name, entry.name))
  const perUnit = units.some(unit => existsSync(path.join(unit, 'out')))
  if (perUnit) {
    return {
      perUnit,
      fingerprints: units.map(unit => path.join(unit, 'fingerprint')).filter(existsSync),
      outputs: units.flatMap(unit => files(path.join(unit, 'out')))
    }
  }
  const named = entry => entry.name.startsWith(`${name}-`) || entry.name.startsWith(`lib${name}-`)
  return {
    perUnit,
    fingerprints: entries(path.join(profile, '.fingerprint'))
      .filter(named)
      .map(entry => path.join(profile, '.fingerprint', entry.name)),
    outputs: entries(path.join(profile, 'deps'))
      .filter(entry => entry.isFile() && named(entry))
      .map(entry => path.join(profile, 'deps', entry.name))
  }
}

/** Outputs a build links against or runs: everything but dep-info and empty files. */
function built(tree) {
  return tree.outputs.filter(file => !file.endsWith('.d') && statSync(file).size > 0)
}

/**
 * The files of mbx's incremental state for one crate that a restore can leave
 * out: those with content and no second name when the tree was saved. An empty
 * lock file costs nothing to restore, and the crate's metadata is also linked
 * into `target`, so the plan does not name it. The state has a cache entry of
 * its own, so here it comes back with that entry as a file with one name, and
 * is told apart by its name instead.
 */
function stateFiles(crate) {
  const cache = process.env.MBX_CACHE_DIR
  if (!cache) fail('the action did not export MBX_CACHE_DIR')
  const found = []
  const incremental = path.join(cache, 'incremental')
  for (const toolchain of entries(incremental)) {
    const hashed = path.join(incremental, toolchain.name, 'blake3')
    for (const bucket of entries(hashed)) {
      for (const directory of entries(path.join(hashed, bucket.name))) {
        if (!directory.name.startsWith(`${crate}-`)) continue
        for (const file of files(path.join(hashed, bucket.name, directory.name))) {
          const stats = statSync(file)
          if (stats.size > 0 && stats.nlink === 1 && path.basename(file) !== 'metadata.rmeta') found.push(file)
        }
      }
    }
  }
  return found
}

function edit() {
  const text = readFileSync(source, 'utf8')
  if (!text.includes('checkout')) fail(`${source} does not hold the text this job replaces`)
  writeFileSync(source, text.replace('checkout', 'saving job'))
  console.log(`changed ${source} so the saved tree differs from the checkout`)
}

function check() {
  const saveEligible = process.env.SAVE_ELIGIBLE === 'true'
  const expectSaved = process.env.EXPECT_SAVED === 'true'
  const base = packageTree('selbase')
  const top = packageTree('seltop')
  const restored = existsSync(profile)
  const selective = process.platform === 'linux' && !saveEligible && base.perUnit

  if (!restored) {
    // A fork's pull request saves nothing, so there is nothing to restore.
    if (expectSaved) fail('the saving job of this run left no cache for this job to restore')
    console.log('::notice::no cache was restored (nothing was saved); only the build is checked')
  } else {
    const state = {base: stateFiles('selbase').length, top: stateFiles('seltop').length}
    // State files are counted when a restore can leave them out; see stateFiles.
    console.log(
      `restored: layout ${base.perUnit ? 'per unit' : 'flat'}; ` +
        `selbase ${base.fingerprints.length} fingerprint(s), ${built(base).length} output(s), ${state.base} state file(s); ` +
        `seltop ${top.fingerprints.length} fingerprint(s), ${built(top).length} output(s), ${state.top} state file(s)`
    )
    // The crate nothing changed in is restored in every job: it is what the
    // build links against instead of compiling.
    if (base.fingerprints.length === 0) fail('the restore lost the fingerprint of the unchanged crate')
    if (built(base).length === 0) fail('the restore lost the library of the unchanged crate')
    if (state.top === 0) fail('the restore lost the incremental state of the crate that is rebuilt')

    if (selective) {
      if (built(top).length > 0) {
        fail(`a selective restore brought back outputs of the changed crate: ${built(top).join(', ')}`)
      }
      if (top.fingerprints.length > 0) {
        fail('a selective restore brought back the fingerprint of a unit whose outputs it left out')
      }
      if (state.base > 0) {
        fail(
          `a selective restore brought back incremental state of a crate that is not compiled: ${stateFiles('selbase').join(', ')}`
        )
      }
      console.log('the restore left out what a selective restore leaves out')
    } else {
      if (process.platform === 'linux' && !saveEligible) {
        console.log(
          '::warning::this Linux job restored the whole cache because Cargo wrote its older layout; the selective restore was not exercised'
        )
      }
      if (built(top).length === 0) fail('a whole restore is missing the outputs of the changed crate')
      if (top.fingerprints.length === 0) fail('a whole restore is missing the fingerprint of the changed crate')
      if (state.base === 0) fail('a whole restore is missing the incremental state of the unchanged crate')
      console.log('the restore brought back the whole saved tree')
    }
  }

  const first = build('the build after the restore')
  if (restored) {
    if (!compiled(first, 'seltop')) fail('the build did not compile the changed crate')
    if (compiled(first, 'selbase')) {
      fail('the build compiled the unchanged crate again; the restore lost something it reads')
    }
  }
  expectPrinted('selbase checkout')

  // The plan reads the checkout, and no checkout shows that an environment
  // variable changed. Cargo sees it and compiles `selbase` again, which is how
  // a unit gets compiled although the restore took it for one that would not
  // be, with its incremental state left out.
  if (restored && selective && stateFiles('selbase').length > 0) {
    fail('the first build wrote incremental state for a crate it did not compile, so the next build proves nothing')
  }
  const unforeseen = build('the build of a crate the plan took for unchanged', {[GREETING]: 'unforeseen'})
  if (!compiled(unforeseen, 'selbase')) fail(`changing ${GREETING} did not compile the crate that reads it`)
  if (!compiled(unforeseen, 'seltop')) fail('the build did not compile the crate that depends on the recompiled one')
  expectPrinted('unforeseen checkout')
  const written = stateFiles('selbase')
  console.log(`after it: selbase ${written.length} state file(s)`)
  if (!written.some(file => path.basename(file) === 'dep-graph.bin')) {
    fail('compiling a crate whose incremental state was left out wrote no complete state for it')
  }

  // And once more, from the state that build wrote.
  const again = build('the build from the state written without a predecessor', {[GREETING]: 'again'})
  if (!compiled(again, 'selbase')) fail(`changing ${GREETING} again did not compile the crate that reads it`)
  expectPrinted('again checkout')
}

function unchanged() {
  const base = packageTree('selbase')
  if (!existsSync(profile)) {
    if (process.env.EXPECT_SAVED === 'true') fail('the saving job of this run left no cache for this job to restore')
    console.log('::notice::no cache was restored (nothing was saved)')
    return
  }
  const state = stateFiles('selbase').length + stateFiles('seltop').length
  console.log(`restored: layout ${base.perUnit ? 'per unit' : 'flat'}; ${state} state file(s)`)
  if (process.env.CACHE_HIT !== 'true') fail('the unchanged checkout did not hit the exact target')
  if (process.env.SAVE_ELIGIBLE !== 'true') fail('the unchanged job was not eligible to save')
  if (base.perUnit && state > 0) fail('a job that rebuilds no workspace unit restored incremental state')
  if (!base.perUnit && state === 0) fail('a whole restore is missing the incremental state')
  const output = build('the build of an unchanged checkout')
  if (compiled(output, 'selbase') || compiled(output, 'seltop')) {
    fail('the build compiled a crate although nothing changed')
  }
  expectPrinted('selbase saving job')
}

/**
 * Builds the workspace with mbx and returns what the build wrote to stderr.
 * Fails the job when the build fails or warns: a build that reads a tree with
 * files left out must be as quiet as any other.
 */
function build(what, env = {}) {
  const result = spawnSync('mbx', ['build', '--locked', '--manifest-path', path.join(workspace, 'Cargo.toml')], {
    encoding: 'utf8',
    env: {...process.env, ...env},
    stdio: ['ignore', 'inherit', 'pipe']
  })
  if (result.error) throw result.error
  process.stderr.write(result.stderr)
  if (result.status !== 0) fail(`${what} exited with ${result.status}`)
  if (/^\s*(warning|error)\b/im.test(result.stderr)) fail(`${what} printed a warning`)
  return result.stderr
}

/** Whether a build's output says it compiled a crate. */
function compiled(output, crate) {
  return new RegExp(`^\\s*Compiling ${crate} `, 'm').test(output)
}

function expectPrinted(expected) {
  const program = path.join(profile, process.platform === 'win32' ? 'seltop.exe' : 'seltop')
  const run = spawnSync(program, [], {encoding: 'utf8'})
  if (run.error) throw run.error
  const printed = run.stdout.trim()
  console.log(`the built program printed: ${printed}`)
  if (printed !== expected) fail(`the built program printed "${printed}", not "${expected}"`)
}

function gh(args) {
  const result = spawnSync('gh', args, {encoding: 'utf8'})
  if (result.error || result.status !== 0) {
    return {ok: false, output: result.error?.message ?? result.stderr.trim()}
  }
  return {ok: true, output: result.stdout}
}

/** Deletes this run's entries, and only those. Never fails the job. */
function clean() {
  const repository = process.env.GITHUB_REPOSITORY
  const key = process.env.PRIMARY_KEY ?? ''
  const generation = process.env.GENERATION ?? ''
  if (!repository || !/^(selective|volume)-ci-\d+$/.test(generation) || !key.includes(`-${generation}-`)) {
    console.log(`::warning::not deleting anything: ${key || '(no key)'} is not a key of ${generation || '(no generation)'}`)
    return
  }
  // The volume fallback's jobs each save under a key of their own, so their
  // entries are listed by the run's generation instead of by one job's key.
  const listedKey = generation.startsWith('volume-')
    ? key.slice(0, key.indexOf(`-${generation}-`) + generation.length + 2)
    : key
  const listed = gh(['cache', 'list', '--repo', repository, '--key', listedKey, '--limit', '100', '--json', 'id,key'])
  if (!listed.ok) {
    console.log(`::warning::could not list this run's cache entries: ${listed.output}`)
    return
  }
  for (const entry of JSON.parse(listed.output)) {
    if (!Number.isInteger(entry.id) || !entry.key.includes(`-${generation}-`)) continue
    const deleted = gh(['cache', 'delete', String(entry.id), '--repo', repository])
    console.log(deleted.ok ? `deleted ${entry.key}` : `::warning::could not delete ${entry.key}: ${deleted.output}`)
  }
}

const commands = {edit, check, unchanged, clean}
const command = commands[process.argv[2]]
if (!command) fail(`usage: selective-restore.mjs <${Object.keys(commands).join('|')}>`)
command()
