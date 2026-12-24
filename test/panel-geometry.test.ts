// Unit tests for the pure panel geometry (drag/resize/dock/clamp).
// Verifies the resize computation that backs the corner-handle drag.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clamp,
  computeDrag,
  computeResize,
  computeDock,
  MIN_W,
  MIN_H,
  DEFAULT_GEOMETRY,
} from "../gui/panel-geometry.ts";

test("clamp: bounds and non-finite", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-5, 0, 10), 0);
  assert.equal(clamp(50, 0, 10), 10);
  assert.equal(clamp(NaN, 3, 10), 3);
  assert.equal(clamp(Infinity, 3, 10), 10);
});

test("computeResize: grows and shrinks from the gesture base", () => {
  // Dragging the corner out by +120/+80 from a 400x520 base.
  const grown = computeResize({ w: 400, h: 520 }, 120, 80);
  assert.equal(grown.w, 520);
  assert.equal(grown.h, 600);
  // Shrinking by -50/-100 (stays above the minimums).
  const shrunk = computeResize({ w: 400, h: 520 }, -50, -100);
  assert.equal(shrunk.w, 350);
  assert.equal(shrunk.h, 420);
});

test("computeResize: never below MIN_W/MIN_H", () => {
  const tiny = computeResize({ w: 400, h: 520 }, -10000, -10000);
  assert.equal(tiny.w, MIN_W);
  assert.equal(tiny.h, MIN_H);
  // From an already-minimal base, negative deltas stay at the minimum.
  const atMin = computeResize({ w: MIN_W, h: MIN_H }, -50, -50);
  assert.equal(atMin.w, MIN_W);
  assert.equal(atMin.h, MIN_H);
});

test("computeResize: cumulative deltas are applied to the base, not incrementally", () => {
  // Two consecutive moves with cumulative dx: base + total delta.
  const base = { w: 400, h: 520 };
  const afterFirst = computeResize(base, 50, 0);
  assert.equal(afterFirst.w, 450);
  const afterSecond = computeResize(base, 120, 0); // cumulative from base
  assert.equal(afterSecond.w, 520);
});

test("computeDrag: position = base + delta, clamped to bounds", () => {
  const bounds = { maxX: 1520, maxY: 864 };
  const moved = computeDrag({ x: 100, y: 100 }, 200, 150, 400, bounds);
  assert.equal(moved.x, 300);
  assert.equal(moved.y, 250);
  // Clamped to the right/bottom bound.
  const clamped = computeDrag({ x: 1400, y: 800 }, 500, 500, 400, bounds);
  assert.equal(clamped.x, bounds.maxX);
  assert.equal(clamped.y, bounds.maxY);
  // Left bound keeps the panel reachable (x >= -panelW + 80).
  const left = computeDrag({ x: 0, y: 0 }, -10000, 0, 400, bounds);
  assert.equal(left.x, -400 + 80);
  // Top bound is 0.
  const top = computeDrag({ x: 0, y: 0 }, 0, -10000, 400, bounds);
  assert.equal(top.y, 0);
});

test("computeDock: left and right edges", () => {
  assert.equal(computeDock("left", 400, 1600), 8);
  assert.equal(computeDock("right", 400, 1600), 1600 - 400 - 8);
  // Right dock never goes negative on a narrow window.
  assert.equal(computeDock("right", 400, 100), 8);
});

test("DEFAULT_GEOMETRY is within minimums", () => {
  assert.ok(DEFAULT_GEOMETRY.w >= MIN_W);
  assert.ok(DEFAULT_GEOMETRY.h >= MIN_H);
});