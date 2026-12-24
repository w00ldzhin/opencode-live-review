// Live Review - GUI part: floating panel inside the OpenCode Desktop window.
//
// Tabs: Live Diff / Timeline / Performance. Data comes from the own RPC
// of the server side (the only capability - server-rpc). The panel is a
// passive observer: read-only, no mutations of sessions/project.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type {
  ChangeEntry,
  ToolEntry,
  StepEntry,
  RetryEntry,
  CompactionEntry,
  UsageEntry,
  MetricsData,
  SubagentActivity,
} from "./model.ts"
import { buildSessionTotals } from "./model.ts"
import {
  createPanelController,
  buildPanelFrame,
  DEFAULT_GEOMETRY,
  type PanelGeometry,
} from "./panel.ts"
import {
  renderDiffTab,
  DEFAULT_DIFF_STATE,
  type DiffTabState,
  type DiffLayout,
  type DiffViewMode,
  type DiffDocLike,
} from "./tabs/diff.ts"
import {
  renderTimelineTab,
  DEFAULT_TIMELINE_STATE,
  type TimelineTabState,
  type TimelineFilter,
} from "./tabs/timeline.ts"
import {
  renderPerformanceTab,
  DEFAULT_PERFORMANCE_STATE,
  type PerformanceTabState,
  type PerformanceView,
  type SessionCompareEntry,
} from "./tabs/performance.ts"

const RPC_ID = "live-review"

type TabId = "diff" | "timeline" | "performance"

interface AppState {
  sessionId: string | null
  directory: string | null
  changes: ChangeEntry[] // newest first
  tools: ToolEntry[]
  steps: StepEntry[]
  retries: RetryEntry[]
  compactions: CompactionEntry[]
  usage: UsageEntry | null
  metrics: MetricsData | null
  loadedAt: number | null
  error: string | null
  seq: number
  tab: TabId
  diffUi: DiffTabState
  timelineUi: TimelineTabState
  perfUi: PerformanceTabState
  attempt: number
  /** Child (subagent) sessions of the current session. */
  subagents: SubagentActivity[]
  subagentsEnabled: boolean
  timelinePathFilter: string
  historyEnabled: boolean
  subagentAttempt: number
  /** Сохранённая высота первой панели splitPane в Performance → Запросы. */
  perfSplitPaneSize: number | null
  /** All known sessions for the comparison view. */
  sessions: SessionCompareEntry[]
  /** Session ids selected for comparison (max 3). */
  compareIds: string[]
  sessionsAttempt: number
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const Sessions = ctx.GetService("Sessions")
  const Diff = ctx.GetService("Diff")
  const Dialog = ctx.GetService("Dialog")
  const Menu = ctx.GetService("Menu")

  const geometry = Store.Value<PanelGeometry>("panel-geometry", DEFAULT_GEOMETRY)
  const changed = ctx.CreateSignal()
  const filterEditor = ctx.CreateEditor("")
  const timelineFilterEditor = ctx.CreateEditor("")

  const app: AppState = {
    sessionId: null,
    directory: null,
    changes: [],
    tools: [],
    steps: [],
    retries: [],
    compactions: [],
    usage: null,
    metrics: null,
    loadedAt: null,
    error: null,
    seq: 0,
    tab: "diff",
    diffUi: { ...DEFAULT_DIFF_STATE },
    timelineUi: { ...DEFAULT_TIMELINE_STATE },
    perfUi: { ...DEFAULT_PERFORMANCE_STATE },
    attempt: 0,
    subagents: [],
    subagentsEnabled: true,
    timelinePathFilter: "",
    historyEnabled: true,
    subagentAttempt: 0,
    perfSplitPaneSize: null,
    sessions: [],
    compareIds: [],
    sessionsAttempt: 0,
  }

  // ---- RPC helpers ----------------------------------------------------

  /** Unwraps the RPC response ({output} envelope or direct body). */
  function unwrapRpc(body: unknown): Record<string, unknown> | undefined {
    if (!body || typeof body !== "object") return undefined
    const obj = body as Record<string, unknown>
    if ("output" in obj) return (obj.output as Record<string, unknown> | undefined) ?? undefined
    return obj
  }

  async function rpcCall(method: string, input: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const options = app.directory ? { directory: app.directory } : {}
    const res = await Server.RpcAsync(RPC_ID, method, input, options)
    if (!res.ok) throw new Error(res.error ?? `HTTP ${res.status}`)
    return unwrapRpc(res.json)
  }

  const panel = createPanelController(geometry, () => changed.Fire())

  // ---- Diff document lifecycle ------------------------------------

  interface DocCache {
    key: string | null
    doc: DiffDocLike | null
  }
  const changeDoc: DocCache = { key: null, doc: null }
  const totalDocCache: DocCache = { key: null, doc: null }

  function mapStatus(status: string): "added" | "modified" | "deleted" | "renamed" {
    if (status === "created") return "added"
    if (status === "deleted") return "deleted"
    if (status === "renamed") return "renamed"
    return "modified"
  }

  function getChangeDoc(change: ChangeEntry | null): DiffDocLike | null {
    if (!change) return null
    if (changeDoc.key === change.id) return changeDoc.doc
    changeDoc.doc?.Close()
    // Records without content (binary/secrets/gaps) - no document.
    if (change.binary || (change.before === undefined && change.after === undefined)) {
      changeDoc.key = change.id
      changeDoc.doc = null
      return null
    }
    try {
      const doc = Diff.FromFiles([
        {
          path: change.path,
          before: change.before,
          after: change.after,
          status: mapStatus(change.status),
        },
      ] as never) as unknown as DiffDocLike
      changeDoc.key = change.id
      changeDoc.doc = doc
      return doc
    } catch {
      changeDoc.key = change.id
      changeDoc.doc = null
      return null
    }
  }

  function getTotalDoc(): DiffDocLike | null {
    const key = `${app.sessionId}:${app.seq}:${app.changes.length}`
    if (totalDocCache.key === key) return totalDocCache.doc
    totalDocCache.doc?.Close()
    const totals = buildSessionTotals(app.changes)
    const files = totals
      .filter((t) => !(t.before === undefined && t.after === undefined))
      .map((t) => ({
        path: t.path,
        before: t.before,
        after: t.after,
        status: mapStatus(t.status),
      }))
    if (files.length === 0) {
      totalDocCache.key = key
      totalDocCache.doc = null
      return null
    }
    try {
      const doc = Diff.FromFiles(files as never) as unknown as DiffDocLike
      totalDocCache.key = key
      totalDocCache.doc = doc
      return doc
    } catch {
      totalDocCache.key = key
      totalDocCache.doc = null
      return null
    }
  }

  // ---- Data loading ----------------------------------------------------

  function applySession(session: Record<string, unknown>, metrics: MetricsData | null): void {
    app.changes = (Array.isArray(session.changes) ? session.changes : []).slice().reverse() as ChangeEntry[]
    app.tools = (Array.isArray(session.tools) ? session.tools : []) as ToolEntry[]
    app.steps = (Array.isArray(session.steps) ? session.steps : []) as StepEntry[]
    app.retries = (Array.isArray(session.retries) ? session.retries : []) as RetryEntry[]
    app.compactions = (Array.isArray(session.compactions) ? session.compactions : []) as CompactionEntry[]
    app.usage = (session.usage as UsageEntry | undefined) ?? null
    app.metrics = metrics
    app.seq = typeof session.seq === "number" ? session.seq : 0
    app.loadedAt = Date.now()
    app.error = null
    // Follow: select the newest change.
    if (app.diffUi.follow && !app.diffUi.paused && app.changes.length > 0) {
      app.diffUi.selectedId = app.changes[0]!.id
    }
    if (app.changes.length > 0 && app.diffUi.selectedTotalPath === null) {
      app.diffUi.selectedTotalPath = app.changes[0]!.path
    }
  }

  // Self-healing retry: after an RPC failure the panel would otherwise stay
  // stale until the next server event or session switch (a server-side
  // recovery produces no event). One delayed re-attempt per error state.
  let errorRetry: ReturnType<typeof setTimeout> | null = null
  function scheduleErrorRetry(sessionId: string | null): void {
    if (errorRetry !== null || typeof setTimeout !== "function") return
    errorRetry = setTimeout(() => {
      errorRetry = null
      if (app.error !== null && app.sessionId === sessionId) loadSnapshot(sessionId)
    }, 4000)
  }

  function loadSnapshot(sessionId: string | null): void {
    const attempt = app.attempt + 1
    app.attempt = attempt
    if (!sessionId) {
      app.sessionId = null
      app.changes = []
      app.tools = []
      app.steps = []
      app.retries = []
      app.compactions = []
      app.usage = null
      app.metrics = null
      app.error = null
      changed.Fire()
      return
    }
    if (!Server.IsLive()) {
      app.sessionId = sessionId
      app.error = "сервер недоступен"
      changed.Fire()
      return
    }
    const options = app.directory ? { directory: app.directory } : {}
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "snapshot", { sessionId }, options)
        if (attempt !== app.attempt) return
        const body = res.ok ? (res.json as Record<string, unknown> | undefined) : undefined
        const output = body && typeof body === "object" && "output" in body ? (body.output as Record<string, unknown> | undefined) : body
        const session = output?.session as Record<string, unknown> | null | undefined
        if (session) {
          applySession(session, (output?.metrics as MetricsData | null | undefined) ?? null)
        } else {
          app.error = res.error ?? `HTTP ${res.status}`
          scheduleErrorRetry(sessionId)
        }
      } catch (cause) {
        if (attempt !== app.attempt) return
        app.error = String(cause)
        scheduleErrorRetry(sessionId)
      }
      changed.Fire()
    })
  }

  function loadChanges(sessionId: string, afterSeq: number): void {
    if (!Server.IsLive()) return
    const options = app.directory ? { directory: app.directory } : {}
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "changes", { sessionId, afterSeq }, options)
        if (!res.ok) return
        const body = res.json as Record<string, unknown> | undefined
        const output = body && typeof body === "object" && "output" in body ? (body.output as Record<string, unknown> | undefined) : body
        const incoming = Array.isArray(output?.changes) ? (output.changes as ChangeEntry[]) : []
        if (incoming.length === 0) return
        // Incremental merge: new records on top, dedup by id.
        const known = new Set(app.changes.map((c) => c.id))
        const fresh = incoming.filter((c) => !known.has(c.id))
        if (fresh.length === 0) return
        app.changes = [...fresh.slice().reverse(), ...app.changes]
        if (typeof output?.seq === "number") app.seq = output.seq
        if (app.diffUi.follow && !app.diffUi.paused) {
          app.diffUi.selectedId = fresh[0]!.id
        }
        app.loadedAt = Date.now()
        changed.Fire()
      } catch {
        // Passiveness: the increment is not critical, the full snapshot will restore it.
      }
    })
  }

  // ---- Subagent sessions -------------------------------------------------

  /**
   * Loads activity of the current session's child (subagent) sessions:
   * listSessions -> children by parentID -> snapshot of each child.
   * Used by the Timeline tab (merged with an explicit marker).
   */
  function loadSubagents(sessionId: string | null): void {
    const attempt = app.subagentAttempt + 1
    app.subagentAttempt = attempt
    if (!sessionId || !Server.IsLive()) {
      app.subagents = []
      return
    }
    task.spawn(async () => {
      try {
        const ls = await rpcCall("listSessions", {})
        const sessions = Array.isArray(ls?.sessions) ? (ls!.sessions as Array<Record<string, unknown>>) : []
        const children = sessions.filter((s) => s.parentID === sessionId && s.sessionId !== sessionId)
        if (children.length === 0) {
          if (attempt === app.subagentAttempt) {
            app.subagents = []
            changed.Fire()
          }
          return
        }
        const results: SubagentActivity[] = []
        for (const child of children) {
          const childId = typeof child.sessionId === "string" ? child.sessionId : null
          if (!childId) continue
          const snap = await rpcCall("snapshot", { sessionId: childId })
          const session = snap?.session as Record<string, unknown> | null | undefined
          if (!session) continue
          results.push({
            sessionId: childId,
            title: typeof child.title === "string" && child.title ? child.title : childId.slice(0, 10),
            tools: (Array.isArray(session.tools) ? session.tools : []) as ToolEntry[],
            steps: (Array.isArray(session.steps) ? session.steps : []) as StepEntry[],
          })
        }
        if (attempt !== app.subagentAttempt) return
        app.subagents = results
        changed.Fire()
      } catch {
        // Passiveness: subagent data is non-critical.
      }
    })
  }

  // ---- Sessions list (comparison view) -----------------------------------

  function loadSessions(): void {
    const attempt = app.sessionsAttempt + 1
    app.sessionsAttempt = attempt
    if (!Server.IsLive()) return
    task.spawn(async () => {
      try {
        const out = await rpcCall("listSessions", {})
        const raw = Array.isArray(out?.sessions) ? (out!.sessions as Array<Record<string, unknown>>) : []
        // Preserve loaded metrics for sessions already compared.
        const prev = new Map(app.sessions.map((s) => [s.sessionId, s]))
        const sessions: SessionCompareEntry[] = raw.map((s) => {
          const sessionId = typeof s.sessionId === "string" ? s.sessionId : ""
          const old = prev.get(sessionId)
          return {
            sessionId,
            title: typeof s.title === "string" ? s.title : null,
            isRoot: s.isRoot === true,
            lastActivityAt: typeof s.lastActivityAt === "number" ? s.lastActivityAt : null,
            changeCount: typeof s.changeCount === "number" ? s.changeCount : 0,
            toolCount: typeof s.toolCount === "number" ? s.toolCount : 0,
            metrics: old?.metrics,
            usage: old?.usage,
            loaded: old?.loaded,
          }
        })
        if (attempt !== app.sessionsAttempt) return
        app.sessions = sessions
        // Reload metrics for already-selected comparison sessions.
        void loadCompareSnapshots()
        changed.Fire()
      } catch {
        // Passive.
      }
    })
  }

  function loadCompareSnapshots(): void {
    if (!Server.IsLive() || app.compareIds.length === 0) return
    const targets = app.sessions.filter((s) => app.compareIds.includes(s.sessionId) && !s.loaded)
    if (targets.length === 0) return
    task.spawn(async () => {
      for (const entry of targets) {
        try {
          const out = await rpcCall("snapshot", { sessionId: entry.sessionId })
          entry.metrics = (out?.metrics as MetricsData | null | undefined) ?? null
          entry.usage = (out?.session as Record<string, unknown> | null | undefined)?.usage as UsageEntry | null | undefined ?? null
          entry.loaded = true
        } catch {
          entry.loaded = true
          entry.metrics = null
        }
      }
      changed.Fire()
    })
  }

  function toggleCompare(sessionId: string): void {
    const idx = app.compareIds.indexOf(sessionId)
    if (idx >= 0) {
      app.compareIds.splice(idx, 1)
    } else if (app.compareIds.length < 3) {
      app.compareIds.push(sessionId)
      void loadCompareSnapshots()
    }
    changed.Fire()
  }

  // Live updates from the server.
  Server.OnEvent(`rpc.${RPC_ID}.`).Connect((event) => {
    const data = event.data as { sessionId?: string; kind?: string; seq?: number } | undefined
    const sid = typeof data?.sessionId === "string" ? data.sessionId : null
    if (!sid || sid !== app.sessionId) return
    // Только файловые изменения идут приростно (loadChanges). Все остальные
    // события (шаги, инструменты, модель, использование, компакции) требуют
    // полного снимка, иначе после смены модели или очистки новые данные не
    // появляются в GUI. kind вычисляется сервером как часть типа после точки,
    // т.е. для filesystem.changed — "changed".
    if (data?.kind === "changed" && typeof data.seq === "number" && data.seq > app.seq) {
      loadChanges(sid, app.seq)
    } else {
      loadSnapshot(sid)
    }
    // Keep subagent data fresh while the Timeline tab is shown.
    if (app.tab === "timeline") loadSubagents(sid)
  })

  // Binding to the active session.
  let routed = Sessions.Routed()
  app.directory = routed?.directory ?? null
  app.sessionId = routed?.id ?? null
  Sessions.RoutedChanged.Connect((session) => {
    routed = session ?? null
    app.directory = session?.directory ?? null
    app.sessionId = session?.id ?? null
    app.diffUi.selectedId = null
    app.diffUi.selectedTotalPath = null
    loadSnapshot(app.sessionId)
    loadSubagents(app.sessionId)
    changed.Fire()
  })

  loadSnapshot(app.sessionId)
  loadSubagents(app.sessionId)

  // History settings state (for the toggle menu item).
  task.spawn(async () => {
    try {
      const out = await rpcCall("settings", {})
      const settings = out?.settings as Record<string, unknown> | undefined
      if (settings && typeof settings.historyEnabled === "boolean") {
        app.historyEnabled = settings.historyEnabled
      }
      if (settings && typeof settings.perfSplitPaneSize === "number") {
        app.perfSplitPaneSize = settings.perfSplitPaneSize
      }
    } catch {
      // Passive: keep the default.
    }
  })

  // ---- History management (user-controlled per requirements) ---------------

  async function clearHistory(all: boolean): Promise<void> {
    const ok = await Dialog.ConfirmAsync({
      title: all ? "Очистить всю историю?" : "Очистить историю этой сессии?",
      body: all
        ? "Будет удалена сохранённая история всех сессий (изменения, инструменты, шаги)."
        : "Будет удалена история изменений, инструментов и шагов текущей сессии.",
      confirmLabel: "Очистить",
      cancelLabel: "Отмена",
      destructive: true,
    })
    if (!ok) return
    try {
      await rpcCall("clear", all ? { all: true } : { sessionId: app.sessionId })
      if (!all) {
        app.changes = []
        app.tools = []
        app.steps = []
        app.retries = []
        app.compactions = []
        app.usage = null
        app.metrics = null
        app.seq = 0
      }
      // После очистки серверная история пуста, но сессия жива. Немедленно
      // запрашиваем свежий снимок, чтобы новые шаги/инструменты/использование
      // появились в GUI без ожидания следующего события.
      void loadSnapshot(app.sessionId)
      changed.Fire()
    } catch (cause) {
      app.error = `Ошибка очистки истории: ${String(cause)}`
      changed.Fire()
    }
  }

  async function toggleHistory(): Promise<void> {
    try {
      const next = !app.historyEnabled
      await rpcCall("settings", { patch: { historyEnabled: next } })
      app.historyEnabled = next
      changed.Fire()
    } catch (cause) {
      app.error = `Ошибка настройки истории: ${String(cause)}`
      changed.Fire()
    }
  }

  async function openHistoryMenu(anchorKey: string): Promise<void> {
    const picked = await Menu.OpenAsync({
      anchorKey,
      items: [
        { id: "clear-session", title: "Очистить историю (эта сессия)" },
        { id: "clear-all", title: "Очистить всю историю", danger: true },
        {
          id: "toggle-history",
          title: app.historyEnabled ? "Отключить сохранение истории" : "Включить сохранение истории",
          checked: app.historyEnabled,
        },
      ],
    })
    if (picked === "clear-session") await clearHistory(false)
    else if (picked === "clear-all") await clearHistory(true)
    else if (picked === "toggle-history") await toggleHistory()
  }

  // ---- Commands -------------------------------------------------------------

  ctx.AddCommand({
    id: "toggle",
    title: "Live Review: показать/скрыть панель",
    bind: "mod+shift+l",
    run: () => {
      const geo = geometry.Get()
      geometry.Set({ ...geo, visible: !geo.visible })
      changed.Fire()
    },
  })

  ctx.AddCommand({
    id: "clear-history",
    title: "Live Review: очистить историю этой сессии",
    run: () => clearHistory(false),
  })

  ctx.AddCommand({
    id: "clear-all-history",
    title: "Live Review: очистить всю историю",
    run: () => clearHistory(true),
  })

  ctx.AddCommand({
    id: "toggle-history",
    title: "Live Review: включить/отключить сохранение истории",
    run: () => toggleHistory(),
  })

  ctx.AddMenuItem({
    id: "toggle-panel",
    menu: "session.panel",
    title: "Live Review: показать/скрыть панель",
    run: () => {
      const geo = geometry.Get()
      geometry.Set({ ...geo, visible: !geo.visible })
      changed.Fire()
    },
  })

  // ---- Rendering -------------------------------------------------------------

  ctx.AddSlot({
    id: "panel",
    at: "window.overlay",
    render: (view, props) => {
      if (typeof props.width === "number" && props.width > 0) {
        panel.setWindowBounds(props.width, typeof props.height === "number" && props.height > 0 ? props.height : 900)
      }
      const geo = geometry.Get()
      const version = `${geometry.Version()}:${changed.Version()}:${app.sessionId ?? ""}`
      return view.Memo("panel", version, () => {
        if (!geo.visible) return ui.box({ w: 0, h: 0 })

        const sessionLabel = app.sessionId ? `· ${app.sessionId.slice(0, 10)}…` : ""
        const errorNote = app.error ? ui.text(`Ошибка RPC: ${app.error}`, { size: 10, color: "status-danger", px: 10, py: 4, wrap: true }) : null

        const tabBar = ui.row({ px: 8, pt: 6, gap: 0, align: "center" }, [
          ui.tabs({
            value: app.tab,
            variant: "underline",
            items: [
              { id: "diff", label: "Live Diff", badge: app.changes.length > 0 ? String(app.changes.length) : undefined },
              { id: "timeline", label: "Timeline" },
              { id: "performance", label: "Performance" },
            ],
            onChange: view.Handler((ev) => {
              app.tab = (ev.value ?? "diff") as TabId
              if (app.tab === "timeline") loadSubagents(app.sessionId)
              if (app.tab === "performance") loadSessions()
              changed.Fire()
            }),
          }),
          ui.spacer(),
          ui.button({
            text: "⋯",
            size: "small",
            key: "lr-menu-btn",
            help: "История и сохранение",
            onPress: view.Handler(() => openHistoryMenu("lr-menu-btn")),
          }),
        ])

        let content: UiNode
        if (app.tab === "diff") {
          content = renderDiffTab(
            {
              changes: app.changes,
              sessionId: app.sessionId,
              state: app.diffUi,
              actions: {
                select(id) {
                  app.diffUi.selectedId = id
                  changed.Fire()
                },
                selectTotalPath(path) {
                  app.diffUi.selectedTotalPath = path
                  changed.Fire()
                },
                toggleFollow() {
                  app.diffUi.follow = !app.diffUi.follow
                  changed.Fire()
                },
                togglePaused() {
                  app.diffUi.paused = !app.diffUi.paused
                  changed.Fire()
                },
                setFilter(v) {
                  app.diffUi.filter = v
                  changed.Fire()
                },
                setLayout(v: DiffLayout) {
                  app.diffUi.layout = v
                  changed.Fire()
                },
                setView(v: DiffViewMode) {
                  app.diffUi.view = v
                  changed.Fire()
                },
                step(delta) {
                  const list = app.changes
                  if (list.length === 0) return
                  const idx = list.findIndex((c) => c.id === app.diffUi.selectedId)
                  const next = idx < 0 ? 0 : Math.min(list.length - 1, Math.max(0, idx + delta))
                  app.diffUi.selectedId = list[next]!.id
                  changed.Fire()
                },
              },
              diffDoc: () => {
                const selected = app.changes.find((c) => c.id === app.diffUi.selectedId) ?? app.changes[0] ?? null
                return getChangeDoc(selected)
              },
              totalDoc: () => getTotalDoc(),
              totals: () => buildSessionTotals(app.changes),
              filterEditor,
            },
            view,
          )
        } else if (app.tab === "timeline") {
          content = renderTimelineTab(
            {
              tools: app.tools,
              steps: app.steps,
              retries: app.retries,
              compactions: app.compactions,
              subagents: app.subagents,
              subagentsEnabled: app.subagentsEnabled,
              pathFilter: app.timelinePathFilter,
              filterEditor: timelineFilterEditor,
              state: app.timelineUi,
              actions: {
                select(key) {
                  app.timelineUi.selectedKey = key
                  changed.Fire()
                },
                setFilter(v: TimelineFilter) {
                  app.timelineUi.filter = v
                  changed.Fire()
                },
                toggleSubagents() {
                  app.subagentsEnabled = !app.subagentsEnabled
                  changed.Fire()
                },
                setPathFilter(v) {
                  app.timelinePathFilter = v
                  changed.Fire()
                },
                showInDiff(path) {
                  // Timeline -> Live Diff link: filter by the file name.
                  app.tab = "diff"
                  app.diffUi.view = "changes"
                  app.diffUi.filter = path.split(/[\\/]/).pop() ?? path
                  changed.Fire()
                },
              },
            },
            view,
          )
        } else {
          content = renderPerformanceTab(
            {
              steps: app.steps,
              tools: app.tools,
              retries: app.retries,
              compactions: app.compactions,
              usage: app.usage,
              metrics: app.metrics,
              sessionId: app.sessionId,
              sessions: app.sessions,
              compareIds: app.compareIds,
              perfSplitPaneSize: app.perfSplitPaneSize,
              state: app.perfUi,
              actions: {
                setView(v: PerformanceView) {
                  app.perfUi.view = v
                  if (v === "compare" && app.sessions.length === 0) loadSessions()
                  changed.Fire()
                },
                selectRequest(key) {
                  app.perfUi.selectedRequestKey = key
                  changed.Fire()
                },
                selectTool(key) {
                  app.perfUi.selectedToolKey = key
                  changed.Fire()
                },
                toggleCompare(sessionId) {
                  toggleCompare(sessionId)
                },
                setModelFilter(modelId) {
                  app.perfUi.filterModel = modelId
                  changed.Fire()
                },
                setVariantFilter(variant) {
                  app.perfUi.filterVariant = variant
                  changed.Fire()
                },
                setLastN(n) {
                  app.perfUi.lastN = n
                  changed.Fire()
                },
                setSplitPaneSize(size) {
                  app.perfSplitPaneSize = size
                  void rpcCall("settings", { patch: { perfSplitPaneSize: size } })
                  changed.Fire()
                },
              },
            },
            view,
          )
        }

        const children: UiNode[] = [tabBar, ui.divider()]
        if (errorNote) children.push(errorNote)
        children.push(content)

        return buildPanelFrame(panel, view, {
          title: "Live Review",
          subtitle: sessionLabel,
          children,
        })
      })
    },
  })
})