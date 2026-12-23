import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldIgnoreWatchPath, createDebouncer, topIgnoredDirs } from "../src/server/watcher.ts";

test("shouldIgnoreWatchPath: artifacts and dependencies", () => {
  const ignored = [
    "node_modules/lodash/index.js",
    ".git/objects/aa/bb",
    "dist/app.js",
    "build/out.o",
    "__pycache__/x.pyc",
    ".venv/lib/x.py",
    ".ruff_cache/000.pkl",
    ".pytest_cache/v/cache/lastfailed",
    ".mypy_cache/x.json",
    "target/debug/app",
    ".next/static/chunk.js",
    "coverage/lcov.info",
    ".cache/data",
    "vendor/composer/x.php",
    ".turbo/log",
    "out/main.js",
    "bin/Release/app.exe",
    ".tox/x",
    "x.egg-info/y",
    "src/deep/node_modules/z.js",
  ];
  for (const p of ignored) {
    assert.equal(shouldIgnoreWatchPath(p), true, `ожидался игнор: ${p}`);
  }
});

test("shouldIgnoreWatchPath: normal code is not ignored", () => {
  const normal = ["src/app.ts", "src/database/index.ts", "test/a.test.ts", "docs/guide.md", "package.json", "gui/init.ts"];
  for (const p of normal) {
    assert.equal(shouldIgnoreWatchPath(p), false, `ложное срабатывание: ${p}`);
  }
});

test("shouldIgnoreWatchPath: backslash separators and absolute paths", () => {
  assert.equal(shouldIgnoreWatchPath("C:\\proj\\node_modules\\x.js"), true);
  assert.equal(shouldIgnoreWatchPath("C:\\proj\\src\\app.ts"), false);
});

test("createDebouncer: grouping frequent events per path", async () => {
  const fired: string[] = [];
  let now = 0;
  const d = createDebouncer(
    (path) => fired.push(path),
    100,
    () => now,
    (ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  );
  d.push("a.ts");
  d.push("a.ts");
  d.push("b.ts");
  assert.equal(fired.length, 0);
  now += 150;
  // Wait for real timers (short test).
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(fired.sort(), ["a.ts", "b.ts"]);
});

test("createDebouncer: repeated push resets the path timer", async () => {
  const fired: string[] = [];
  const d = createDebouncer((path) => fired.push(path), 80);
  d.push("a.ts");
  await new Promise((r) => setTimeout(r, 40));
  d.push("a.ts"); // reset
  await new Promise((r) => setTimeout(r, 60));
  // After the reset, 80 ms from the second push have not passed yet.
  assert.equal(fired.length, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(fired, ["a.ts"]);
});

test("createDebouncer: cancel stops pending triggers", async () => {
  const fired: string[] = [];
  const d = createDebouncer((path) => fired.push(path), 60);
  d.push("a.ts");
  d.cancel();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fired.length, 0);
});

test("topIgnoredDirs: names list to skip at the top level", () => {
  const names = topIgnoredDirs();
  for (const n of ["node_modules", ".git", "dist", "build", "target", "__pycache__", ".venv", ".ruff_cache"]) {
    assert.equal(names.has(n), true, `ожидался в списке: ${n}`);
  }
  assert.equal(names.has("src"), false);
  assert.equal(names.has("gui"), false);
});