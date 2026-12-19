import assert from 'node:assert/strict'
import test from 'node:test'
import { route } from '../src/lib/geometry.ts'
import { partSketch } from '../src/lib/part-sketch.ts'
import { assertValidDesign } from '../src/lib/portable.ts'

function sketch(text: string) {
  const board = partSketch(text, 'inside')
  assertValidDesign([board])
  assert.deepEqual(board, partSketch(text, 'inside'))
  assert.equal(board.id, 'inside')
  assert.equal(board.title, 'Internals')
  for (const [i, a] of board.blocks.entries()) {
    assert.equal(a.kind, 'component')
    assert.equal(a.body, '')
    assert.equal(a.projectLink, undefined)
    for (const b of board.blocks.slice(i + 1)) {
      assert.ok(
        a.x + a.width + 32 <= b.x ||
          b.x + b.width + 32 <= a.x ||
          a.y + a.height + 32 <= b.y ||
          b.y + b.height + 32 <= a.y,
        `${a.title} overlaps ${b.title}`,
      )
    }
  }
  const byId = new Map(board.blocks.map((part) => [part.id, part]))
  return {
    ...board,
    names: board.blocks.map((part) => part.title),
    links: board.edges.map((edge) => [byId.get(edge.from)!.title, byId.get(edge.to)!.title]),
  }
}

test('blank sketches start empty and simple lists create only the named parts', () => {
  assert.deepEqual(partSketch(' \r\n ', 'home'), { id: 'home', title: 'Internals', blocks: [], edges: [] })
  const { names, links } = sketch(' Pistons, Cylinders \r\n\r\nValves, Pistons\n')
  assert.deepEqual(names, ['Pistons', 'Cylinders', 'Valves'])
  assert.deepEqual(links, [])
})

test('repeated parts connect paths, duplicate edges collapse and arrows preserve direction', () => {
  const input = 'Piston → Connecting rod -> Crankshaft, Piston -> Connecting rod\nCrankshaft → Oil pump'
  const { names, links } = sketch(input)
  assert.deepEqual(names, ['Piston', 'Connecting rod', 'Crankshaft', 'Oil pump'])
  assert.deepEqual(links, [
    ['Piston', 'Connecting rod'],
    ['Connecting rod', 'Crankshaft'],
    ['Crankshaft', 'Oil pump'],
  ])
  assert.deepEqual(partSketch(input, 'home'), partSketch(names.join(' -> '), 'home'))
})

test('a feedback loop can share a branch and opposite arrows have separate paths', () => {
  const { links } = sketch('A → B → C → A, B → D → C')
  assert.deepEqual(links, [
    ['A', 'B'],
    ['B', 'C'],
    ['C', 'A'],
    ['B', 'D'],
    ['D', 'C'],
  ])
  for (const text of ['A → B → A', 'A → B → A, A → C', 'A → B → A, B → C, B → D']) {
    const { blocks, edges } = sketch(text)
    const forward = route(edges[0], blocks[0], blocks[1])
    const back = route(edges[1], blocks[1], blocks[0])
    assert.ok(edges[1].path === 'curve' || forward.p.x !== back.q.x || forward.p.y !== back.q.y)
  }
})

test('Unicode names preserve the first spelling and never become IDs', () => {
  const { names, blocks } = sketch(
    'Réservoir → 接口, Re\u0301servoir → 💧, __proto__, constructor, Frame, frame',
  )
  assert.deepEqual(names, ['Réservoir', '接口', '💧', '__proto__', 'constructor', 'Frame', 'frame'])
  assert.ok(blocks.every((b) => !names.includes(b.id)))
  const { blocks: sizes } = sketch('A, Microarchitecture of interrupts, 地址空间管理器的映射权限')
  assert.ok(sizes.slice(1).every((b) => b.width > sizes[0].width))
})

test('invalid paths explain which line needs attention', () => {
  for (const path of ['→ A', 'A ->', 'A → -> B', 'A -> , B']) {
    assert.throws(() => partSketch('Valid\r\n' + path, 'inside'), /each side.*line 2/)
  }
  assert.throws(() => partSketch('A → A', 'inside'), /different parts.*line 1/)
  assert.throws(() => partSketch(' , , ', 'inside'), /part name/)
  assert.throws(() => partSketch('First\n' + 'a'.repeat(151), 'inside'), /line 2.*150 characters/)
})

test('limits allow exactly 40 parts, 80 distinct connections and 6,000 input characters', () => {
  const list = Array.from({ length: 40 }, (_, i) => 'Part ' + i)
  assert.equal(sketch(list.join(',')).blocks.length, 40)
  assert.throws(() => partSketch(list.join(',') + ', One more', 'inside'), /40 parts/)
  const paths = list.flatMap((part, i) => [1, 2].map((gap) => part + '→' + list[(i + gap) % list.length]))
  assert.equal(sketch([...paths, paths[0]].join(',')).edges.length, 80)
  assert.throws(() => partSketch([...paths, 'Part 1 → Part 4'].join(','), 'inside'), /80 connections/)
  const text = 'a'.repeat(150).padEnd(6000)
  assert.equal(sketch(text).blocks[0].title.length, 150)
  assert.throws(() => partSketch(text + ' ', 'inside'), /6,000 characters/)
})
