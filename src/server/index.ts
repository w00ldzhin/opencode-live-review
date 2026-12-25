// Server side of the live-review plugin.
//
// Passive observer: subscription to the event stream, tool hooks
// (read-only before-state capture), state collection into the collector,
// persistence via ctx.storage and RPC for the GUI.
//
// No mutations: no transform hooks, no session.prompt, no config
// changes. The only project reads are files (via node:fs).
//
// The plugin may load more than once per location in a server process,
// so the runtime state (collector, subscription ownership and RPC) lives
// on globalThis and is initialized by the first instance.

import { Plugin } from "@opencode/plugin"
import { readFile, stat } from "node:fs/promises"
import { LiveReview } from "../rpc.ts"
import { createCollector } from "./collector.ts"
import type { Collector, CollectorServices, Ever, SerializedSession } from "./collector.ts"
import { WatchManager } from "./watcher.ts"
import { aggregateTools, aggregateSteps, timeDistribution } from "../lib/metrics.ts"
import type { Settings } from "../types.ts"

const LOG_PREFIX = "[live-review]"
const MAX_READ_BYTES = 4 * 1024 * 1024
const BEFORE_READ_TIMEOUT_MS = 200
const NOTIFY_THROTTLE_MS = 300
const SAVE_DEBOUNCE_MS = 2000

const STORAGE_SETTINGS = "lr/settings"
const STORAGE_INDEX = "lr/index"
const STORAGE_SESSION_PREFIX = "lr/session/"

// Persistence: record tails per session (so storage does not bloat).
const PERSIST_CHANGES = 200
const PERSIST_TOOLS = 200
const PERSIST_STEPS = 200
const PERSIST_CONTENT_BYTES = 32 * 1024
const PERSIST_OUTPUT_BYTES = 2 * 1024
const PERSIST_MAX_SESSIONS = 20

const EVENT_TYPES = [
  "session.created",
  "session.idle",
  "session.archived",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.usage.recorded",
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.model.selected",
  "session.agent.selected",
  "filesystem.changed",
] as const

interface RuntimeState {
  /**
   * Version of the observer code. On hot-reload with a different version
   * the old state is saved to storage and the runtime is recreated by the
   * new code (otherwise the singleton surviving the reload would keep
   * running on STALE code).
   * Bump when the collector/metrics data model changes.
   */
  codeVersion: string
  collector: Collector
  /** Owner instance: it listens to events, holds RPC and storage. */
  owner: boolean
  controller: AbortController | null
  reg: { events: { emit: (...args: any[]) => Promise<void> }; dispose?: () => Promise<void> } | null
  storageCtx: StorageCtx | null
  saveTimer: ReturnType<typeof setTimeout> | null
  flushTimer: ReturnType<typeof setTimeout> | null
  pendingUpdates: Map<string, { kind: string; seq: number }>
  /** Own file system observer (covers terminal changes). */
  watcher: WatchManager | null
  /** Number of currently loaded plugin instances. */
  live: number
  /** Token of the instance that currently owns the shared resources. */
  ownerToken: symbol | null
  /** RPC registrations of all loaded instances (the core keeps a stack). */
  regs: RpcReg[]
  /** Context of the last loaded instance (used for owner takeover). */
  ctxRef: AnyCtx | null
  /** Whether restore/backfill already ran for this runtime. */
  restored: boolean
}

type RpcReg = { events: { emit: (...args: any[]) => Promise<void> }; dispose?: () => Promise<void> }

/** Loose shape of the plugin context (the real type comes from @opencode/plugin). */
type AnyCtx = {
  app: { version: string }
  location: { directory: string }
  storage: StorageCtx
  event: {
    subscribe: (input: { types: readonly string[]; signal: AbortSignal }) => AsyncIterable<unknown>
  }
  tool: {
    hook: (name: string, fn: (event: unknown) => Promise<void>) => Promise<{ dispose: () => Promise<void> }>
  }
  rpc: {
    register: (
      ns: unknown,
      impls: Record<string, (input: unknown) => Promise<unknown>>,
    ) => Promise<RpcReg>
  }
  session: unknown
}

const CODE_VERSION = "11"

interface StorageCtx {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
  remove: (key: string) => Promise<void>
}

const GLOBAL_KEY = "__opencodeLiveReview"

function createRuntime(): RuntimeState {
  const services: CollectorServices = {
    now: () => Date.now(),
    readFile: async (path: string) => {
      try {
        const st = await stat(path)
        if (!st.isFile()) return { exists: false }
        if (st.size > MAX_READ_BYTES) return { exists: true, size: st.size }
        const content = await readFile(path, "utf8")
        return { exists: true, content, size: st.size }
      } catch {
        return { exists: false }
      }
    },
    log: (msg: string) => console.log(LOG_PREFIX, msg),
  }
  const rt: RuntimeState = {
    codeVersion: CODE_VERSION,
    collector: createCollector(services),
    owner: false,
    controller: null,
    reg: null,
    storageCtx: null,
    saveTimer: null,
    flushTimer: null,
    pendingUpdates: new Map(),
    watcher: null,
    live: 0,
    ownerToken: null,
    regs: [],
    ctxRef: null,
    restored: false,
  }
  rt.watcher = attachWatcher(rt)
  return rt
}

// ---- Persistence ---------------------------------------------------

function trimText(text: string | undefined, maxBytes: number): string | undefined {
  if (text === undefined) return undefined
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8")
}

function trimForStorage(session: SerializedSession): SerializedSession {
  const out: SerializedSession = { ...session }
  out.changes = session.changes.slice(-PERSIST_CHANGES).map((c) => ({
    ...c,
    before: trimText(c.before, PERSIST_CONTENT_BYTES),
    after: trimText(c.after, PERSIST_CONTENT_BYTES),
  }))
  out.tools = session.tools.slice(-PERSIST_TOOLS).map((t) => ({
    ...t,
    outputSlice: trimText(t.outputSlice, PERSIST_OUTPUT_BYTES),
  }))
  out.steps = session.steps.slice(-PERSIST_STEPS)
  return out
}

async function saveToStorage(rt: RuntimeState): Promise<void> {
  const storage = rt.storageCtx
  if (!storage) return
  try {
    const settings = rt.collector.getSettings()
    if (!settings.historyEnabled) return
    await storage.set(STORAGE_SETTINGS, settings)
    const all = rt.collector.listSessions()
    const ids = all.slice(-Math.min(settings.maxSessions, PERSIST_MAX_SESSIONS)).map((s) => s.sessionId)
    await storage.set(STORAGE_INDEX, { ids, updatedAt: Date.now() })
    for (const id of ids) {
      const exported = rt.collector.exportSession(id)
      if (exported) await storage.set(STORAGE_SESSION_PREFIX + id, trimForStorage(exported))
    }
  } catch (cause) {
    console.log(LOG_PREFIX, "save failed:", String(cause))
  }
}

async function restoreFromStorage(rt: RuntimeState): Promise<void> {
  const storage = rt.storageCtx
  if (!storage) return
  try {
    const settings = (await storage.get(STORAGE_SETTINGS)) as Partial<Settings> | undefined
    if (settings && typeof settings === "object") rt.collector.setSettings(settings)
    const index = (await storage.get(STORAGE_INDEX)) as { ids?: unknown } | undefined
    const ids = Array.isArray(index?.ids) ? (index!.ids as unknown[]).filter((x): x is string => typeof x === "string") : []
    for (const id of ids) {
      const data = (await storage.get(STORAGE_SESSION_PREFIX + id)) as SerializedSession | undefined
      if (data && typeof data.sessionId === "string") rt.collector.importSession(data)
    }
  } catch (cause) {
    console.log(LOG_PREFIX, "restore failed:", String(cause))
  }
}

async function clearStorage(rt: RuntimeState, sessionId?: string): Promise<void> {
  const storage = rt.storageCtx
  if (!storage) return
  try {
    if (sessionId) {
      await storage.remove(STORAGE_SESSION_PREFIX + sessionId)
      return
    }
    const index = (await storage.get(STORAGE_INDEX)) as { ids?: unknown } | undefined
    const ids = Array.isArray(index?.ids) ? (index!.ids as unknown[]) : []
    for (const id of ids) {
      if (typeof id === "string") await storage.remove(STORAGE_SESSION_PREFIX + id)
    }
    await storage.remove(STORAGE_INDEX)
  } catch (cause) {
    console.log(LOG_PREFIX, "clear storage failed:", String(cause))
  }
}

// ---- Backfilling existing sessions --------------------------------------

/**
 * Sessions created before the plugin loaded have no session.created event.
 * After startup we pull the location's session list and register them, so
 * the panel shows data immediately (and restores after restart).
 */
async function backfillExistingSessions(
  rt: RuntimeState,
  ctx: { session: unknown; location: { directory: string } },
): Promise<void> {
  try {
    const sessionDomain = ctx.session as {
      list?: (input?: { directory?: string; limit?: number }) => Promise<unknown>
    }
    if (typeof sessionDomain.list !== "function") return
    // Загружаем сессии без указания директории, чтобы получить сессии из всех
    // проектов, а не только из директории загрузки плагина.
    const page = (await sessionDomain.list({ limit: 100 })) as
      | Array<Record<string, unknown>>
      | { data?: Array<Record<string, unknown>>; sessions?: Array<Record<string, unknown>> }
      | undefined
    const items = Array.isArray(page) ? page : (page?.data ?? page?.sessions ?? [])
    for (const item of items) {
      const id = typeof item.id === "string" ? item.id : undefined
      if (!id) continue
      if (rt.collector.getSession(id)) continue
      const time = item.time as Record<string, unknown> | undefined
      const created = typeof time?.created === "number" ? time.created : Date.now()
      const model = item.model as { providerID?: string; id?: string } | undefined
      const itemLocation = item.location as { directory?: string } | undefined
      await rt.collector.applyEvent({
        type: "session.created",
        created,
        data: {
          sessionID: id,
          projectID: typeof item.projectID === "string" ? item.projectID : undefined,
          location: { directory: typeof itemLocation?.directory === "string" ? itemLocation.directory : ctx.location.directory },
          parentID: typeof item.parentID === "string" ? item.parentID : undefined,
          title: typeof item.title === "string" ? item.title : undefined,
          agent: typeof item.agent === "string" ? item.agent : undefined,
          model: model && model.id ? { providerID: model.providerID ?? "", id: model.id } : undefined,
        },
      })
    }
  } catch (cause) {
    console.log(LOG_PREFIX, "backfill failed:", String(cause))
  }
}

// ---- Metrics for snapshot -------------------------------------------------

function buildMetrics(session: SerializedSession) {
  const tools = aggregateTools(session.tools)
  const steps = aggregateSteps(session.steps)
  // Observation start: the earliest of session creation, first tool and
  // first step (a step may start before the first tool).
  const startCandidates = [
    session.createdAt,
    ...session.tools.map((t) => t.startedAt),
    ...session.steps.map((st) => st.startedAt),
  ].filter((x): x is number => typeof x === "number" && x > 0)
  const sessionStart = startCandidates.length > 0 ? Math.min(...startCandidates) : Date.now()
  // End: the latest of activity, finished tools/steps and "now"
  // (unfinished steps/tools run until the current moment).
  const endCandidates = [
    session.lastActivityAt,
    ...session.tools.map((t) => t.finishedAt ?? (t.status === "running" ? Date.now() : t.startedAt)),
    ...session.steps.map((st) => st.endedAt ?? Date.now()),
  ].filter((x): x is number => typeof x === "number" && x > 0)
  const lastActivity = endCandidates.length > 0 ? Math.max(...endCandidates) : Date.now()
  const time = timeDistribution({
    steps: session.steps.map((s) => ({
      startedAt: s.startedAt,
      firstTokenAt: s.firstTokenAt,
      endedAt: s.endedAt,
    })),
    tools: session.tools.map((t) => ({
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      status: t.status,
    })),
    retries: session.retries.map((r) => ({ at: r.at, delayMs: r.error?.retryAfterMs ?? 0 })),
    sessionStart: Number.isFinite(sessionStart) ? sessionStart : Date.now(),
    sessionEnd: lastActivity > 0 ? lastActivity : Date.now(),
  })
  return { tools, steps, time }
}

// ---- Utilities ---------------------------------------------------------------

/**
 * Recursively removes keys with undefined values from serializable responses.
 * The draft 2020-12 schema does not tolerate explicit undefined values when
 * decoding output, and JSON does not contain them anyway.
 */
function pruneUndefined<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((v) => pruneUndefined(v)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue
    out[key] = pruneUndefined(v)
  }
  return out as T
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    if (typeof timer === "object" && timer && "unref" in timer) {
      ;(timer as { unref: () => void }).unref()
    }
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
}

function sessionIdOf(event: Ever): string | undefined {
  const data = event.data as Record<string, unknown> | undefined
  const sid = data?.sessionID
  return typeof sid === "string" ? sid : undefined
}

function attachWatcher(rt: RuntimeState): WatchManager {
  return new WatchManager({
    onFileEvent: (absPath: string) => rt.collector.noteExternalFileChange(absPath),
    log: (msg: string) => console.log(LOG_PREFIX, msg),
  })
}

// GUI notifications (throttling: at most one batch per 300 ms per session).
export function notifyUpdated(rt: RuntimeState, sessionId: string, type: string): void {
  const state = rt.collector.getSession(sessionId)
  const seq = state?.seq ?? 0
  const parts = type.split(".")
  const kind = parts.length > 1 ? parts.slice(1).join(".") : type
  rt.pendingUpdates.set(sessionId, { kind, seq })
  if (rt.flushTimer || !rt.reg) return
  rt.flushTimer = setTimeout(() => {
    rt.flushTimer = null
    const entries = [...rt.pendingUpdates.entries()]
    rt.pendingUpdates.clear()
    void (async () => {
      for (const [sid, info] of entries) {
        try {
          await rt.reg?.events.emit("updated", { sessionId: sid, kind: info.kind, seq: info.seq })
        } catch {
          // GUI may have disconnected - not critical.
        }
      }
    })()
  }, NOTIFY_THROTTLE_MS)
  if (rt.flushTimer && "unref" in rt.flushTimer) {
    ;(rt.flushTimer as { unref: () => void }).unref()
  }
}

function scheduleSave(rt: RuntimeState): void {
  if (!rt.owner || rt.saveTimer) return
  rt.saveTimer = setTimeout(() => {
    rt.saveTimer = null
    void saveToStorage(rt)
  }, SAVE_DEBOUNCE_MS)
  if (rt.saveTimer && "unref" in rt.saveTimer) {
    ;(rt.saveTimer as { unref: () => void }).unref()
  }
}

/**
 * Makes this runtime the owner of the shared resources: event subscription,
 * storage and watcher. Called for the first loaded instance and, when the
 * owner leaves while other instances are still loaded, for a survivor
 * (otherwise a hot reload or a workspace switch would leave the plugin
 * passive with no event subscription).
 */
async function initOwnerResources(rt: RuntimeState, ctx: AnyCtx, token: symbol): Promise<void> {
  rt.owner = true
  rt.ownerToken = token
  rt.controller = new AbortController()
  rt.storageCtx = ctx.storage
  if (!rt.restored) {
    rt.restored = true
    await restoreFromStorage(rt)
    await backfillExistingSessions(rt, ctx)
  }
  // Watch the directories of restored/known sessions.
  for (const summary of rt.collector.listSessions()) {
    if (summary.directory) rt.watcher?.ensure(summary.directory)
  }
  const controller = rt.controller
  void (async () => {
    try {
      for await (const raw of ctx.event.subscribe({
        types: [...EVENT_TYPES],
        signal: controller.signal,
      })) {
        const event = raw as Ever
        // Session directory before applyEvent (for release on archived/deleted).
        const sid = sessionIdOf(event)
        let dirBefore: string | undefined
        if (sid && (event.type === "session.archived" || event.type === "session.deleted")) {
          dirBefore = rt.collector.getSession(sid)?.directory
        }
        try {
          await rt.collector.applyEvent(event)
        } catch (cause) {
          console.log(LOG_PREFIX, "applyEvent failed:", String(cause))
        }
        // FS watching: directory of the new session; release on deletion.
        if (event.type === "session.created") {
          const data = event.data as Record<string, unknown> | undefined
          const loc = data?.location as Record<string, unknown> | undefined
          const dir =
            (typeof loc?.directory === "string" ? loc.directory : undefined) ??
            (typeof event.location?.directory === "string" ? event.location.directory : undefined)
          if (dir) rt.watcher?.ensure(dir)
        }
        if ((event.type === "session.archived" || event.type === "session.deleted") && dirBefore) {
          rt.watcher?.release(dirBefore)
        }
        if (sid) notifyUpdated(rt, sid, event.type)
        if (event.type === "session.idle") {
          void saveToStorage(rt)
        } else {
          scheduleSave(rt)
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        console.log(LOG_PREFIX, "event stream stopped:", String(cause))
      }
    }
  })()
}

// ---- Plugin ---------------------------------------------------------------

export default Plugin.define({
  id: "live-review",
  async setup(ctx) {
    const g = globalThis as Record<string, unknown>
    let rt = g[GLOBAL_KEY] as RuntimeState | undefined
    // Hot-reload with different code (or a runtime left by an intermediate
    // build whose shape differs): save the old state and release the old
    // runtime; a new one is created next (on the new code).
    const stale =
      !rt ||
      rt.codeVersion !== CODE_VERSION ||
      !Array.isArray(rt.regs) ||
      typeof rt.live !== "number"
    if (rt && stale) {
      if (rt.storageCtx) {
        try {
          await saveToStorage(rt)
        } catch {
          // best-effort
        }
      }
      rt.controller?.abort()
      rt.watcher?.closeAll()
      for (const r of Array.isArray(rt.regs) ? rt.regs : []) {
        try {
          await r.dispose?.()
        } catch {
          // already removed
        }
      }
      rt.regs = []
      rt = undefined
    }
    if (!rt) {
      rt = createRuntime()
      g[GLOBAL_KEY] = rt
    }
    rt.live++
    const ctxAny = ctx as unknown as AnyCtx
    rt.ctxRef = ctxAny
    // The first instance owns the shared resources; later instances are
    // passive collectors until the owner leaves (see the dispose below).
    const isFirst = rt.live === 1
    const token = Symbol("live-review-owner")
    if (isFirst) await initOwnerResources(rt, ctxAny, token)

    // execute.before hook: tool name + file before-state.
    // Read-only; on any error or timeout the watching continues.
    const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
      try {
        const e = event as {
          tool?: string
          sessionID?: string
          id?: string
          input?: unknown
        }
        const sessionId = typeof e.sessionID === "string" ? e.sessionID : undefined
        const callId = typeof e.id === "string" ? e.id : undefined
        if (!sessionId || !callId) return
        if (typeof e.tool === "string") {
          rt.collector.noteToolName({ sessionId, id: callId, tool: e.tool })
        }
        const input = (e.input ?? {}) as Record<string, unknown>
        const rawPath = input.filePath ?? input.file ?? input.path
        if (typeof rawPath !== "string" || rawPath.length === 0) return
        const res = await withTimeout(
          (async () => {
            try {
              const st = await stat(rawPath)
              if (!st.isFile()) return { exists: false as const }
              if (st.size > MAX_READ_BYTES) return { exists: true as const, content: undefined }
              const content = await readFile(rawPath, "utf8")
              return { exists: true as const, content }
            } catch {
              // File missing (creation) or access denied - before is known as "empty".
              return { exists: false as const }
            }
          })(),
          BEFORE_READ_TIMEOUT_MS,
        )
        if (res) {
          rt.collector.noteToolBefore({
            sessionId,
            id: callId,
            content: res.exists ? res.content ?? "" : "",
          })
        }
      } catch {
        // Passiveness matters more than completeness: don't block the tool.
      }
    })

    // RPC: every instance registers its own entry against the shared runtime.
    // The core keeps a stack of registrations per namespace, so disposing one
    // instance removes only its own entry and the RPC stays available as long
    // as any instance is loaded.
    const reg = (await ctx.rpc.register(LiveReview, {
        listSessions: async () => {
          return pruneUndefined({ sessions: rt.collector.listSessions() })
        },
        snapshot: async (input: unknown) => {
          const { sessionId } = (input ?? {}) as { sessionId?: string }
          if (typeof sessionId !== "string") return { session: null, metrics: null }
          let session = rt.collector.exportSession(sessionId)
          if (!session) {
            // The session is not known to the collector yet - return an empty
            // state so the GUI shows zeros instead of an error.
            await rt.collector.applyEvent({
              type: "session.created",
              created: Date.now(),
              data: { sessionID: sessionId },
            })
            session = rt.collector.exportSession(sessionId) ?? undefined
          }
          // The file snapshot cache is not needed by the GUI - don't bloat the response.
          if (session) session = { ...session, files: undefined }
          const metrics = session ? buildMetrics(session) : null
          return pruneUndefined({ session, metrics })
        },
        changes: async (input: unknown) => {
          const { sessionId, afterSeq } = (input ?? {}) as { sessionId?: string; afterSeq?: number | null }
          if (typeof sessionId !== "string") return { changes: [], seq: 0 }
          const state = rt.collector.getSession(sessionId)
          return pruneUndefined({
            changes: rt.collector.getChanges(sessionId, afterSeq ?? undefined),
            seq: state?.seq ?? 0,
          })
        },
        clear: async (input: unknown) => {
          const { sessionId, all } = (input ?? {}) as { sessionId?: string | null; all?: boolean | null }
          if (all === true) {
            rt.collector.clear()
            await clearStorage(rt)
          } else if (typeof sessionId === "string") {
            rt.collector.clear(sessionId)
            await clearStorage(rt, sessionId)
          }
          return {}
        },
        settings: async (input: unknown) => {
          const { patch } = (input ?? {}) as { patch?: Record<string, unknown> | null }
          const result = patch
            ? rt.collector.setSettings(patch as Partial<Settings>)
            : rt.collector.getSettings()
          scheduleSave(rt)
          return { settings: result }
        },
    })) as RpcReg
    rt.regs.push(reg)
    rt.reg = reg

    console.log(LOG_PREFIX, `loaded (owner=${isFirst}) in OpenCode ${ctx.app.version}, location ${ctx.location.directory}`)

    return async () => {
      try {
        await beforeReg.dispose()
      } catch {
        // already removed
      }
      // Remove only THIS instance's RPC entry; other instances keep theirs.
      const idx = rt.regs.indexOf(reg)
      if (idx >= 0) rt.regs.splice(idx, 1)
      try {
        await reg.dispose?.()
      } catch {
        // already removed
      }
      if (rt.reg === reg) rt.reg = rt.regs[rt.regs.length - 1] ?? null
      rt.live = Math.max(0, rt.live - 1)
      // Non-owner instances hold no shared resources: touching them here
      // would tear down the owner (the "RPC is unavailable" bug).
      if (rt.ownerToken !== token) return
      // The owner is leaving: save and release shared resources.
      rt.controller?.abort()
      rt.controller = null
      rt.watcher?.closeAll()
      if (rt.saveTimer) clearTimeout(rt.saveTimer)
      if (rt.flushTimer) clearTimeout(rt.flushTimer)
      rt.saveTimer = null
      rt.flushTimer = null
      await saveToStorage(rt)
      rt.owner = false
      rt.ownerToken = null
      rt.storageCtx = null
      // A survivor takes over collection so hot reloads and workspace
      // switches never leave the plugin passive.
      if (rt.live > 0 && rt.ctxRef) {
        rt.watcher = attachWatcher(rt)
        await initOwnerResources(rt, rt.ctxRef, Symbol("live-review-owner"))
      }
    }
  },
})