// Floating panel frame: geometry, dragging, resizing,
// collapsing, edge docking. Geometry is stored in the plugin Store.
//
// onDrag semantics: dx/dy - cumulative offset from the start of the gesture
// (empirically confirmed in OpenCode 2.6.6): position = gesture base + dx/dy.

import ui from "@opencode/ui"
import {
  DEFAULT_GEOMETRY,
  MIN_W,
  MIN_H,
  HEADER_H,
  computeDrag,
  computeDock,
  computeEdgeResize,
  type PanelGeometry,
  type ResizeEdge,
} from "./panel-geometry.ts"

export { DEFAULT_GEOMETRY, MIN_W, MIN_H, HEADER_H }
export type { PanelGeometry }

export interface PanelController {
  get(): PanelGeometry
  patch(p: Partial<PanelGeometry>): void
  /** Window sizes - for clamp and dock (updated from slot props). */
  setWindowBounds(w: number, h: number): void
  onHeaderDrag(ev: { phase?: string; dx?: number; dy?: number }): void
  onEdgeDrag(edge: ResizeEdge, ev: { phase?: string; dx?: number; dy?: number }): void
  dock(side: "left" | "right"): void
  reset(): void
  toggleCollapse(): void
  hide(): void
}

export interface GeometryStore {
  Get(): PanelGeometry
  Set(value: PanelGeometry): void
}

export function createPanelController(store: GeometryStore, fire: () => void): PanelController {
  let winW = 1600
  let winH = 900
  let dragBase: { x: number; y: number } | null = null
  let edgeBase: { x: number; y: number; w: number; h: number } | null = null
  let edgeKind: ResizeEdge | null = null

  const get = (): PanelGeometry => store.Get()

  const patch = (p: Partial<PanelGeometry>): void => {
    const geo = store.Get()
    store.Set({ ...geo, ...p })
    fire()
  }

  const bounds = (): { maxX: number; maxY: number } => ({
    maxX: Math.max(MIN_W * 0.25, winW - 80),
    maxY: Math.max(HEADER_H, winH - HEADER_H),
  })

  return {
    get,
    patch,
    setWindowBounds(w, h) {
      if (Number.isFinite(w) && w > 0) winW = w
      if (Number.isFinite(h) && h > 0) winH = h
    },
    onHeaderDrag(ev) {
      const geo = get()
      if (ev.phase === "down") {
        dragBase = { x: geo.x, y: geo.y }
        return
      }
      if (ev.phase === "move" && dragBase) {
        const next = computeDrag(dragBase, ev.dx ?? 0, ev.dy ?? 0, geo.w, bounds())
        patch({ x: next.x, y: next.y })
        return
      }
      if (ev.phase === "up") dragBase = null
    },
    onEdgeDrag(edge, ev) {
      const geo = get()
      if (ev.phase === "down") {
        edgeKind = edge
        edgeBase = { x: geo.x, y: geo.y, w: geo.w, h: geo.h }
        return
      }
      if (ev.phase === "move" && edgeBase && edgeKind === edge) {
        const next = computeEdgeResize(edge, edgeBase, ev.dx ?? 0, ev.dy ?? 0)
        patch({ x: next.x, y: next.y, w: next.w, h: next.h })
        return
      }
      if (ev.phase === "up") {
        edgeBase = null
        edgeKind = null
      }
    },
    dock(side) {
      const geo = get()
      patch({ x: computeDock(side, geo.w, winW) })
    },
    reset() {
      const geo = get()
      store.Set({ ...DEFAULT_GEOMETRY, visible: geo.visible })
      fire()
    },
    toggleCollapse() {
      patch({ collapsed: !get().collapsed })
    },
    hide() {
      patch({ visible: false })
    },
  }
}

export interface PanelFrameOptions {
  title: string
  subtitle: string
  /** Panel body (tabs). */
  children: UiNode[]
  /** Memo version key for the header. */
  headerVersion?: string
}

/**
 * Panel frame: full-screen parent container (needed for pin positioning)
 * + pinned panel with a header and a resize handle.
 */
export function buildPanelFrame(
  controller: PanelController,
  view: View,
  options: PanelFrameOptions,
): UiNode {
  const geo = controller.get()
  if (!geo.visible) return ui.box({ w: 0, h: 0 })
  const h = geo.collapsed ? HEADER_H : geo.h

  const header = ui.row(
    {
      h: HEADER_H,
      px: 10,
      gap: 8,
      align: "center",
      cursor: "grab",
      onDrag: view.Handler((ev) => controller.onHeaderDrag(ev as { phase?: string; dx?: number; dy?: number })),
    },
    [
      ui.text(options.title, { size: 13, weight: "semibold" }),
      ui.text(options.subtitle, { size: 11, color: "text-weak" }),
      ui.spacer(),
      ui.button({
        text: "⇤",
        size: "small",
        help: "Прикрепить к левому краю",
        onPress: view.Handler(() => controller.dock("left")),
      }),
      ui.button({
        text: "⇥",
        size: "small",
        help: "Прикрепить к правому краю",
        onPress: view.Handler(() => controller.dock("right")),
      }),
      ui.button({
        text: "Сброс",
        size: "small",
        help: "Сбросить положение и размер",
        onPress: view.Handler(() => controller.reset()),
      }),
      ui.button({
        text: geo.collapsed ? "+" : "–",
        size: "small",
        help: geo.collapsed ? "Развернуть" : "Свернуть",
        onPress: view.Handler(() => controller.toggleCollapse()),
      }),
      ui.button({
        text: "×",
        size: "small",
        help: "Скрыть панель (открыть: команда Live Review)",
        onPress: view.Handler(() => controller.hide()),
      }),
    ],
  )

  if (geo.collapsed) {
    return ui.box({ w: "full", h: "full" }, [
      ui.col(
        {
          key: "live-review-panel",
          pin: { left: geo.x, top: geo.y },
          w: geo.w,
          h,
          fill: "surface-1",
          border: "border-weak",
          radius: 8,
          clip: true,
        },
        [header],
      ),
    ])
  }

  // Resize zones must be flow elements, not pinned frames: empirically
  // (OpenCode 2.6.6, physical drag test) pinned frames never receive the
  // onDrag gesture, while flow containers (the header) do. The east/south
  // strips plus a south-east corner grip give window-like resizing; the
  // geometry math lives in panel-geometry.ts.
  const dragEdge = (edge: ResizeEdge) =>
    view.Handler((ev) => controller.onEdgeDrag(edge, ev as { phase?: string; dx?: number; dy?: number }))

  // Layout notes (empirical, OpenCode 2.6.6):
  // - pinned frames never receive onDrag; resize zones must be flow elements;
  // - inner boxes need explicit w:"full" or they collapse to zero width and
  //   the strip becomes ungrabbable;
  // - a later sibling paints on top, so the SE grip lives at the bottom of
  //   the east strip and the south strip stays in the left column (no
  //   overlap that would swallow the corner).
  // East strip: plain box with an explicit height ("full" on the row cross
  // axis empirically collapses the strip to zero hit area). The SE grip is
  // the last child of the south strip so it paints on top of it.
  const eastStrip = ui.box({
    key: "lr-east-strip",
    w: 10,
    h: geo.h,
    cursor: "ew-resize",
    help: "Потянуть: размер по ширине",
    onDrag: dragEdge("e"),
  })

  const southStrip = ui.row(
    {
      key: "lr-south-strip",
      w: "full",
      h: 8,
      cursor: "ns-resize",
      help: "Потянуть: размер по высоте",
      onDrag: dragEdge("s"),
    },
    [
      ui.box({ key: "lr-south-mid", w: "full", grow: 1 }),
      ui.box({ key: "lr-se-grip", w: 14, h: 8, cursor: "nwse-resize", help: "Потянуть: размер по обеим осям", onDrag: dragEdge("se") }),
    ],
  )

  // Wrap the east strip in a col: onDrag children of a row empirically do
  // not receive gestures, children of a col do (the header/south prove it).
  const eastWrap = ui.col({ w: 10 }, [eastStrip])
  // minW:0 + shrink are essential: the header's natural width (~560) would
  // otherwise keep leftCol wide, overflow mainRow past the panel and push
  // the east strip outside the clip (ungrabbable).
  const leftCol = ui.col(
    { grow: 1, minW: 0, shrink: true },
    [header, ui.divider(), ui.col({ grow: 1, minW: 0, shrink: true }, options.children), southStrip],
  )
  const mainRow = ui.row({ grow: 1, w: "full", minW: 0 }, [leftCol, eastWrap])

  return ui.box({ w: "full", h: "full" }, [
    ui.col(
      {
        key: "live-review-panel",
        pin: { left: geo.x, top: geo.y },
        w: geo.w,
        h,
        fill: "surface-1",
        border: "border-weak",
        radius: 8,
        clip: true,
      },
      [mainRow],
    ),
  ])
}