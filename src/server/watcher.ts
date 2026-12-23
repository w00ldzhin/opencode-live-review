// Own file system observer (node:fs.watch).
//
// Why: the server-side filesystem.changed event is emitted ONLY for files
// open in Desktop tabs (the watch is registered via
// POST /api/experimental/fs/watch when a tab opens; up to 256 per folder).
// Changes made by terminal commands of the agent (PowerShell, Python, etc.)
// are not covered by it - this observer closes the gap.
//
// Passive: only reads OS events and spot-reads changed files
// (via the collector callback). No tree scanning.
//
// Limitations (V1): recursive watch - one descriptor per session directory;
// an ignore filter on events (not subscriptions) - node_modules events are
// dropped cheaply in the callback; the OS event type does not distinguish
// add/change/unlink - the collector determines the status from file presence
// and the snapshot cache.

import { watch as fsWatch, type FSWatcher } from "node:fs"
import { normalizePath, isIgnoredPath } from "../lib/paths.ts"

const DEFAULT_DEBOUNCE_MS = 150

/** Whether the path is ignored for watching purposes (accounting for artifact caches). */
export function shouldIgnoreWatchPath(relPath: string): boolean {
  return isIgnoredPath(relPath)
}

export interface Debouncer {
  push(path: string): void
  cancel(): void
}

/**
 * Per-path debouncer: a repeated push resets the timer for that path.
 * now/schedule - for testability (real timer by default).
 */
export function createDebouncer(
  fn: (path: string) => void,
  ms: number,
  _now?: () => number,
  schedule?: (ms: number, fn: () => void) => () => void,
): Debouncer {
  const timers = new Map<string, () => void>()
  const sched =
    schedule ??
    ((m: number, f: () => void) => {
      const t = setTimeout(f, m)
      return () => clearTimeout(t)
    })
  const push = (path: string): void => {
    const existing = timers.get(path)
    if (existing) existing()
    timers.set(
      path,
      sched(ms, () => {
        timers.delete(path)
        fn(path)
      }),
    )
  }
  const cancel = (): void => {
    for (const t of timers.values()) t()
    timers.clear()
  }
  return { push, cancel }
}

/** Top-level directory names WatchManager does not watch. */
export function topIgnoredDirs(): Set<string> {
  return new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    "target",
    "obj",
    "bin",
    "out",
    "coverage",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    ".cache",
    ".turbo",
    ".parcel-cache",
    ".gradle",
    ".ruff_cache",
    ".pytest_cache",
    ".mypy_cache",
    ".tox",
    ".eggs",
    "htmlcov",
    ".nox",
    "vendor",
    "bower_components",
    ".idea",
    ".vs",
  ])
}

export interface WatchManagerOptions {
  /** Called for each significant file change (after debounce and ignore). */
  onFileEvent: (absPath: string) => void
  debounceMs?: number
  log?: (msg: string) => void
}

interface WatchEntry {
  watcher: FSWatcher
  refCount: number
  debouncer: Debouncer
}

/**
 * Watch manager: one recursive-watch per directory, refcount
 * for the number of sessions using the directory.
 */
export class WatchManager {
  private entries = new Map<string, WatchEntry>()
  private opts: WatchManagerOptions
  private debounceMs: number

  constructor(opts: WatchManagerOptions) {
    this.opts = opts
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
  }

  /** Start watching a directory (or increase the refcount). */
  ensure(dir: string): void {
    if (!dir) return
    const norm = normalizePath(dir)
    const existing = this.entries.get(norm)
    if (existing) {
      existing.refCount++
      return
    }
    try {
      const debouncer = createDebouncer((rel) => this.handleEvent(norm, rel), this.debounceMs)
      const watcher = fsWatch(norm, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const rel = normalizePath(filename.toString())
        if (!rel || shouldIgnoreWatchPath(rel)) return
        debouncer.push(rel)
      })
      watcher.on("error", (err) => {
        this.opts.log?.(`watcher error ${norm}: ${String(err)}`)
        this.remove(norm)
      })
      this.entries.set(norm, { watcher, refCount: 1, debouncer })
      this.opts.log?.(`watching ${norm}`)
    } catch (err) {
      this.opts.log?.(`watcher start failed ${norm}: ${String(err)}`)
    }
  }

  /** Release the watch (decrease the refcount; stop at zero). */
  release(dir: string): void {
    if (!dir) return
    const norm = normalizePath(dir)
    const entry = this.entries.get(norm)
    if (!entry) return
    entry.refCount--
    if (entry.refCount <= 0) this.remove(norm)
  }

  private remove(norm: string): void {
    const entry = this.entries.get(norm)
    if (!entry) return
    this.entries.delete(norm)
    entry.debouncer.cancel()
    try {
      entry.watcher.close()
    } catch {
      // already closed
    }
  }

  private handleEvent(dir: string, rel: string): void {
    try {
      this.opts.onFileEvent(`${dir}/${rel}`)
    } catch (err) {
      this.opts.log?.(`watcher handler error: ${String(err)}`)
    }
  }

  closeAll(): void {
    for (const key of [...this.entries.keys()]) this.remove(key)
  }

  /** Watched directories (for diagnostics). */
  watched(): string[] {
    return [...this.entries.keys()]
  }
}