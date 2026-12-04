// Validation and planning for the compiler page map, plus the reader that
// executes a plan. This module is bundled twice: into the action, and into the
// detached `warm-reader` script, so it may import only Node built-ins.
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync
} from 'node:fs'
import path from 'node:path'

/** A map larger than this is ignored. */
export const MAX_MAP_BYTES = 4 * 1024 * 1024
/** The reader's one reusable buffer. */
export const READ_BUFFER_BYTES = 1024 * 1024

export type WarmRange = [offset: number, length: number]

export interface WarmFile {
  path: string
  size: number
  ranges: WarmRange[]
}

export interface WarmMap {
  driver: string
  files: WarmFile[]
}

export interface ParsedMap {
  map: WarmMap
  /** File entries dropped for being malformed. */
  invalid: number
}

export interface PlannedFile {
  /** Path relative to the sysroot, as the map named it. */
  path: string
  /** The real path to read. */
  file: string
  size: number
  ranges: WarmRange[]
}

export interface WarmPlan {
  files: PlannedFile[]
  /** Map entries not planned: malformed, missing, or changed since the map. */
  skipped: number
  bytes: number
}

export interface WarmResult {
  bytes: number
  seconds: number
  filesRead: number
  filesSkipped: number
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Whether `value` is a relative, `/`-separated path with no empty, `.` or `..`
 * segments. The map is untrusted input, so nothing else is let through.
 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || value.includes('\\')) {
    return false
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

function isPlainFileName(value: unknown): value is string {
  return isSafeRelativePath(value) && !value.includes('/')
}

function parseFile(value: unknown): WarmFile | null {
  if (typeof value !== 'object' || value === null) return null
  const {path: file, size, ranges} = value as Record<string, unknown>
  if (!isSafeRelativePath(file) || !isNonNegativeInteger(size) || !Array.isArray(ranges)) {
    return null
  }
  const parsed: WarmRange[] = []
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) return null
    const [offset, length] = range as unknown[]
    if (!isNonNegativeInteger(offset) || !isNonNegativeInteger(length)) return null
    if (offset + length > size) return null
    parsed.push([offset, length])
  }
  return {path: file, size, ranges: parsed}
}

/** Parse a map's text, or null when it is oversized, unparsable, or not version 1. */
export function parseMap(text: string): ParsedMap | null {
  if (Buffer.byteLength(text) > MAX_MAP_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const {version, driver, files} = value as Record<string, unknown>
  if (version !== 1 || !isPlainFileName(driver) || !Array.isArray(files)) return null
  const parsed: WarmFile[] = []
  let invalid = 0
  for (const entry of files) {
    const file = parseFile(entry)
    if (file) parsed.push(file)
    else invalid += 1
  }
  return {map: {driver, files: parsed}, invalid}
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * The real path and size of `relative` below `sysroot`, or null unless it is a
 * regular file whose symbolic links, if any, lead to a file inside the sysroot.
 */
export function resolveInSysroot(
  sysroot: string,
  relative: string
): {file: string; size: number} | null {
  if (!isSafeRelativePath(relative)) return null
  try {
    const root = realpathSync(sysroot)
    const candidate = path.join(root, ...relative.split('/'))
    lstatSync(candidate)
    const real = realpathSync(candidate)
    if (!isInside(root, real)) return null
    const metadata = statSync(real)
    if (!metadata.isFile()) return null
    return {file: real, size: metadata.size}
  } catch {
    return null
  }
}

type Resolver = typeof resolveInSysroot

function rank(file: string, driver: string): number {
  if (file.startsWith('lib/rustlib/')) return 0
  return file.split('/').pop() === driver ? 1 : 2
}

/**
 * `ranges` sorted by offset, with empty ones dropped and overlapping or
 * touching ones joined, so no byte is listed twice.
 */
export function mergeRanges(ranges: WarmRange[]): WarmRange[] {
  const sorted = ranges.filter(([, length]) => length > 0).sort((a, b) => a[0] - b[0])
  const merged: WarmRange[] = []
  for (const [offset, length] of sorted) {
    const last = merged[merged.length - 1]
    if (last && offset <= last[0] + last[1]) {
      last[1] = Math.max(last[1], offset + length - last[0])
    } else {
      merged.push([offset, length])
    }
  }
  return merged
}

/**
 * The files to read, in order: those under `lib/rustlib/`, then the driver,
 * then the rest. A file whose current size differs from the map's, or that is
 * not a regular file inside the sysroot, is skipped.
 *
 * Each real file is planned once and each of its bytes at most once, however
 * often the map names them, so a plan never reads more than the files hold.
 */
export function planWarm(
  parsed: ParsedMap,
  sysroot: string,
  resolve: Resolver = resolveInSysroot
): WarmPlan {
  const planned: {file: PlannedFile; rank: number; order: number}[] = []
  const byRealPath = new Map<string, PlannedFile>()
  let skipped = parsed.invalid
  parsed.map.files.forEach((entry, order) => {
    const resolved = resolve(sysroot, entry.path)
    if (!resolved || resolved.size !== entry.size) {
      skipped += 1
      return
    }
    const earlier = byRealPath.get(resolved.file)
    if (earlier) {
      // In place: copying the list for every repeat of a file is quadratic.
      for (const range of entry.ranges) earlier.ranges.push(range)
      return
    }
    // A copy, so that adding to it leaves the parsed map as it was.
    const file = {path: entry.path, file: resolved.file, size: entry.size, ranges: [...entry.ranges]}
    byRealPath.set(resolved.file, file)
    planned.push({file, rank: rank(entry.path, parsed.map.driver), order})
  })
  planned.sort((a, b) => a.rank - b.rank || a.order - b.order)
  const files = planned.map(item => ({...item.file, ranges: mergeRanges(item.file.ranges)}))
  const bytes = files.reduce(
    (total, file) => total + file.ranges.reduce((sum, [, length]) => sum + length, 0),
    0
  )
  return {files, skipped, bytes}
}

export interface SelectedMap {
  /** The map file's path. */
  file: string
  parsed: ParsedMap
}

/**
 * The one map to use out of a directory's `.json` files: the one whose driver
 * exists under `<sysroot>/lib`. A file named for the driver's current size
 * beats one that is not; otherwise the first by name wins.
 */
export function selectMap(
  sysroot: string,
  directory: string,
  resolve: Resolver = resolveInSysroot
): SelectedMap | null {
  let names: string[]
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.json')).sort()
  } catch {
    return null
  }
  let fallback: SelectedMap | null = null
  for (const name of names) {
    const file = path.join(directory, name)
    let parsed: ParsedMap | null
    try {
      const metadata = lstatSync(file)
      if (!metadata.isFile() || metadata.size > MAX_MAP_BYTES) continue
      parsed = parseMap(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (!parsed) continue
    const driver = resolve(sysroot, `lib/${parsed.map.driver}`)
    if (!driver) continue
    const selected = {file, parsed}
    if (name === `${parsed.map.driver}-${driver.size}.json`) return selected
    fallback ??= selected
  }
  return fallback
}

/** The plan for a sysroot and a map directory, or null when there is nothing to read. */
export function planFromDirectory(
  sysroot: string,
  directory: string,
  resolve: Resolver = resolveInSysroot
): WarmPlan | null {
  const selected = selectMap(sysroot, directory, resolve)
  if (!selected) return null
  const plan = planWarm(selected.parsed, sysroot, resolve)
  return plan.files.length > 0 ? plan : null
}

/** Read every planned range through one reusable buffer. Never throws. */
export function executePlan(plan: WarmPlan, now: () => number = Date.now): WarmResult {
  const started = now()
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES)
  let bytes = 0
  let filesRead = 0
  let filesSkipped = plan.skipped
  for (const planned of plan.files) {
    let descriptor: number | undefined
    try {
      descriptor = openSync(planned.file, 'r')
      if (!fstatSync(descriptor).isFile() || fstatSync(descriptor).size !== planned.size) {
        filesSkipped += 1
        continue
      }
      for (const [offset, length] of planned.ranges) {
        let position = offset
        let remaining = length
        while (remaining > 0) {
          const read = readSync(descriptor, buffer, 0, Math.min(buffer.length, remaining), position)
          if (read === 0) break
          position += read
          remaining -= read
          bytes += read
        }
      }
      filesRead += 1
    } catch {
      filesSkipped += 1
    } finally {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor)
        } catch {}
      }
    }
  }
  return {bytes, seconds: (now() - started) / 1000, filesRead, filesSkipped}
}
