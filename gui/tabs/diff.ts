// Live Diff tab: file change list (newest first), line diff of the selected
// change via the native ui.diffView (Diff.FromFiles -
// in-memory, no Git), session-wide diff total, Follow Agent, pause,
// navigation, path filter, unified/split.

import ui from "@opencode/ui"
import type { ChangeEntry, SessionTotalFile } from "../model.ts"
import { filterChanges, buildSessionTotals, statusMeta, originMeta } from "../model.ts"
import { formatTime, formatNumber, shortenPath, baseName } from "../format.ts"

export type DiffLayout = "unified" | "split"
export type DiffViewMode = "changes" | "total"

export interface DiffTabState {
  selectedId: string | null
  follow: boolean
  paused: boolean
  filter: string
  layout: DiffLayout
  view: DiffViewMode
  selectedTotalPath: string | null
}

export const DEFAULT_DIFF_STATE: DiffTabState = {
  selectedId: null,
  follow: true,
  paused: false,
  filter: "",
  layout: "unified",
  view: "changes",
  selectedTotalPath: null,
}

/** Minimal structural type for the diff service and document. */
export interface DiffDocLike {
  Close(): void
}

export interface DiffTabContext {
  /** Change records, newest first. */
  changes: ChangeEntry[]
  sessionId: string | null
  state: DiffTabState
  actions: {
    select(id: string | null): void
    selectTotalPath(path: string | null): void
    toggleFollow(): void
    togglePaused(): void
    setFilter(v: string): void
    setLayout(v: DiffLayout): void
    setView(v: DiffViewMode): void
    step(delta: number): void
  }
  /** Diff document for the selected change (init owns its lifecycle). */
  diffDoc(): DiffDocLike | null
  /** Document for the session-wide diff total. */
  totalDoc(): DiffDocLike | null
  totals(): SessionTotalFile[]
  /** Filter field editor (created in init via ctx.CreateEditor). */
  filterEditor: Editor
}

const LIST_ROW_H = 30

function changeRow(
  ctx: DiffTabContext,
  view: View,
  change: ChangeEntry,
  selected: boolean,
): UiNode {
  const sm = statusMeta(change.status)
  const om = originMeta(change.origin)
  return ui.row(
    {
      h: LIST_ROW_H,
      px: 8,
      gap: 6,
      align: "center",
      cursor: "pointer",
      fill: selected ? "surface-selected" : undefined,
      hover: "surface-hover",
      onPress: view.Handler(() => ctx.actions.select(change.id)),
    },
    [
      ui.text(sm.letter, { size: 11, weight: "semibold", color: sm.tone }),
      ui.text(shortenPath(change.path, 26), { size: 11, color: "text-base" }),
      ui.spacer(),
      ui.text(`+${formatNumber(change.added)}`, { size: 10, color: "status-success" }),
      ui.text(`−${formatNumber(change.removed)}`, { size: 10, color: "status-danger" }),
      ui.text(om.short, { size: 9, color: om.tone, help: om.label }),
      ui.text(formatTime(change.at), { size: 9, color: "text-weaker" }),
    ],
  )
}

function totalRow(
  ctx: DiffTabContext,
  view: View,
  file: SessionTotalFile,
  selected: boolean,
): UiNode {
  const sm = statusMeta(file.status)
  return ui.row(
    {
      h: LIST_ROW_H,
      px: 8,
      gap: 6,
      align: "center",
      cursor: "pointer",
      fill: selected ? "surface-selected" : undefined,
      hover: "surface-hover",
      onPress: view.Handler(() => ctx.actions.selectTotalPath(file.path)),
    },
    [
      ui.text(sm.letter, { size: 11, weight: "semibold", color: sm.tone }),
      ui.text(shortenPath(file.path, 28), { size: 11, color: "text-base" }),
      ui.spacer(),
      ui.text(`+${formatNumber(file.added)}`, { size: 10, color: "status-success" }),
      ui.text(`−${formatNumber(file.removed)}`, { size: 10, color: "status-danger" }),
      ui.text(`×${file.changeCount}`, { size: 9, color: "text-weaker", help: "Изменений этого файла за сессию" }),
    ],
  )
}

function detailForChange(ctx: DiffTabContext, view: View, change: ChangeEntry): UiNode {
  const sm = statusMeta(change.status)
  const om = originMeta(change.origin)
  const head = ui.row({ gap: 6, align: "center", px: 10, py: 6 }, [
    ui.text(sm.letter, { size: 12, weight: "semibold", color: sm.tone }),
    ui.text(change.path, { size: 11, weight: "medium", color: "text-base" }),
    ui.spacer(),
    ui.text(formatTime(change.at), { size: 10, color: "text-weaker" }),
  ])
  const meta = ui.text(`${om.label} · +${change.added} / −${change.removed}`, {
    size: 10,
    color: "text-weak",
    px: 10,
  })

  // Records without content (binary, secrets, gaps) - a text note.
  if (change.binary) {
    return ui.col({ w: "full", grow: 1, minH: 0 }, [
      head,
      meta,
      ui.text("Бинарный файл — построчный diff недоступен.", { size: 11, color: "text-weak", px: 10, py: 8 }),
    ])
  }
  if (change.before === undefined && change.after === undefined) {
    return ui.col({ w: "full", grow: 1, minH: 0 }, [
      head,
      meta,
      ui.text(change.note ?? "Содержимое изменения недоступно.", { size: 11, color: "text-weak", px: 10, py: 8 }),
    ])
  }

  const doc = ctx.diffDoc()
  const diffNode = doc
    ? ui.diffView({
        diff: doc as never,
        mode: ctx.state.layout,
        w: "full",
        grow: 1,
        minH: 0,
      })
    : ui.text("Diff недоступен.", { size: 11, color: "text-weak", px: 10, py: 8 })

  const notes: UiNode[] = []
  if (change.truncated) {
    notes.push(
      ui.text("Diff урезан: файл слишком большой либо содержимое не полностью зафиксировано.", {
        size: 10,
        color: "status-warning",
        px: 10,
        py: 4,
      }),
    )
  }
  if (change.note && !change.binary) {
    notes.push(ui.text(change.note, { size: 10, color: "text-weaker", px: 10, py: 4 }))
  }

  return ui.col({ w: "full", grow: 1, minH: 0 }, [head, meta, ...notes, diffNode])
}

function detailForTotal(ctx: DiffTabContext, view: View, totals: SessionTotalFile[]): UiNode {
  const selected = totals.find((t) => t.path === ctx.state.selectedTotalPath) ?? totals[0] ?? null
  if (!selected) {
    return ui.text("Нет изменений за сессию.", { size: 11, color: "text-weak", px: 10, py: 8 })
  }
  const doc = ctx.totalDoc()
  return ui.col({ w: "full", grow: 1, minH: 0 }, [
    ui.row({ gap: 6, align: "center", px: 10, py: 6 }, [
      ui.text(selected.path, { size: 11, weight: "medium", color: "text-base" }),
      ui.spacer(),
      ui.text(`+${selected.added} / −${selected.removed} · ×${selected.changeCount}`, {
        size: 10,
        color: "text-weak",
      }),
    ]),
    doc
      ? ui.diffView({
          diff: doc as never,
          mode: ctx.state.layout,
          file: selected.path,
          w: "full",
          grow: 1,
          minH: 0,
        })
      : ui.text("Diff недоступен.", { size: 11, color: "text-weak", px: 10, py: 8 }),
  ])
}

export function renderDiffTab(ctx: DiffTabContext, view: View): UiNode {
  const state = ctx.state
  const isTotal = state.view === "total"
  const totals = buildSessionTotals(ctx.changes)

  const filtered = isTotal ? totals : filterChanges(ctx.changes, state.filter)
  const count = filtered.length

  const list =
    count === 0
      ? ui.col({ w: "full", h: 120, center: true }, [
          ui.text(
            ctx.changes.length === 0
              ? "Изменений пока нет. Панель наблюдает пассивно — изменения появятся, когда агент будет работать."
              : "Нет записей по фильтру.",
            { size: 11, color: "text-weak" },
          ),
        ])
      : ui.virtualList({
          w: "full",
          h: 150,
          count,
          estimatedRowHeight: LIST_ROW_H,
          version: `${isTotal ? "t" : "c"}:${count}:${state.filter}:${state.selectedId ?? ""}:${state.selectedTotalPath ?? ""}:${ctx.changes[0]?.seq ?? 0}`,
          rowKey: (i: number) => {
            const item = filtered[i]
            if (!item) return String(i)
            const seq = "seq" in item && typeof item.seq === "number" ? item.seq : 0
            return `${isTotal ? "t" : "c"}:${item.path}:${seq}`
          },
          renderRow: (i: number) => {
            const item = filtered[i]
            if (!item) return ui.box({ w: "full", h: LIST_ROW_H })
            if (isTotal) {
              return totalRow(ctx, view, item as SessionTotalFile, state.selectedTotalPath === (item as SessionTotalFile).path)
            }
            return changeRow(ctx, view, item as ChangeEntry, state.selectedId === (item as ChangeEntry).id)
          },
        })

  const detail = isTotal
    ? detailForTotal(ctx, view, totals)
    : (() => {
        const selected = ctx.changes.find((c) => c.id === state.selectedId) ?? ctx.changes[0] ?? null
        return selected ? detailForChange(ctx, view, selected) : ui.text("Выберите изменение.", { size: 11, color: "text-weak", px: 10, py: 8 })
      })()

  const toolbar = ui.col({ px: 8, py: 6, gap: 6 }, [
    ui.row({ gap: 6, align: "center" }, [
      ui.segmented({
        value: state.view,
        items: [
          { id: "changes", label: "Изменения" },
          { id: "total", label: "Итог сессии" },
        ],
        onChange: view.Handler((ev) => ctx.actions.setView((ev.value ?? "changes") as DiffViewMode)),
      }),
      ui.segmented({
        value: state.layout,
        items: [
          { id: "unified", label: "Единый" },
          { id: "split", label: "Парный" },
        ],
        onChange: view.Handler((ev) => ctx.actions.setLayout((ev.value ?? "unified") as DiffLayout)),
      }),
    ]),
    ui.row({ gap: 6, align: "center" }, [
      ui.text("Следовать", { size: 10, color: "text-weak" }),
      ui.switch({
        checked: state.follow,
        onChange: view.Handler(() => ctx.actions.toggleFollow()),
      }),
      ui.button({
        text: state.paused ? "▶ Продолжить" : "⏸ Пауза",
        size: "small",
        help: state.paused
          ? "Возобновить автопереключение на свежие изменения"
          : "Приостановить автопереключение (сбор событий продолжается)",
        onPress: view.Handler(() => ctx.actions.togglePaused()),
      }),
      ui.button({ text: "↑", size: "small", help: "Предыдущее изменение", onPress: view.Handler(() => ctx.actions.step(-1)) }),
      ui.button({ text: "↓", size: "small", help: "Следующее изменение", onPress: view.Handler(() => ctx.actions.step(1)) }),
      ui.field({
        editor: ctx.filterEditor,
        placeholder: "Фильтр по пути…",
        size: "small",
        onSubmit: view.Handler(() => ctx.actions.setFilter(ctx.filterEditor.Text())),
      }),
    ]),
  ])

  return ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
    toolbar,
    ui.divider(),
    list,
    ui.divider(),
    detail,
  ])
}