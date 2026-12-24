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

/** X position for docking to a window edge. */
export function computeDock(side: "left" | "right", panelW: number, winW: number): number {
  return side === "left" ? 8 : Math.max(8, winW - panelW - 8)
}