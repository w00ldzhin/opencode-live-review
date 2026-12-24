// Metric aggregation: tools, model steps, interval arithmetic.
// Pure functions. Input structures are minimal (structural typing)
// so the module does not depend on the collector.

export interface ToolMetricInput {
  id: string;
  tool: string;
  status: "running" | "success" | "error";
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface StepMetricInput {
  assistantMessageID: string;
  startedAt: number;
  firstTokenAt?: number;
  endedAt?: number;
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface RetryMetricInput {
  at: number;
  delayMs?: number;
}

export interface ToolAgg {
  total: number;
  success: number;
  error: number;
  running: number;
  totalMs: number;
  avgMs: number | null;
  maxMs: number | null;
  byTool: Record<
    string,
    { count: number; totalMs: number; avgMs: number | null; maxMs: number | null; errors: number }
  >;
  slowest: { tool: string; ms: number; id: string }[];
}

export interface StepAgg {
  count: number;
  ttftMs: { avg: number | null; p50: number | null; p95: number | null };
  durationMs: { avg: number | null };
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  /** Generation speed: output tokens / (endedAt - firstTokenAt). */
  tps: { current: number | null; avg: number | null };
  /** Некэшированные входные токены (расчёт: input − cacheRead). */
  uncachedInputTokens: number;
  /** Доля попаданий в кэш от входных токенов (расчёт: cacheRead / input). */
  cacheHitRatio: number | null;
  /** Реasoning длительность по шагам, где зафиксирован интервал reasoning. */
  reasoningDurationMs: { avg: number | null; p50: number | null; p95: number | null };
  /** Самые длительные шаги (top-5 по длительности). */
  slowestSteps: { id: string; startedAt: number; ttftMs: number | null; durationMs: number | null }[];
}

export interface Interval {
  start: number;
  end: number;
}

/** Union duration of overlapping intervals (each moment counted once). */
export function unionMs(intervals: readonly Interval[]): number {
  const valid = intervals.filter((iv) => iv.end > iv.start);
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a.start - b.start);
  let total = 0;
  let curStart = sorted[0]!.start;
  let curEnd = sorted[0]!.end;
  for (let i = 1; i < sorted.length; i++) {
    const iv = sorted[i]!;
    if (iv.start <= curEnd) {
      curEnd = Math.max(curEnd, iv.end);
    } else {
      total += curEnd - curStart;
      curStart = iv.start;
      curEnd = iv.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**Percentile nearest-rank; null for empty input. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function aggregateTools(tools: readonly ToolMetricInput[]): ToolAgg {
  const agg: ToolAgg = {
    total: tools.length,
    success: 0,
    error: 0,
    running: 0,
    totalMs: 0,
    avgMs: null,
    maxMs: null,
    byTool: {},
    slowest: [],
  };
  const durations: number[] = [];
  for (const t of tools) {
    if (t.status === "success") agg.success++;
    else if (t.status === "error") agg.error++;
    else agg.running++;

    let entry = agg.byTool[t.tool];
    if (!entry) {
      entry = { count: 0, totalMs: 0, avgMs: null, maxMs: null, errors: 0 };
      agg.byTool[t.tool] = entry;
    }
    entry.count++;
    if (t.status === "error") entry.errors++;

    const ms = typeof t.durationMs === "number" && t.durationMs >= 0 ? t.durationMs : null;
    if (ms !== null) {
      agg.totalMs += ms;
      durations.push(ms);
      if (agg.maxMs === null || ms > agg.maxMs) agg.maxMs = ms;
      entry.totalMs += ms;
      if (entry.maxMs === null || ms > entry.maxMs) entry.maxMs = ms;
      agg.slowest.push({ tool: t.tool, ms, id: t.id });
    }
  }
  agg.avgMs = durations.length > 0 ? Math.round(agg.totalMs / durations.length) : null;
  agg.slowest.sort((a, b) => b.ms - a.ms);
  agg.slowest = agg.slowest.slice(0, 5);
  for (const key of Object.keys(agg.byTool)) {
    const entry = agg.byTool[key]!;
    entry.avgMs = entry.count > 0 && entry.totalMs > 0 ? Math.round(entry.totalMs / Math.max(1, finishedCount(tools, key))) : null;
  }
  return agg;
}

function finishedCount(tools: readonly ToolMetricInput[], tool: string): number {
  let n = 0;
  for (const t of tools) {
    if (t.tool === tool && typeof t.durationMs === "number") n++;
  }
  return n;
}

export function aggregateSteps(steps: readonly StepMetricInput[]): StepAgg {
  const agg: StepAgg = {
    count: steps.length,
    ttftMs: { avg: null, p50: null, p95: null },
    durationMs: { avg: null },
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    uncachedInputTokens: 0,
    cacheHitRatio: null,
    tps: { current: null, avg: null },
    reasoningDurationMs: { avg: null, p50: null, p95: null },
    slowestSteps: [],
  };
  const ttfts: number[] = [];
  const durs: number[] = [];
  const tpsList: number[] = [];
  const reasoningDurations: number[] = [];
  const slowCandidates: { id: string; startedAt: number; ttftMs: number | null; durationMs: number | null }[] = [];
  let currentTps: number | null = null;
  let totalInput = 0;
  let totalDeltaCacheRead = 0;
  // cacheRead в событиях NIM — кumulative (растёт монотонно по шагам),
  // а не значение за отдельный шаг. Вычисляем дельту между соседними
  // шагами, отсортированными по startedAt.
  const ordered = [...steps].sort((a, b) => a.startedAt - b.startedAt);
  let prevCacheRead: number | null = null;
  for (const s of ordered) {
    if (s.tokens) {
      agg.tokens.input += s.tokens.input ?? 0;
      agg.tokens.output += s.tokens.output ?? 0;
      agg.tokens.reasoning += s.tokens.reasoning ?? 0;
      agg.tokens.cacheRead += s.tokens.cacheRead ?? 0;
      agg.tokens.cacheWrite += s.tokens.cacheWrite ?? 0;
      totalInput += s.tokens.input ?? 0;
    }
    const cacheRead = s.tokens?.cacheRead ?? 0;
    const deltaCacheRead = prevCacheRead !== null ? Math.max(0, cacheRead - prevCacheRead) : 0;
    prevCacheRead = cacheRead;
    totalDeltaCacheRead += deltaCacheRead;
    // Uncached input tokens: часть входящих, не пришедшая из кэша за этот шаг.
    const uncached = Math.max(0, (s.tokens?.input ?? 0) - deltaCacheRead);
    agg.uncachedInputTokens += uncached;
    if (typeof s.firstTokenAt === "number" && typeof s.startedAt === "number") {
      const ttft = s.firstTokenAt - s.startedAt;
      if (ttft >= 0) ttfts.push(ttft);
    }
    if (typeof s.endedAt === "number" && typeof s.startedAt === "number") {
      const dur = s.endedAt - s.startedAt;
      if (dur >= 0) {
        durs.push(dur);
        slowCandidates.push({
          id: s.assistantMessageID,
          startedAt: s.startedAt,
          ttftMs: typeof s.firstTokenAt === "number" && typeof s.startedAt === "number" ? s.firstTokenAt - s.startedAt : null,
          durationMs: dur,
        });
      }
    }
    // Reasoning duration for steps with a recorded reasoning interval.
    if (typeof s.reasoningStartedAt === "number" && typeof s.reasoningEndedAt === "number" && s.reasoningEndedAt >= s.reasoningStartedAt) {
      reasoningDurations.push(s.reasoningEndedAt - s.reasoningStartedAt);
    }
    if (
      typeof s.firstTokenAt === "number" &&
      typeof s.endedAt === "number" &&
      s.endedAt > s.firstTokenAt &&
      s.tokens
    ) {
      // Generation speed: all generated tokens (visible output + reasoning)
      // over the time from the first token to the end of the step.
      const generated = (s.tokens.output ?? 0) + (s.tokens.reasoning ?? 0);
      if (generated > 0) {
        const seconds = (s.endedAt - s.firstTokenAt) / 1000;
        const tps = generated / seconds;
        if (Number.isFinite(tps) && tps > 0) {
          tpsList.push(tps);
          currentTps = tps;
        }
      }
    }
  }
  if (ttfts.length > 0) {
    const avg = mean(ttfts);
    agg.ttftMs = {
      avg: avg === null ? null : Math.round(avg),
      p50: percentile(ttfts, 50),
      p95: percentile(ttfts, 95),
    };
  }
  const durAvg = mean(durs);
  agg.durationMs.avg = durAvg === null ? null : Math.round(durAvg);
  const tpsAvg = mean(tpsList);
  agg.tps = {
    current: currentTps === null ? null : Math.round(currentTps),
    avg: tpsAvg === null ? null : Math.round(tpsAvg),
  };
  // Cache hit ratio: доля входных токенов, пришедших из кэша (델ты кumulative cacheRead).
  // Ограничиваем [0, 1], так как кumulative значение может содержать шум.
  agg.cacheHitRatio = totalInput > 0 ? Math.min(1, Math.max(0, totalDeltaCacheRead / totalInput)) : null;
  // Reasoning duration distribution.
  if (reasoningDurations.length > 0) {
    const rdAvg = mean(reasoningDurations);
    agg.reasoningDurationMs = {
      avg: rdAvg === null ? null : Math.round(rdAvg),
      p50: percentile(reasoningDurations, 50),
      p95: percentile(reasoningDurations, 95),
    };
  }
  // Slowest steps top-5 by duration.
  slowCandidates.sort((a, b) => {
    const da = a.durationMs ?? -1;
    const db = b.durationMs ?? -1;
    return db - da;
  });
  agg.slowestSteps = slowCandidates.slice(0, 5);
  return agg;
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
  steps: readonly StepMetricInput[],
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

export interface TimeDistributionInput {
  steps: { startedAt: number; firstTokenAt?: number; endedAt?: number }[];
  tools: { startedAt: number; finishedAt?: number; status?: string }[];
  retries: RetryMetricInput[];
  sessionStart: number;
  sessionEnd: number;
}

export interface TimeDistribution {
  generationMs: number;
  waitMs: number;
  toolMs: number;
  retryMs: number;
  idleMs: number;
  busyMs: number;
  totalMs: number;
}

/**
 * Session time distribution. Categories may overlap (parallel
 * operations); idleMs is computed via the union of all busy intervals.
 * Steps without firstTokenAt count as wait time (generation start unknown).
 */
export function timeDistribution(input: TimeDistributionInput): TimeDistribution {
  const totalMs = Math.max(0, input.sessionEnd - input.sessionStart);
  const genIntervals: Interval[] = [];
  const waitIntervals: Interval[] = [];
  for (const s of input.steps) {
    const end = s.endedAt ?? input.sessionEnd;
    if (typeof s.firstTokenAt === "number" && s.firstTokenAt > s.startedAt) {
      waitIntervals.push({ start: s.startedAt, end: s.firstTokenAt });
      if (end > s.firstTokenAt) genIntervals.push({ start: s.firstTokenAt, end });
    } else {
      if (end > s.startedAt) waitIntervals.push({ start: s.startedAt, end });
    }
  }
  const toolIntervals: Interval[] = [];
  for (const t of input.tools) {
    const end = t.finishedAt ?? input.sessionEnd;
    if (end > t.startedAt) toolIntervals.push({ start: t.startedAt, end });
  }
  const retryIntervals: Interval[] = [];
  for (const r of input.retries) {
    const end = r.at + (r.delayMs ?? 0);
    if (end > r.at) retryIntervals.push({ start: r.at, end });
  }
  const generationMs = unionMs(genIntervals);
  const waitMs = unionMs(waitIntervals);
  const toolMs = unionMs(toolIntervals);
  const retryMs = unionMs(retryIntervals);
  const busyMs = unionMs([...genIntervals, ...waitIntervals, ...toolIntervals, ...retryIntervals]);
  const idleMs = Math.max(0, totalMs - busyMs);
  return { generationMs, waitMs, toolMs, retryMs, idleMs, busyMs, totalMs };
}