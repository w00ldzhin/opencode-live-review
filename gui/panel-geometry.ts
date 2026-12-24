// Pure panel geometry: types, constants and drag/resize/dock computations.
// No UI imports - unit-testable without the Rune host. panel.ts wires these
// into the Store-backed controller.
//
// onDrag semantics: dx/dy are the cumulative offset from the start of the
// gesture (empirically confirmed in OpenCode 2.6.6): new = base + dx/dy.

export interface PanelGeometry {
  x: number
  y: number
  w: number
  h: number
  collapsed: boolean
  visible: boolean
}

export const DEFAULT_GEOMETRY: PanelGeometry = {
  x: 24,
  y: 64,
  w: 400,
  h: 520,
  collapsed: false,
  visible: true,
}

export const MIN_W = 320
export const MIN_H = 200
export const HEADER_H = 36

export function clamp(v: number, min: number, max: number): number {
  // NaN is the only pathological input worth special-casing (it would
  // propagate through Math.max/min); +/-Infinity clamp to the bounds.
  if (Number.isNaN(v)) return min
  return Math.min(Math.max(v, min), Math.max(min, max))
}

/** New position during a header drag: base + cumulative delta, clamped. */
export function computeDrag(
  base: { x: number; y: number },
  dx: number,
  dy: number,
  panelW: number,
  bounds: { maxX: number; maxY: number },
): { x: number; y: number } {
  return {
    x: clamp(base.x + dx, -panelW + 80, bounds.maxX),
    y: clamp(base.y + dy, 0, bounds.maxY),
  }
}

/** New size during a corner resize: base + cumulative delta, floored at MIN. */
export function computeResize(
  base: { w: number; h: number },
  dx: number,
  dy: number,
): { w: number; h: number } {
  return {
    w: Math.max(MIN_W, base.w + dx),
    h: Math.max(MIN_H, base.h + dy),
  }
}

export type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw"

/**
 * New geometry during an edge/corner resize drag.
 *
 * East/south edges grow like the corner handle; west/north edges keep the
 * opposite edge fixed (x/y are derived so x + w and y + h stay constant),
 * which also keeps the grabbed edge reachable when the size hits the MIN
 * floor.
 */
export function computeEdgeResize(
  edge: ResizeEdge,
  base: { x: number; y: number; w: number; h: number },
  dx: number,
  dy: number,
): { x: number; y: number; w: number; h: number } {
  let { x, y, w, h } = base
  if (edge.includes("e")) w = Math.max(MIN_W, base.w + dx)
  if (edge.includes("w")) {
    w = Math.max(MIN_W, base.w - dx)
    x = base.x + (base.w - w)
  }
  if (edge.includes("s")) h = Math.max(MIN_H, base.h + dy)
  if (edge.includes("n")) {
    h = Math.max(MIN_H, base.h - dy)
    y = base.y + (base.h - h)
  }
  return { x, y, w, h }
}

/** X position for docking to a window edge. */
export function computeDock(side: "left" | "right", panelW: number, winW: number): number {
  return side === "left" ? 8 : Math.max(8, winW - panelW - 8)
}