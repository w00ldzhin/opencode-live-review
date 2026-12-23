// Pure timeline entry building: merging tool/step/retry/compaction events
// and child (subagent) session activity, plus filtering. No UI imports -
// unit-testable without the Rune host.

import type { ToolEntry, StepEntry, RetryEntry, CompactionEntry, SubagentActivity } from "./model.ts"
import { toolStatusMeta, toolDisplayName } from "./model.ts"
import { formatDuration } from "./format.ts"

export type TimelineFilter = "all" | "tools" | "model" | "issues"

export interface TimelineEntriesInput {
  tools: ToolEntry[]
  steps: StepEntry[]
  retries: RetryEntry[]
  compactions: CompactionEntry[]
  subagents: SubagentActivity[]
  subagentsEnabled: boolean
}

export interface TimelineEntry {
  key: string
  kind: "tool" | "step" | "retry" | "compaction"
  at: number
  title: string
  subtitle: string
  durationMs: number | null
  tone: string
  /** Set when the entry belongs to a child (subagent) session. */
  subagent?: { sessionId: string; title: string }
  tool?: ToolEntry
  step?: StepEntry
  retry?: RetryEntry
  compaction?: CompactionEntry
}

const KIND_MARKERS: Record<TimelineEntry["kind"], { letter: string; tone: string; label: string }> = {
  tool: { letter: "T", tone: "text-interactive", label: "инструмент" },
  step: { letter: "M", tone: "text-weak", label: "запрос модели" },
  retry: { letter: "R", tone: "status-warning", label: "повторный запрос" },
  compaction: { letter: "C", tone: "status-info", label: "сжатие контекста" },
}

export function timelineMarker(kind: TimelineEntry["kind"]): { letter: string; tone: string; label: string } {
  return KIND_MARKERS[kind]
}

export function buildTimelineEntries(ctx: TimelineEntriesInput): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const t of ctx.tools) {
    const sm = toolStatusMeta(t.status)
    entries.push({
      key: `tool:${t.id}`,
      kind: "tool",
      at: t.startedAt,
      title: toolDisplayName(t),
      subtitle: t.command ? String(t.command).slice(0, 80) : t.files.map((f) => f.split(/[\\/]/).pop()).join(", ") || "—",
      durationMs: t.durationMs ?? null,
      tone: sm.tone,
      tool: t,
    })
  }
  for (const s of ctx.steps) {
    const model = s.model ? `${s.model.providerID}/${s.model.id}` : "модель"
    const err = s.error ? ` · ошибка: ${s.error.message.slice(0, 60)}` : ""
    entries.push({
      key: `step:${s.assistantMessageID}`,
      kind: "step",
      at: s.startedAt,
      title: `запрос модели (${model})`,
      subtitle: `${s.finish ?? (s.endedAt ? "завершён" : "выполняется")}${err}`,
      durationMs: s.endedAt ? s.endedAt - s.startedAt : null,
      tone: s.error ? "status-danger" : "text-weak",
      step: s,
    })
  }
  // Subagent sessions: merged with an explicit marker (parentID link).
  if (ctx.subagentsEnabled) {
    for (const child of ctx.subagents) {
      const tag = { sessionId: child.sessionId, title: child.title }
      for (const t of child.tools) {
        const sm = toolStatusMeta(t.status)
        entries.push({
          key: `tool:${child.sessionId}:${t.id}`,
          kind: "tool",
          at: t.startedAt,
          title: toolDisplayName(t),
          subtitle: `${t.command ? String(t.command).slice(0, 60) : t.files.map((f) => f.split(/[\\/]/).pop()).join(", ") || "—"}`,
          durationMs: t.durationMs ?? null,
          tone: sm.tone,
          subagent: tag,
          tool: t,
        })
      }
      for (const s of child.steps) {
        const model = s.model ? `${s.model.providerID}/${s.model.id}` : "модель"
        entries.push({
          key: `step:${child.sessionId}:${s.assistantMessageID}`,
          kind: "step",
          at: s.startedAt,
          title: `запрос модели (${model})`,
          subtitle: s.finish ?? (s.endedAt ? "завершён" : "выполняется"),
          durationMs: s.endedAt ? s.endedAt - s.startedAt : null,
          tone: s.error ? "status-danger" : "text-weak",
          subagent: tag,
          step: s,
        })
      }
    }
  }
  for (const r of ctx.retries) {
    entries.push({
      key: `retry:${r.at}:${r.attempt}`,
      kind: "retry",
      at: r.at,
      title: `повтор запроса (попытка ${r.attempt})`,
      subtitle: `${r.error.type}: ${r.error.message.slice(0, 70)}`,
      durationMs: null,
      tone: "status-warning",
      retry: r,
    })
  }
  for (const c of ctx.compactions) {
    entries.push({
      key: `comp:${c.startedAt}`,
      kind: "compaction",
      at: c.startedAt,
      title: `сжатие контекста (${c.reason ?? "—"})`,
      subtitle: c.failed ? "не удалось" : c.endedAt ? `завершено за ${formatDuration(c.endedAt - c.startedAt)}` : "выполняется",
      durationMs: c.endedAt ? c.endedAt - c.startedAt : null,
      tone: c.failed ? "status-danger" : "text-weak",
      compaction: c,
    })
  }
  entries.sort((a, b) => b.at - a.at)
  return entries
}

export function filterTimelineEntries(entries: TimelineEntry[], segment: TimelineFilter, pathFilter: string): TimelineEntry[] {
  let all = entries
  switch (segment) {
    case "tools":
      all = all.filter((e) => e.kind === "tool")
      break
    case "model":
      all = all.filter((e) => e.kind === "step")
      break
    case "issues":
      all = all.filter((e) => e.kind === "retry" || e.kind === "compaction" || e.tool?.status === "error" || e.step?.error)
      break
    default:
      break
  }
  const pf = pathFilter.trim().toLowerCase()
  if (pf) {
    all = all.filter((e) => {
      const hay = `${e.title} ${e.subtitle} ${e.tool?.files.join(" ") ?? ""} ${e.tool?.command ?? ""}`.toLowerCase()
      return hay.includes(pf)
    })
  }
  return all
}