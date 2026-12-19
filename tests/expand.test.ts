import assert from 'node:assert/strict'
import test from 'node:test'
import { expandBlock } from '../src/lib/expand.ts'
import { exampleProject } from '../src/lib/example.ts'
import { contains, center } from '../src/lib/geometry.ts'
import type { Block, Board, Bounds } from '../src/lib/model.ts'

function block(
  id: string,
  x: number,
  y: number,
  width = 100,
  height = 60,
  kind: Block['kind'] = 'component',
): Block {
  return { id, title: id, kind, x, y, width, height, body: '', glyph: 'cpu', color: 'slate' }
}
const frame = (id: string, x: number, y: number, width: number, height: number) =>
  block(id, x, y, width, height, 'group')
const board = (...blocks: Block[]): Board => ({ id: 'test', title: 'Test', blocks, edges: [] })
const get = (b: Board, id: string) => b.blocks.find((item) => item.id === id)!
const overlaps = (a: Bounds, b: Bounds) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

function verify(original: Board, result: Board, id: string) {
  assert.deepEqual(center(get(result, id)), center(get(original, id)))
  assert.equal(result.edges, original.edges)
  assert.deepEqual(
    result.blocks.map((b) => b.id),
    original.blocks.map((b) => b.id),
  )
  original.blocks.forEach((a, i) => {
    const moved = result.blocks[i]
    if (a.id !== id && a.kind !== 'group') {
      assert.equal(moved.width, a.width)
      assert.equal(moved.height, a.height)
    }
    original.blocks.forEach((b, j) => {
      const other = result.blocks[j]
      if (a.kind === 'group' && contains(a, b)) assert.ok(contains(moved, other), a.id + ' lost ' + b.id)
      if (i < j && !overlaps(a, b))
        assert.ok(!overlaps(moved, other), a.id + ' now intersects ' + b.id + ' after opening ' + id)
    })
  })
}

test('opening the overview discussion preserves the kernel center and keeps each neighboring layer intact', () => {
  const original = board(
    frame('user', 0, 0, 968, 164),
    block('app', 24, 43, 256, 98),
    block('shell', 356, 43, 256, 98),
    frame('kernel-space', 0, 221, 968, 205),
    block('scheduler', 24, 287, 194, 80),
    block('kernel', 301, 255, 366, 144),
    block('memory', 750, 287, 194, 80),
    frame('hardware', 0, 482, 968, 164),
    block('ram', 356, 525, 256, 98),
  )
  const before = structuredClone(original)
  const layout = expandBlock(original, 'kernel', 428, 288)
  verify(original, layout, 'kernel')
  assert.deepEqual(original, before)
  assert.equal(get(layout, 'scheduler'), get(original, 'scheduler'))
  assert.equal(get(layout, 'memory'), get(original, 'memory'))
  assert.equal(get(layout, 'kernel').width, 428)
  assert.equal(get(layout, 'kernel').height, 288)
  assert.ok(get(layout, 'user').y < 0)
  assert.ok(get(layout, 'hardware').y > 482)
  for (const [group, member] of [
    ['user', 'app'],
    ['user', 'shell'],
    ['hardware', 'ram'],
  ]) {
    assert.equal(get(layout, member).y - get(layout, group).y, 43)
    assert.equal(get(layout, member).x, get(original, member).x)
    assert.equal(get(layout, group).height, 164)
  }
  assert.deepEqual(expandBlock(original, 'kernel', 428, 288), layout)
  assert.equal(expandBlock(layout, 'kernel', 428, 288), layout)
})

test('aligned columns shift together and the next gap absorbs displacement', () => {
  const original = board(
    block('focus', 0, 0),
    block('right', 120, 0),
    block('aligned', 120, 200),
    block('next', 255, 0),
    block('far', 800, 0),
    block('left', -120, 0),
    block('before', -255, 0),
    block('farther', -800, 0),
  )
  const result = expandBlock(original, 'focus', 200, 50)
  verify(original, result, 'focus')
  assert.equal(get(result, 'focus').height, 60)
  assert.equal(get(result, 'right').x, 174)
  assert.equal(get(result, 'aligned').x, 174)
  assert.equal(get(result, 'next').x, 298)
  assert.equal(get(result, 'left').x, -174)
  assert.equal(get(result, 'before').x, -298)
  for (const id of ['far', 'farther']) assert.equal(get(result, id), get(original, id))
})

test('nested frames propagate growth outwards and move complete sibling subtrees together', () => {
  const original = board(
    block('leaf', 50, 75, 50, 50, 'text'),
    frame('inner', 25, 40, 100, 110),
    frame('outer', 0, 0, 150, 180),
    frame('neighbor', 170, 0, 250, 210),
    frame('nested', 200, 40, 186, 145),
    block('stroke', 214, 75, 20, 18, 'drawing'),
    block('note', 230, 110, 130, 68, 'note'),
  )
  const result = expandBlock(original, 'leaf', 410, 200)
  verify(original, result, 'leaf')
  const move = get(result, 'neighbor').x - get(original, 'neighbor').x
  assert.ok(move > 0)
  for (const id of ['neighbor', 'nested', 'stroke', 'note']) {
    assert.deepEqual(get(result, id), { ...get(original, id), x: get(original, id).x + move })
  }
  const reverse = expandBlock({ ...original, blocks: original.blocks.toReversed() }, 'leaf', 410, 200)
  assert.deepEqual(reverse.blocks.toReversed(), result.blocks)
})

test('the discussion uses existing space and excludes frames, drawings and missing items', () => {
  const original = board(
    frame('frame', -500, -500, 1300, 1000),
    block('sketch', 850, 0, 180, 30, 'drawing'),
    block('note', 0, 0, 500, 100, 'note'),
  )
  for (const id of ['frame', 'sketch', 'unknown'])
    assert.equal(expandBlock(original, id, 1200, 800), original)
  for (const width of [0, -100, Number.NaN, Number.POSITIVE_INFINITY])
    assert.equal(expandBlock(original, 'note', width, 800), original)
  assert.equal(expandBlock(original, 'note', 405, 100), original)
  const result = expandBlock(original, 'note', 405, 260)
  assert.equal(get(result, 'note').width, 500)
  assert.equal(get(result, 'frame'), get(original, 'frame'))
  assert.equal(get(result, 'sketch'), get(original, 'sketch'))
})

test('every editable item on each example canvas can open at several sizes without creating overlaps', () => {
  for (const original of exampleProject().boards) {
    for (const item of original.blocks) {
      if (item.kind === 'group' || item.kind === 'drawing') continue
      for (const [w, h] of [
        [214, 121],
        [428, 288],
        [1280, 800],
      ])
        verify(original, expandBlock(original, item.id, w, h), item.id)
    }
  }
})

test('a block straddling a frame cannot cover its contents when a discussion opens', () => {
  const original = board(
    block('focus', 0, 0),
    frame('crossing', 70, 30, 260, 220),
    block('inside', 95, 95, 90, 60),
    frame('other', 340, 30, 190, 220),
    block('right', 360, 80),
  )
  verify(original, expandBlock(original, 'focus', 428, 288), 'focus')
})

test('irregular freeform canvases keep existing containments and all originally disjoint pairs apart', () => {
  let state = 73
  const random = (max: number) => {
    state = (state * 16807) % 2147483647
    return Math.floor((state / 2147483647) * max)
  }
  for (let run = 0; run < 100; run++) {
    const original = board(
      ...Array.from({ length: 20 }, (_, i) => {
        const group = i > 13,
          size = group ? 420 : 180
        return block(
          'item' + i,
          random(1000) - 500,
          random(1000) - 500,
          10 + random(size),
          10 + random(size),
          group ? 'group' : 'component',
        )
      }),
    )
    verify(original, expandBlock(original, 'item0', 150 + random(660), 120 + random(540)), 'item0')
  }
})
