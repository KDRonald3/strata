import { bounds, contains } from './geometry.ts'
import type { Block, Board, Bounds } from './model.ts'

const gap = 24
type Item = {
  source: Block
  box: Bounds
  parent?: Item
  children: Item[]
  dx: number
  dy: number
}
const right = (b: Bounds) => b.x + b.width
const bottom = (b: Bounds) => b.y + b.height
const area = (b: Bounds) => b.width * b.height

// Sweep the less crowded axis, keeping enclosing frames in parent-first order.
// With nested frames the last matching candidate is the innermost one.
function nest(items: Item[]) {
  const frames = items.filter((item) => item.source.kind === 'group')
  if (!frames.length) return { ordered: items, axis: 'x' as const }
  const extent = bounds(frames.map((frame) => frame.source))
  const widths = frames.reduce((n, item) => n + item.source.width, 0)
  const heights = frames.reduce((n, item) => n + item.source.height, 0)
  const axis: 'x' | 'y' = extent.width / widths >= extent.height / heights ? 'x' : 'y'
  const end = axis === 'x' ? right : bottom
  const ordered = items
    .slice()
    .sort(
      ({ source: a }, { source: b }) =>
        a[axis] - b[axis] ||
        area(b) - area(a) ||
        Number(b.kind === 'group') - Number(a.kind === 'group') ||
        (a.id === b.id ? 0 : a.id < b.id ? -1 : 1),
    )
  const active: Item[] = []
  for (const item of ordered) {
    while (active.length && end(active[active.length - 1].source) <= item.source[axis]) active.pop()
    item.parent = active.findLast((frame) => contains(frame.source, item.source))
    item.parent?.children.push(item)
    if (item.source.kind === 'group') active.push(item)
  }
  return { ordered, axis }
}

// The same block can straddle two frames. If they would move independently,
// there is no unambiguous parent. Only inspect frame spans on the swept axis.
function crossesFrame(siblings: Item[], pivot: Item, axis: 'x' | 'y') {
  const frames = siblings.filter((item) => item.source.kind === 'group')
  if (!frames.length) return false
  const end = axis === 'x' ? right : bottom
  let first = 0
  for (const item of siblings) {
    const b = item.source
    while (first < frames.length && end(frames[first].source) <= b[axis]) first++
    for (let j = first; j < frames.length && frames[j].source[axis] < end(b); j++) {
      const f = frames[j],
        a = f.source
      if (item === f || (f !== pivot && item !== pivot && f.dx === item.dx && f.dy === item.dy)) continue
      if (a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a)) return true
    }
  }
  return false
}

// In a crossed layout, insert space on either side of the target. Any frame
// spanning a cut stretches across it so all existing containments stay true.
function spread(board: Board, { source: old, box: next }: Item): Board {
  function stretch(start: number, end: number, lo: number, hi: number, extra: number, frame: boolean) {
    const shift = extra > 0 ? extra / 2 + gap : 0
    if (end <= lo) return [-shift, 0]
    if (start >= hi) return [shift, 0]
    const before = frame && start <= lo ? shift : 0
    const after = frame && end >= hi ? shift : 0
    return [-before, before + after]
  }
  const blocks = board.blocks.map((b) => {
    if (b === old) return { ...b, ...next }
    const frame = b.kind === 'group'
    const [dx, dw] = stretch(b.x, right(b), old.x, right(old), next.width - old.width, frame)
    const [dy, dh] = stretch(b.y, bottom(b), old.y, bottom(old), next.height - old.height, frame)
    if (!dx && !dy && !dw && !dh) return b
    return { ...b, x: b.x + dx, y: b.y + dy, width: b.width + dw, height: b.height + dh }
  })
  return { ...board, blocks }
}

type Span = { item: Item; near: number; far: number; shift: number }
type Offset = 'dx' | 'dy'

// Work outwards from the open card. Keep overlapping row/column intervals
// aligned and let spare space absorb a shift before it reaches the next band.
function push(spans: Span[], axis: Offset, sign: number) {
  if (!spans.some((s) => s.shift > 0)) return
  spans.sort((a, b) => a.near - b.near)
  let last = 0,
    shift = 0
  for (let i = 0; i < spans.length;) {
    const start = i
    let end = spans[i].far
    shift = Math.max(0, shift - Math.max(0, spans[i].near - last - gap))
    do {
      end = Math.max(end, spans[i].far)
      shift = Math.max(shift, spans[i].shift)
      i++
    } while (i < spans.length && spans[i].near < end)
    for (let j = start; j < i; j++) spans[j].item[axis] = sign * shift
    last = end
  }
}

function reflow({ source: old, box: next }: Item, siblings: Item[]) {
  const left: Span[] = [],
    rightward: Span[] = [],
    above: Span[] = [],
    below: Span[] = []
  // Reflect the negative axes so that all distances increase away from the card.
  function span(list: Span[], item: Item, near: number, far: number, boundary: number, oldBoundary: number) {
    const value = { item, near, far, shift: 0 }
    list.push(value)
    return { value, needed: boundary + gap - near, growing: boundary > oldBoundary }
  }
  for (const item of siblings) {
    const b = item.source
    const x =
      right(b) <= old.x
        ? span(left, item, -right(b), -b.x, -next.x, -old.x)
        : b.x >= right(old)
          ? span(rightward, item, b.x, right(b), right(next), right(old))
          : null
    const y =
      bottom(b) <= old.y
        ? span(above, item, -bottom(b), -b.y, -next.y, -old.y)
        : b.y >= bottom(old)
          ? span(below, item, b.y, bottom(b), bottom(next), bottom(old))
          : null
    if ((x && x.needed <= 0) || (y && y.needed <= 0)) continue
    // At a corner, use the cheaper of the two ways to clear the card.
    if (x?.growing && (!y?.growing || x.needed < y.needed)) x.value.shift = x.needed
    else if (y?.growing) y.value.shift = y.needed
  }
  push(left, 'dx', -1)
  push(rightward, 'dx', 1)
  push(above, 'dy', -1)
  push(below, 'dy', 1)
}

function growFrame(frame: Item) {
  const b = frame.source
  let x = b.x,
    y = b.y,
    r = right(b),
    d = bottom(b)
  for (const { source, box, dx, dy } of frame.children) {
    // Only edges that moved can grow a frame. Reserve its title line at the top.
    if (box.x + dx < source.x) x = Math.min(x, box.x + dx - gap)
    if (box.y + dy < source.y) y = Math.min(y, box.y + dy - 34)
    if (right(box) + dx > right(source)) r = Math.max(r, right(box) + dx + gap)
    if (bottom(box) + dy > bottom(source)) d = Math.max(d, bottom(box) + dy + gap)
  }
  if (x !== b.x || y !== b.y || r !== right(b) || d !== bottom(b))
    frame.box = { x, y, width: r - x, height: d - y }
}

/** A transient layout in canvas coordinates. Width and height are minimums. */
export function expandBlock(board: Board, id: string, width: number, height: number): Board {
  const target = board.blocks.find((b) => b.id === id)
  if (
    !target ||
    target.kind === 'group' ||
    target.kind === 'drawing' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  )
    return board
  width = Math.max(width, target.width)
  height = Math.max(height, target.height)
  if (width === target.width && height === target.height) return board

  const items: Item[] = board.blocks.map((source) => ({ source, box: source, dx: 0, dy: 0, children: [] }))
  const { ordered, axis } = nest(items)
  const active = items.find((item) => item.source === target)!
  active.box = {
    x: target.x - (width - target.width) / 2,
    y: target.y - (height - target.height) / 2,
    width,
    height,
  }
  for (let pivot: Item | undefined = active; pivot; pivot = pivot.parent) {
    const siblings = pivot.parent?.children ?? ordered.filter((item) => !item.parent)
    if (pivot.box !== pivot.source) {
      reflow(pivot, siblings)
      if (pivot.parent) growFrame(pivot.parent)
    }
    if (crossesFrame(siblings, pivot, axis)) return spread(board, active)
  }
  // A neighboring frame moves as a single unit, including any nested frames.
  for (const item of ordered) {
    if (item.parent) {
      item.dx += item.parent.dx
      item.dy += item.parent.dy
    }
  }
  const blocks = items.map(({ source, box, dx, dy }) =>
    box === source && !dx && !dy ? source : { ...source, ...box, x: box.x + dx, y: box.y + dy },
  )
  return { ...board, blocks }
}
