import { test } from "node:test";
import assert from "node:assert/strict";
import { createCollector } from "../src/server/collector.ts";
import type { CollectorServices } from "../src/server/collector.ts";

// Pseudo-FS and clock for deterministic tests.
function makeServices(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  let now = 1_000_000;
  const services: CollectorServices = {
    now: () => now,
    readFile: async (path: string) => {
      const content = files.get(path);
      if (content === undefined) return { exists: false };
      return { exists: true, content, size: content.length };
    },
    log: () => {},
  };
  return {
    services,
    files,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    set: (path: string, content: string) => files.set(path, content),
    remove: (path: string) => files.delete(path),
  };
}

const ev = (type: string, data: Record<string, unknown>, created?: number) => ({
  type,
  created: created ?? 1_000_000,
  data,
});

test("session.created registers a session with parentID and model", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.created", {
      sessionID: "s1",
      projectID: "p1",
      location: { directory: "C:/proj" },
      parentID: undefined,
      title: "Тест",
      agent: "build",
      model: { providerID: "nvidia", id: "qwen/qwen4" },
    }),
  );
  const s = c.getSession("s1");
  assert.ok(s);
  assert.equal(s.title, "Тест");
  assert.equal(s.agent, "build");
  assert.equal(s.model?.providerID, "nvidia");
  assert.equal(s.directory, "C:/proj");
});

test("subagent: parentID links the child session to the root", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "root", location: { directory: "C:/proj" } }));
  await c.applyEvent(ev("session.created", { sessionID: "child", parentID: "root", location: { directory: "C:/proj" } }));
  await c.applyEvent(
    ev("session.tool.called", {
      sessionID: "child",
      assistantMessageID: "m1",
      id: "call1",
      input: { filePath: "C:/proj/a.ts", oldString: "x", newString: "y" },
      executed: false,
    }),
  );
  const s = c.getSession("child");
  const t = s?.tools.get("call1");
  assert.ok(t);
  assert.equal(t.rootSessionID, "root");
  assert.equal(t.sessionId, "child");
});

test("tool.called + tool.success: record with duration and status", async () => {
  const { services, advance, now } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.tool.called", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "call1",
      input: { pattern: "*.ts" },
      executed: false,
    }, now()),
  );
  advance(250);
  await c.applyEvent(
    ev("session.tool.success", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "call1",
      content: [{ type: "text", text: "ok" }],
      executed: true,
    }, now()),
  );
  const t = c.getSession("s1")?.tools.get("call1");
  assert.ok(t);
  assert.equal(t.status, "success");
  assert.equal(t.durationMs, 250);
});

test("tool.failed: error status and error info", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: {}, executed: false }),
  );
  await c.applyEvent(
    ev("session.tool.failed", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "c1",
      error: { type: "tool", message: "file not found", status: 404 },
      executed: true,
    }),
  );
  const t = c.getSession("s1")?.tools.get("c1");
  assert.equal(t?.status, "error");
  assert.equal(t?.error?.message, "file not found");
});

test("file edit by a tool: before/after, origin=tool, counters", async () => {
  const { services, advance, set } = makeServices({ "C:/proj/a.ts": "line1\nline2\nline3\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(
    ev("session.tool.called", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "c1",
      input: { filePath: "C:/proj/a.ts", oldString: "line2", newString: "line2-changed" },
      executed: false,
    }),
  );
  // emulate execute.before: before-state captured by the hook
  c.noteToolBefore({ sessionId: "s1", id: "c1", content: "line1\nline2\nline3\n" });
  set("C:/proj/a.ts", "line1\nline2-changed\nline3\n");
  advance(100);
  await c.applyEvent(
    ev("session.tool.success", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "c1",
      content: [{ type: "text", text: "done" }],
      executed: true,
    }),
  );
  const changes = c.getChanges("s1");
  assert.equal(changes.length, 1);
  const ch = changes[0]!;
  assert.equal(ch.path, "a.ts");
  assert.equal(ch.status, "modified");
  assert.equal(ch.origin, "tool");
  assert.equal(ch.originDetail?.callId, "c1");
  assert.equal(ch.before, "line1\nline2\nline3\n");
  assert.equal(ch.after, "line1\nline2-changed\nline3\n");
  assert.equal(ch.added, 1);
  assert.equal(ch.removed, 1);
});

test("file creation by the write tool: status=created", async () => {
  const { services, set } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.tool.called", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "c1",
      input: { filePath: "C:/proj/new.ts", content: "hello\n" },
      executed: false,
    }),
  );
  set("C:/proj/new.ts", "hello\n");
  await c.applyEvent(
    ev("session.tool.success", { sessionID: "s1", assistantMessageID: "m1", id: "c1", content: [], executed: true }),
  );
  const ch = c.getChanges("s1")[0];
  assert.equal(ch?.status, "created");
  assert.equal(ch?.before, undefined);
  assert.equal(ch?.added, 1);
});

test("filesystem.changed unlink: status=deleted", async () => {
  const { services, remove } = makeServices({ "C:/proj/gone.ts": "bye\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  // first record the file exists
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/gone.ts", event: "add" }));
  remove("C:/proj/gone.ts");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/gone.ts", event: "unlink" }));
  const ch = c.getChanges("s1").find((x) => x.status === "deleted");
  assert.ok(ch);
  assert.equal(ch.origin, "external");
});

test("filesystem.changed outside tool windows: origin=external", async () => {
  const { services, set, advance } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  // file snapshot is known via the tool edit
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { filePath: "C:/proj/a.ts", oldString: "v1", newString: "v1b" }, executed: false }),
  );
  c.noteToolBefore({ sessionId: "s1", id: "c1", content: "v1\n" });
  set("C:/proj/a.ts", "v1b\n");
  await c.applyEvent(ev("session.tool.success", { sessionID: "s1", assistantMessageID: "m1", id: "c1", content: [], executed: true }));
  assert.equal(c.getChanges("s1").length, 1);

  // external change (user) - without a tool, after some time
  advance(5000);
  set("C:/proj/a.ts", "v1b\nv2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }, 1_005_000));
  const changes = c.getChanges("s1");
  assert.equal(changes.length, 2);
  const ext = changes[1]!;
  assert.equal(ext.origin, "external");
  assert.equal(ext.added, 1);
  assert.equal(ext.removed, 0);
});

test("filesystem.changed inside a tool window - deduplication", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { filePath: "C:/proj/a.ts", oldString: "v1", newString: "v2" }, executed: false }),
  );
  c.noteToolBefore({ sessionId: "s1", id: "c1", content: "v1\n" });
  set("C:/proj/a.ts", "v2\n");
  // watcher event arrives during tool execution
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  await c.applyEvent(ev("session.tool.success", { sessionID: "s1", assistantMessageID: "m1", id: "c1", content: [], executed: true }));
  assert.equal(c.getChanges("s1").length, 1);
  assert.equal(c.getChanges("s1")[0]?.origin, "tool");
});

test("secret file: record exists, content is not stored", async () => {
  const { services, set } = makeServices({ "C:/proj/.env": "SECRET=abc123\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/.env", event: "add" }));
  set("C:/proj/.env", "SECRET=abc123\nOTHER=1\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/.env", event: "change" }));
  const changes = c.getChanges("s1");
  assert.ok(changes.length >= 1);
  for (const ch of changes) {
    assert.equal(ch.before, undefined, "before секретного файла сохранён");
    assert.equal(ch.after, undefined, "after секретного файла сохранён");
    assert.ok(ch.note?.includes("секрет") || ch.note?.toLowerCase().includes("secret"), "нет пометки о секрете");
  }
});

test("bash command: command and cwd are recorded in ToolRecord", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.tool.called", {
      sessionID: "s1",
      assistantMessageID: "m1",
      id: "c1",
      input: { command: "dotnet build", workdir: "C:/proj" },
      executed: false,
    }),
  );
  const t = c.getSession("s1")?.tools.get("c1");
  assert.equal(t?.command, "dotnet build");
  assert.equal(t?.cwd, "C:/proj");
});

test("step events: TTFT, tokens, cost", async () => {
  const { services, advance, now } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.step.started", {
      sessionID: "s1",
      assistantMessageID: "m1",
      agent: "build",
      model: { providerID: "nvidia", id: "qwen/qwen4" },
      started: 1_000_000,
    }, now()),
  );
  advance(300);
  await c.applyEvent(ev("session.step.first-token", { sessionID: "s1", assistantMessageID: "m1" }, now()));
  advance(1700);
  await c.applyEvent(
    ev("session.step.ended", {
      sessionID: "s1",
      assistantMessageID: "m1",
      finish: "stop",
      cost: 0.01,
      tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 5, write: 2 } },
    }, now()),
  );
  const step = c.getSession("s1")?.steps.get("m1");
  assert.ok(step);
  assert.equal(step.firstTokenAt! - step.startedAt, 300);
  assert.equal(step.tokens?.output, 50);
  assert.equal(step.tokens?.cacheRead, 5);
  assert.equal(step.costUSD, 0.01);
  assert.equal(step.finish, "stop");
});

test("usage.recorded updates cumulative stats", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.usage.recorded", {
      sessionID: "s1",
      cost: 0.25,
      tokens: { input: 1000, output: 500, reasoning: 100, cache: { read: 50, write: 10 } },
    }),
  );
  const s = c.getSession("s1");
  assert.equal(s?.usage?.costUSD, 0.25);
  assert.equal(s?.usage?.tokens.input, 1000);
});

test("retry.scheduled records retries", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.retry.scheduled", {
      sessionID: "s1",
      assistantMessageID: "m1",
      attempt: 2,
      at: 1_000_000,
      error: { type: "rate-limit", message: "429", status: 429, retryAfterMs: 5000 },
    }),
  );
  const r = c.getSession("s1")?.retries;
  assert.equal(r?.length, 1);
  assert.equal(r?.[0]?.attempt, 2);
  assert.equal(r?.[0]?.error.status, 429);
});

test("compaction started/ended - compaction record", async () => {
  const { services, advance, now } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(ev("session.compaction.started", { sessionID: "s1", reason: "auto" }, now()));
  advance(5000);
  await c.applyEvent(
    ev("session.compaction.ended", {
      sessionID: "s1",
      reason: "auto",
      text: "summary",
      tokens: { input: 5000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
    }, now()),
  );
  const comp = c.getSession("s1")?.compactions;
  assert.equal(comp?.length, 1);
  assert.equal(comp?.[0]?.reason, "auto");
  assert.ok((comp?.[0]?.endedAt ?? 0) > (comp?.[0]?.startedAt ?? 0));
});

test("seq grows monotonically; getChanges(afterSeq) returns the increment", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  set("C:/proj/a.ts", "1\n2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  set("C:/proj/a.ts", "1\n2\n3\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  const all = c.getChanges("s1");
  assert.equal(all.length, 2);
  assert.ok(all[0]!.seq < all[1]!.seq);
  const inc = c.getChanges("s1", all[0]!.seq);
  assert.equal(inc.length, 1);
  assert.equal(inc[0]!.seq, all[1]!.seq);
});

test("ring-buffer: exceeding maxChangesPerSession evicts old ones", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "1\n" });
  const c = createCollector(services, { settings: { maxChangesPerSession: 3 } });
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  for (let i = 2; i <= 6; i++) {
    set("C:/proj/a.ts", Array.from({ length: i }, (_, k) => `l${k + 1}`).join("\n"));
    await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  }
  const changes = c.getChanges("s1");
  assert.equal(changes.length, 3);
  assert.equal(changes[2]!.added >= 1, true);
});

test("rename (heuristic): unlink + add with the same content", async () => {
  const { services, set, remove } = makeServices({ "C:/proj/old.ts": "same content\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/old.ts", event: "add" }));
  remove("C:/proj/old.ts");
  set("C:/proj/new.ts", "same content\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/old.ts", event: "unlink" }));
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/new.ts", event: "add" }));
  const changes = c.getChanges("s1");
  const renamed = changes.find((ch) => ch.status === "renamed");
  assert.ok(renamed, "переименование не распознано");
  assert.ok(renamed.note?.includes("эвристика") || renamed.note?.toLowerCase().includes("heuristic"));
});

test("binary file: binary marker without diff content", async () => {
  const { services, set } = makeServices({ "C:/proj/img.png": "PNG\x00data1" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/img.png", event: "add" }));
  set("C:/proj/img.png", "PNG\x00data2");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/img.png", event: "change" }));
  const changes = c.getChanges("s1");
  assert.ok(changes.length >= 1);
  const last = changes[changes.length - 1]!;
  assert.equal(last.binary, true);
  assert.equal(last.after, undefined);
});

test("ignored paths (node_modules) produce no records", async () => {
  const { services, set } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  set("C:/proj/node_modules/pkg/index.js", "x");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/node_modules/pkg/index.js", event: "add" }));
  assert.equal(c.getChanges("s1").length, 0);
});

test("clear(sessionId) clears the session history", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  set("C:/proj/a.ts", "1\n2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  assert.ok(c.getChanges("s1").length >= 1);
  c.clear("s1");
  assert.equal(c.getChanges("s1").length, 0);
});

test("noteToolName: tool name from the hook completes the record", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { filePath: "C:/proj/a.ts" }, executed: false }),
  );
  c.noteToolName({ sessionId: "s1", id: "c1", tool: "edit" });
  assert.equal(c.getSession("s1")?.tools.get("c1")?.tool, "edit");
});

test("step.ended without session.created: the plugin joined mid-step - tokens are kept", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(
    ev("session.step.ended", {
      sessionID: "sX",
      assistantMessageID: "m1",
      finish: "stop",
      cost: 0.05,
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  const step = c.getSession("sX")?.steps.get("m1");
  assert.ok(step, "сессия/шаг не созданы лениво");
  assert.equal(step.tokens?.output, 5);
});

test("filesystem.changed inside a shell tool window: origin=terminal", async () => {
  const { services, set, now } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { command: "Set-Content a.ts v2", workdir: "C:/proj" }, executed: false }, now()),
  );
  set("C:/proj/a.ts", "v2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }, now()));
  const ch = c.getChanges("s1")[0];
  assert.ok(ch);
  assert.equal(ch.origin, "terminal");
  assert.equal(ch.originDetail?.callId, "c1");
  assert.equal(ch.originDetail?.sessionId, "s1");
  // Terminal attribution is heuristic - the record must say so explicitly.
  assert.ok(ch.note?.includes("эвристи"), "terminal record lacks heuristic note");
});

test("noteExternalFileChange (FS observer) inside a shell window: origin=terminal", async () => {
  const { services, set, now } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  await c.applyEvent(
    ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { command: "python gen.py", workdir: "C:/proj" }, executed: false }, now()),
  );
  set("C:/proj/a.ts", "v2\n");
  c.noteExternalFileChange("C:/proj/a.ts");
  await new Promise((r) => setTimeout(r, 20));
  const ch = c.getChanges("s1")[0];
  assert.ok(ch, "запись не создана");
  assert.equal(ch.origin, "terminal");
  assert.equal(ch.originDetail?.callId, "c1");
});

test("noteExternalFileChange outside tool windows: origin=external", async () => {
  const { services, set, advance } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  // Preliminary snapshot capture via the tool.
  await c.applyEvent(ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { filePath: "C:/proj/a.ts", oldString: "v1", newString: "v1" }, executed: false }));
  c.noteToolBefore({ sessionId: "s1", id: "c1", content: "v1\n" });
  await c.applyEvent(ev("session.tool.success", { sessionID: "s1", assistantMessageID: "m1", id: "c1", content: [], executed: true }));
  // External change after some time - outside the tool window (>1500 ms).
  advance(5000);
  set("C:/proj/a.ts", "v2\n");
  c.noteExternalFileChange("C:/proj/a.ts");
  await new Promise((r) => setTimeout(r, 20));
  const changes = c.getChanges("s1");
  const last = changes[changes.length - 1];
  assert.ok(last);
  assert.equal(last.origin, "external");
  assert.equal(last.before, "v1\n");
});

test("importSession: snapshot cache is reconstructed from after fields", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  // Session with change records but no explicit file cache (like after
  // migrating from an older code version).
  c.importSession({
    sessionId: "sX",
    changes: [
      { id: "sX:1", seq: 1, path: "a.ts", at: 100, status: "created", origin: "tool", added: 2, removed: 0, after: "line1\nline2\n" },
      { id: "sX:2", seq: 2, path: "a.ts", at: 200, status: "modified", origin: "tool", added: 1, removed: 0, after: "line1\nline2\nline3\n" },
      { id: "sX:3", seq: 3, path: "gone.ts", at: 300, status: "deleted", origin: "external", added: 0, removed: 1, before: "bye\n" },
    ],
    tools: [],
    steps: [],
    retries: [],
    compactions: [],
    seq: 3,
  });
  const s = c.getSession("sX");
  assert.ok(s);
  // a.ts: cache = last after (exists); gone.ts: deleted.
  const aEntry = s.files.get("a.ts");
  assert.ok(aEntry, "кэш для a.ts не достроен");
  assert.equal(aEntry.content, "line1\nline2\nline3\n");
  assert.equal(aEntry.exists, true);
  const goneEntry = s.files.get("gone.ts");
  assert.ok(goneEntry, "кэш для gone.ts не достроен");
  assert.equal(goneEntry.exists, false);
});

test("exportSession/importSession: roundtrip keeps the data", async () => {
  const { services, set, advance, now } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", title: "T", location: { directory: "C:/proj" }, model: { providerID: "nvidia", id: "m1" } }, now()));
  await c.applyEvent(ev("session.tool.called", { sessionID: "s1", assistantMessageID: "m1", id: "c1", input: { filePath: "C:/proj/a.ts", oldString: "v1", newString: "v2" }, executed: false }, now()));
  c.noteToolBefore({ sessionId: "s1", id: "c1", content: "v1\n" });
  set("C:/proj/a.ts", "v2\n");
  advance(100);
  await c.applyEvent(ev("session.tool.success", { sessionID: "s1", assistantMessageID: "m1", id: "c1", content: [{ type: "text", text: "ok" }], executed: true }, now()));
  await c.applyEvent(ev("session.usage.recorded", { sessionID: "s1", cost: 0.1, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }, now()));

  const exported = c.exportSession("s1");
  assert.ok(exported, "экспорт пуст");
  assert.equal(exported.title, "T");
  assert.equal(exported.tools.length, 1);
  assert.equal(exported.changes.length, 1);
  assert.equal(exported.usage?.costUSD, 0.1);

  // Import into a new collector.
  const c2 = createCollector(makeServices().services);
  c2.importSession(exported);
  const s2 = c2.getSession("s1");
  assert.ok(s2);
  assert.equal(s2.title, "T");
  assert.equal(s2.tools.size, 1);
  assert.equal(s2.changes.length, 1);
  assert.equal(s2.changes[0]?.path, "a.ts");
  assert.equal(s2.usage?.costUSD, 0.1);
  assert.equal(s2.seq, c.getSession("s1")?.seq);
});

test("exportSession/importSession: file snapshot cache survives the transfer", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "v1\n" });
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }));
  set("C:/proj/a.ts", "v2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  // The cache now contains a.ts with v2 content.
  const exported = c.exportSession("s1");
  assert.ok(exported);
  assert.ok(exported.files && exported.files.length >= 1, "кэш файлов не экспортирован");
  // Same services (same fake FS) - verify before restore.
  const c2 = createCollector(services);
  c2.importSession(exported);
  const s2 = c2.getSession("s1");
  assert.ok(s2);
  assert.ok(s2.files.size >= 1, "кэш файлов не импортирован");
  const snap = s2.files.get("C:/proj/a.ts");
  assert.ok(snap);
  assert.equal(snap.content, "v2\n");
  // The next change uses the restored cache as before.
  set("C:/proj/a.ts", "v3\n");
  await c2.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }, 2_000_000));
  const changes = c2.getChanges("s1");
  const last = changes[changes.length - 1];
  assert.ok(last);
  assert.equal(last.status, "modified");
  assert.equal(last.before, "v2\n");
});

test("listSessions excludes fs pseudo-sessions", async () => {
  const { services, set } = makeServices({ "C:/proj/a.ts": "1\n" });
  const c = createCollector(services);
  set("C:/proj/a.ts", "1\n2\n");
  await c.applyEvent(ev("filesystem.changed", { file: "C:/proj/a.ts", event: "change" }));
  const list = c.listSessions();
  assert.ok(list.every((s) => !s.sessionId.startsWith("fs:")), "fs-сессия просочилась в список");
});

test("listSessions includes sessions restored from storage", async () => {
  const { services } = makeServices();
  const c = createCollector(services);
  await c.applyEvent(ev("session.created", { sessionID: "s1", title: "Первая", location: { directory: "C:/proj" } }));
  await c.applyEvent(ev("session.created", { sessionID: "s2", parentID: "s1", location: { directory: "C:/proj" } }));
  const list = c.listSessions();
  assert.equal(list.length, 2);
  const root = list.find((x) => x.sessionId === "s1");
  assert.equal(root?.isRoot, true);
  const child = list.find((x) => x.sessionId === "s2");
  assert.equal(child?.parentID, "s1");
});

test("reasoning.started/ended recorded on step", async () => {
  const { services, now, advance } = makeServices();
  const c = createCollector(services);
  const t0 = now();
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }, t0));
  await c.applyEvent(ev("session.step.started", {
    sessionID: "s1", assistantMessageID: "m1", agent: "a",
    model: { providerID: "nvidia", id: "qwen" }, started: t0,
  }, t0));
  await c.applyEvent(ev("session.reasoning.started", { sessionID: "s1", assistantMessageID: "m1" }, t0));
  advance(300);
  await c.applyEvent(ev("session.reasoning.ended", { sessionID: "s1", assistantMessageID: "m1" }, t0 + 300));
  advance(200);
  await c.applyEvent(ev("session.step.first-token", { sessionID: "s1", assistantMessageID: "m1" }, t0 + 500));
  advance(500);
  await c.applyEvent(ev("session.step.ended", {
    sessionID: "s1", assistantMessageID: "m1", finish: "stop",
    tokens: { input: 100, output: 50, reasoning: 30, cache: { read: 0, write: 0 } },
    cost: 0.001,
  }, t0 + 1000));
  const s = c.getSession("s1");
  const step = s?.steps.get("m1");
  assert.ok(step);
  assert.equal(step.reasoningStartedAt, t0);
  assert.equal(step.reasoningEndedAt, t0 + 300);
  assert.equal(step.firstTokenAt, t0 + 500);
  assert.equal(step.endedAt, t0 + 1000);
});

test("clear resets seq so new events trigger full snapshot", async () => {
  const { services, now, advance } = makeServices();
  const c = createCollector(services);
  const t0 = now();
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }, t0));
  const s1 = c.getSession("s1");
  assert.ok(s1);
  // Имитируем накопленный seq (как после реальных изменений файлов).
  (s1 as any).seq = 42;
  c.clear("s1");
  const s = c.getSession("s1");
  assert.ok(s, "сессия не должна удаляться при очистке");
  assert.equal(s!.seq, 0, "seq должен сброситься после очистки");
  assert.equal(s!.steps.size, 0, "шаги должны быть очищены");
  assert.equal(s!.tools.size, 0, "инструменты должны быть очищены");
  // Новые события после очистки должны применяться к той же сессии.
  advance(100);
  await c.applyEvent(ev("session.step.started", {
    sessionID: "s1", assistantMessageID: "m2", agent: "a",
    model: { providerID: "nvidia", id: "nemotron" }, started: t0 + 100,
  }, t0 + 100));
  const s2 = c.getSession("s1");
  assert.equal(s2!.steps.size, 1, "новый шаг должен быть записан после очистки");
  assert.equal(s2!.steps.get("m2")?.model?.id, "nemotron", "модель после переключения должна быть nemotron");
});

test("model switch inside session: previous unfinished step marked interrupted", async () => {
  const { services, now } = makeServices();
  const c = createCollector(services);
  const t0 = now();
  await c.applyEvent(ev("session.created", { sessionID: "s1", location: { directory: "C:/proj" } }, t0));
  // Шаг m1 начинается, первый токен приходит, но step.ended не приходит (завис).
  await c.applyEvent(ev("session.step.started", {
    sessionID: "s1", assistantMessageID: "m1", agent: "a",
    model: { providerID: "nvidia", id: "qwen" }, started: t0,
  }, t0));
  await c.applyEvent(ev("session.step.first-token", { sessionID: "s1", assistantMessageID: "m1" }, t0 + 100));
  // Переключаемся на новую модель — начинается шаг m2.
  await c.applyEvent(ev("session.step.started", {
    sessionID: "s1", assistantMessageID: "m2", agent: "a",
    model: { providerID: "nvidia", id: "nemotron" }, started: t0 + 200,
  }, t0 + 200));
  const s = c.getSession("s1");
  const m1 = s?.steps.get("m1");
  const m2 = s?.steps.get("m2");
  assert.ok(m1 && m2, "оба шага должны существовать");
  // m1 должен быть помечен как interrupted (без endedAt раньше).
  assert.equal(m1!.endedAt, t0 + 200, "m1 должен получить endedAt при смене модели");
  assert.equal(m1!.error?.type, "interrupted", "m1 должен быть типа interrupted");
  assert.equal(m1!.finish, "error", "m1 должен иметь finish=error");
  // m2 должен быть активным (без endedAt, без ошибки).
  assert.equal(m2!.endedAt, undefined, "m2 не должен иметь endedAt");
  assert.equal(m2!.model?.id, "nemotron", "модель m2 должна быть nemotron");
  assert.equal(m2!.error, undefined, "m2 не должен иметь ошибки");
});