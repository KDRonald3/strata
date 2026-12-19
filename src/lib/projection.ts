import type { Board, Bounds, Block, Proposal } from './model.ts'
import { expandBlock } from './expand.ts'
import { center, route, clamp, bounds } from './geometry.ts'
import type { Camera } from './geometry.ts'

type Size = { w: number; h: number }
export type Area = { left: number; top: number; width: number; height: number }
export type Projection = { board: Board; expanded?: string; camera: Camera; area?: Area }

export function reviewSubject(board: Board, proposal: Proposal) {
  const changed = new Set(
    proposal.changes
      .filter((c) => c.boardId === board.id && c.kind === 'block')
      .map((c) => (c.after ?? c.before)?.id),
  )
  return (
    board.blocks
      .filter((n) => changed.has(n.id) && n.kind === 'component')
      .sort((a, b) => b.width * b.height - a.width * a.height)[0]?.id ??
    proposal.changes.find((c) => c.boardId === board.id)?.after?.id
  )
}

export function screenRect(b: Bounds, c: Camera): Area {
  return { left: c.x + b.x * c.k, top: c.y + b.y * c.k, width: b.width * c.k, height: b.height * c.k }
}

// Only the view expands. The editor's camera, stored coordinates and version
// history are untouched. HTML text stays legible at every canvas scale.
export function projectFocus(
  board: Board,
  subject: string | undefined,
  view: 'source' | 'details' | 'trace' | 'review' | 'changes' | 'response',
  size: Size,
  base: Camera,
): Projection {
  const narrow = size.w < 730
  const width = Math.max(
    250,
    Math.min(view === 'review' || view === 'changes' ? 458 : 430, size.w - (narrow ? 24 : 144)),
  )
  const heights = { trace: 398, review: 328, changes: 512, response: 398, source: 278, details: 285 }
  const height = Math.max(186, Math.min(heights[view], size.h - (narrow ? 224 : 228)))
  const node = board.blocks.find((b) => b.id === subject)
  const edge = board.edges.find((e) => e.id === subject)
  const from = edge && board.blocks.find((b) => b.id === edge.from)
  const to = edge && board.blocks.find((b) => b.id === edge.to)
  const pt = edge && from && to ? route(edge, from, to).label : node ? center(node) : undefined
  const w = size.w,
    h = size.h
  const top = narrow ? 72 : 85,
    bottom = narrow ? 140 : 118
  if (!pt || narrow || h < 470) {
    const area = {
      left: (w - width) / 2,
      top: Math.max(55, narrow ? h - bottom - height : (h - height) / 2 - 22),
      width,
      height,
    }
    const k = clamp(base.k, 0.62, 1.15)
    const camera =
      narrow && pt ? { k, x: w / 2 - pt.x * k, y: Math.max(82, (area.top + 55) / 2) - pt.y * k } : base
    return { board, camera, area }
  }
  const inline = node && node.kind !== 'group' && node.kind !== 'drawing'
  let display = board
  let id = subject
  if (!inline) {
    const temporary: Block = {
      id: '$space',
      kind: 'component',
      x: pt.x - 0.5,
      y: pt.y - 0.5,
      width: 1,
      height: 1,
      title: '',
      body: '',
      glyph: 'box',
      color: 'slate',
    }
    id = temporary.id
    display = { ...board, blocks: [...board.blocks, temporary] }
  }
  let k = Math.min(1.28, Math.max(base.k, 0.65))
  let expanded = display
  // Solve the zoom and the screen-sized card together. Keep a usable lower
  // bound for larger graphs where showing the entire world would hide context.
  const min = 0.53
  for (let i = 0; i < 5; i++) {
    expanded = expandBlock(display, id!, width / k, height / k)
    if (i === 4) break
    const b = bounds(expanded.blocks)
    const next = Math.max(min, Math.min(k, (w - 158) / b.width, (h - top - bottom) / b.height))
    if (Math.abs(next - k) < 0.004) break
    k = next
  }
  const block = expanded.blocks.find((n) => n.id === id)!
  const rect = screenRect(block, { x: 0, y: 0, k })
  const areaW = Math.min(width, rect.width),
    areaH = Math.min(height, rect.height)
  const world = center(bounds(expanded.blocks))
  const cx = clamp(w / 2 + (pt.x - world.x) * k, 90 + areaW / 2, w - 36 - areaW / 2)
  const cy = clamp((h + top - bottom) / 2 + (pt.y - world.y) * k, top + areaH / 2, h - bottom - areaH / 2)
  const camera = { k, x: cx - pt.x * k, y: cy - pt.y * k }
  return {
    board: expanded,
    expanded: id,
    camera,
    area: { left: Math.round(cx - areaW / 2), top: Math.round(cy - areaH / 2), width: areaW, height: areaH },
  }
}
