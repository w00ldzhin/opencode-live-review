// Common data types for the observer.
// Types only: no runtime imports from this module.
// Syntax compatible with Node type stripping (no enum/namespace).

export type Origin = "tool" | "terminal" | "external" | "unknown";

export type ChangeStatus = "created" | "modified" | "deleted" | "renamed";

export interface TokensInfo {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface StructuredErrorInfo {
  type: string;
  message: string;
  status?: number;
  retryAfterMs?: number;
}

export type ToolStatus = "running" | "success" | "error";

export interface ToolRecord {
  id: string;
  tool: string;
  status: ToolStatus;
  sessionId: string;
  assistantMessageID?: string;
  /** Root session if the call was made by a subagent. */
  rootSessionID?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  /** Input data slice (no secrets, truncated). */
  input?: Record<string, unknown>;
  /** Command and working directory (bash/shell, etc.). */
  command?: string;
  cwd?: string;
  exitCode?: number;
  error?: StructuredErrorInfo;
  /** Touched paths (relative to the project root). */
  files: string[];
  /** Truncated redacted slice of the result. */
  outputSlice?: string;
  outputTruncated?: boolean;
  /** Execution window for correlating file events. */
  windowStart?: number;
  windowEnd?: number;
}

export interface StepRecord {
  assistantMessageID: string;
  sessionId: string;
  agent?: string;
  model?: ModelRef;
  startedAt: number;
  /** Время события first-token (реальный первый токен модели, включая reasoning). */
  firstTokenAt?: number;
  endedAt?: number;
  finish?: string;
  tokens?: TokensInfo;
  costUSD?: number;
  files?: string[];
  error?: StructuredErrorInfo;
  /** Интервал reasoning (思考): начало и конец события reasoning.started/ended. */
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
}

export interface RetryRecord {
  assistantMessageID?: string;
  attempt: number;
  at: number;
  error: StructuredErrorInfo;
}

export interface CompactionRecord {
  startedAt: number;
  endedAt?: number;
  reason?: string;
  tokens?: TokensInfo;
  costUSD?: number;
  failed?: boolean;
}

export interface ChangeRecord {
  id: string;
  seq: number;
  path: string;
  at: number;
  status: ChangeStatus;
  origin: Origin;
  originDetail?: {
    tool: string;
    callId: string;
    sessionId: string;
  };
  before?: string;
  after?: string;
  added: number;
  removed: number;
  truncated?: boolean;
  binary?: boolean;
  note?: string;
}

export interface FileSnapshot {
  path: string;
  /** undefined - content is not cached (too large/binary). */
  content?: string;
  size: number;
  at: number;
  exists: boolean;
}

export interface SessionInfo {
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
}

export interface SessionState extends SessionInfo {
  tools: Map<string, ToolRecord>;
  steps: Map<string, StepRecord>;
  usage?: { costUSD: number; tokens: TokensInfo; at: number };
  retries: RetryRecord[];
  compactions: CompactionRecord[];
  changes: ChangeRecord[];
  files: Map<string, FileSnapshot>;
  /** Monotonic per-session record counter. */
  seq: number;
  execution?: {
    startedAt?: number;
    endedAt?: number;
    status?: "running" | "succeeded" | "failed" | "interrupted";
  };
}

export interface Settings {
  /** Collect and store history. */
  historyEnabled: boolean;
  /** Max change records per session. */
  maxChangesPerSession: number;
  /** Max tools per session kept in memory. */
  maxToolsPerSession: number;
  /** Max model steps per session. */
  maxStepsPerSession: number;
  /** Threshold for storing file content in ChangeRecord, bytes. */
  maxContentBytes: number;
  /** Threshold for full diff, lines. */
  maxDiffLines: number;
  /** Context lines in the diff. */
  diffContext: number;
  /** Max stored sessions in the index. */
  maxSessions: number;
  /** Сохранённая высота первой панели splitPane в Performance → Запросы (точки). */
  perfSplitPaneSize?: number;
}

export const DEFAULT_SETTINGS: Settings = {
  historyEnabled: true,
  maxChangesPerSession: 500,
  maxToolsPerSession: 500,
  maxStepsPerSession: 500,
  maxContentBytes: 262144,
  maxDiffLines: 20000,
  diffContext: 3,
  maxSessions: 20,
};

export function emptyTokens(): TokensInfo {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addTokens(a: TokensInfo, b: Partial<TokensInfo>): TokensInfo {
  return {
    input: a.input + (b.input ?? 0),
    output: a.output + (b.output ?? 0),
    reasoning: a.reasoning + (b.reasoning ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
  };
}

export function tokensFromUsage(usage: {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}): TokensInfo {
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    reasoning: usage.reasoning ?? 0,
    cacheRead: usage.cache?.read ?? 0,
    cacheWrite: usage.cache?.write ?? 0,
  };
}