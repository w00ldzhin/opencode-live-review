// Floating panel frame: geometry, dragging, resizing,
// collapsing, edge docking. Geometry is stored in the plugin Store.
//
// onDrag semantics: dx/dy - cumulative offset from the start of the gesture
// (empirically confirmed in OpenCode 2.6.6): position = gesture base + dx/dy.

import ui from "@opencode/ui"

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

export interface PanelController {
  get(): PanelGeometry
  patch(p: Partial<PanelGeometry>): void
  /** Window sizes - for clamp and dock (updated from slot props). */
  setWindowBounds(w: number, h: number): void
  onHeaderDrag(ev: { phase?: string; dx?: number; dy?: number }): void
  onResizeDrag(ev: { phase?: string; dx?: number; dy?: number }): void
  dock(side: "left" | "right"): void
  reset(): void
  toggleCollapse(): void
  hide(): void
}

export interface GeometryStore {
  Get(): PanelGeometry
  Set(value: PanelGeometry): void
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.min(Math.max(v, min), Math.max(min, max))
}

export function createPanelController(store: GeometryStore, fire: () => void): PanelController {
  let winW = 1600
  let winH = 900
  let dragBase: { x: number; y: number } | null = null
  let resizeBase: { w: number; h: number } | null = null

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
        const b = bounds()
        patch({
          x: clamp(dragBase.x + (ev.dx ?? 0), -geo.w + 80, b.maxX),
          y: clamp(dragBase.y + (ev.dy ?? 0), 0, b.maxY),
        })
        return
      }
      if (ev.phase === "up") dragBase = null
    },
    onResizeDrag(ev) {
      const geo = get()
      if (ev.phase === "down") {
        resizeBase = { w: geo.w, h: geo.h }
        return
      }
      if (ev.phase === "move" && resizeBase) {
        patch({
          w: Math.max(MIN_W, resizeBase.w + (ev.dx ?? 0)),
          h: Math.max(MIN_H, resizeBase.h + (ev.dy ?? 0)),
        })
        return
      }
      if (ev.phase === "up") resizeBase = null
    },
    dock(side) {
      const geo = get()
      const x = side === "left" ? 8 : Math.max(8, winW - geo.w - 8)
      patch({ x })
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

  const resizeHandle = ui.frame(
    {
      pin: { right: 0, bottom: 0 },
      w: 18,
      h: 18,
      cursor: "nwse-resize",
      onDrag: view.Handler((ev) => controller.onResizeDrag(ev as { phase?: string; dx?: number; dy?: number })),
    },
    [ui.text("◢", { size: 9, color: "text-weaker" })],
  )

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
      [header, ui.divider(), ...options.children, resizeHandle],
    ),
  ])
}