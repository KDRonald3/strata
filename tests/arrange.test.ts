import assert from 'node:assert/strict'
import test from 'node:test'
import { arrange } from '../src/lib/arrange.ts'
import { bounds, center, route } from '../src/lib/geometry.ts'
import type { Block, Edge } from '../src/lib/model.ts'

function node(id: string, width = 230, height = 96): Block {
  return {
    id,
    width,
    height,
    title: id,
    body: '',
    x: 72,
    y: -340,
    glyph: 'cpu',
    kind: 'component',
    color: 'slate',
  }
}
function link(from: string, to: string, label = ''): Edge {
  return { id: from + '-' + to, from, to, label }
}
function layout(blocks: Block[], edges: Edge[], mode: 'flow' | 'grid' = 'flow') {
  const original = structuredClone({ blocks, edges })
  const positions = arrange(blocks, edges, mode)
  assert.equal(positions.size, blocks.length)
  const result = blocks.map((b) => ({ ...b, ...positions.get(b.id) }))
  assert.deepEqual({ blocks, edges }, original)
  assert.deepEqual(arrange(result, edges, mode), positions)
  const area = bounds(result)
  assert.equal(area.x, 0)
  assert.equal(area.y, 0)
  for (const [i, a] of result.entries()) {
    for (const b of result.slice(i + 1)) {
      assert.ok(
        a.x + a.width + 32 <= b.x ||
          b.x + b.width + 32 <= a.x ||
          a.y + a.height + 32 <= b.y ||
          b.y + b.height + 32 <= a.y,
        a.id + ' overlaps ' + b.id,
      )
    }
  }
  return result
}

test('incoming services and hardware stay centered around the kernel', () => {
  const blocks = ['Applications', 'Shell', 'Services', 'Processor', 'Memory', 'Devices'].map((id) => node(id))
  const core = node('Kernel', 326, 144)
  const edges = [
    ...blocks.slice(0, 3).map((b) => link(b.id, core.id, 'System calls')),
    ...blocks.slice(3).map((b) => link(core.id, b.id, 'Access')),
  ]
  const result = layout([core, ...blocks], edges)
  const [kernel, ...parts] = result
  for (const row of [parts.slice(0, 3), parts.slice(3)]) {
    assert.equal(center(bounds(row)).x, center(kernel).x)
    assert.ok(row.every((n) => n.y === row[0].y))
  }
  assert.ok(parts[0].y + parts[0].height + 72 <= kernel.y)
  assert.ok(kernel.y + kernel.height + 72 <= parts[3].y)
  for (const e of edges) {
    const source = result.find((n) => n.id === e.from)!,
      dest = result.find((n) => n.id === e.to)!
    const { label } = route(e, source, dest)
    assert.ok(label.y >= source.y + source.height + 16 && label.y <= dest.y - 16)
  }
})

test('short pipelines follow the arrows, with room for a long label between uneven cards', () => {
  const edges = [link('a', 'b', 'The sequence of pending interrupts'), link('b', 'c')]
  const [c, a, b] = layout([node('c'), node('a', 132, 77), node('b', 255, 181)], edges)
  assert.ok(b.x - a.x - a.width >= 254)
  assert.ok(c.x > b.x + b.width)
  assert.equal(center(a).y, center(b).y)
  assert.ok(Math.abs(center(c).y - center(b).y) <= 0.5)
})

test('a shared source and destination do not force the middle branches to cross', () => {
  const edges = [
    link('start', 'a'),
    link('start', 'b'),
    link('d', 'end'),
    link('c', 'end'),
    link('a', 'c'),
    link('b', 'd'),
  ]
  const [start, a, b, d, c, end] = layout(
    ['start', 'a', 'b', 'd', 'c', 'end'].map((id) => node(id)),
    edges,
  )
  assert.ok(start.y < a.y && a.y < c.y && c.y < end.y)
  assert.equal(a.x, c.x)
  assert.equal(b.x, d.x)
})

test('cycles turn, parallel edges deduplicate and unselected endpoints are ignored', () => {
  const blocks = ['A', 'B', 'C'].map((id) => node(id))
  const edges = [link('A', 'B'), link('B', 'C'), link('C', 'A')]
  const result = layout(blocks, edges)
  assert.ok(new Set(result.map((n) => n.y)).size > 1)
  const noisy = [...edges, link('B', 'C', ''), link('A', 'A'), link('outside', 'C')]
  assert.deepEqual(layout(blocks, noisy), result)
})

test('unrelated blocks use a regular grid and mixed graphs keep independent parts separate', () => {
  assert.deepEqual(arrange([], [], 'flow'), new Map())
  const blocks = Array.from({ length: 9 }, (_, i) => node('n' + i, 128 + i * 20.1, 57 + i * 11.5))
  const grid = layout(blocks, [], 'grid')
  assert.deepEqual(layout(blocks, []), grid)
  assert.deepEqual(grid, layout(blocks, [link('n8', 'n0')], 'grid'))
  assert.ok(Math.abs(center(grid[0]).x - center(grid[3]).x) < 1)
  assert.ok(Math.abs(center(grid[3]).y - center(grid[4]).y) < 1)
  const mixed = layout(blocks, [link('n8', 'n0'), link('n1', 'n2'), link('n1', 'n4'), link('n2', 'n1')])
  assert.ok(mixed[8].x < mixed[0].x)
})

test('a long directed pipeline folds into adjacent cells without recursive graph walks', () => {
  const blocks = Array.from({ length: 5000 }, (_, i) => node('n' + i))
  const edges = blocks.slice(1).map((b, i) => link(blocks[i].id, b.id))
  const result = arrange(blocks, edges, 'flow')
  assert.equal(result.size, blocks.length)
  const span = bounds(blocks.map((b) => ({ ...b, ...result.get(b.id) })))
  assert.ok(span.width < 30000 && span.height < 30000)
  for (const { from, to } of edges) {
    const a = result.get(from)!,
      b = result.get(to)!
    assert.ok((a.x === b.x) !== (a.y === b.y))
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 340)
  }
})

test('a few hundred varied components with branches, loops and unconnected items have no collisions', () => {
  const blocks = Array.from({ length: 300 }, (_, i) =>
    node('n' + i, 134 + ((i * 71) % 287), 57 + ((i * 53) % 142)),
  )
  const edges: Edge[] = []
  for (let i = 1; i < 290; i++) {
    edges.push(link('n' + Math.floor((i - 1) / 3), 'n' + i))
    if (i % 9 === 0) edges.push(link('n' + i, 'n' + Math.floor(i / 4)))
  }
  layout(blocks, edges)
})

test('extreme fan-outs and long runs between branches do not generate a single enormous row or column', () => {
  const blocks = Array.from({ length: 300 }, (_, i) => node('n' + i))
  const fan = blocks.slice(1).map((b) => link('n0', b.id))
  const deep = blocks.slice(1).map((b, i) => link('n' + Math.min(i, 297), b.id))
  for (const edges of [fan, deep]) {
    const placed = layout(blocks, edges)
    const area = bounds(placed)
    assert.ok(area.width < 7200 && area.height < 4800)
    assert.ok(placed[0].y < placed.at(-1)!.y)
  }
})

test('short linear flow follows explicit connector sides instead of bending around the cards', () => {
  const blocks = ['firmware', 'kernel', 'init'].map((id) => node(id))
  const edges = [link('firmware', 'kernel'), link('kernel', 'init')]
  const [firmware, kernel, init] = layout(
    blocks,
    edges.map((edge) => ({ ...edge, fromSide: 'bottom', toSide: 'top' })),
  )
  assert.equal(firmware.x, init.x)
  assert.ok(firmware.y < kernel.y && kernel.y < init.y)
  const [right, middle, left] = layout(
    blocks,
    edges.map((edge) => ({ ...edge, toSide: 'right' })),
  )
  assert.equal(right.y, left.y)
  assert.ok(left.x < middle.x && middle.x < right.x)
})
