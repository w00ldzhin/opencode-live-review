// Session state collector: reducer for OpenCode events.
// The core is maximally pure: time and file reading go through
// injected services ( CollectorServices ), which allows testing
// without the OpenCode runtime. The plugin only reads: no writes to the project.

import { diffText } from "../lib/diff.ts";
import { isSecretPath, redactText, truncateOutput } from "../lib/redact.ts";
import { normalizePath, isIgnoredPath, isBinaryExt, relativeTo } from "../lib/paths.ts";
import { DEFAULT_SETTINGS, tokensFromUsage } from "../types.ts";
import type {
  Settings,
  SessionState,
  ChangeRecord,
  ToolRecord,
  StepRecord,
  RetryRecord,
  CompactionRecord,
  FileSnapshot,
  Origin,
  ModelRef,
  StructuredErrorInfo,
  TokensInfo,
} from "../types.ts";

export interface CollectorServices {
  now(): number;
  readFile(path: string): Promise<{ exists: boolean; content?: string; size?: number }>;
  log?(msg: string): void;
}

export interface CollectorOptions {
  settings?: Partial<Settings>;
  projectDirectory?: string;
}

export interface SessionSummary {
  sessionId: string;
  parentID?: string;
  title?: string;
  directory?: string;
  isRoot: boolean;
  lastActivityAt?: number;
  agent?: string;
  model?: ModelRef;
  changeCount: number;
  toolCount: number;
}

export interface Collector {
  applyEvent(event: Ever): Promise<void>;
  /** File before-state captured by the execute.before hook. */
  noteToolBefore(input: { sessionId: string; id: string; content: string }): void;
  /** Tool name from the execute.before hook (absent from events). */
  noteToolName(input: { sessionId: string; id: string; tool: string }): void;
  /**
   * File change from the own file system observer (kind unknown).
   * Status is determined by file presence and the snapshot cache. Asynchronous,
   * with a concurrency guard per path.
   */
  noteExternalFileChange(file: string): void;
  getSession(sessionId: string): SessionState | undefined;
  listSessions(): SessionSummary[];
  getChanges(sessionId: string, afterSeq?: number): ChangeRecord[];
  clear(sessionId?: string): void;
  setSettings(patch: Partial<Settings>): Settings;
  getSettings(): Settings;
  /** Session serialization for storage (Maps → arrays). */
  exportSession(sessionId: string): SerializedSession | undefined;
  /** Session restore from storage (skipped if the in-memory one is newer). */
  importSession(data: SerializedSession): void;
}

/** Flat SessionState view for persistence and RPC. */
export interface SerializedSession {
  sessionId: string;
  parentID?: string;
  projectID?: string;
  directory?: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
  createdAt?: number;
  lastActivityAt?: number;
  archived?: boolean;
  tools: ToolRecord[];
  steps: StepRecord[];
  usage?: { costUSD: number; tokens: TokensInfo; at: number };
  retries: RetryRecord[];
  compactions: CompactionRecord[];
  changes: ChangeRecord[];
  seq: number;
  execution?: { startedAt?: number; endedAt?: number; status?: "running" | "succeeded" | "failed" | "interrupted" };
  /** File snapshot cache (bounded): before-states for diff after restart. */
  files?: FileSnapshot[];
}

// Snapshot cache limits in the serialized state.
const PERSIST_FILES = 100;
const PERSIST_FILE_CONTENT_BYTES = 8192;

/** Minimal event shape from the OpenCode stream (see V2EventEncoded). */
export interface Ever {
  type: string;
  created?: number;
  data?: Record<string, unknown>;
  location?: { directory?: string; workspaceID?: string };
}

const TOOL_DEDUP_WINDOW_MS = 1500;
const TOOL_SUPERSEDE_WINDOW_MS = 500;
const RENAME_WINDOW_MS = 3000;
const RENAME_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 2000;
const MAX_RETRIES = 200;
const MAX_RECENT_UNLINKS = 32;

interface PendingBefore {
  content: string;
  at: number;
}

interface RecentUnlink {
  content: string;
  at: number;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function extractPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ["filePath", "file", "path"]) {
    const v = asString(input[key]);
    if (v) paths.push(normalizePath(v));
  }
  // multiedit/patch-like shapes: array of edits.
  const edits = input.edits;
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (e && typeof e === "object") {
        const v = asString((e as Record<string, unknown>).filePath);
        if (v) paths.push(normalizePath(v));
      }
    }
  }
  return [...new Set(paths)];
}

function extractCommand(input: Record<string, unknown>): { command?: string; cwd?: string } {
  const command = asString(input.command);
  // Только явные поля рабочей директории; `path` - это файл инструмента,
  // не cwd (иначе cwd подменяется путём файла).
  const cwd = asString(input.workdir) ?? asString(input.cwd) ?? asString(input.directory);
  return { command, cwd: cwd ? normalizePath(cwd) : undefined };
}

function textFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (c && typeof c === "object") {
      const t = (c as Record<string, unknown>).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

function sanitizeInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      out[key] = redactText(value).slice(0, 2000);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = `[array:${value.length}]`;
    } else if (value && typeof value === "object") {
      out[key] = "[object]";
    }
  }
  return out;
}

class CollectorImpl implements Collector {
  private sessions = new Map<string, SessionState>();
  private parentOf = new Map<string, string>();
  private settings: Settings;
  private services: CollectorServices;
  private pendingBefore = new Map<string, PendingBefore>();
  private recentUnlinks = new Map<string, RecentUnlink>();
  private pendingToolNames = new Map<string, string>();
  private processingPaths = new Set<string>();

  constructor(services: CollectorServices, options: CollectorOptions = {}) {
    this.services = services;
    this.settings = { ...DEFAULT_SETTINGS, ...(options.settings ?? {}) };
  }

  // ---- Public API -------------------------------------------------

  async applyEvent(event: Ever): Promise<void> {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const at = asNumber(event.created) ?? this.services.now();
    try {
      switch (event.type) {
        case "session.created":
          this.onSessionCreated(data, at);
          break;
        case "session.tool.called":
          await this.onToolCalled(data, at);
          break;
        case "session.tool.success":
          await this.onToolFinished(data, at, "success");
          break;
        case "session.tool.failed":
          await this.onToolFinished(data, at, "error");
          break;
        case "session.step.started":
          this.onStepStarted(data, at);
          break;
        case "session.step.first-token":
          this.onStepFirstToken(data, at);
          break;
        case "session.step.ended":
          this.onStepEnded(data, at);
          break;
        case "session.step.failed":
          this.onStepEnded(data, at, true);
          break;
        case "session.usage.recorded":
          this.onUsageUpdated(data, at);
          break;
        case "session.reasoning.started":
          this.onReasoningStarted(data, at);
          break;
        case "session.reasoning.ended":
          this.onReasoningEnded(data, at);
          break;
        case "session.retry.scheduled":
          this.onRetry(data, at);
          break;
        case "session.compaction.started":
          this.onCompactionStarted(data, at);
          break;
        case "session.compaction.ended":
          this.onCompactionEnded(data, at, false);
          break;
        case "session.compaction.failed":
          this.onCompactionEnded(data, at, true);
          break;
        case "session.execution.started":
          this.onExecution(data, at, "running");
          break;
        case "session.execution.succeeded":
          this.onExecution(data, at, "succeeded");
          break;
        case "session.execution.failed":
          this.onExecution(data, at, "failed");
          break;
        case "session.execution.interrupted":
          this.onExecution(data, at, "interrupted");
          break;
        case "session.idle":
          this.onIdle(data, at);
          break;
        case "session.model.selected":
          this.onModelSelected(data);
          break;
        case "session.agent.selected":
          this.onAgentSelected(data);
          break;
        case "session.archived": {
          const s = this.sessionOf(data);
          if (s) s.archived = true;
          break;
        }
        case "session.deleted": {
          const sid = asString(data.sessionID);
          if (sid) this.sessions.delete(sid);
          break;
        }
        case "filesystem.changed":
          await this.onFilesystemChanged(data, at);
          break;
        default:
          // Unknown event types are ignored (passive observer).
          break;
      }
    } catch (cause) {
      this.services.log?.(`collector: ошибка обработки ${event.type}: ${String(cause)}`);
    }
  }

  noteToolBefore(input: { sessionId: string; id: string; content: string }): void {
    this.pendingBefore.set(`${input.sessionId}|${input.id}`, {
      content: input.content,
      at: this.services.now(),
    });
  }

  noteToolName(input: { sessionId: string; id: string; tool: string }): void {
    // The name may arrive before the tool record (hook before event) -
    // store it in a deferred map and apply it when the record is created.
    this.pendingToolNames.set(`${input.sessionId}|${input.id}`, input.tool);
    const s = this.sessions.get(input.sessionId);
    const t = s?.tools.get(input.id);
    if (t && !t.tool) t.tool = input.tool;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): SessionSummary[] {
    const out: SessionSummary[] = [];
    for (const s of this.sessions.values()) {
      // fs pseudo-sessions (file events without an explicit session) are not returned in the list.
      if (s.sessionId.startsWith("fs:")) continue;
      out.push({
        sessionId: s.sessionId,
        parentID: s.parentID,
        title: s.title,
        directory: s.directory,
        isRoot: !s.parentID || !this.sessions.has(s.parentID),
        lastActivityAt: s.lastActivityAt,
        agent: s.agent,
        model: s.model,
        changeCount: s.changes.length,
        toolCount: s.tools.size,
      });
    }
    return out;
  }

  getChanges(sessionId: string, afterSeq?: number): ChangeRecord[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    const all = s.changes;
    if (afterSeq === undefined) return [...all];
    return all.filter((c) => c.seq > afterSeq);
  }

  clear(sessionId?: string): void {
    if (sessionId !== undefined) {
      const s = this.sessions.get(sessionId);
      if (!s) return;
      s.tools.clear();
      s.steps.clear();
      s.retries = [];
      s.compactions = [];
      s.changes = [];
      s.usage = undefined;
      s.execution = undefined;
      // Сброс seq: после очистки новые события должны приводить к полному
      // снимку (loadSnapshot), а не к приростным изменениям (loadChanges),
      // иначе новые шаги/инструменты не появятся в GUI.
      s.seq = 0;
      return;
    }
    this.sessions.clear();
    this.parentOf.clear();
    this.pendingBefore.clear();
    this.recentUnlinks.clear();
  }

  setSettings(patch: Partial<Settings>): Settings {
    this.settings = { ...this.settings, ...patch };
    return this.getSettings();
  }

  getSettings(): Settings {
    return { ...this.settings };
  }

  exportSession(sessionId: string): SerializedSession | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    // Snapshot cache: bounded tail, content truncated to 8 KB per file.
    const files = [...s.files.values()]
      .slice(-PERSIST_FILES)
      .map((f) => ({
        ...f,
        content:
          f.content === undefined
            ? undefined
            : Buffer.byteLength(f.content, "utf8") <= PERSIST_FILE_CONTENT_BYTES
              ? f.content
              : Buffer.from(f.content, "utf8").subarray(0, PERSIST_FILE_CONTENT_BYTES).toString("utf8"),
      }));
    return {
      sessionId: s.sessionId,
      parentID: s.parentID,
      projectID: s.projectID,
      directory: s.directory,
      title: s.title,
      agent: s.agent,
      model: s.model,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      archived: s.archived,
      tools: [...s.tools.values()],
      steps: [...s.steps.values()],
      usage: s.usage,
      retries: [...s.retries],
      compactions: [...s.compactions],
      changes: [...s.changes],
      seq: s.seq,
      execution: s.execution,
      files,
    };
  }

  importSession(data: SerializedSession): void {
    if (!data || typeof data.sessionId !== "string") return;
    const existing = this.sessions.get(data.sessionId);
    if (existing && existing.seq >= (data.seq ?? 0)) return; // newer in memory
    const files = new Map<string, FileSnapshot>();
    for (const f of data.files ?? []) {
      if (f && typeof f.path === "string") files.set(f.path, f);
    }
    // Cache reconstruction from change records (after-states) - for sessions
    // saved before the persistent cache era: before-states work right after
    // restore, without waiting for a new file change. Explicit cache entries
    // are authoritative; for the rest we take the LAST record of the path
    // (iterating in order, overwriting).
    const explicit = new Set(files.keys());
    const dir = data.directory;
    for (const ch of data.changes ?? []) {
      if (!ch || typeof ch.path !== "string") continue;
      if (explicit.has(ch.path)) continue;
      const abs = this.resolveRecordPath(dir, ch.path);
      if (ch.after !== undefined) {
        files.set(abs, { path: abs, content: ch.after, size: ch.after.length, at: ch.at, exists: true });
      } else if (ch.status === "deleted") {
        files.set(abs, { path: abs, size: 0, at: ch.at, exists: false });
      }
    }
    const s: SessionState = {
      sessionId: data.sessionId,
      parentID: data.parentID,
      projectID: data.projectID,
      directory: data.directory,
      title: data.title,
      agent: data.agent,
      model: data.model,
      createdAt: data.createdAt,
      lastActivityAt: data.lastActivityAt,
      archived: data.archived,
      tools: new Map((data.tools ?? []).map((t) => [t.id, t])),
      steps: new Map((data.steps ?? []).map((st) => [st.assistantMessageID, st])),
      usage: data.usage,
      retries: data.retries ?? [],
      compactions: data.compactions ?? [],
      changes: data.changes ?? [],
      files,
      seq: data.seq ?? 0,
      execution: data.execution,
    };
    this.sessions.set(data.sessionId, s);
    if (data.parentID) this.parentOf.set(data.sessionId, data.parentID);
  }

  // ---- Sessions ---------------------------------------------------------

  private sessionOf(data: Record<string, unknown>): SessionState | undefined {
    const sid = asString(data.sessionID);
    return sid ? this.sessions.get(sid) : undefined;
  }

  private getOrCreateSession(data: Record<string, unknown>, at: number): SessionState {
    const sid = asString(data.sessionID);
    if (!sid) throw new Error("event без sessionID");
    let s = this.sessions.get(sid);
    if (!s) {
      s = {
        sessionId: sid,
        tools: new Map(),
        steps: new Map(),
        retries: [],
        compactions: [],
        changes: [],
        files: new Map(),
        seq: 0,
        lastActivityAt: at,
      };
      this.sessions.set(sid, s);
      this.enforceSessionCap();
    }
    const dir =
      asString((data.location as Record<string, unknown> | undefined)?.directory) ??
      undefined;
    if (dir && !s.directory) s.directory = normalizePath(dir);
    s.lastActivityAt = at;
    return s;
  }

  private onSessionCreated(data: Record<string, unknown>, at: number): void {
    const s = this.getOrCreateSession(data, at);
    const parentID = asString(data.parentID);
    if (parentID) {
      this.parentOf.set(s.sessionId, parentID);
      s.parentID = parentID;
    }
    const title = asString(data.title);
    if (title) s.title = title;
    const agent = asString(data.agent);
    if (agent) s.agent = agent;
    const model = data.model as ModelRef | undefined;
    if (model && model.id) s.model = model;
    if (s.createdAt === undefined) s.createdAt = at;
  }

  private rootOf(sessionId: string): string | undefined {
    let current = sessionId;
    const seen = new Set<string>();
    while (this.parentOf.has(current) && !seen.has(current)) {
      seen.add(current);
      current = this.parentOf.get(current)!;
    }
    return current === sessionId ? undefined : current;
  }

  private enforceSessionCap(): void {
    const max = this.settings.maxSessions;
    if (this.sessions.size <= max) return;
    const sorted = [...this.sessions.values()].sort(
      (a, b) => (a.lastActivityAt ?? 0) - (b.lastActivityAt ?? 0),
    );
    let excess = this.sessions.size - max;
    for (const s of sorted) {
      if (excess <= 0) break;
      // Do not evict active sessions (with running tools).
      const hasRunning = [...s.tools.values()].some((t) => t.status === "running");
      if (hasRunning) continue;
      this.sessions.delete(s.sessionId);
      excess--;
    }
  }

  // ---- Tools ----------------------------------------------------

  private async onToolCalled(data: Record<string, unknown>, at: number): Promise<void> {
    const s = this.getOrCreateSession(data, at);
    const id = asString(data.id);
    if (!id) return;
    const existing = s.tools.get(id);
    if (existing) return; // duplicate event - ignore
    const input = (data.input ?? {}) as Record<string, unknown>;
    const paths = extractPaths(input);
    const { command, cwd } = extractCommand(input);
    const record: ToolRecord = {
      id,
      tool: this.pendingToolNames.get(`${s.sessionId}|${id}`) ?? "",
      status: "running",
      sessionId: s.sessionId,
      assistantMessageID: asString(data.assistantMessageID),
      rootSessionID: this.rootOf(s.sessionId),
      startedAt: at,
      windowStart: at,
      files: paths,
      command,
      cwd,
      input: sanitizeInput(input),
    };
    s.tools.set(id, record);
    this.trimTools(s);
  }

  private async onToolFinished(
    data: Record<string, unknown>,
    at: number,
    status: "success" | "error",
  ): Promise<void> {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.sessions.get(sid);
    const id = asString(data.id);
    if (!s || !id) return;
    const record = s.tools.get(id);
    if (!record) return;
    if (record.status !== "running") return; // repeat - ignore
    record.status = status;
    record.finishedAt = at;
    record.durationMs = Math.max(0, at - record.startedAt);
    record.windowEnd = at;
    if (status === "error") {
      const err = data.error as StructuredErrorInfo | undefined;
      if (err) record.error = { type: String(err.type ?? ""), message: String(err.message ?? ""), status: err.status, retryAfterMs: err.retryAfterMs };
    }
    const output = textFromContent(data.content);
    if (output) {
      const meta = data.metadata as Record<string, unknown> | undefined;
      const exit = meta ? asNumber(meta.exit) ?? asNumber(meta.exitCode) : undefined;
      if (exit !== undefined) record.exitCode = exit;
      const sliced = truncateOutput(redactText(output));
      record.outputSlice = sliced.text;
      record.outputTruncated = sliced.truncated;
    }
    // File changes of this tool.
    for (const absPath of record.files) {
      await this.processFileChange(s, absPath, at, { origin: "tool", toolRecord: record });
    }
    this.pendingBefore.delete(`${sid}|${id}`);
    this.pendingToolNames.delete(`${sid}|${id}`);
  }

  // ---- Model steps ----------------------------------------------------

  private onStepStarted(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    const mid = asString(data.assistantMessageID);
    if (!sid || !mid) return;
    const s = this.getOrCreateSession(data, at);
    // Если для этой сессии уже есть шаг без endedAt (предыдущий шаг не
    // завершён — например при смене модели внутри сессии или зависшей
    // генерации), помечаем его как interrupted, чтобы не терять события.
    for (const existing of s.steps.values()) {
      if (
        existing.assistantMessageID !== mid &&
        existing.endedAt === undefined &&
        !existing.error
      ) {
        existing.endedAt = at;
        existing.error = {
          type: "interrupted",
          message: "Прерван новым шагом (смена модели или зависшая генерация)",
        };
        existing.finish = "error";
      }
    }
    const started = asNumber(data.started) ?? at;
    const step: StepRecord = {
      assistantMessageID: mid,
      sessionId: sid,
      agent: asString(data.agent),
      model: data.model as ModelRef | undefined,
      startedAt: started,
    };
    s.steps.set(mid, step);
    this.trimSteps(s);
  }

  private onStepFirstToken(data: Record<string, unknown>, at: number): void {
    const s = this.sessionOf(data);
    const mid = asString(data.assistantMessageID);
    const step = s && mid ? s.steps.get(mid) : undefined;
    if (step && step.firstTokenAt === undefined) step.firstTokenAt = at;
  }

  private onStepEnded(data: Record<string, unknown>, at: number, failed = false): void {
    const sid = asString(data.sessionID);
    const mid = asString(data.assistantMessageID);
    if (!sid || !mid) return;
    // Lazy creation: the plugin may have joined mid-step (step.started missed).
    const s = this.getOrCreateSession(data, at);
    let step = s.steps.get(mid);
    if (!step) {
      step = { assistantMessageID: mid, sessionId: sid, startedAt: at };
      s.steps.set(mid, step);
      this.trimSteps(s);
    }
    step.endedAt = at;
    if (!failed) {
      const finish = asString(data.finish);
      if (finish) step.finish = finish;
    }
    const tokens = data.tokens as Parameters<typeof tokensFromUsage>[0] | undefined;
    if (tokens) step.tokens = tokensFromUsage(tokens);
    const cost = asNumber(data.cost);
    if (cost !== undefined) step.costUSD = cost;
    if (failed) {
      const err = data.error as StructuredErrorInfo | undefined;
      if (err) step.error = { type: String(err.type ?? ""), message: String(err.message ?? "") };
    }
    const files = data.files;
    if (Array.isArray(files)) {
      step.files = files.filter((f): f is string => typeof f === "string");
    }
  }

  private onReasoningStarted(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    const mid = asString(data.assistantMessageID);
    if (!sid || !mid) return;
    const s = this.getOrCreateSession(data, at);
    const step = s.steps.get(mid);
    if (step && step.reasoningStartedAt === undefined) step.reasoningStartedAt = at;
  }

  private onReasoningEnded(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    const mid = asString(data.assistantMessageID);
    if (!sid || !mid) return;
    const s = this.sessions.get(sid);
    const step = s?.steps.get(mid);
    if (step) step.reasoningEndedAt = at;
  }

  private onUsageUpdated(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.getOrCreateSession(data, at);
    const tokens = data.tokens as Parameters<typeof tokensFromUsage>[0] | undefined;
    s.usage = {
      costUSD: asNumber(data.cost) ?? 0,
      tokens: tokens ? tokensFromUsage(tokens) : { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      at,
    };
  }

  private onRetry(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.getOrCreateSession(data, at);
    const err = data.error as StructuredErrorInfo | undefined;
    s.retries.push({
      assistantMessageID: asString(data.assistantMessageID),
      attempt: asNumber(data.attempt) ?? 0,
      at: asNumber(data.at) ?? at,
      error: err
        ? { type: String(err.type ?? ""), message: String(err.message ?? ""), status: err.status, retryAfterMs: err.retryAfterMs }
        : { type: "unknown", message: "" },
    });
    if (s.retries.length > MAX_RETRIES) s.retries.splice(0, s.retries.length - MAX_RETRIES);
  }

  private onCompactionStarted(data: Record<string, unknown>, at: number): void {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.getOrCreateSession(data, at);
    s.compactions.push({ startedAt: at, reason: asString(data.reason) });
  }

  private onCompactionEnded(data: Record<string, unknown>, at: number, failed: boolean): void {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.getOrCreateSession(data, at);
    const last = [...s.compactions].reverse().find((c) => c.endedAt === undefined);
    if (!last) return;
    last.endedAt = at;
    last.failed = failed;
    const reason = asString(data.reason);
    if (reason) last.reason = reason;
    const tokens = data.tokens as Parameters<typeof tokensFromUsage>[0] | undefined;
    if (tokens) last.tokens = tokensFromUsage(tokens);
    const cost = asNumber(data.cost);
    if (cost !== undefined) last.costUSD = cost;
  }

  private onExecution(data: Record<string, unknown>, at: number, status: "running" | "succeeded" | "failed" | "interrupted"): void {
    const sid = asString(data.sessionID);
    if (!sid) return;
    const s = this.getOrCreateSession(data, at);
    if (!s.execution) s.execution = {};
    if (status === "running") s.execution.startedAt = at;
    else {
      s.execution.endedAt = at;
      s.execution.status = status;
    }
  }

  private onIdle(data: Record<string, unknown>, at: number): void {
    const s = this.sessionOf(data);
    if (s) s.lastActivityAt = at;
  }

  private onModelSelected(data: Record<string, unknown>): void {
    const s = this.sessionOf(data);
    if (!s) return;
    const model = (data.model ?? data.modelRef) as ModelRef | undefined;
    if (model && model.id) s.model = model;
  }

  private onAgentSelected(data: Record<string, unknown>): void {
    const s = this.sessionOf(data);
    if (!s) return;
    const agent = asString(data.agent);
    if (agent) s.agent = agent;
  }

  // ---- File changes ---------------------------------------------

  private async onFilesystemChanged(data: Record<string, unknown>, at: number): Promise<void> {
    const file = asString(data.file);
    const kind = asString(data.event);
    if (!file || !kind) return;
    const absPath = normalizePath(file);
    const fsKind = kind === "add" || kind === "change" || kind === "unlink" ? kind : undefined;
    await this.handleExternalFileEvent(absPath, fsKind);
  }

  /**
   * Single entry point for external file events (server-side filesystem.changed
   * and the own file system observer). Per-path concurrency guard: a repeated
   * event during processing is skipped (the observer debounces and will
   * return later).
   */
  private async handleExternalFileEvent(absPath: string, fsKind?: "add" | "change" | "unlink"): Promise<void> {
    if (this.processingPaths.has(absPath)) return;
    this.processingPaths.add(absPath);
    try {
      const at = this.services.now();
      const s =
        this.findSessionForPath(absPath) ??
        this.getOrCreateSession({ sessionID: this.fsSessionKey(absPath) }, at);
      // Attribution: if the session has an open terminal tool window -
      // the change belongs to the agent (origin=terminal), otherwise external.
      const shell = this.findActiveShellWindow(s, at);
      const origin: Origin = shell ? "terminal" : "external";
      const originDetail = shell
        ? { tool: shell.tool || "shell", callId: shell.id, sessionId: s.sessionId }
        : undefined;
      await this.processFileChange(s, absPath, at, { origin, fsKind, originDetail });
    } finally {
      this.processingPaths.delete(absPath);
    }
  }

  /** Active (or just finished ≤1.5s) terminal tool window. */
  private findActiveShellWindow(s: SessionState, at: number): ToolRecord | undefined {
    for (const t of s.tools.values()) {
      if (!t.command) continue;
      if (t.status === "running") {
        if ((t.windowStart ?? t.startedAt) <= at + TOOL_DEDUP_WINDOW_MS) return t;
        continue;
      }
      if (typeof t.windowEnd === "number" && at >= t.windowEnd && at - t.windowEnd <= TOOL_DEDUP_WINDOW_MS) {
        return t;
      }
    }
    return undefined;
  }

  noteExternalFileChange(file: string): void {
    void this.handleExternalFileEvent(normalizePath(file), undefined);
  }

  /** "Session" key for file events without an explicit session (deterministic). */
  private fsSessionKey(absPath: string): string {
    return `fs:${absPath}`;
  }

  private findSessionForPath(absPath: string): SessionState | undefined {
    // The session where this path was already seen, or a session with a
    // matching project directory. Otherwise - undefined (create an fs "session").
    let best: SessionState | undefined;
    for (const s of this.sessions.values()) {
      if (s.sessionId.startsWith("fs:")) continue;
      if (s.files.has(absPath)) return s;
      if (s.directory && absPath.startsWith(s.directory + "/")) {
        if (!best || (s.lastActivityAt ?? 0) > (best.lastActivityAt ?? 0)) best = s;
      }
    }
    return best;
  }

  private relPath(s: SessionState, absPath: string): string {
    if (s.directory) {
      const rel = relativeTo(s.directory, absPath);
      if (rel !== null) return rel;
    }
    return absPath;
  }

  /** Reverse mapping: record path (relative/absolute) → cache key. */
  private resolveRecordPath(dir: string | undefined, path: string): string {
    const norm = normalizePath(path);
    if (/^[A-Za-z]:\//.test(norm) || norm.startsWith("/")) return norm;
    if (dir) return `${normalizePath(dir)}/${norm}`;
    return norm;
  }

  private isCoveredByToolWindow(s: SessionState, absPath: string, at: number): boolean {
    for (const t of s.tools.values()) {
      if (!t.files.some((f) => normalizePath(f) === absPath)) continue;
      if (t.status === "running") return true;
      if (typeof t.windowEnd === "number" && at >= t.windowEnd && at - t.windowEnd <= TOOL_DEDUP_WINDOW_MS) {
        return true;
      }
    }
    return false;
  }

  /**
   * Single entry point for processing a file change.
   * origin=tool - call from onToolFinished (exact before from hook/cache);
   * origin=external - filesystem.changed event.
   */
  private async processFileChange(
    s: SessionState,
    absPath: string,
    at: number,
    opts: {
      origin: Origin;
      toolRecord?: ToolRecord;
      fsKind?: "add" | "change" | "unlink";
      originDetail?: ChangeRecord["originDetail"];
    },
  ): Promise<void> {
    const rel = this.relPath(s, absPath);
    if (isIgnoredPath(rel)) return;

    // Deduplication: an FS event inside a tool window is covered by the tool record.
    if (opts.origin !== "tool" && this.isCoveredByToolWindow(s, absPath, at)) return;

    const secret = isSecretPath(absPath);
    const read = await this.services.readFile(absPath);
    const prev = s.files.get(absPath);

    // Secret files: the record exists, content is neither stored nor cached.
    if (secret) {
      const status: ChangeRecord["status"] = read.exists ? (prev?.exists === false ? "created" : prev ? "modified" : "created") : "deleted";
      this.pushChange(s, {
        path: rel,
        at,
        status,
        origin: opts.origin,
        originDetail: this.originDetail(opts.toolRecord),
        added: 0,
        removed: 0,
        note: "секретный файл — содержимое не сохраняется",
      });
      s.files.set(absPath, { path: absPath, size: read.size ?? 0, at, exists: read.exists });
      return;
    }

    const binaryExt = isBinaryExt(absPath);
    const content = read.exists ? read.content : undefined;
    const binary = binaryExt || (content !== undefined && content.includes("\0"));

    // No previous state and no file - nothing to record.
    if (!read.exists && !prev?.exists) return;

    // File appearance branch: check the rename heuristic.
    if (read.exists && (!prev || !prev.exists)) {
      const renamed = this.tryMatchRename(s, absPath, rel, content, at);
      if (renamed) return;
    }

    // Before-state: hook (tool) → snapshot cache → unknown.
    let before: string | undefined;
    if (opts.origin === "tool" && opts.toolRecord) {
      const pending = this.pendingBefore.get(`${s.sessionId}|${opts.toolRecord.id}`);
      if (pending) before = pending.content;
    }
    if (before === undefined && prev?.content !== undefined) before = prev.content;

    const beforeKnown = before !== undefined;
    let status: ChangeRecord["status"];
    let note: string | undefined;
    if (!read.exists) {
      status = "deleted";
    } else if (!beforeKnown) {
      // No previous state: status by event type/tool hint.
      const hasOldString =
        opts.origin === "tool" &&
        typeof opts.toolRecord?.input?.oldString === "string";
      // External event from the FS observer without a type: the file was not
      // observed - treat as an appearance (honest note in note).
      const unknownKindAppearance =
        opts.origin === "external" && opts.fsKind === undefined && !prev;
      if (opts.fsKind === "add" || unknownKindAppearance || (opts.origin === "tool" && !hasOldString)) {
        status = "created";
        if (opts.origin === "tool") note = "предыдущее состояние не зафиксировано";
        else if (opts.fsKind === undefined)
          note = "предыдущее состояние неизвестно (файл не наблюдался до этого события)";
      } else {
        status = "modified";
        note = "предыдущее состояние неизвестно (файл не наблюдался до этого события)";
      }
    } else {
      if (before === content) {
        // Content unchanged - no record, but refresh the cache (otherwise
        // the next external event will have no before).
        this.updateSnapshot(s, absPath, read, content, binary, at);
        return;
      }
      status = before === "" ? "created" : "modified";
    }

    // Compute diff.
    let added = 0;
    let removed = 0;
    let truncated = false;
    let beforeOut: string | undefined;
    let afterOut: string | undefined;
    if (!binary) {
      if (before !== undefined && read.exists) {
        const d = diffText(before, content ?? "", {
          context: this.settings.diffContext,
          maxLines: this.settings.maxDiffLines,
          maxBytes: this.settings.maxContentBytes * 4,
        });
        added = d.added;
        removed = d.removed;
        truncated = d.truncated || d.binary;
      } else if (read.exists) {
        // Creation only: count the after lines.
        added = (content ?? "").split("\n").filter((l, i, arr) => !(i === arr.length - 1 && l === "")).length;
      } else if (before !== undefined) {
        removed = before.split("\n").filter((l, i, arr) => !(i === arr.length - 1 && l === "")).length;
      }
      // Store content subject to the threshold.
      const cap = this.settings.maxContentBytes;
      if (before !== undefined && Buffer.byteLength(before, "utf8") <= cap) beforeOut = before;
      else if (before !== undefined) truncated = true;
      if (content !== undefined && Buffer.byteLength(content, "utf8") <= cap) afterOut = content;
      else if (content !== undefined) truncated = true;
    }

    // Replace the imprecise FS record with the exact tool record (late called).
    if (opts.origin === "tool" && opts.toolRecord) {
      this.supersedeFsRecord(s, absPath, at, opts.toolRecord);
    }

    // Terminal origin is a heuristic (time-window correlation), not a
    // confirmation by the command itself - mark it explicitly.
    if (opts.origin === "terminal") {
      const heuristicNote = "эвристическая атрибуция: изменение в окне выполнения терминальной команды";
      note = note ? `${note}; ${heuristicNote}` : heuristicNote;
    }

    this.pushChange(s, {
      path: rel,
      at,
      status,
      origin: opts.origin,
      originDetail: opts.originDetail ?? this.originDetail(opts.toolRecord),
      before: beforeOut,
      after: afterOut,
      added,
      removed,
      truncated: truncated || undefined,
      binary: binary || undefined,
      note,
    });

    // Update the snapshot cache.
    this.updateSnapshot(s, absPath, read, content, binary, at);

    // Track deletions for the rename heuristic.
    if (!read.exists && before !== undefined) {
      this.recentUnlinks.set(absPath, { content: before, at });
      if (this.recentUnlinks.size > MAX_RECENT_UNLINKS) {
        const firstKey = this.recentUnlinks.keys().next().value;
        if (firstKey !== undefined) this.recentUnlinks.delete(firstKey);
      }
    }
  }

  /** Heuristic: unlink + add with identical content → rename. */
  private tryMatchRename(
    s: SessionState,
    absPath: string,
    rel: string,
    content: string | undefined,
    at: number,
  ): boolean {
    if (content === undefined) return false;
    for (const [oldPath, entry] of this.recentUnlinks) {
      if (at - entry.at > RENAME_TTL_MS) {
        this.recentUnlinks.delete(oldPath);
        continue;
      }
      if (entry.content !== content) continue;
      // Find the last deleted record for oldPath and mark it renamed.
      const oldRel = this.relPath(s, oldPath);
      for (let i = s.changes.length - 1; i >= 0; i--) {
        const ch = s.changes[i]!;
        if (ch.path === oldRel && ch.status === "deleted") {
          ch.status = "renamed";
          ch.note = `вероятное переименование (эвристика: совпадение содержимого): ${oldRel} → ${rel}`;
          break;
        }
      }
      this.recentUnlinks.delete(oldPath);
      // Cache: old path gone, new one appeared.
      const oldSnapshot = s.files.get(oldPath);
      if (oldSnapshot) oldSnapshot.exists = false;
      s.files.set(absPath, {
        path: absPath,
        content: content.length <= this.settings.maxContentBytes ? content : undefined,
        size: content.length,
        at,
        exists: true,
      });
      return true;
    }
    return false;
  }

  /** An exact tool record replaces the imprecise FS record of the same window. */
  private supersedeFsRecord(s: SessionState, absPath: string, at: number, toolRecord: ToolRecord): void {
    const rel = this.relPath(s, absPath);
    const since = (toolRecord.startedAt ?? at) - TOOL_SUPERSEDE_WINDOW_MS;
    for (let i = s.changes.length - 1; i >= 0; i--) {
      const ch = s.changes[i]!;
      if (ch.path !== rel) continue;
      if (ch.origin === "tool") break;
      if (ch.at < since) break; // old record - does not belong to the window
      // The FS record may have preceded tool.called: merge into one (in favor of tool).
      ch.origin = "tool";
      ch.note = "событие файловой системы объединено с записью инструмента";
      break;
    }
  }

  private originDetail(toolRecord: ToolRecord | undefined): ChangeRecord["originDetail"] {
    if (!toolRecord) return undefined;
    return {
      tool: toolRecord.tool || "instrument",
      callId: toolRecord.id,
      sessionId: toolRecord.sessionId,
    };
  }

  private pushChange(s: SessionState, partial: Omit<ChangeRecord, "id" | "seq">): void {
    s.seq += 1;
    const record: ChangeRecord = {
      id: `${s.sessionId}:${s.seq}`,
      seq: s.seq,
      ...partial,
    };
    s.changes.push(record);
    const max = this.settings.maxChangesPerSession;
    while (s.changes.length > max) s.changes.shift();
  }

  private trimTools(s: SessionState): void {
    const max = this.settings.maxToolsPerSession;
    while (s.tools.size > max) {
      // Remove the oldest finished one; running ones are left alone.
      let victim: string | undefined;
      for (const [id, t] of s.tools) {
        if (t.status !== "running") {
          victim = id;
          break;
        }
      }
      if (!victim) return;
      s.tools.delete(victim);
    }
  }

  private trimSteps(s: SessionState): void {
    const max = this.settings.maxStepsPerSession;
    while (s.steps.size > max) {
      const firstKey = s.steps.keys().next().value;
      if (firstKey === undefined) return;
      s.steps.delete(firstKey);
    }
  }

  private updateSnapshot(
    s: SessionState,
    absPath: string,
    read: { exists: boolean; content?: string; size?: number },
    content: string | undefined,
    binary: boolean,
    at: number,
  ): void {
    const snapshot: FileSnapshot = {
      path: absPath,
      content: binary || content === undefined ? undefined : content.length <= this.settings.maxContentBytes ? content : undefined,
      size: read.size ?? (content?.length ?? 0),
      at,
      exists: read.exists,
    };
    s.files.set(absPath, snapshot);
    this.enforceCacheCap(s);
  }

  private enforceCacheCap(s: SessionState): void {
    while (s.files.size > MAX_CACHE_ENTRIES) {
      let oldest: string | undefined;
      let oldestAt = Infinity;
      for (const [path, snap] of s.files) {
        if (snap.at < oldestAt) {
          oldestAt = snap.at;
          oldest = path;
        }
      }
      if (!oldest) return;
      s.files.delete(oldest);
    }
  }
}

export function createCollector(services: CollectorServices, options?: CollectorOptions): Collector {
  return new CollectorImpl(services, options);
}