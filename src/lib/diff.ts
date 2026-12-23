// Diff engine: line-based LCS with limits, unified patch.
// Pure functions, deterministic output.

export interface DiffLine {
  type: "context" | "add" | "del";
  text: string;
  /** 1-based line number in the old version (context/del). */
  oldNo?: number;
  /** 1-based line number in the new version (context/add). */
  newNo?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface DiffResult {
  equal: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
  /** Diff truncated due to a size threshold or exhausted LCS budget. */
  truncated: boolean;
  /** Binary content: line diff was not performed. */
  binary: boolean;
  status: "created" | "deleted" | "modified";
  beforeLines: number;
  afterLines: number;
}

export interface DiffOptions {
  /** Context lines around changes (default 3). */
  context?: number;
  /** Max lines in a file for full diff (default 20000). */
  maxLines?: number;
  /** Max bytes in a file for full diff (default 1,000,000). */
  maxBytes?: number;
  /** LCS DP-table cell budget (default 4,000,000). */
  maxCells?: number;
}

type OpType = "eq" | "del" | "ins";

/** One line operation: eq - pair (a,b), del - old line a, ins - new line b. */
interface Op {
  type: OpType;
  /** 0-based index in old (eq/del). */
  a?: number;
  /** 0-based index in new (eq/ins). */
  b?: number;
}

interface LcsCode {
  op: OpType;
  /** Range in old (eq/del), relative to the middle section. */
  oldStart: number;
  oldEnd: number;
  /** Range in new (eq/ins), relative to the middle section. */
  newStart: number;
  newEnd: number;
}

const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_LINES = 20_000;
const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_CELLS = 4_000_000;

function hasNul(sample: string): boolean {
  const n = Math.min(sample.length, 8192);
  for (let i = 0; i < n; i++) {
    if (sample.charCodeAt(i) === 0) return true;
  }
  return false;
}

function normalizeNewlines(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replace(/\r\n?/g, "\n");
}

/** Splits into lines; a trailing newline does not produce an empty last line. */
function toLines(content: string): string[] {
  if (content === "") return [];
  const norm = normalizeNewlines(content);
  if (norm.endsWith("\n")) return norm.slice(0, -1).split("\n");
  return norm.split("\n");
}

/**
 * LCS codes for two string arrays with a cell budget.
 * When the budget is exceeded - blocks "delete all old / insert all new".
 */
function lcsCodes(a: string[], b: string[], maxCells: number): { codes: LcsCode[]; truncated: boolean } {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return { codes: [], truncated: false };
  if (n === 0) return { codes: [{ op: "ins", oldStart: 0, oldEnd: 0, newStart: 0, newEnd: m }], truncated: false };
  if (m === 0) return { codes: [{ op: "del", oldStart: 0, oldEnd: n, newStart: 0, newEnd: 0 }], truncated: false };
  if (n * m > maxCells) {
    return {
      codes: [
        { op: "del", oldStart: 0, oldEnd: n, newStart: 0, newEnd: 0 },
        { op: "ins", oldStart: 0, oldEnd: 0, newStart: 0, newEnd: m },
      ],
      truncated: true,
    };
  }
  // dp[i][j] - length of LCS a[i..], b[j..]
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const next = dp[i + 1]!;
    const ai = a[i]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = ai === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  const codes: LcsCode[] = [];
  const push = (op: OpType, os: number, oe: number, ns: number, ne: number) => {
    const last = codes[codes.length - 1];
    if (last && last.op === op && last.oldEnd === os && last.newEnd === ns) {
      last.oldEnd = oe;
      last.newEnd = ne;
      return;
    }
    codes.push({ op, oldStart: os, oldEnd: oe, newStart: ns, newEnd: ne });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push("eq", i, i + 1, j, j + 1);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      push("del", i, i + 1, j, j);
      i++;
    } else {
      push("ins", i, i, j, j + 1);
      j++;
    }
  }
  while (i < n) {
    push("del", i, i + 1, j, j);
    i++;
  }
  while (j < m) {
    push("ins", i, i, j, j + 1);
    j++;
  }
  return { codes, truncated: false };
}

function emptyResult(
  status: DiffResult["status"],
  beforeLines: number,
  afterLines: number,
  extra?: Partial<DiffResult>,
): DiffResult {
  return {
    equal: true,
    added: 0,
    removed: 0,
    hunks: [],
    truncated: false,
    binary: false,
    status,
    beforeLines,
    afterLines,
    ...extra,
  };
}

export function diffText(before: string, after: string, options: DiffOptions = {}): DiffResult {
  const context = options.context ?? DEFAULT_CONTEXT;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxCells = options.maxCells ?? DEFAULT_MAX_CELLS;

  const status: DiffResult["status"] =
    before === "" && after !== "" ? "created" : before !== "" && after === "" ? "deleted" : "modified";

  if (hasNul(before) || hasNul(after)) {
    return emptyResult(status, toLines(before).length, toLines(after).length, {
      equal: false,
      binary: true,
    });
  }

  const linesA = toLines(before);
  const linesB = toLines(after);
  const beforeLines = linesA.length;
  const afterLines = linesB.length;

  if (before === after) return emptyResult("modified", beforeLines, afterLines);

  // Size threshold: cheap counting via common prefix/suffix.
  if (
    beforeLines > maxLines ||
    afterLines > maxLines ||
    Buffer.byteLength(before, "utf8") > maxBytes ||
    Buffer.byteLength(after, "utf8") > maxBytes
  ) {
    let p = 0;
    const minLen = Math.min(beforeLines, afterLines);
    while (p < minLen && linesA[p] === linesB[p]) p++;
    let s = 0;
    while (s < minLen - p && linesA[beforeLines - 1 - s] === linesB[afterLines - 1 - s]) s++;
    const added = Math.max(0, afterLines - p - s);
    const removed = Math.max(0, beforeLines - p - s);
    return emptyResult(status, beforeLines, afterLines, {
      equal: added === 0 && removed === 0,
      added,
      removed,
      truncated: true,
    });
  }

  // Common prefix/suffix outside LCS.
  let prefix = 0;
  const minLen = Math.min(beforeLines, afterLines);
  while (prefix < minLen && linesA[prefix] === linesB[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && linesA[beforeLines - 1 - suffix] === linesB[afterLines - 1 - suffix]) {
    suffix++;
  }
  const midA = linesA.slice(prefix, beforeLines - suffix);
  const midB = linesB.slice(prefix, afterLines - suffix);

  const { codes, truncated } = lcsCodes(midA, midB, maxCells);

  // Full operation list for both files.
  const ops: Op[] = [];
  for (let k = 0; k < prefix; k++) ops.push({ type: "eq", a: k, b: k });
  for (const c of codes) {
    if (c.op === "eq") {
      for (let k = 0; k < c.oldEnd - c.oldStart; k++) {
        ops.push({ type: "eq", a: prefix + c.oldStart + k, b: prefix + c.newStart + k });
      }
    } else if (c.op === "del") {
      for (let k = 0; k < c.oldEnd - c.oldStart; k++) {
        ops.push({ type: "del", a: prefix + c.oldStart + k });
      }
    } else {
      for (let k = 0; k < c.newEnd - c.newStart; k++) {
        ops.push({ type: "ins", b: prefix + c.newStart + k });
      }
    }
  }
  for (let k = 0; k < suffix; k++) {
    ops.push({ type: "eq", a: beforeLines - suffix + k, b: afterLines - suffix + k });
  }

  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.type === "ins") added++;
    else if (o.type === "del") removed++;
  }

  if (added === 0 && removed === 0) return emptyResult("modified", beforeLines, afterLines, { truncated });

  // Group changes: gap between neighboring changes <= 2*context → one hunk.
  const changePositions: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]!.type !== "eq") changePositions.push(k);
  }
  const groups: number[][] = [];
  let current: number[] = [];
  let lastChange = -1;
  for (const ci of changePositions) {
    if (current.length === 0) {
      current = [ci];
    } else if (ci - lastChange - 1 <= 2 * context) {
      current.push(ci);
    } else {
      groups.push(current);
      current = [ci];
    }
    lastChange = ci;
  }
  if (current.length > 0) groups.push(current);

  const hunks: DiffHunk[] = [];
  for (const group of groups) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length, last + 1 + context);

    const lines: DiffLine[] = [];
    let oldCount = 0;
    let newCount = 0;
    for (let k = start; k < end; k++) {
      const o = ops[k]!;
      if (o.type === "eq") {
        lines.push({ type: "context", text: linesA[o.a!], oldNo: o.a! + 1, newNo: o.b! + 1 });
        oldCount++;
        newCount++;
      } else if (o.type === "del") {
        lines.push({ type: "del", text: linesA[o.a!], oldNo: o.a! + 1 });
        oldCount++;
      } else {
        lines.push({ type: "add", text: linesB[o.b!], newNo: o.b! + 1 });
        newCount++;
      }
    }
    // Displayed starts: first line in the range; for an empty side -
    // anchor line position (0-based), as in standard unified diff.
    const firstOldLine = lines.find((l) => l.oldNo !== undefined);
    const firstNewLine = lines.find((l) => l.newNo !== undefined);
    const oldStartDisp =
      oldCount === 0 ? (first > 0 ? ops[first - 1]!.a ?? 0 : 0) : firstOldLine!.oldNo!;
    const newStartDisp =
      newCount === 0 ? (start > 0 ? ops[start - 1]!.b ?? 0 : 0) : firstNewLine!.newNo!;

    const oldLenStr = oldCount === 1 ? "" : `,${oldCount}`;
    const newLenStr = newCount === 1 ? "" : `,${newCount}`;
    hunks.push({
      oldStart: oldStartDisp,
      oldLines: oldCount,
      newStart: newStartDisp,
      newLines: newCount,
      header: `@@ -${oldStartDisp}${oldLenStr} +${newStartDisp}${newLenStr} @@`,
      lines,
    });
  }

  return {
    equal: false,
    added,
    removed,
    hunks,
    truncated,
    binary: false,
    status,
    beforeLines,
    afterLines,
  };
}

export function unifiedDiff(
  filePath: string,
  before: string,
  after: string,
  options: DiffOptions = {},
): { patch: string; result: DiffResult } {
  const result = diffText(before, after, options);
  if (result.equal || result.binary || result.hunks.length === 0) {
    return { patch: "", result };
  }
  const path = filePath || "file";
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of result.hunks) {
    out.push(h.header);
    for (const l of h.lines) {
      if (l.type === "context") out.push(` ${l.text}`);
      else if (l.type === "add") out.push(`+${l.text}`);
      else out.push(`-${l.text}`);
    }
  }
  return { patch: out.join("\n") + "\n", result };
}