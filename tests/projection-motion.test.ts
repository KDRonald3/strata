import assert from 'node:assert/strict'
import test from 'node:test'
import { projectionFrames } from '../src/components/useProjectionMotion.ts'
import { exampleProject } from '../src/lib/example.ts'
import { projectFocus, screenRect, type Projection } from '../src/lib/projection.ts'

const board = exampleProject().boards[0]
const camera = { x: 118, y: 86, k: 1.18 }
const normal: Projection = { board, camera }
const source = projectFocus(board, 'kernel', 'source', { w: 1220, h: 745 }, camera)

test('the card and contents are ready immediately, with geometry matched by ID across a proposal', () => {
  const snapshot = structuredClone(board)
  const addition = { ...board.blocks[0], id: 'new' }
  const review: Projection = {
    ...source,
    board: {
      ...source.board,
      blocks: [addition, ...source.board.blocks.toReversed().map((b) => ({ ...b, title: 'proposed' }))],
    },
  }
  const render = projectionFrames(normal, review)!
  const first = render(0)
  assert.equal(first.area, review.area)
  assert.equal(first.expanded, 'kernel')
  assert.equal(first.board.edges, review.board.edges)
  assert.equal(first.board.blocks[0], addition)
  assert.deepEqual(first.camera, camera)
  assert.deepEqual(first.board.blocks[1], { ...board.blocks.at(-1), title: 'proposed' })
  assert.equal(render(210), review)
  assert.deepEqual(board, snapshot)
})

test('camera and node geometry ease out along a straight screen path and finish exactly', () => {
  const render = projectionFrames(normal, source)!
  const rect = (p: Projection) =>
    screenRect(
      p.board.blocks.find((b) => b.id === 'kernel')!,
      p.camera,
    )
  const a = rect(normal),
    b = rect(source),
    sample = rect(render(105))
  for (const key of ['left', 'top', 'width', 'height'] as const) {
    assert.ok(Math.abs(sample[key] - (a[key] + (b[key] - a[key]) * 0.875)) < 1e-6)
  }
  const close = projectionFrames(source, normal)!
  assert.equal(close(0).area, undefined)
  assert.equal(close(0).expanded, undefined)
  assert.equal(close(250), normal)
})

test('unfocused camera and data updates, board switches and large diagrams bypass motion', () => {
  assert.equal(projectionFrames(normal, { ...normal, camera: { ...camera, x: 300 } }), undefined)
  assert.equal(projectionFrames(normal, { ...source, board: { ...board, id: 'new' } }), undefined)
  for (const large of [
    { ...board, blocks: Array(121).fill(board.blocks[0]) },
    { ...board, edges: Array(201).fill(board.edges[0]) },
    { ...board, blocks: [{ ...board.blocks[0], points: Array(6001).fill([0, 0]) }] },
  ])
    assert.equal(projectionFrames(normal, { ...source, board: large }), undefined)
})
