// Unit tests for the pure timeline entry building (subagent merge,
// filtering). No host imports needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTimelineEntries,
  filterTimelineEntries,
  timelineMarker,
  type TimelineEntriesInput,
} from "../gui/timeline-entries.ts";
import type { ToolEntry, StepEntry } from "../gui/model.ts";

const tool = (over: Partial<ToolEntry> = {}): ToolEntry => ({
  id: "t1",
  tool: "edit",
  status: "success",
  sessionId: "s1",
  startedAt: 1000,
  finishedAt: 1500,
  durationMs: 500,
  files: ["C:/proj/a.ts"],
  ...over,
});

const step = (over: Partial<StepEntry> = {}): StepEntry => ({
  assistantMessageID: "m1",
  sessionId: "s1",
  startedAt: 900,
  endedAt: 2000,
  finish: "stop",
  tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  ...over,
});

function baseInput(over: Partial<TimelineEntriesInput> = {}): TimelineEntriesInput {
  return {
    tools: [],
    steps: [],
    retries: [],
    compactions: [],
    subagents: [],
    subagentsEnabled: true,
    ...over,
  };
}

test("buildTimelineEntries: empty input", () => {
  const entries = buildTimelineEntries(baseInput());
  assert.equal(entries.length, 0);
});

test("buildTimelineEntries: tools and steps merged newest first", () => {
  const entries = buildTimelineEntries(
    baseInput({
      tools: [tool({ id: "t1", startedAt: 1000 })],
      steps: [step({ assistantMessageID: "m1", startedAt: 2000 })],
    }),
  );
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.key, "step:m1");
  assert.equal(entries[1]!.key, "tool:t1");
});

test("buildTimelineEntries: subagent tools merged with marker", () => {
  const entries = buildTimelineEntries(
    baseInput({
      tools: [tool({ id: "own", startedAt: 3000 })],
      subagents: [
        {
          sessionId: "child1",
          title: "Subagent test",
          tools: [tool({ id: "ct1", startedAt: 1000, sessionId: "child1", rootSessionID: "s1" })],
          steps: [],
        },
      ],
    }),
  );
  assert.equal(entries.length, 2);
  const sub = entries.find((e) => e.key === "tool:child1:ct1");
  assert.ok(sub, "subagent tool entry missing");
  assert.ok(sub.subagent);
  assert.equal(sub.subagent!.sessionId, "child1");
  assert.equal(sub.subagent!.title, "Subagent test");
});

test("buildTimelineEntries: subagents disabled -> no subagent entries", () => {
  const entries = buildTimelineEntries(
    baseInput({
      subagentsEnabled: false,
      subagents: [
        { sessionId: "child1", title: "T", tools: [tool({ id: "ct1" })], steps: [] },
      ],
    }),
  );
  assert.equal(entries.length, 0);
});

test("buildTimelineEntries: subagent steps merged with marker", () => {
  const entries = buildTimelineEntries(
    baseInput({
      subagents: [
        {
          sessionId: "child1",
          title: "T",
          tools: [],
          steps: [step({ assistantMessageID: "cm1", sessionId: "child1" })],
        },
      ],
    }),
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.key, "step:child1:cm1");
  assert.equal(entries[0]!.subagent?.sessionId, "child1");
});

test("filterTimelineEntries: segment filters", () => {
  const entries = buildTimelineEntries(
    baseInput({
      tools: [tool({ id: "t1", status: "error" })],
      steps: [step({ assistantMessageID: "m1" })],
      retries: [{ attempt: 1, at: 500, error: { type: "rate", message: "429" } }],
    }),
  );
  assert.equal(filterTimelineEntries(entries, "all", "").length, 3);
  assert.equal(filterTimelineEntries(entries, "tools", "").length, 1);
  assert.equal(filterTimelineEntries(entries, "model", "").length, 1);
  const issues = filterTimelineEntries(entries, "issues", "");
  assert.equal(issues.length, 2); // error tool + retry
});

test("filterTimelineEntries: path filter matches title/subtitle/files/command", () => {
  const entries = buildTimelineEntries(
    baseInput({
      tools: [tool({ id: "t1", files: ["C:/proj/hello.py"], command: undefined })],
    }),
  );
  assert.equal(filterTimelineEntries(entries, "all", "hello").length, 1);
  assert.equal(filterTimelineEntries(entries, "all", "HELLO").length, 1);
  assert.equal(filterTimelineEntries(entries, "all", "nomatch").length, 0);
});

test("filterTimelineEntries: path filter matches command", () => {
  const entries = buildTimelineEntries(
    baseInput({
      tools: [tool({ id: "t1", files: [], command: "python gen.py" })],
    }),
  );
  assert.equal(filterTimelineEntries(entries, "all", "gen.py").length, 1);
});

test("timelineMarker: known kinds", () => {
  assert.equal(timelineMarker("tool").letter, "T");
  assert.equal(timelineMarker("step").letter, "M");
  assert.equal(timelineMarker("retry").letter, "R");
  assert.equal(timelineMarker("compaction").letter, "C");
});