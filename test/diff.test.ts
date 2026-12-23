import { test } from "node:test";
import assert from "node:assert/strict";
import { diffText, unifiedDiff } from "../src/lib/diff.ts";

test("identical files - no changes", () => {
  const text = "alpha\nbeta\ngamma\n";
  const r = diffText(text, text);
  assert.equal(r.equal, true);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 0);
  assert.equal(r.hunks.length, 0);
});

test("adding a line in the middle", () => {
  const before = "alpha\nbeta\ngamma\n";
  const after = "alpha\nbeta\ndelta\ngamma\n";
  const r = diffText(before, after);
  assert.equal(r.equal, false);
  assert.equal(r.added, 1);
  assert.equal(r.removed, 0);
  assert.equal(r.hunks.length, 1);
  const h = r.hunks[0]!;
  const adds = h.lines.filter((l) => l.type === "add");
  assert.equal(adds.length, 1);
  assert.equal(adds[0]!.text, "delta");
  assert.equal(adds[0]!.newNo, 3);
  // context: 3 lines before and after
  const ctxBefore = h.lines.filter((l) => l.type === "context" && (l.oldNo ?? 0) < 3);
  assert.ok(ctxBefore.length >= 2);
});

test("deleting a line", () => {
  const before = "alpha\nbeta\ngamma\n";
  const after = "alpha\ngamma\n";
  const r = diffText(before, after);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 1);
  const dels = r.hunks[0]!.lines.filter((l) => l.type === "del");
  assert.equal(dels.length, 1);
  assert.equal(dels[0]!.text, "beta");
  assert.equal(dels[0]!.oldNo, 2);
});

test("replacing a line = delete + add", () => {
  const before = "one\ntwo\nthree\n";
  const after = "one\n2\nthree\n";
  const r = diffText(before, after);
  assert.equal(r.added, 1);
  assert.equal(r.removed, 1);
});

test("two distant changes - two hunks", () => {
  const before = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n") + "\n";
  const lines = before.split("\n");
  lines[2] = "CHANGED-A";
  lines[25] = "CHANGED-B";
  const after = lines.join("\n");
  const r = diffText(before, after);
  assert.equal(r.hunks.length, 2);
  assert.equal(r.added, 2);
  assert.equal(r.removed, 2);
});

test("nearby changes merge into one hunk", () => {
  const before = "a\nb\nc\nd\ne\nf\ng\n";
  const after = "A\nb\nc\nd\ne\nF\ng\n";
  const r = diffText(before, after, { context: 3 });
  // changes at lines 1 and 6, context 3 → intervals overlap
  assert.equal(r.hunks.length, 1);
});

test("empty before - everything added", () => {
  const r = diffText("", "new line\n");
  assert.equal(r.equal, false);
  assert.equal(r.added, 1);
  assert.equal(r.removed, 0);
  assert.equal(r.status, "created");
});

test("empty after - everything removed", () => {
  const r = diffText("old line\n", "");
  assert.equal(r.added, 0);
  assert.equal(r.removed, 1);
  assert.equal(r.status, "deleted");
});

test("status: modified for a partial change", () => {
  const r = diffText("a\nb\n", "a\nB\n");
  assert.equal(r.status, "modified");
});

test("CRLF and LF are equivalent (newline normalization)", () => {
  const before = "alpha\r\nbeta\r\ngamma\r\n";
  const after = "alpha\nbeta\ngamma\n";
  const r = diffText(before, after);
  assert.equal(r.equal, true);
});

test("missing trailing newline does not create a false change", () => {
  const r = diffText("a\nb", "a\nb\n");
  assert.equal(r.equal, true);
});

test("full file replacement without common prefix/suffix", () => {
  const before = "x1\nx2\nx3\n";
  const after = "y1\ny2\ny3\n";
  const r = diffText(before, after);
  assert.equal(r.added, 3);
  assert.equal(r.removed, 3);
});

test("binary file detected by NUL byte", () => {
  const before = "text\x00binary";
  const after = "text\x00binary2";
  const r = diffText(before, after);
  assert.equal(r.binary, true);
  assert.equal(r.hunks.length, 0);
});

test("truncate: exceeding maxLines gives a marker without full diff", () => {
  const big = Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n");
  const r = diffText(big, big + "\nextra", { maxLines: 50 });
  assert.equal(r.truncated, true);
  assert.equal(r.hunks.length, 0);
  // counters are still counted
  assert.ok(r.added >= 1);
});

test("universal patch contains file headers and @@ blocks", () => {
  const before = "alpha\nbeta\n";
  const after = "alpha\nbeta\ngamma\n";
  const { patch, result } = unifiedDiff("src/app.ts", before, after);
  assert.ok(patch.includes("--- a/src/app.ts"));
  assert.ok(patch.includes("+++ b/src/app.ts"));
  assert.match(patch, /@@ -\d+(,\d+)? \+\d+(,\d+)? @@/);
  assert.ok(patch.includes("+gamma"));
  assert.equal(result.added, 1);
});

test("empty files: equal", () => {
  const r = diffText("", "");
  assert.equal(r.equal, true);
  assert.equal(r.status, "modified");
});

test("line numbers in hunks are correct", () => {
  const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
  const after = "1\n2\n3\n4\n5\nX\n6\n7\n8\n9\n10\n";
  const r = diffText(before, after, { context: 2 });
  const h = r.hunks[0]!;
  // change at position 6 (1-based) in after
  assert.equal(h.newStart, 4); // 6 - context(2)
  assert.equal(h.oldStart, 4);
  const addLine = h.lines.find((l) => l.type === "add");
  assert.equal(addLine?.newNo, 6);
});

test("determinism: same input - same output", () => {
  const before = "a\nb\nc\nd\ne\n";
  const after = "a\nB\nc\nd\nE\n";
  const r1 = diffText(before, after);
  const r2 = diffText(before, after);
  assert.deepEqual(r1, r2);
});