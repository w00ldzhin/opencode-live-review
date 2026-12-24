import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateTools,
  aggregateSteps,
  unionMs,
  timeDistribution,
  percentile,
} from "../src/lib/metrics.ts";

const tool = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "t1",
  tool: "read",
  status: "success" as const,
  sessionId: "s1",
  startedAt: 1000,
  finishedAt: 1500,
  durationMs: 500,
  files: [],
  ...over,
});

test("aggregateTools: empty input", () => {
  const a = aggregateTools([]);
  assert.equal(a.total, 0);
  assert.equal(a.avgMs, null);
  assert.equal(a.maxMs, null);
  assert.deepEqual(a.slowest, []);
});

test("aggregateTools: counters, durations, byTool, slowest", () => {
  const tools = [
    tool({ id: "1", tool: "read", status: "success", startedAt: 0, finishedAt: 100, durationMs: 100 }),
    tool({ id: "2", tool: "read", status: "success", startedAt: 0, finishedAt: 300, durationMs: 300 }),
    tool({ id: "3", tool: "bash", status: "error", startedAt: 0, finishedAt: 5000, durationMs: 5000 }),
    tool({ id: "4", tool: "edit", status: "running", startedAt: 10, finishedAt: undefined, durationMs: undefined }),
  ];
  const a = aggregateTools(tools);
  assert.equal(a.total, 4);
  assert.equal(a.success, 2);
  assert.equal(a.error, 1);
  assert.equal(a.running, 1);
  // avg/max over finished with durationMs
  assert.equal(a.avgMs, Math.round((100 + 300 + 5000) / 3));
  assert.equal(a.maxMs, 5000);
  assert.equal(a.byTool["read"]!.count, 2);
  assert.equal(a.byTool["bash"]!.errors, 1);
  assert.equal(a.byTool["edit"]!.count, 1);
  assert.equal(a.slowest[0]!.tool, "bash");
  assert.equal(a.slowest[0]!.ms, 5000);
});

test("aggregateTools: slowest sorted descending", () => {
  const tools = [
    tool({ id: "1", tool: "a", durationMs: 10 }),
    tool({ id: "2", tool: "b", durationMs: 90 }),
    tool({ id: "3", tool: "c", durationMs: 50 }),
  ];
  const a = aggregateTools(tools);
  const ms = a.slowest.map((s) => s.ms);
  assert.deepEqual(ms, [...ms].sort((x, y) => y - x));
});

const step = (over: Record<string, unknown> = {}) => ({
  assistantMessageID: "m1",
  sessionId: "s1",
  startedAt: 0,
  ...over,
});

test("aggregateSteps: empty input", () => {
  const a = aggregateSteps([]);
  assert.equal(a.count, 0);
  assert.equal(a.ttftMs.avg, null);
  assert.equal(a.tps.avg, null);
});

test("aggregateSteps: TTFT and tokens", () => {
  const steps = [
    step({
      startedAt: 0,
      firstTokenAt: 200,
      endedAt: 2000,
      tokens: { input: 1000, output: 500, reasoning: 100, cacheRead: 200, cacheWrite: 50 },
    }),
    step({
      assistantMessageID: "m2",
      startedAt: 3000,
      firstTokenAt: 3400,
      endedAt: 6000,
      tokens: { input: 2000, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  ];
  const a = aggregateSteps(steps);
  assert.equal(a.count, 2);
  assert.equal(a.ttftMs.avg, 300); // (200 + 400) / 2
  assert.equal(a.tokens.input, 3000);
  assert.equal(a.tokens.output, 1500);
  assert.equal(a.tokens.reasoning, 100);
  assert.equal(a.tokens.cacheRead, 200);
});

test("aggregateSteps: tps = (output + reasoning) / generation time (firstToken→end)", () => {
  const steps = [
    // generation 2000→6000 = 4s, 800 output + 200 reasoning = 1000 tokens → 250 tps
    step({ startedAt: 0, firstTokenAt: 2000, endedAt: 6000, tokens: { input: 0, output: 800, reasoning: 200, cacheRead: 0, cacheWrite: 0 } }),
  ];
  const a = aggregateSteps(steps);
  assert.equal(a.tps.avg, 250);
});

test("aggregateSteps: a step without firstToken does not break tps (N/A)", () => {
  const steps = [step({ startedAt: 0, endedAt: 1000, tokens: { input: 0, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 } })];
  const a = aggregateSteps(steps);
  assert.equal(a.tps.avg, null);
  assert.equal(a.ttftMs.avg, null);
});

test("aggregateSteps: current speed = last step with data", () => {
  const steps = [
    step({ assistantMessageID: "m1", startedAt: 0, firstTokenAt: 100, endedAt: 1100, tokens: { input: 0, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }), // 200 tps
    step({ assistantMessageID: "m2", startedAt: 2000, firstTokenAt: 2100, endedAt: 2600, tokens: { input: 0, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }), // 200 tps
    step({ assistantMessageID: "m3", startedAt: 3000, firstTokenAt: 3100, endedAt: 4000, tokens: { input: 0, output: 450, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }), // 500 tps
  ];
  const a = aggregateSteps(steps);
  assert.equal(a.tps.current, 500);
});

test("unionMs: overlapping intervals counted once", () => {
  assert.equal(unionMs([]), 0);
  assert.equal(unionMs([{ start: 0, end: 10 }, { start: 5, end: 15 }]), 15);
  assert.equal(unionMs([{ start: 0, end: 10 }, { start: 10, end: 20 }]), 20);
  assert.equal(unionMs([{ start: 0, end: 10 }, { start: 2, end: 4 }, { start: 20, end: 30 }]), 20);
  assert.equal(unionMs([{ start: 5, end: 5 }]), 0);
});

test("percentile: basic values", () => {
  const xs = [10, 20, 30, 40];
  assert.equal(percentile(xs, 50), 20);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 95), 5);
});

test("timeDistribution: categories and union semantics", () => {
  // generation: step 0..1000; tool 500..1500 (overlaps generation);
  // retry wait 2000..2500; idle until 3000
  const dist = timeDistribution({
    steps: [
      { startedAt: 0, firstTokenAt: 100, endedAt: 1000, finished: true },
    ],
    tools: [
      { startedAt: 500, finishedAt: 1500, status: "success" },
    ],
    retries: [{ at: 2000, delayMs: 500 }],
    sessionStart: 0,
    sessionEnd: 3000,
  });
  assert.ok(dist.generationMs > 0);
  assert.ok(dist.toolMs > 0);
  assert.ok(dist.retryMs >= 500);
  assert.ok(dist.totalMs <= 3000);
  // generation and tool overlap at 500..1000 - the total busy time
  // must not exceed the overall session duration
  assert.ok(dist.generationMs + dist.toolMs + dist.retryMs <= dist.totalMs + 1);
});

test("timeDistribution: empty session", () => {
  const dist = timeDistribution({
    steps: [],
    tools: [],
    retries: [],
    sessionStart: 0,
    sessionEnd: 0,
  });
  assert.equal(dist.totalMs, 0);
  assert.equal(dist.generationMs, 0);
});

test("aggregateSteps: uncached input tokens and cache hit ratio", () => {
  const steps = [
    step({ startedAt: 0, firstTokenAt: 100, endedAt: 1000, tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 300, cacheWrite: 0 } }),
    step({ assistantMessageID: "m2", startedAt: 2000, firstTokenAt: 2100, endedAt: 3000, tokens: { input: 500, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }),
  ];
  const a = aggregateSteps(steps);
  // uncached = (1000-300) + (500-0) = 700 + 500 = 1200
  assert.equal(a.uncachedInputTokens, 1200);
  // cache hit ratio = 300 / 1500 = 0.2
  assert.equal(a.cacheHitRatio, 0.2);
});

test("aggregateSteps: cache hit ratio null when no input", () => {
  const steps = [step({ startedAt: 0, firstTokenAt: 100, endedAt: 1000, tokens: { input: 0, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 } })];
  const a = aggregateSteps(steps);
  assert.equal(a.cacheHitRatio, null);
});

test("aggregateSteps: reasoning duration distribution", () => {
  const steps = [
    step({ startedAt: 0, firstTokenAt: 500, endedAt: 2000, reasoningStartedAt: 100, reasoningEndedAt: 450 }),
    step({ assistantMessageID: "m2", startedAt: 3000, firstTokenAt: 3100, endedAt: 5000, reasoningStartedAt: 3050, reasoningEndedAt: 3090 }),
    // step without reasoning interval - ignored
    step({ assistantMessageID: "m3", startedAt: 6000, firstTokenAt: 6100, endedAt: 7000 }),
  ];
  const a = aggregateSteps(steps);
  // durations: 350, 40 → avg 195, p50 350? sorted [40, 350], p50 = ceil(2*0.5)=1 → index 0 = 40, p95 = ceil(2*0.95)=2 → index 1 = 350
  assert.equal(a.reasoningDurationMs.avg, 195);
  assert.equal(a.reasoningDurationMs.p50, 40);
  assert.equal(a.reasoningDurationMs.p95, 350);
});

test("aggregateSteps: slowest steps top-5", () => {
  const steps = [
    step({ assistantMessageID: "m1", startedAt: 0, firstTokenAt: 100, endedAt: 500 }),
    step({ assistantMessageID: "m2", startedAt: 1000, firstTokenAt: 1100, endedAt: 2000 }),
    step({ assistantMessageID: "m3", startedAt: 3000, firstTokenAt: 3100, endedAt: 3500 }),
    step({ assistantMessageID: "m4", startedAt: 4000, firstTokenAt: 4100, endedAt: 4200 }),
    step({ assistantMessageID: "m5", startedAt: 5000, firstTokenAt: 5100, endedAt: 5500 }),
    step({ assistantMessageID: "m6", startedAt: 6000, firstTokenAt: 6100, endedAt: 6101 }),
  ];
  const a = aggregateSteps(steps);
  assert.equal(a.slowestSteps.length, 5);
  assert.equal(a.slowestSteps[0]!.id, "m2"); // 1000ms
  assert.equal(a.slowestSteps[0]!.durationMs, 1000);
  assert.equal(a.slowestSteps[1]!.id, "m1"); // 500ms
  assert.equal(a.slowestSteps[1]!.durationMs, 500);
  assert.equal(a.slowestSteps[4]!.id, "m5"); // 500ms too, but stable sort keeps order; m5 started 5000 > m1 0
  // m6 (1ms) is out of top-5
  assert.ok(!a.slowestSteps.some((s) => s.id === "m6"));
});

test("aggregateSteps: reasoning events recorded on step", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }, now()));
  await c.applyEvent(ev("session.step.started", { sessionID: "s1", assistantMessageID: "m1", agent: "a", model: { providerID: "nvidia", id: "m" }, started: 1000 }, now()));
  await c.applyEvent(ev("session.reasoning.started", { sessionID: "s1", assistantMessageID: "m1" }, now()));
  advance(300);
  await c.applyEvent(ev("session.reasoning.ended", { sessionID: "s1", assistantMessageID: "m1" }, now()));
  advance(200);
  await c.applyEvent(ev("session.step.first-token", { sessionID: "s1", assistantMessageID: "m1" }, now()));
  advance(500);
  await c.applyEvent(ev("session.step.ended", { sessionID: "s1", assistantMessageID: "m1", finish: "stop", tokens: { input: 100, output: 50, reasoning: 30, cache: { read: 0, write: 0 } }, cost: 0.001 }, now()));
  const s = c.getSession("s1");
  const step = s?.steps.get("m1");
  assert.ok(step);
  assert.equal(step.reasoningStartedAt, 1000 + 300);
  assert.equal(step.reasoningEndedAt, 1000 + 300 + 200);
  assert.equal(step.firstTokenAt, 1000 + 300 + 200 + 200);
  assert.equal(step.endedAt, 1000 + 300 + 200 + 200 + 500);
});