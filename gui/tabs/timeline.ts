// Timeline tab rendering: chronology of the agent's actual actions
// (newest first) + child (subagent) sessions' activity with an explicit
// marker. Entry building and filtering live in the pure module
// ../timeline-entries.ts (unit-tested without the host).
// Only actual tool events; the agent's claims about success are not
// used as confirmation of results.

import ui from "@opencode/ui"
import type { ToolEntry, StepEntry, RetryEntry, CompactionEntry, SubagentActivity } from "../model.ts"
import { toolStatusMeta, toolDisplayName } from "../model.ts"
import { formatTime, formatDuration, formatTokens, formatCost } from "../format.ts"
import {
  buildTimelineEntries,
  filterTimelineEntries,
  timelineMarker,
  type TimelineEntry,
} from "../timeline-entries.ts"
import type { TimelineFilter } from "../timeline-entries.ts"

export type { TimelineFilter }
export type { TimelineEntry }

export interface TimelineTabState {
  selectedKey: string | null
  filter: TimelineFilter
}

export const DEFAULT_TIMELINE_STATE: TimelineTabState = {
  selectedKey: null,
  filter: "all",
}

export interface TimelineTabContext {
  tools: ToolEntry[]
  steps: StepEntry[]
  retries: RetryEntry[]
  compactions: CompactionEntry[]
  /** Child (subagent) sessions of the current session. */
  subagents: SubagentActivity[]
  subagentsEnabled: boolean
  /** Path substring filter (case-insensitive). */
  pathFilter: string
  filterEditor: Editor
  state: TimelineTabState
  actions: {
    select(key: string | null): void
    setFilter(v: TimelineFilter): void
    toggleSubagents(): void
    setPathFilter(v: string): void
    showInDiff(path: string): void
  }
}

const ROW_H = 30

function entryRow(ctx: TimelineTabContext, view: View, entry: TimelineEntry, selected: boolean): UiNode {
  const marker = timelineMarker(entry.kind)
  return ui.row(
    {
      h: ROW_H,
      px: 8,
      gap: 6,
      align: "center",
      cursor: "pointer",
      fill: selected ? "surface-selected" : undefined,
      hover: "surface-hover",
      onPress: view.Handler(() => ctx.actions.select(entry.key)),
    },
    [
      ui.text(marker.letter, { size: 11, weight: "semibold", color: marker.tone as never, help: marker.label }),
      entry.subagent
        ? ui.text("S", { size: 10, weight: "semibold", color: "status-info", help: `Субагент: ${entry.subagent.title}` })
        : ui.box({ w: 0, h: 0 }),
      ui.text(entry.title, { size: 11, color: "text-base" }),
      ui.text(entry.subtitle, { size: 10, color: "text-weaker" }),
      ui.spacer(),
      entry.durationMs !== null ? ui.text(formatDuration(entry.durationMs), { size: 10, color: "text-weak" }) : ui.box({ w: 0, h: 0 }),
      ui.text(formatTime(entry.at), { size: 9, color: "text-weaker" }),
    ],
  )
}

function detailNode(ctx: TimelineTabContext, view: View, entry: TimelineEntry): UiNode {
  if (entry.tool) {
    const t = entry.tool
    const sm = toolStatusMeta(t.status)
    const rows: UiNode[] = [
      ui.row({ gap: 6, px: 10, py: 4, align: "center" }, [
        ui.text(toolDisplayName(t), { size: 11, weight: "medium" }),
        ui.text(sm.label, { size: 10, color: sm.tone }),
        ui.spacer(),
        t.files.length > 0
          ? ui.button({
              text: "Показать в Live Diff",
              size: "small",
              onPress: view.Handler(() => ctx.actions.showInDiff(t.files[0]!)),
            })
          : ui.box({ w: 0, h: 0 }),
        ui.text(formatDuration(t.durationMs), { size: 10, color: "text-weak" }),
      ]),
    ]
    if (t.command) {
      rows.push(ui.text(`Команда: ${t.command}`, { size: 10, mono: true, color: "text-base", px: 10, wrap: true }))
    }
    if (t.cwd) rows.push(ui.text(`Рабочая директория: ${t.cwd}`, { size: 10, color: "text-weak", px: 10 }))
    if (t.exitCode !== undefined) {
      rows.push(
        ui.text(`Код завершения: ${t.exitCode}`, {
          size: 10,
          color: t.exitCode === 0 ? "status-success" : "status-danger",
          px: 10,
        }),
      )
    }
    if (t.error) {
      rows.push(ui.text(`Ошибка: ${t.error.type}: ${t.error.message}`, { size: 10, color: "status-danger", px: 10, wrap: true }))
    }
    if (t.files.length > 0) {
      rows.push(ui.text(`Файлы: ${t.files.join(", ")}`, { size: 10, color: "text-weak", px: 10, wrap: true }))
    }
    if (entry.subagent) {
      rows.push(
        ui.text(`Субагент: ${entry.subagent.title} (дочерняя сессия ${entry.subagent.sessionId.slice(0, 12)}…)`, {
          size: 10,
          color: "status-info",
          px: 10,
        }),
      )
    } else if (t.rootSessionID) {
      rows.push(ui.text("Выполнено субагентом (дочерняя сессия)", { size: 10, color: "status-info", px: 10 }))
    }
    if (t.outputSlice) {
      rows.push(
        ui.text(`Вывод${t.outputTruncated ? " (усечён)" : ""}:`, { size: 10, color: "text-weak", px: 10, pt: 4 }),
        ui.text(t.outputSlice.slice(0, 2000), { size: 10, mono: true, color: "text-base", px: 10, wrap: true, maxLines: 12 }),
      )
    }
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, rows)
  }
  if (entry.step) {
    const s = entry.step
    const tok = s.tokens
    const rows: UiNode[] = [
      ui.text(`Запрос модели · ${s.model ? `${s.model.providerID}/${s.model.id}` : "—"}`, {
        size: 11,
        weight: "medium",
        px: 10,
        py: 4,
      }),
      ui.text(
        `TTFT: ${s.firstTokenAt ? formatDuration(s.firstTokenAt - s.startedAt) : "—"} · Длительность: ${formatDuration(s.endedAt ? s.endedAt - s.startedAt : null)} · Завершение: ${s.finish ?? "—"}`,
        { size: 10, color: "text-weak", px: 10 },
      ),
    ]
    if (tok) {
      rows.push(
        ui.text(
          `Токены: вход ${formatTokens(tok.input)} · выход ${formatTokens(tok.output)} · reasoning ${formatTokens(tok.reasoning)} · cache ${formatTokens(tok.cacheRead + tok.cacheWrite)}`,
          { size: 10, color: "text-base", px: 10 },
        ),
      )
    }
    if (s.costUSD !== undefined) rows.push(ui.text(`Стоимость: ${formatCost(s.costUSD)}`, { size: 10, color: "text-weak", px: 10 }))
    if (s.error) rows.push(ui.text(`Ошибка: ${s.error.type}: ${s.error.message}`, { size: 10, color: "status-danger", px: 10, wrap: true }))
    if (entry.subagent) {
      rows.push(ui.text(`Субагент: ${entry.subagent.title}`, { size: 10, color: "status-info", px: 10 }))
    }
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, rows)
  }
  if (entry.retry) {
    const r = entry.retry
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
      ui.text(`Повторный запрос · попытка ${r.attempt}`, { size: 11, weight: "medium", px: 10, py: 4 }),
      ui.text(`${r.error.type}: ${r.error.message}`, { size: 10, color: "status-warning", px: 10, wrap: true }),
      r.error.retryAfterMs !== undefined
        ? ui.text(`Ожидание до повтора: ${formatDuration(r.error.retryAfterMs)}`, { size: 10, color: "text-weak", px: 10 })
        : ui.box({ w: 0, h: 0 }),
    ])
  }
  if (entry.compaction) {
    const c = entry.compaction
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
      ui.text(`Сжатие контекста · ${c.reason ?? "—"}`, { size: 11, weight: "medium", px: 10, py: 4 }),
      ui.text(
        `Длительность: ${formatDuration(c.endedAt ? c.endedAt - c.startedAt : null)} · ${c.failed ? "не удалось" : "успешно"}`,
        { size: 10, color: "text-weak", px: 10 },
      ),
      c.tokens
        ? ui.text(`Токены: вход ${formatTokens(c.tokens.input)} · выход ${formatTokens(c.tokens.output)}`, {
            size: 10,
            color: "text-base",
            px: 10,
          })
        : ui.box({ w: 0, h: 0 }),
    ])
  }
  return ui.box({ w: 0, h: 0 })
}

export function renderTimelineTab(ctx: TimelineTabContext, view: View): UiNode {
  const all = buildTimelineEntries({
    tools: ctx.tools,
    steps: ctx.steps,
    retries: ctx.retries,
    compactions: ctx.compactions,
    subagents: ctx.subagents,
    subagentsEnabled: ctx.subagentsEnabled,
  })
  const entries = filterTimelineEntries(all, ctx.state.filter, ctx.pathFilter)
  const selected = entries.find((e) => e.key === ctx.state.selectedKey) ?? entries[0] ?? null

  const list =
    entries.length === 0
      ? ui.col({ w: "full", h: 120, center: true }, [
          ui.text("Действий пока нет.", { size: 11, color: "text-weak" }),
        ])
      : ui.virtualList({
          w: "full",
          h: 170,
          count: entries.length,
          estimatedRowHeight: ROW_H,
          version: `${ctx.state.filter}:${ctx.pathFilter}:${ctx.subagentsEnabled}:${ctx.subagents.length}:${entries.length}:${entries[0]?.key ?? ""}:${ctx.state.selectedKey ?? ""}`,
          rowKey: (i: number) => entries[i]?.key ?? String(i),
          renderRow: (i: number) => {
            const e = entries[i]
            if (!e) return ui.box({ w: "full", h: ROW_H })
            return entryRow(ctx, view, e, ctx.state.selectedKey === e.key)
          },
        })

  const toolbar = ui.col({ px: 8, py: 6, gap: 6 }, [
    ui.row({ gap: 6, align: "center" }, [
      ui.segmented({
        value: ctx.state.filter,
        items: [
          { id: "all", label: "Все" },
          { id: "tools", label: "Инструменты" },
          { id: "model", label: "Модель" },
          { id: "issues", label: "Проблемы" },
        ],
        onChange: view.Handler((ev) => ctx.actions.setFilter((ev.value ?? "all") as TimelineFilter)),
      }),
    ]),
    ui.row({ gap: 6, align: "center" }, [
      ui.text("Субагенты", { size: 10, color: "text-weak" }),
      ui.switch({
        checked: ctx.subagentsEnabled,
        onChange: view.Handler(() => ctx.actions.toggleSubagents()),
      }),
      ui.field({
        editor: ctx.filterEditor,
        placeholder: "Фильтр по файлу…",
        size: "small",
        onSubmit: view.Handler(() => ctx.actions.setPathFilter(ctx.filterEditor.Text())),
      }),
    ]),
  ])

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    toolbar,
    ui.divider(),
    list,
    ui.divider(),
    selected
      ? detailNode(ctx, view, selected)
      : ui.text("Выберите действие.", { size: 11, color: "text-weak", px: 10, py: 8 }),
  ])
}