// Performance tab: passive agent performance monitoring.
//
// DATA PRINCIPLES (important for analyzing slow OpenCode behavior):
// - raw metrics of each request (TTFT, tokens, durations) are available
//   in the "Запросы" list without aggregation or rounding;
// - actual measurements are separated from computed ones ("расчёт" labels);
// - when data is missing - N/A with the method, not an estimate;
// - generation speed is computed as (output + reasoning) / (endedAt −
//   firstTokenAt); rendered text is not used as a proxy for generation.

import ui from "@opencode/ui"
import type { StepEntry, ToolEntry, RetryEntry, CompactionEntry, MetricsData, UsageEntry } from "../model.ts"
import { toolStatusMeta, toolDisplayName, modelKey, modelDisplayName, distinctModels, filterStepsByModel, modelSwitchPoints, lastNStats, type LastNStats } from "../model.ts"
import { computeStepCacheDeltas } from "../../src/lib/metrics.ts"
import { formatTime, formatDuration, formatNumber, formatTokens, formatCost } from "../format.ts"

export type PerformanceView = "requests" | "tools" | "time" | "graphs" | "compare" | "diagnostics"

export interface PerformanceTabState {
  view: PerformanceView
  selectedRequestKey: string | null
  selectedToolKey: string | null
  /** Фильтр по модели (provider/id). null = все модели. */
  filterModel: string | null
  /** Фильтр по variant модели. null = все variant. */
  filterVariant: string | null
  /** Статистика по последним N запросам: 5, 10, 20 или null = все. */
  lastN: number | null
}

export const DEFAULT_PERFORMANCE_STATE: PerformanceTabState = {
  view: "requests",
  selectedRequestKey: null,
  selectedToolKey: null,
  filterModel: null,
  filterVariant: null,
  lastN: null,
}

/** A session entry for the comparison view (summary + lazily loaded metrics). */
export interface SessionCompareEntry {
  sessionId: string
  title: string | null
  isRoot: boolean
  lastActivityAt: number | null
  changeCount: number
  toolCount: number
  /** Loaded on demand when selected for comparison. */
  metrics?: MetricsData | null
  usage?: UsageEntry | null
  loaded?: boolean
}

export interface PerformanceTabContext {
  steps: StepEntry[]
  tools: ToolEntry[]
  retries: RetryEntry[]
  compactions: CompactionEntry[]
  usage: UsageEntry | null
  metrics: MetricsData | null
  sessionId: string | null
  /** Сохранённая высота первой панели splitPane (точки, null = значение по умолчанию). */
  perfSplitPaneSize: number | null
  /** All known sessions (including restored) for comparison. */
  sessions: SessionCompareEntry[]
  /** Session ids selected for comparison (max 3). */
  compareIds: string[]
  state: PerformanceTabState
  actions: {
    setView(v: PerformanceView): void
    selectRequest(key: string | null): void
    selectTool(key: string | null): void
    toggleCompare(sessionId: string): void
    setModelFilter(modelId: string | null): void
    setVariantFilter(variant: string | null): void
    setLastN(n: number | null): void
    setSplitPaneSize(size: number): void
  }
}

const ROW_H = 30

function stepTps(s: StepEntry): number | null {
  if (!s.firstTokenAt || !s.endedAt || s.endedAt <= s.firstTokenAt || !s.tokens) return null
  const generated = (s.tokens.output ?? 0) + (s.tokens.reasoning ?? 0)
  if (generated <= 0) return null
  return generated / ((s.endedAt - s.firstTokenAt) / 1000)
}

function metricCard(label: string, value: string, help?: string): UiNode {
  return ui.col({ gap: 2, grow: 1, minW: 0 }, [
    ui.text(label, { size: 9, color: "text-weaker", help }),
    ui.text(value, { size: 13, weight: "semibold", color: "text-base", truncate: true }),
  ])
}

function requestsView(ctx: PerformanceTabContext, view: View): UiNode {
  // Применяем фильтры модели/variant и lastN.
  let steps = filterStepsByModel(ctx.steps, ctx.state.filterModel ?? undefined, ctx.state.filterVariant ?? undefined)
  steps = steps.sort((a, b) => b.startedAt - a.startedAt)
  if (ctx.state.lastN) steps = steps.slice(0, ctx.state.lastN)
  // Дेलты кumulative cacheRead (для некэшированного входа и доли кэша).
  const deltas = computeStepCacheDeltas(steps)

  const selected = steps.find((s) => `step:${s.assistantMessageID}` === ctx.state.selectedRequestKey) ?? steps[0] ?? null

  // ---- Фильтры модели / variant / lastN ----
  const models = distinctModels(ctx.steps)
  const modelItems = models.map((m) => ({ id: m.key, label: m.label }))
  const variants = [...new Set(ctx.steps.filter((s) => s.model?.variant).map((s) => s.model!.variant!))]
  const variantItems = variants.map((v) => ({ id: v, label: v }))

  const filterBar = ui.row(
    { px: 10, py: 6, gap: 10, align: "center", wrap: true },
    [
      ui.text("Модель:", { size: 9, color: "text-weaker" }),
      ui.segmented({
        value: ctx.state.filterModel ?? "",
        items: [{ id: "", label: "все" }, ...modelItems],
        onChange: view.Handler((ev) => ctx.actions.setModelFilter((ev.value ?? "") || null)),
      }),
      ui.text("Variant:", { size: 9, color: "text-weaker" }),
      ui.segmented({
        value: ctx.state.filterVariant ?? "",
        items: [{ id: "", label: "все" }, ...variantItems],
        onChange: view.Handler((ev) => ctx.actions.setVariantFilter((ev.value ?? "") || null)),
      }),
      ui.text("Последних:", { size: 9, color: "text-weaker" }),
      ui.segmented({
        value: String(ctx.state.lastN ?? ""),
        items: [
          { id: "", label: "Все" },
          { id: "5", label: "5" },
          { id: "10", label: "10" },
          { id: "20", label: "20" },
        ],
        onChange: view.Handler((ev) => ctx.actions.setLastN(ev.value ? Number(ev.value) : null)),
      }),
    ],
  )

  // ---- Статистика последних N ----
  const lastNStatsNode = (() => {
    const n = ctx.state.lastN ?? 5
    const stats = lastNStats(steps, n)
    const ttft = stats.ttftAvgMs !== null ? formatDuration(stats.ttftAvgMs) : "N/A"
    const tps = stats.tpsAvg !== null ? `${stats.tpsAvg} ток/с` : "N/A"
    const cacheHit = stats.cacheHitRatio != null ? `${(stats.cacheHitRatio * 100).toFixed(0)}%` : "N/A"
    return ui.col({ gap: 2, px: 10, py: 4 }, [
      ui.text(`Последние ${stats.count} запросов`, { size: 9, color: "text-weaker" }),
      ui.row({ gap: 10, px: 0 }, [
        metricCard("TTFT avg", ttft, "Среднее время до первого токена"),
        metricCard("Токены Σ", formatNumber(stats.tokens.input + stats.tokens.output + stats.tokens.reasoning), "Вход+выход+reasoning"),
        metricCard("t/s avg", tps, "Средняя скорость генерации"),
        metricCard("Кэш хит", cacheHit, "Доля входных токенов из кэша (дельты кumulative cacheRead)"),
      ]),
    ])
  })()

  const list =
    steps.length === 0
      ? ui.col({ w: "full", h: 120, center: true }, [
          ui.text("Запросов модели пока нет.", { size: 11, color: "text-weak" }),
        ])
      : ui.virtualList({
          w: "full",
          h: 190,
          count: steps.length,
          estimatedRowHeight: ROW_H,
          version: `${steps.length}:${ctx.state.filterModel ?? "-"}:${ctx.state.filterVariant ?? "-"}:${ctx.state.lastN ?? "-"}:${ctx.state.selectedRequestKey ?? ""}`,
          rowKey: (i: number) => `step:${steps[i]?.assistantMessageID ?? i}`,
          renderRow: (i: number) => {
            const s = steps[i]
            if (!s) return ui.box({ w: "full", h: ROW_H })
            const tps = stepTps(s)
            const ttft = s.firstTokenAt ? s.firstTokenAt - s.startedAt : null
            const dur = s.endedAt ? s.endedAt - s.startedAt : null
            const isSel = ctx.state.selectedRequestKey === `step:${s.assistantMessageID}`
            // Маркер переключения модели: точка, если модель отличается от предыдущего шага в отфильтрованном списке.
            const isSwitch = i > 0 && modelKey(steps[i]) !== modelKey(steps[i - 1])
            const modelLabel = s.model ? `${s.model.id.split("/").pop() ?? s.model.id}${s.model.variant ? "#" + s.model.variant : ""}` : "—"
            return ui.row(
              {
                h: ROW_H,
                px: 8,
                gap: 6,
                align: "center",
                cursor: "pointer",
                fill: isSel ? "surface-selected" : undefined,
                hover: "surface-hover",
                onPress: view.Handler(() => ctx.actions.selectRequest(`step:${s.assistantMessageID}`)),
              },
              [
                isSwitch ? ui.text("●", { size: 8, color: "status-warning", help: "Переключение модели" }) : ui.box({ w: 8 }),
                ui.text(formatTime(s.startedAt), { size: 9, color: "text-weaker" }),
                ui.text(modelLabel, { size: 10, color: "text-base" }),
                ui.spacer(),
                ui.text(ttft !== null ? `TTFT ${formatDuration(ttft)}` : "TTFT N/A", { size: 9, color: "text-weak" }),
                ui.text(dur !== null ? formatDuration(dur) : "…", { size: 9, color: "text-weak" }),
                ui.text(tps !== null ? `${Math.round(tps)} t/s` : "—", { size: 9, color: "text-weak" }),
                ui.text(s.tokens ? formatNumber(s.tokens.output + s.tokens.reasoning) + " tok" : "—", { size: 9, color: "text-weak" }),
              ],
            )
          },
        })

  const detail = selected
    ? (() => {
        const s = selected
        const tps = stepTps(s)
        const ttft = s.firstTokenAt ? s.firstTokenAt - s.startedAt : null
        const d = deltas.get(s.assistantMessageID)
        const uncached = d ? d.uncachedInput : (s.tokens ? Math.max(0, s.tokens.input) : 0)
        const cacheHit = d?.cacheHitRatio != null ? `${(d.cacheHitRatio * 100).toFixed(0)}%` : "N/A"
        const rows: UiNode[] = [
          ui.text(`Запрос ${s.assistantMessageID.slice(0, 16)}…`, { size: 11, weight: "medium", px: 10, py: 4 }),
          ui.text(
            `Модель: ${modelDisplayName(s)} · Агент: ${s.agent ?? "—"} · ${formatTime(s.startedAt)}`,
            { size: 10, color: "text-weak", px: 10 },
          ),
          ui.text(
            `TTFT: ${ttft !== null ? formatDuration(ttft) : "N/A (нет события first-token)"} · До первого токена → конец: ${formatDuration(s.endedAt && s.firstTokenAt ? s.endedAt - s.firstTokenAt : null)} · Полная длительность: ${formatDuration(s.endedAt ? s.endedAt - s.startedAt : null)}`,
            { size: 10, color: "text-base", px: 10, wrap: true },
          ),
        ]
        if (s.tokens) {
          rows.push(
            ui.text(
              `Токены (факт из события): вход ${formatTokens(s.tokens.input)} · некэшированный вход ${formatTokens(uncached)} · выход ${formatTokens(s.tokens.output)} · reasoning ${formatTokens(s.tokens.reasoning)} · cache read ${formatTokens(s.tokens.cacheRead)} · cache write ${formatTokens(s.tokens.cacheWrite)}`,
              { size: 10, color: "text-base", px: 10, wrap: true },
            ),
          )
          rows.push(
            ui.text(
              `Доля попаданий в кэш: ${cacheHit !== null ? cacheHit + "%" : "N/A"} · Скорость генерации (расчёт: (выход+reasoning)/(конец−первый токен)): ${tps !== null ? Math.round(tps) + " ток/с" : "N/A"}`,
              { size: 10, color: "text-weak", px: 10, wrap: true },
            ),
          )
        } else {
          rows.push(ui.text("Токены: N/A (шаг ещё не завершён или событие без токенов)", { size: 10, color: "text-weak", px: 10 }))
        }
        // Интервал reasoning (если зафиксирован событиями reasoning.started/ended).
        if (typeof s.reasoningStartedAt === "number" && typeof s.reasoningEndedAt === "number") {
          rows.push(
            ui.text(
              `Интервал reasoning: ${formatDuration(s.reasoningEndedAt - s.reasoningStartedAt)} (с ${formatTime(s.reasoningStartedAt)} по ${formatTime(s.reasoningEndedAt)})`,
              { size: 10, color: "text-weak", px: 10, wrap: true },
            ),
          )
        }
        if (s.costUSD !== undefined) rows.push(ui.text(`Стоимость: ${formatCost(s.costUSD)}`, { size: 10, color: "text-weak", px: 10 }))
        rows.push(ui.text(`Завершение: ${s.finish ?? (s.endedAt ? "—" : "выполняется")}`, { size: 10, color: "text-weak", px: 10 }))
        if (s.error) rows.push(ui.text(`Ошибка: ${s.error.type}: ${s.error.message}`, { size: 10, color: "status-danger", px: 10, wrap: true }))
        return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, rows)
      })()
    : ui.text("Выберите запрос.", { size: 11, color: "text-weak", px: 10, py: 8 })

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.text("Исходные метрики каждого запроса (без агрегации)", { size: 10, color: "text-weaker", px: 10, pt: 6 }),
    filterBar,
    lastNStatsNode,
    ui.divider(),
    list,
    ui.divider(),
    detail,
  ])
}

function toolsView(ctx: PerformanceTabContext, view: View): UiNode {
  const tools = [...ctx.tools].sort((a, b) => b.startedAt - a.startedAt)
  const selected = tools.find((t) => `tool:${t.id}` === ctx.state.selectedToolKey) ?? tools[0] ?? null

  const list =
    tools.length === 0
      ? ui.col({ w: "full", h: 120, center: true }, [
          ui.text("Вызовов инструментов пока нет.", { size: 11, color: "text-weak" }),
        ])
      : ui.virtualList({
          w: "full",
          h: 190,
          count: tools.length,
          estimatedRowHeight: ROW_H,
          version: `${tools.length}:${tools[0]?.id ?? ""}:${ctx.state.selectedToolKey ?? ""}`,
          rowKey: (i: number) => `tool:${tools[i]?.id ?? i}`,
          renderRow: (i: number) => {
            const t = tools[i]
            if (!t) return ui.box({ w: "full", h: ROW_H })
            const sm = toolStatusMeta(t.status)
            const isSel = ctx.state.selectedToolKey === `tool:${t.id}`
            return ui.row(
              {
                h: ROW_H,
                px: 8,
                gap: 6,
                align: "center",
                cursor: "pointer",
                fill: isSel ? "surface-selected" : undefined,
                hover: "surface-hover",
                onPress: view.Handler(() => ctx.actions.selectTool(`tool:${t.id}`)),
              },
              [
                ui.text(formatTime(t.startedAt), { size: 9, color: "text-weaker" }),
                ui.text(toolDisplayName(t), { size: 10, color: "text-base" }),
                ui.text(t.command ? String(t.command).slice(0, 30) : "", { size: 9, color: "text-weaker" }),
                ui.spacer(),
                ui.text(sm.label, { size: 9, color: sm.tone }),
                ui.text(t.durationMs !== undefined ? formatDuration(t.durationMs) : "…", { size: 9, color: "text-weak" }),
              ],
            )
          },
        })

  const detail = selected
    ? (() => {
        const t = selected
        const sm = toolStatusMeta(t.status)
        const rows: UiNode[] = [
          ui.row({ gap: 6, px: 10, py: 4, align: "center" }, [
            ui.text(toolDisplayName(t), { size: 11, weight: "medium" }),
            ui.text(sm.label, { size: 10, color: sm.tone }),
            ui.spacer(),
            ui.text(formatDuration(t.durationMs), { size: 10, color: "text-weak" }),
          ]),
          ui.text(`Начало: ${formatTime(t.startedAt)} · Завершение: ${t.finishedAt ? formatTime(t.finishedAt) : "—"}`, {
            size: 10,
            color: "text-weak",
            px: 10,
          }),
        ]
        if (t.command) rows.push(ui.text(`Команда: ${t.command}`, { size: 10, mono: true, px: 10, wrap: true }))
        if (t.cwd) rows.push(ui.text(`cwd: ${t.cwd}`, { size: 10, color: "text-weak", px: 10 }))
        if (t.exitCode !== undefined) rows.push(ui.text(`Код завершения: ${t.exitCode}`, { size: 10, px: 10 }))
        if (t.error) rows.push(ui.text(`Ошибка: ${t.error.type}: ${t.error.message}`, { size: 10, color: "status-danger", px: 10, wrap: true }))
        return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, rows)
      })()
    : ui.text("Выберите инструмент.", { size: 11, color: "text-weak", px: 10, py: 8 })

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.text("Вызовы инструментов: длительность и статус (факт из событий)", { size: 10, color: "text-weaker", px: 10, pt: 6 }),
    list,
    ui.divider(),
    detail,
  ])
}

function timeView(ctx: PerformanceTabContext): UiNode {
  const m = ctx.metrics
  const t = m?.time
  const total = t?.totalMs ?? 0
  const pct = (v: number): string => (total > 0 ? `${Math.round((v / total) * 100)}%` : "—")
  const bar = (label: string, value: number, tone: "accent" | "success" | "warning" | "danger" | "neutral"): UiNode =>
    ui.col({ gap: 2, px: 10, pt: 4 }, [
      ui.row({ justify: "between" }, [
        ui.text(label, { size: 10, color: "text-weak" }),
        ui.text(`${formatDuration(value)} (${pct(value)})`, { size: 10, color: "text-base" }),
      ]),
      ui.progressBar({ value: total > 0 ? (value / total) * 100 : 0, max: 100, tone, height: 5 }),
    ])

  const rows: UiNode[] = []
  if (t) {
    rows.push(bar("Генерация (первый токен → конец шагов)", t.generationMs, "accent"))
    rows.push(bar("Ожидание (до первого токена; шаги без first-token)", t.waitMs, "neutral"))
    rows.push(bar("Инструменты (окна выполнения)", t.toolMs, "success"))
    rows.push(bar("Повторные запросы (ожидание retry)", t.retryMs, "warning"))
    rows.push(bar("Простой", t.idleMs, "neutral"))
    rows.push(
      ui.text(
        `Всего наблюдаемо: ${formatDuration(total)}. Категории могут пересекаться (параллельные операции); простой — через union занятых интервалов.`,
        { size: 9, color: "text-weaker", px: 10, pt: 6, wrap: true },
      ),
    )
  } else {
    rows.push(ui.text("Метрики времени недоступны (нет данных сессии).", { size: 11, color: "text-weak", px: 10, py: 8 }))
  }

  // Retries and compactions - as a separate block.
  const issues: UiNode[] = []
  for (const r of ctx.retries.slice(-10)) {
    issues.push(
      ui.text(`↻ Попытка ${r.attempt} · ${formatTime(r.at)} · ${r.error.type}: ${r.error.message.slice(0, 60)}`, {
        size: 10,
        color: "status-warning",
        px: 10,
        wrap: true,
      }),
    )
  }
  for (const c of ctx.compactions.slice(-5)) {
    issues.push(
      ui.text(`⧉ Сжатие контекста · ${formatTime(c.startedAt)} · ${c.failed ? "не удалось" : "успешно"}`, {
        size: 10,
        color: "text-weak",
        px: 10,
      }),
    )
  }

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ...rows,
    issues.length > 0 ? ui.divider() : ui.box({ w: 0, h: 0 }),
    ...issues,
  ])
}

function graphsView(ctx: PerformanceTabContext): UiNode {
  // Chronological order for the charts.
  const steps = [...ctx.steps].sort((a, b) => a.startedAt - b.startedAt)
  const labels: string[] = []
  const tpsValues: number[] = []
  const tokenValues: number[] = []
  for (const s of steps) {
    const tps = stepTps(s)
    labels.push(formatTime(s.startedAt))
    tpsValues.push(tps !== null ? Math.round(tps) : 0)
    tokenValues.push(s.tokens ? (s.tokens.output ?? 0) + (s.tokens.reasoning ?? 0) : 0)
  }
  if (steps.length === 0) {
    return ui.col({ w: "full", grow: 1, center: true }, [
      ui.text("Нет шагов модели для графиков.", { size: 11, color: "text-weak" }),
    ])
  }
  return ui.col({ w: "full", grow: 1, minH: 0, gap: 4 }, [
    ui.text("Скорость генерации, ток/с по шагам", { size: 11, weight: "medium", px: 10, pt: 6 }),
    ui.text("(выход+reasoning) / (конец − первый токен); 0 = шаг без данных", { size: 9, color: "text-weaker", px: 10 }),
    ui.chart({
      kind: "line",
      labels,
      series: [{ name: "t/s", values: tpsValues, color: "accent" }],
      w: "full",
      h: 130,
      px: 10,
    }),
    ui.divider(),
    ui.text("Токены на шаг (выход + reasoning)", { size: 11, weight: "medium", px: 10 }),
    ui.chart({
      kind: "bar",
      labels,
      series: [{ name: "tokens", values: tokenValues, color: "status-success" }],
      w: "full",
      h: 130,
      px: 10,
    }),
  ])
}

function compareView(ctx: PerformanceTabContext, view: View): UiNode {
  const sessions = ctx.sessions
  const compareIds = ctx.compareIds

  if (sessions.length === 0) {
    return ui.col({ w: "full", grow: 1, center: true }, [
      ui.text("Нет известных сессий для сравнения.", { size: 11, color: "text-weak" }),
    ])
  }

  // Session list with compare toggles (max 3). Rows are built inside
  // renderRow (virtualList forbids reusing nodes from an earlier render).
  const buildRow = (i: number): UiNode => {
    const sess = sessions[i]
    if (!sess) return ui.box({ w: "full", h: 34 })
    const selected = compareIds.includes(sess.sessionId)
    return ui.row(
      {
        h: 34,
        px: 10,
        gap: 6,
        align: "center",
        cursor: "pointer",
        hover: "surface-hover",
        fill: selected ? "surface-selected" : undefined,
        onPress: view.Handler(() => ctx.actions.toggleCompare(sess.sessionId)),
      },
      [
        ui.text(selected ? "✓" : "○", { size: 12, color: selected ? "status-success" : "text-weaker" }),
        ui.text(sess.title ?? sess.sessionId.slice(0, 14), { size: 11, color: "text-base" }),
        sess.isRoot ? ui.box({ w: 0, h: 0 }) : ui.text("субагент", { size: 9, color: "status-info" }),
        ui.spacer(),
        ui.text(`инстр ${sess.toolCount} · изм ${sess.changeCount}`, { size: 9, color: "text-weaker" }),
        sess.lastActivityAt ? ui.text(formatTime(sess.lastActivityAt), { size: 9, color: "text-weaker" }) : ui.box({ w: 0, h: 0 }),
      ],
    )
  }

  // Comparison table for the selected sessions (loaded metrics).
  const selectedSessions = compareIds
    .map((id) => sessions.find((s) => s.sessionId === id))
    .filter((s): s is SessionCompareEntry => Boolean(s))

  const comparisonNodes: UiNode[] = []
  if (selectedSessions.length > 0) {
    const row = (label: string, get: (s: SessionCompareEntry) => string): UiNode =>
      ui.row({ px: 10, py: 2, gap: 6 }, [
        ui.text(label, { size: 10, color: "text-weak", w: 120 }),
        ...selectedSessions.map((s) => ui.text(get(s), { size: 10, color: "text-base", grow: 1 })),
      ])
    const header = ui.row({ px: 10, py: 4, gap: 6 }, [
      ui.text("", { size: 10, w: 120 }),
      ...selectedSessions.map((s) =>
        ui.text(s.title ?? s.sessionId.slice(0, 12), { size: 10, weight: "semibold", color: "text-base", grow: 1, truncate: true }),
      ),
    ])
    comparisonNodes.push(
      ui.text("Сравнение выбранных сессий", { size: 11, weight: "medium", px: 10, pt: 8 }),
      header,
      ui.divider(),
      row("TTFT avg", (s) => {
        const v = s.metrics?.steps.ttftMs.avg
        return v !== null && v !== undefined ? formatDuration(v) : s.loaded ? "N/A" : "…"
      }),
      row("t/s avg", (s) => {
        const v = s.metrics?.steps.tps.avg
        return v !== null && v !== undefined ? String(v) : s.loaded ? "N/A" : "…"
      }),
      row("Шагов", (s) => (s.metrics ? String(s.metrics.steps.count) : s.loaded ? "0" : "…")),
      row("Токены Σ", (s) => {
        const t = s.metrics?.steps.tokens
        return t ? formatNumber(t.input + t.output + t.reasoning) : s.loaded ? "0" : "…"
      }),
      row("Инструменты", (s) => {
        const t = s.metrics?.tools
        return t ? `${t.success}/${t.total}` : s.loaded ? "0" : "…"
      }),
      row("Изменений", (s) => String(s.changeCount)),
      row("Цена Σ", (s) => (s.usage ? formatCost(s.usage.costUSD) : s.loaded ? "$0" : "…")),
    )
  } else {
    comparisonNodes.push(
      ui.text("Выберите до трёх сессий выше для сравнения метрик.", { size: 10, color: "text-weak", px: 10, py: 8 }),
    )
  }

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.text("Сессии (включая восстановленные после перезапуска)", { size: 10, color: "text-weaker", px: 10, pt: 6 }),
    ui.virtualList({
      w: "full",
      h: Math.min(160, sessions.length * 34),
      count: Math.min(sessions.length, 30),
      estimatedRowHeight: 34,
      version: `${sessions.length}:${compareIds.join(",")}`,
      rowKey: (i: number) => sessions[i]?.sessionId ?? String(i),
      renderRow: (i: number) => buildRow(i),
    }),
    ui.divider(),
    ...comparisonNodes,
  ])
}

export function renderPerformanceTab(ctx: PerformanceTabContext, view: View): UiNode {
  const m = ctx.metrics
  const s = ctx.state

  const summary = ui.row({ px: 10, py: 6, gap: 10, align: "center" }, [
    metricCard(
      "TTFT avg",
      m?.steps.ttftMs.avg !== null && m?.steps.ttftMs.avg !== undefined ? formatDuration(m.steps.ttftMs.avg) : "N/A",
      "Среднее время до первого токена по завершённым шагам",
    ),
    metricCard(
      "t/s сейчас",
      m?.steps.tps.current !== null && m?.steps.tps.current !== undefined ? String(m.steps.tps.current) : "N/A",
      "Скорость последнего завершённого шага: (выход+reasoning)/(конец−первый токен)",
    ),
    metricCard("Шагов", String(m?.steps.count ?? ctx.steps.length)),
    metricCard(
      "Инстр.",
      `${m?.tools.success ?? 0}/${m?.tools.total ?? ctx.tools.length}`,
      "Успешные/всего вызовов инструментов",
    ),
    metricCard(
      "ТокеныΣ",
      m ? formatNumber(m.steps.tokens.input + m.steps.tokens.output + m.steps.tokens.reasoning) : "—",
      "Сумма вход+выход+reasoning по шагам",
    ),
    ctx.usage ? metricCard("ЦенаΣ", formatCost(ctx.usage.costUSD)) : ui.box({ w: 0, h: 0 }),
  ])

  const content =
    s.view === "requests"
      ? requestsView(ctx, view)
      : s.view === "tools"
        ? toolsView(ctx, view)
        : s.view === "time"
          ? timeView(ctx)
          : s.view === "graphs"
            ? graphsView(ctx)
            : compareView(ctx, view)

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.row({ px: 8, py: 6, gap: 6, align: "center" }, [
      ui.segmented({
        value: s.view,
        items: [
          { id: "requests", label: "Запросы" },
          { id: "tools", label: "Инструменты" },
          { id: "time", label: "Время" },
          { id: "graphs", label: "Графики" },
          { id: "compare", label: "Сравнение" },
        ],
        onChange: view.Handler((ev) => ctx.actions.setView((ev.value ?? "requests") as PerformanceView)),
      }),
    ]),
    ui.divider(),
    summary,
    ui.divider(),
    content,
  ])
}