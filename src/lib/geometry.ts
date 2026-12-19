import type { Block, Edge, Bounds, Point, Side } from './model'
export type Camera = { x: number; y: number; k: number }
export const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x))
export const center = (b: Bounds) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
export function bounds(items: readonly Bounds[]): Bounds {
  if (!items.length) return { x: 0, y: 0, width: 0, height: 0 }
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity
  for (const item of items) {
    left = Math.min(left, item.x)
    top = Math.min(top, item.y)
    right = Math.max(right, item.x + item.width)
    bottom = Math.max(bottom, item.y + item.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

// Quantize all four sides in world units. A short pan can move the outer SVG
// without reconsidering every item. Leave room for shadows, ports and handles.
export function sceneWindow(c: Camera, size: { w: number; h: number }) {
  const step = 2 ** Math.floor(Math.log2(512 / c.k))
  const left = Math.floor(-c.x / c.k / step) * step - 48
  const top = Math.floor(-c.y / c.k / step) * step - 48
  const right = Math.ceil((size.w - c.x) / c.k / step) * step + 48
  const bottom = Math.ceil((size.h - c.y) / c.k / step) * step + 48
  return { left, top, right, bottom }
}

export type SceneWindow = ReturnType<typeof sceneWindow>
export function inScene(view: SceneWindow, from: Bounds, endpoint?: Bounds) {
  // Curves may extend 200 units past either endpoint. Keep a further 180
  // for labels and activity markers, even when both endpoints are offscreen.
  const extra = endpoint ? 380 : 0
  const to = endpoint ?? from
  return !(
    Math.min(from.x, to.x) > view.right + extra ||
    Math.min(from.y, to.y) > view.bottom + extra ||
    Math.max(from.x + from.width, to.x + to.width) < view.left - extra ||
    Math.max(from.y + from.height, to.y + to.height) < view.top - extra
  )
}
export const inside = (b: Bounds, p: Point) =>
  p.x >= b.x && p.y >= b.y && p.x <= b.x + b.width && p.y <= b.y + b.height
export const contains = (b: Bounds, n: Bounds) =>
  inside(b, n) && inside(b, { x: n.x + n.width, y: n.y + n.height })
export function expandedIds(selected: string[], blocks: Block[]) {
  const ids = new Set(selected)
  const groups = blocks.filter((b) => b.kind === 'group' && ids.has(b.id))
  return new Set(blocks.filter((n) => ids.has(n.id) || groups.some((g) => contains(g, n))).map((n) => n.id))
}
export function fit(items: Bounds[], size: { w: number; h: number }, max = 1.26, split = false): Camera {
  const b = bounds(items)
  const narrow = size.w < 730
  const across = split && size.w < 945
  const margin = narrow || across ? Math.max(10, size.w * 0.03) : Math.min(99, Math.max(86, size.w * 0.06))
  const left = margin,
    right = split && !across ? 32 : margin
  const above = narrow ? 116 : 85,
    below = split ? 92 : narrow ? 166 : 112
  const availableHeight = Math.max(100, size.h - above - below)
  const k = items.length
    ? clamp(Math.min((size.w - left - right) / b.width, availableHeight / b.height), 0.06, max)
    : 1
  const c = center(b)
  const scale = k >= 1 && k < 1.065 ? 1 : k
  return {
    k: scale,
    x: Math.round((size.w + left - right) / 2 - c.x * scale),
    y: Math.round(above + availableHeight / 2 - c.y * scale),
  }
}
export function zoomAt(c: Camera, k: number, p: Point) {
  const next = clamp(k, 0.06, 4)
  return { x: p.x - ((p.x - c.x) * next) / c.k, y: p.y - ((p.y - c.y) * next) / c.k, k: next }
}

export type WheelFrame = { base: Camera; target: Camera; pad: number }
// Reuse a single SVG layout during a burst of wheel events. The browser
// scales that surface about the cursor. Refresh it if the zoom has changed
// substantially or would expose more than the bounded margin on any side.
export function wheelFrame(
  previous: WheelFrame | undefined,
  from: Camera,
  target: Camera,
  size: { w: number; h: number },
): WheelFrame | undefined {
  const prior = previous?.target === from ? previous : undefined
  const base = prior?.base ?? from
  const ratio = target.k / base.k
  if (ratio > 1.75 || ratio < 1 / 1.75) return
  const x = target.x - ratio * base.x
  const y = target.y - ratio * base.y
  const needed = Math.max(x, y, size.w * (1 - ratio) - x, size.h * (1 - ratio) - y) / ratio
  const limit = Math.min(448, Math.ceil(Math.max(size.w, size.h) * 0.4))
  if (needed > limit) return
  return { base, target, pad: needed > 0.1 ? limit : (prior?.pad ?? 0) }
}

export function world(p: Point, c: Camera) {
  return { x: (p.x - c.x) / c.k, y: (p.y - c.y) / c.k }
}
export function rect(a: Point, b: Point): Bounds {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  }
}
export const directions: Record<Side, Point> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
}
export function port(b: Bounds, s: Side) {
  const c = center(b),
    dir = directions[s]
  return { x: c.x + (dir.x * b.width) / 2, y: c.y + (dir.y * b.height) / 2 }
}
export function nearest(b: Bounds, p: Point): Side {
  const c = center(b),
    dx = p.x - c.x,
    dy = p.y - c.y
  return Math.abs(dx) * b.height >= Math.abs(dy) * b.width
    ? dx >= 0
      ? 'right'
      : 'left'
    : dy >= 0
      ? 'bottom'
      : 'top'
}
const xy = (p: Point) => p.x + ' ' + p.y
function rounded(pts: Point[]) {
  let d = 'M' + xy(pts[0])
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1],
      p = pts[i],
      b = pts[i + 1]
    const da = Math.hypot(a.x - p.x, a.y - p.y),
      db = Math.hypot(b.x - p.x, b.y - p.y)
    const r = Math.min(da / 2, db / 2, 12)
    if (!r) {
      d += ' L' + xy(p)
      continue
    }
    d +=
      ' L' +
      xy({ x: p.x + ((a.x - p.x) * r) / da, y: p.y + ((a.y - p.y) * r) / da }) +
      ' Q' +
      xy(p) +
      ' ' +
      xy({ x: p.x + ((b.x - p.x) * r) / db, y: p.y + ((b.y - p.y) * r) / db })
  }
  return d + ' L' + xy(pts.at(-1)!)
}
export function route(edge: Edge, from: Block, to: Block) {
  const fs = edge.fromSide ?? nearest(from, center(to)),
    ts = edge.toSide ?? nearest(to, center(from))
  const p = port(from, fs),
    q = port(to, ts),
    u = directions[fs],
    v = directions[ts]
  const dx = q.x - p.x,
    dy = q.y - p.y
  const mid = { x: p.x + dx / 2, y: p.y + dy / 2 }
  let label = mid
  const reach = clamp(Math.hypot(dx, dy) * 0.46, 32, 200)
  let d = 'M' + xy(p) + ' L' + xy(q)
  if (edge.path === 'curve') {
    const a = { x: p.x + u.x * reach, y: p.y + u.y * reach },
      b = { x: q.x + v.x * reach, y: q.y + v.y * reach }
    d = 'M' + xy(p) + ' C' + xy(a) + ' ' + xy(b) + ' ' + xy(q)
    label = { x: (p.x + 3 * a.x + 3 * b.x + q.x) / 8, y: (p.y + 3 * a.y + 3 * b.y + q.y) / 8 }
  } else if (edge.path !== 'straight') {
    const a = { x: p.x + u.x * 24, y: p.y + u.y * 24 },
      b = { x: q.x + v.x * 24, y: q.y + v.y * 24 }
    const forward = dx * u.x + dy * u.y > 0 && -dx * v.x - dy * v.y > 0
    if (u.x !== 0 && v.x !== 0) {
      if (forward) d = rounded([p, { x: mid.x, y: p.y }, { x: mid.x, y: q.y }, q])
      else {
        const y = Math.abs(dy) < 42 ? Math.min(from.y, to.y) - 28 : mid.y
        d = rounded([p, a, { x: a.x, y }, { x: b.x, y }, b, q])
        label = { x: (a.x + b.x) / 2, y }
      }
    } else if (!u.x && !v.x) {
      if (forward) d = rounded([p, { x: p.x, y: mid.y }, { x: q.x, y: mid.y }, q])
      else {
        const x = Math.abs(dx) < 42 ? Math.max(from.x + from.width, to.x + to.width) + 28 : mid.x
        d = rounded([p, a, { x, y: a.y }, { x, y: b.y }, b, q])
        label = { x, y: (a.y + b.y) / 2 }
      }
    } else {
      const turn = u.x ? { x: q.x, y: p.y } : { x: p.x, y: q.y }
      if (forward) {
        d = rounded([p, turn, q])
        label = u.x ? { x: mid.x, y: p.y } : { x: p.x, y: mid.y }
      } else {
        const pivot = u.x ? { x: a.x, y: b.y } : { x: b.x, y: a.y }
        d = rounded([p, a, pivot, b, q])
        label = pivot
      }
    }
  }
  return { d, label, p, q }
}
export function smooth(points: number[][]) {
  if (!points.length) return ''
  if (points.length === 1) return 'M' + points[0].join(' ') + 'l.1.1'
  let d = 'M' + points[0].join(' ')
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i],
      n = points[i + 1]
    d += `Q${x} ${y} ${(x + n[0]) / 2} ${(y + n[1]) / 2}`
  }
  return d + 'L' + points.at(-1)!.join(' ')
}
