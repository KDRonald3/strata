import type { Block, Edge, Point, Side } from './model.ts'

const opposite: Record<Side, Side> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }

type Tile = { width: number; height: number; points: Map<string, Point> }
type Vertex = {
  block: Block
  incoming: Set<Vertex>
  outgoing: Set<Vertex>
  rank: number
  order: number
  gap: number
  direction?: Side
}

const tile = (block: Block): Tile => ({
  width: block.width,
  height: block.height,
  points: new Map([[block.id, { x: 0, y: 0 }]]),
})

function place(parent: Tile, child: Tile, x: number, y: number) {
  for (const [id, p] of child.points) parent.points.set(id, { x: x + p.x, y: y + p.y })
}

function columns(n: number) {
  return n <= 3 ? n : Math.round(Math.sqrt(n * 1.26))
}

// Each column is as wide as its widest card, and each row as tall as its
// tallest. A pipeline turns at the outside edge of each row.
function grid(tiles: Tile[], across: number, gap: number, fold = false): Tile {
  const widths = Array<number>(across).fill(0)
  const heights = Array<number>(Math.ceil(tiles.length / across)).fill(0)
  const cells = tiles.map((t, i) => {
    const row = Math.floor(i / across)
    const col = fold && row % 2 ? across - 1 - (i % across) : i % across
    widths[col] = Math.max(widths[col], t.width)
    heights[row] = Math.max(heights[row], t.height)
    return { t, row, col }
  })
  const result: Tile = { width: 0, height: 0, points: new Map() }
  const left = widths.map((w) => {
    const x = result.width
    result.width += w + gap
    return x
  })
  const top = heights.map((h) => {
    const y = result.height
    result.height += h + 88
    return y
  })
  result.width -= gap
  result.height -= 88
  for (const { t, row, col } of cells) {
    place(
      result,
      t,
      left[col] + Math.round((widths[col] - t.width) / 2),
      top[row] + Math.round((heights[row] - t.height) / 2),
    )
  }
  return result
}

// Iterative DFS gives a topological order for DAGs. In a cycle only edges
// returning to an ancestor run against that order, so they can be left out
// of layer assignment without removing any actual connections.
function layers(nodes: Vertex[]) {
  const seen = new Set<Vertex>()
  const finished: Vertex[] = []
  for (const node of [...nodes.filter((n) => !n.incoming.size), ...nodes]) {
    if (seen.has(node)) continue
    const stack = [{ node, edges: node.outgoing.values() }]
    seen.add(node)
    while (stack.length) {
      const top = stack.at(-1)!
      const edge = top.edges.next()
      if (edge.done) {
        finished.push(top.node)
        stack.pop()
      } else if (!seen.has(edge.value)) {
        seen.add(edge.value)
        stack.push({ node: edge.value, edges: edge.value.outgoing.values() })
      }
    }
  }
  for (const n of finished.reverse()) {
    let rank = 0
    for (const p of n.incoming) rank = Math.max(rank, p.rank + 1)
    n.rank = rank
  }
  const rows: Vertex[][] = []
  for (const n of nodes) (rows[n.rank] ??= []).push(n)
  return rows
}

// Sweep in both directions. A branch follows the average position of its
// neighbors in the previous layer, reducing crossing lines between rows.
function orderRows(rows: Vertex[][]) {
  const index = (row: Vertex[]) => row.forEach((n, i) => (n.order = (i + 0.5) / row.length))
  rows.forEach(index)
  for (const down of [true, false, true, false]) {
    for (const row of down ? rows : rows.toReversed()) {
      for (const n of row) {
        let sum = 0,
          count = 0
        for (const adjacent of down ? n.incoming : n.outgoing) {
          if (down ? adjacent.rank >= n.rank : adjacent.rank <= n.rank) continue
          sum += adjacent.order
          count++
        }
        if (count) n.order = sum / count
      }
      row.sort((a, b) => a.order - b.order)
      index(row)
    }
  }
}

function flow(nodes: Vertex[]): Tile {
  // Keep the original selection order for siblings with equal scores.
  nodes.sort((a, b) => a.order - b.order)
  const rows = layers(nodes)
  const gap = Math.max(...nodes.map((n) => n.gap))
  const pipeline = (chain: Vertex[]) => {
    // A feedback or bypass line would run through a card in a single row.
    const bypass = chain.some((n) => [...n.outgoing].some((m) => Math.abs(m.rank - n.rank) > 1))
    const cards = chain.map((n) => tile(n.block))
    // Keep a short run aligned with ports the designer explicitly chose.
    if (!bypass && cards.length <= 6) {
      const directions = new Set(chain.flatMap((n) => n.direction ?? []))
      const direction = directions.size === 1 ? directions.values().next().value : undefined
      if (direction === 'top' || direction === 'left') cards.reverse()
      if (direction === 'top' || direction === 'bottom') return grid(cards, 1, 0)
      if (cards.length <= 4) return grid(cards, cards.length, gap)
    }
    return grid(cards, cards.length <= 4 ? 2 : columns(cards.length), gap, true)
  }
  if (rows.length === nodes.length) return pipeline(rows.flat())
  orderRows(rows)
  // Keep large fan-outs and long stretches between branches within reach
  // at normal zoom. A whole dependency layer precedes the next one.
  const strips: Tile[] = []
  const maxAcross = Math.max(8, columns(nodes.length))
  for (let i = 0; i < rows.length;) {
    const row = rows[i]
    if (row.length === 1) {
      const start = i
      while (rows[i]?.length === 1) i++
      const chain = rows.slice(start, i).flat()
      if (chain.length > 6) strips.push(pipeline(chain))
      else strips.push(...chain.map((n) => tile(n.block)))
    } else {
      const count = Math.ceil(row.length / Math.ceil(row.length / maxAcross))
      for (let j = 0; j < row.length; j += count) {
        const cards = row.slice(j, j + count).map((n) => tile(n.block))
        strips.push(grid(cards, cards.length, 72))
      }
      i++
    }
  }
  return grid(strips, 1, 0)
}

/** Arrange only the supplied blocks, without changing the design. All
 * positions are relative to the upper left of the resulting selection. */
export function arrange(
  blocks: readonly Block[],
  edges: readonly Edge[],
  mode: 'flow' | 'grid',
): Map<string, Point> {
  if (!blocks.length) return new Map()
  const regular = () => grid(blocks.map(tile), columns(blocks.length), 72).points
  if (mode === 'grid') return regular()
  const byId = new Map<string, Vertex>()
  for (const block of blocks)
    byId.set(block.id, {
      block,
      incoming: new Set(),
      outgoing: new Set(),
      rank: -1,
      order: byId.size,
      gap: 80,
    })
  for (const edge of edges) {
    const from = byId.get(edge.from),
      to = byId.get(edge.to)
    if (!from || !to || from === to) continue
    from.outgoing.add(to)
    to.incoming.add(from)
    from.direction = edge.fromSide ?? (edge.toSide && opposite[edge.toSide])
    // The editor caps label text at 220 px, plus a pill and arrowhead.
    from.gap = Math.max(from.gap, Math.min(220, edge.label.length * 8) + 56)
  }

  // Lay out disconnected components independently so an unrelated note
  // cannot displace the root of an otherwise centered dependency tree.
  const parts: Tile[] = []
  const seen = new Set<Vertex>()
  for (const start of byId.values()) {
    if (seen.has(start)) continue
    const nodes = [start]
    seen.add(start)
    for (const n of nodes) {
      for (const neighbor of [...n.incoming, ...n.outgoing]) {
        if (seen.has(neighbor)) continue
        nodes.push(neighbor)
        seen.add(neighbor)
      }
    }
    parts.push(nodes.length === 1 ? tile(start.block) : flow(nodes))
  }
  if (parts.length === blocks.length) return regular()
  const totalWidth = parts.reduce((w, t) => w + t.width + 128, 0)
  const totalHeight = parts.reduce((h, t) => h + t.height + 88, 0)
  const across = Math.max(
    1,
    Math.min(parts.length, Math.round(Math.sqrt((1.6 * parts.length * totalHeight) / totalWidth))),
  )
  const layout = parts.length === 1 ? parts[0] : grid(parts, across, 128)
  // Stay within the same coordinate range as the document schema.
  if (layout.width > 1e6 || layout.height > 1e6) return regular()
  return layout.points
}
