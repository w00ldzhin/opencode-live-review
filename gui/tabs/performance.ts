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
import { toolStatusMeta, toolDisplayName } from "../model.ts"
import { formatTime, formatDuration, formatNumber, formatTokens, formatCost } from "../format.ts"

export type PerformanceView = "requests" | "tools" | "time"

export interface PerformanceTabState {
  view: PerformanceView
  selectedRequestKey: string | null
  selectedToolKey: string | null
}

export const DEFAULT_PERFORMANCE_STATE: PerformanceTabState = {
  view: "requests",
  selectedRequestKey: null,
  selectedToolKey: null,
}

export interface PerformanceTabContext {
  steps: StepEntry[]
  tools: ToolEntry[]
  retries: RetryEntry[]
  compactions: CompactionEntry[]
  usage: UsageEntry | null
  metrics: MetricsData | null
  sessionId: string | null
  state: PerformanceTabState
  actions: {
    setView(v: PerformanceView): void
    selectRequest(key: string | null): void
    selectTool(key: string | null): void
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
  const steps = [...ctx.steps].sort((a, b) => b.startedAt - a.startedAt)
  const selected = steps.find((s) => `step:${s.assistantMessageID}` === ctx.state.selectedRequestKey) ?? steps[0] ?? null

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
          version: `${steps.length}:${steps[0]?.assistantMessageID ?? ""}:${ctx.state.selectedRequestKey ?? ""}`,
          rowKey: (i: number) => `step:${steps[i]?.assistantMessageID ?? i}`,
          renderRow: (i: number) => {
            const s = steps[i]
            if (!s) return ui.box({ w: "full", h: ROW_H })
            const tps = stepTps(s)
            const ttft = s.firstTokenAt ? s.firstTokenAt - s.startedAt : null
            const dur = s.endedAt ? s.endedAt - s.startedAt : null
            const isSel = ctx.state.selectedRequestKey === `step:${s.assistantMessageID}`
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
                ui.text(formatTime(s.startedAt), { size: 9, color: "text-weaker" }),
                ui.text(s.model ? s.model.id.split("/").pop() ?? s.model.id : "—", { size: 10, color: "text-base" }),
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
        const rows: UiNode[] = [
          ui.text(`Запрос ${s.assistantMessageID.slice(0, 16)}…`, { size: 11, weight: "medium", px: 10, py: 4 }),
          ui.text(
            `Модель: ${s.model ? `${s.model.providerID}/${s.model.id}${s.model.variant ? "#" + s.model.variant : ""}` : "—"} · Агент: ${s.agent ?? "—"} · ${formatTime(s.startedAt)}`,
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
              `Токены (факт из события): вход ${formatTokens(s.tokens.input)} · выход ${formatTokens(s.tokens.output)} · reasoning ${formatTokens(s.tokens.reasoning)} · cache read ${formatTokens(s.tokens.cacheRead)} · cache write ${formatTokens(s.tokens.cacheWrite)}`,
              { size: 10, color: "text-base", px: 10, wrap: true },
            ),
          )
        } else {
          rows.push(ui.text("Токены: N/A (шаг ещё не завершён или событие без токенов)", { size: 10, color: "text-weak", px: 10 }))
        }
        rows.push(
          ui.text(
            `Скорость генерации (расчёт: (выход+reasoning)/(конец−первый токен)): ${tps !== null ? Math.round(tps) + " ток/с" : "N/A"}`,
            { size: 10, color: "text-weak", px: 10, wrap: true },
          ),
        )
        if (s.costUSD !== undefined) rows.push(ui.text(`Стоимость: ${formatCost(s.costUSD)}`, { size: 10, color: "text-weak", px: 10 }))
        rows.push(ui.text(`Завершение: ${s.finish ?? (s.endedAt ? "—" : "выполняется")}`, { size: 10, color: "text-weak", px: 10 }))
        if (s.error) rows.push(ui.text(`Ошибка: ${s.error.type}: ${s.error.message}`, { size: 10, color: "status-danger", px: 10, wrap: true }))
        return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, rows)
      })()
    : ui.text("Выберите запрос.", { size: 11, color: "text-weak", px: 10, py: 8 })

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.text("Исходные метрики каждого запроса (без агрегации)", { size: 10, color: "text-weaker", px: 10, pt: 6 }),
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
    s.view === "requests" ? requestsView(ctx, view) : s.view === "tools" ? toolsView(ctx, view) : timeView(ctx)

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    ui.row({ px: 8, py: 6, gap: 6, align: "center" }, [
      ui.segmented({
        value: s.view,
        items: [
          { id: "requests", label: "Запросы" },
          { id: "tools", label: "Инструменты" },
          { id: "time", label: "Время" },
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