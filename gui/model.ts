// Observer data types (mirror of the server types) and pure derivations:
// filtering, grouping, session-wide diff totals, status/origin labels.
//
// WARNING: shapes are duplicated with src/types.ts and src/rpc.ts - change
// them consistently.

export type ChangeStatus = "created" | "modified" | "deleted" | "renamed"
export type ChangeOrigin = "tool" | "terminal" | "external" | "unknown"

export interface TokensInfo {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface ChangeEntry {
  id: string
  seq: number
  path: string
  at: number
  status: ChangeStatus
  origin: ChangeOrigin
  originDetail?: { tool: string; callId: string; sessionId: string }
  before?: string
  after?: string
  added: number
  removed: number
  truncated?: boolean
  binary?: boolean
  note?: string
}

export interface ToolEntry {
  id: string
  tool: string
  status: "running" | "success" | "error"
  sessionId: string
  assistantMessageID?: string
  rootSessionID?: string
  startedAt: number
  finishedAt?: number
  durationMs?: number
  input?: Record<string, unknown>
  command?: string
  cwd?: string
  exitCode?: number
  error?: { type: string; message: string; status?: number; retryAfterMs?: number }
  files: string[]
  outputSlice?: string
  outputTruncated?: boolean
}

export interface StepEntry {
  assistantMessageID: string
  sessionId: string
  agent?: string
  model?: { providerID: string; id: string; variant?: string }
  startedAt: number
  /** Время события first-token (реальный первый токен модели, включая reasoning). */
  firstTokenAt?: number
  endedAt?: number
  finish?: string
  tokens?: TokensInfo
  costUSD?: number
  files?: string[]
  error?: { type: string; message: string }
  /** Интервал reasoning (思考): начало и конец события reasoning.started/ended. */
  reasoningStartedAt?: number
  reasoningEndedAt?: number
}

export interface RetryEntry {
  assistantMessageID?: string
  attempt: number
  at: number
  error: { type: string; message: string; status?: number; retryAfterMs?: number }
}

export interface CompactionEntry {
  startedAt: number
  endedAt?: number
  reason?: string
  tokens?: TokensInfo
  costUSD?: number
  failed?: boolean
}

export interface UsageEntry {
  costUSD: number
  tokens: TokensInfo
  at: number
}

export interface MetricsData {
  tools: {
    total: number
    success: number
    error: number
    running: number
    totalMs: number
    avgMs: number | null
    maxMs: number | null
    byTool: Record<string, { count: number; totalMs: number; avgMs: number | null; maxMs: number | null; errors: number }>
    slowest: { tool: string; ms: number; id: string }[]
  }
  steps: {
    count: number
    ttftMs: { avg: number | null; p50: number | null; p95: number | null }
    durationMs: { avg: number | null }
    tokens: TokensInfo
    /** Некэшированные входные токены (расчёт: input − cacheRead). */
    uncachedInputTokens: number
    /** Доля попаданий в кэш от входных токенов (расчёт: cacheRead / input). */
    cacheHitRatio: number | null
    tps: { current: number | null; avg: number | null }
    /** Реasoning длительность по шагам с зафиксированным интервалом reasoning. */
    reasoningDurationMs: { avg: number | null; p50: number | null; p95: number | null }
    /** Самые длительные шаги (top-5 по длительности). */
    slowestSteps: { id: string; startedAt: number; ttftMs: number | null; durationMs: number | null }[]
  }
  time: {
    generationMs: number
    waitMs: number
    toolMs: number
    retryMs: number
    idleMs: number
    busyMs: number
    totalMs: number
  }
}

/** Per-file session total (cumulative diff). */
export interface SessionTotalFile {
  path: string
  before?: string
  after?: string
  status: ChangeStatus
  changeCount: number
  added: number
  removed: number
}

/** A child (subagent) session's activity for the parent's Timeline. */
export interface SubagentActivity {
  sessionId: string
  title: string
  tools: ToolEntry[]
  steps: StepEntry[]
}

/** Filter records by path substring (case-insensitive). */
export function filterChanges(changes: readonly ChangeEntry[], filter: string): ChangeEntry[] {
  const f = filter.trim().toLowerCase()
  if (!f) return [...changes]
  return changes.filter((c) => c.path.toLowerCase().includes(f))
}

/**
 * Cumulative session diff: for each path - the first known before
 * and the last after. Record order - by seq (ascending).
 */
export function buildSessionTotals(changes: readonly ChangeEntry[]): SessionTotalFile[] {
  const ordered = [...changes].sort((a, b) => a.seq - b.seq)
  const byPath = new Map<string, SessionTotalFile>()
  for (const ch of ordered) {
    let entry = byPath.get(ch.path)
    if (!entry) {
      entry = {
        path: ch.path,
        before: ch.before,
        after: ch.after,
        status: ch.status,
        changeCount: 0,
        added: 0,
        removed: 0,
      }
      byPath.set(ch.path, entry)
    }
    entry.changeCount += 1
    entry.added += ch.added
    entry.removed += ch.removed
    if (ch.before !== undefined && entry.before === undefined) entry.before = ch.before
    // after is always taken from the last record (the latest file state).
    entry.after = ch.after
    entry.status = ch.status === "renamed" ? entry.status : ch.status
  }
  return [...byPath.values()]
}

/** Letter and tone of the change status badge. */
export function statusMeta(status: ChangeStatus): { letter: string; tone: SemanticToken } {
  switch (status) {
    case "created":
      return { letter: "A", tone: "status-success" }
    case "deleted":
      return { letter: "D", tone: "status-danger" }
    case "renamed":
      return { letter: "R", tone: "status-warning" }
    default:
      return { letter: "M", tone: "status-info" }
  }
}

/**
 * Change origin label. Confirmed (tool) is visually distinct from the
 * heuristic terminal attribution: tool declares its file (confirmed),
 * terminal is correlated by the execution time window (heuristic).
 */
export function originMeta(origin: ChangeOrigin): { label: string; short: string; tone: SemanticToken; heuristic: boolean } {
  switch (origin) {
    case "tool":
      return {
        label: "инструмент агента (подтверждено: инструмент заявил файл)",
        short: "агент",
        tone: "status-success",
        heuristic: false,
      }
    case "terminal":
      return {
        label:
          "терминальная команда агента (ЭВРИСТИКА: изменение попутно в окне выполнения команды, самой командой не подтверждено)",
        short: "терм (эвр.)",
        tone: "status-warning",
        heuristic: true,
      }
    case "external":
      return {
        label: "внешнее изменение (не приписывается агенту)",
        short: "внешн.",
        tone: "text-weak",
        heuristic: false,
      }
    default:
      return { label: "происхождение неизвестно", short: "???", tone: "status-danger", heuristic: false }
  }
}

/** Tool status tone. */
export function toolStatusMeta(status: ToolEntry["status"]): { label: string; tone: SemanticToken } {
  switch (status) {
    case "success":
      return { label: "успех", tone: "status-success" }
    case "error":
      return { label: "ошибка", tone: "status-danger" }
    default:
      return { label: "выполняется", tone: "status-info" }
  }
}

/** Human-readable tool name from known names or input hints. */
export function toolDisplayName(t: ToolEntry): string {
  if (t.tool) return t.tool
  if (t.command) return "shell"
  const input = t.input ?? {}
  if (input.filePath !== undefined || input.path !== undefined) return "файл"
  if (input.pattern !== undefined) return "поиск"
  if (input.command !== undefined) return "shell"
  return "инструмент"
}

/** Ключ группировки по модели+variant для фильтрации и отметок на графиках. */
export function modelKey(s: StepEntry): string {
  const m = s.model
  if (!m) return "неизвестно"
  return `${m.providerID}/${m.id}${m.variant ? "#" + m.variant : ""}`
}

/** Отображаемое имя модели (provider/id с variant). */
export function modelDisplayName(s: StepEntry): string {
  const m = s.model
  if (!m) return "—"
  return `${m.providerID}/${m.id}${m.variant ? " #" + m.variant : ""}`
}

/** Уникальные сочетания модели+variant среди шагов (в порядке первого появления). */
export function distinctModels(steps: readonly StepEntry[]): { key: string; label: string }[] {
  const seen = new Set<string>()
  const out: { key: string; label: string }[] = []
  for (const s of steps) {
    const k = modelKey(s)
    if (!seen.has(k)) {
      seen.add(k)
      out.push({ key: k, label: modelDisplayName(s) })
    }
  }
  return out
}

/** Фильтрует шаги по модели и variant. Пустые значения = без фильтра. */
export function filterStepsByModel(
  steps: readonly StepEntry[],
  modelId?: string | null,
  variant?: string | null,
): StepEntry[] {
  return steps.filter((s) => {
    const m = s.model
    if (!m) return !modelId && !variant
    if (modelId && m.id !== modelId) return false
    if (variant && m.variant !== variant) return false
    return true
  })
}

/** Точки переключения модели: индексы шагов, где модель отличается от предыдущего. */
export function modelSwitchPoints(steps: readonly StepEntry[]): number[] {
  const switches: number[] = []
  let prevKey: string | null = null
  for (let i = 0; i < steps.length; i++) {
    const k = modelKey(steps[i])
    if (prevKey !== null && k !== prevKey) switches.push(i)
    prevKey = k
  }
  return switches
}

/** Вычисляет дельты кumulative cacheRead между соседними шагами.
 *
 * Значение cacheRead в событиях NIM — кumulative (растёт монотонно по шагам
 * сессии), а не за отдельный шаг. Функция возвращает для каждого шага:
 *  - deltaCacheRead: прирост кэша относительно предыдущего шага
 *  - uncachedInput: max(0, input - deltaCacheRead)
 *  - cacheHitRatio: deltaCacheRead / input (0..1, null если input = 0)
 *
 * Шаги сортируются по startedAt перед вычислением дельт.
 */
export interface StepCacheDelta {
  deltaCacheRead: number
  uncachedInput: number
  cacheHitRatio: number | null
}

export function computeStepCacheDeltas(
  steps: readonly StepEntry[],
): Map<string, StepCacheDelta> {
  const out = new Map<string, StepCacheDelta>()
  const ordered = [...steps].sort((a, b) => a.startedAt - b.startedAt)
  let prevCacheRead: number | null = null
  for (const s of ordered) {
    const cacheRead = s.tokens?.cacheRead ?? 0
    const input = s.tokens?.input ?? 0
    const deltaCacheRead = prevCacheRead !== null ? Math.max(0, cacheRead - prevCacheRead) : 0
    prevCacheRead = cacheRead
    const uncachedInput = Math.max(0, input - deltaCacheRead)
    const cacheHitRatio = input > 0 ? Math.min(1, Math.max(0, deltaCacheRead / input)) : null
    out.set(s.assistantMessageID, { deltaCacheRead, uncachedInput, cacheHitRatio })
  }
  return out
}

/** Статистика по последним N шагам (TTFT, токены, скорость, кэш). */
export interface LastNStats {
  n: number
  count: number
  ttftAvgMs: number | null
  tokens: TokensInfo
  /** Некэшированные входные токены (расчёт через дельты кumulative cacheRead). */
  uncachedInputTokens: number
  /** Доля попаданий в кэш от входных токенов (0..1, null если нет данных). */
  cacheHitRatio: number | null
  tpsAvg: number | null
}

function meanNullable(xs: number[]): number | null {
  if (xs.length === 0) return null
  let s = 0
  for (const x of xs) s += x
  return s / xs.length
}

export function lastNStats(steps: readonly StepEntry[], n: number): LastNStats {
  const tail = steps.slice(-n)
  const deltas = computeStepCacheDeltas(steps)
  const ttfts: number[] = []
  const tpsList: number[] = []
  const tokens: TokensInfo = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  let uncachedInputTokens = 0
  let totalInput = 0
  let totalDeltaCacheRead = 0
  for (const s of tail) {
    if (s.tokens) {
      tokens.input += s.tokens.input
      tokens.output += s.tokens.output
      tokens.reasoning += s.tokens.reasoning
      tokens.cacheRead += s.tokens.cacheRead
      tokens.cacheWrite += s.tokens.cacheWrite
      totalInput += s.tokens.input
    }
    const d = deltas.get(s.assistantMessageID)
    if (d) {
      uncachedInputTokens += d.uncachedInput
      totalDeltaCacheRead += d.deltaCacheRead
    }
    if (typeof s.firstTokenAt === "number" && typeof s.startedAt === "number") {
      const ttft = s.firstTokenAt - s.startedAt
      if (ttft >= 0) ttfts.push(ttft)
    }
    if (s.tokens && typeof s.firstTokenAt === "number" && typeof s.endedAt === "number" && s.endedAt > s.firstTokenAt) {
      const generated = s.tokens.output + s.tokens.reasoning
      if (generated > 0) {
        const seconds = (s.endedAt - s.firstTokenAt) / 1000
        const tps = generated / seconds
        if (Number.isFinite(tps) && tps > 0) tpsList.push(tps)
      }
    }
  }
  return {
    n,
    count: tail.length,
    ttftAvgMs: meanNullable(ttfts) === null ? null : Math.round(meanNullable(ttfts)!),
    tokens,
    uncachedInputTokens,
    cacheHitRatio: totalInput > 0 ? Math.min(1, Math.max(0, totalDeltaCacheRead / totalInput)) : null,
    tpsAvg: meanNullable(tpsList) === null ? null : Math.round(meanNullable(tpsList)!),
  }
}