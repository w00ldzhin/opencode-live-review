import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizePath,
  isIgnoredPath,
  isBinaryExt,
  relativeTo,
  fileName,
  dirName,
} from "../src/lib/paths.ts";

test("normalizePath: separators and normalization", () => {
  assert.equal(normalizePath("src\\lib\\diff.ts"), "src/lib/diff.ts");
  assert.equal(normalizePath("./src/./app.ts"), "src/app.ts");
  assert.equal(normalizePath("/abs/path//x.ts"), "/abs/path/x.ts");
  assert.equal(normalizePath("C:\\Proj\\a.ts"), "C:/Proj/a.ts");
});

test("isIgnoredPath: dependencies and build artifacts", () => {
  const ignored = [
    "node_modules/lodash/index.js",
    "src/node_modules/x.ts",
    ".git/objects/ab/cd",
    "dist/bundle.js",
    "build/output.o",
    "target/debug/app",
    "obj/Debug/x.dll",
    "__pycache__/mod.cpython-312.pyc",
    ".venv/lib/python.py",
    ".next/static/chunk.js",
    "coverage/lcov.info",
    ".cache/data",
    "vendor/composer/x.php",
    ".turbo/log",
    "out/main.js",
    "bin/Release/app.exe",
  ];
  for (const p of ignored) {
    assert.equal(isIgnoredPath(p), true, `ожидался игнор: ${p}`);
  }
});

test("isIgnoredPath: normal code is not ignored", () => {
  const normal = [
    "src/app.ts",
    "src/database/index.ts",
    "test/paths.test.ts",
    "docs/build-guide.md",
    "package.json",
    "src/vendor-adapter.ts",
    "src/dist-utils.ts",
  ];
  for (const p of normal) {
    assert.equal(isIgnoredPath(p), false, `ложное срабатывание: ${p}`);
  }
});

test("isBinaryExt: binary extensions", () => {
  const binary = ["a.png", "b.jpg", "c.jpeg", "d.gif", "e.webp", "f.ico", "g.pdf", "h.zip", "i.exe", "j.dll", "k.so", "l.mp3", "m.mp4", "n.sqlite", "o.db", "p.wasm", "q.ttf", "r.woff2", "s.class", "t.o", "u.a", "v.jar"];
  for (const p of binary) {
    assert.equal(isBinaryExt(p), true, `ожидался бинарь: ${p}`);
  }
  const text = ["a.ts", "b.js", "c.json", "d.md", "e.py", "f.rs", "g.go", "h.c", "i.cpp", "j.h", "k.cs", "l.toml", "m.yaml", "n.txt", "o.lock", "p.csv"];
  for (const p of text) {
    assert.equal(isBinaryExt(p), false, `ложное срабатывание: ${p}`);
  }
});

test("relativeTo: relative path inside the directory", () => {
  assert.equal(relativeTo("C:/proj", "C:/proj/src/a.ts"), "src/a.ts");
  assert.equal(relativeTo("C:\\proj", "C:\\proj\\src\\a.ts"), "src/a.ts");
  assert.equal(relativeTo("/proj", "/proj/a.ts"), "a.ts");
});

test("relativeTo: path outside the directory - null", () => {
  assert.equal(relativeTo("C:/proj", "C:/other/a.ts"), null);
  assert.equal(relativeTo("/proj", "/tmp/a.ts"), null);
});

test("fileName and dirName", () => {
  assert.equal(fileName("src/lib/diff.ts"), "diff.ts");
  assert.equal(fileName("src\\lib\\diff.ts"), "diff.ts");
  assert.equal(dirName("src/lib/diff.ts"), "src/lib");
  assert.equal(dirName("a.ts"), "");
});