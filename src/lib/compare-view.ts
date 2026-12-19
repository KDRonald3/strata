import { bounds, center, clamp, route } from './geometry.ts'
import type { Board, Bounds, Point } from './model.ts'

export type ComparisonFrame = {
  board?: Board
  scene?: Bounds
  subject?: Bounds
  title?: string
}
export type ComparisonView = Point & { zoom: number }
export const initialView: ComparisonView = { x: 0, y: 0, zoom: 1 }
type Size = { w: number; h: number }

// A change is identified by the same item ID on each canvas. Pairing by
// proximity would mistake a replacement at the old position for an edit.
export function comparisonFrame(board?: Board, id?: string): ComparisonFrame {
  if (!board?.blocks.length) return { board }
  const scene = bounds(board.blocks)
  if (!id || id === board.id) return { board, scene }
  const item = board.blocks.find((b) => b.id === id)
  if (item) return { board, scene, subject: item, title: item.title }
  const edge = board.edges.find((e) => e.id === id)
  if (!edge) return { board, scene }
  const from = board.blocks.find((n) => n.id === edge.from)
  const to = board.blocks.find((n) => n.id === edge.to)
  if (!from || !to) return { board, scene }
  const { label } = route(edge, from, to)
  const subject = bounds([from, to, { x: label.x - 112, y: label.y - 20, width: 224, height: 40 }])
  return { board, scene, subject, title: edge.label || from.title + ' → ' + to.title }
}

// Match absolute positions for modest changes. When a design has moved far
// away from its original origin, framing the union would shrink both to dots.
// For an inspection, centre the matching parts even if they moved or resized.
export function comparisonBounds(frame: ComparisonFrame, peer: ComparisonFrame): Bounds | undefined {
  const box = frame.subject ?? frame.scene
  const other = peer.subject ?? peer.scene
  if (!box || !other || !!frame.subject !== !!peer.subject) return box
  const union = bounds([box, other])
  if (
    !frame.subject &&
    union.width <= 1.25 * Math.min(box.width, other.width) &&
    union.height <= 1.25 * Math.min(box.height, other.height)
  )
    return union
  const width = Math.max(box.width, other.width)
  const height = Math.max(box.height, other.height)
  if (width > 1.8 * Math.min(box.width, other.width) || height > 1.8 * Math.min(box.height, other.height))
    return box
  const mid = center(box)
  return { width, height, x: mid.x - width / 2, y: mid.y - height / 2 }
}

export function comparisonCamera(box: Bounds, size: Size, view: ComparisonView, inspecting: boolean) {
  const pad = clamp(Math.min(size.w, size.h) * (inspecting ? 0.16 : 0.073), 16, inspecting ? 82 : 44)
  const scale = Math.min(
    Math.max(1, size.w - pad * 2) / box.width,
    Math.max(1, size.h - pad * 2) / box.height,
    inspecting ? 1.25 : 1.08,
  )
  const k = scale * view.zoom
  const c = center(box)
  return { x: size.w / 2 - c.x * k + view.x, y: size.h / 2 - c.y * k + view.y, k }
}

// Apply the same motion to both panes around a point relative to their centres.
export function moveView(
  view: ComparisonView,
  dx: number,
  dy: number,
  zoom = 1,
  anchor: Point = { x: 0, y: 0 },
) {
  const next = clamp(view.zoom * zoom, 0.2, 32)
  const ratio = next / view.zoom
  return {
    x: anchor.x + (view.x - anchor.x) * ratio + dx,
    y: anchor.y + (view.y - anchor.y) * ratio + dy,
    zoom: next,
  }
}
