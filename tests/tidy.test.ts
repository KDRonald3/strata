import assert from 'node:assert/strict'
import test from 'node:test'
import { exampleProject } from '../src/lib/example.ts'
import { tidyPositions } from '../src/lib/tidy.ts'
import { contains } from '../src/lib/geometry.ts'

test('tidying respects frames, boundaries and other components', () => {
  const board = exampleProject().boards[0]
  const frame = board.blocks.find((n) => n.title === 'User space')!
  const apps = board.blocks.filter((n) => n.kind === 'component' && contains(frame, n))
  const result = tidyPositions(board, apps, 'grid')
  assert.equal(result.size, 3)
  for (const n of apps) assert.ok(contains(frame, { ...n, ...result.get(n.id) }))
  const core = board.blocks.find((n) => n.id === 'kernel')!
  assert.throws(() => tidyPositions(board, [apps[0], core], 'flow'), /same frame/)
  assert.throws(() => tidyPositions(board, [...apps, frame], 'grid'), /inside a frame/)
  const a = { ...core, x: 0, y: 0 },
    b = { ...core, id: 'second', x: 1200, y: 0 },
    c = { ...core, id: 'fixed', x: 420, y: 0 }
  assert.throws(() => tidyPositions({ ...board, blocks: [a, b, c] }, [a, b], 'grid'), /cover another/)
  assert.deepEqual([a.x, b.x, c.x], [0, 1200, 420])
})
