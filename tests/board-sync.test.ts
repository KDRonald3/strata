import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { boardEdit, boardSave, boardUpdateSchema, replaceBoard } from '../src/lib/board-save.ts'
import { exampleProject } from '../src/lib/example.ts'
import type { Board, Workspace } from '../src/lib/model.ts'

function drawing(): Workspace {
  const project = exampleProject()
  const board = project.boards[0]
  const template = board.blocks[3]
  board.blocks.push(...Array.from({ length: 200 }, (_, i) => ({ ...template, id: 'copy-' + i, x: i })))
  return { schema: 1, projects: [project] }
}

test('large drawings send only moved block positions and retain all other references', () => {
  const base = drawing()
  const next = produce(base, (draft) => {
    draft.projects[0].boards[0].blocks[10].x -= 1.25
    draft.projects[0].boards[0].blocks[200].y += 50
  })
  const project = next.projects[0]
  const board = project.boards[0]
  const edit = boardSave(base, next)!
  assert.equal(boardEdit(base, next)?.board, board)
  assert.deepEqual(edit, {
    projectId: project.id,
    board: {
      id: board.id,
      positions: [board.blocks[10], board.blocks[200]].map(({ id, x, y }) => ({ id, x, y })),
    },
  })
  const update = boardUpdateSchema.parse(JSON.parse(JSON.stringify(edit.board)))
  const result = replaceBoard(base, edit.projectId, update)
  assert.deepEqual(result.workspace, next)
  assert.equal(result.previous, base.projects[0].boards[0])
  assert.equal(result.board.edges, board.edges)
  assert.equal(result.board.blocks[4], board.blocks[4])
  assert.equal(result.workspace.projects[0].threads, project.threads)
  assert.equal(result.workspace.projects[0].versions, project.versions)
  assert.equal(result.workspace.projects[0].boards[1], project.boards[1])
})

test('geometry changes cannot hide any simultaneous content, style, structural or history edits', () => {
  const base = drawing()
  const changes: ((board: Board) => void)[] = [
    (b) => {
      b.title = 'Other'
    },
    (b) => {
      b.blocks[0].body += '!'
    },
    (b) => {
      b.blocks[0].width++
    },
    (b) => {
      b.blocks[0].color = 'mint'
    },
    (b) => {
      b.blocks[0].points = [[10, 20]]
    },
    (b) => {
      b.blocks[0].linkedBoardId = 'memory'
    },
    (b) => {
      b.blocks.reverse()
    },
    (b) => {
      b.blocks.pop()
    },
    (b) => {
      b.edges[0].dashed = true
    },
    (b) => {
      b.edges.reverse()
    },
  ]
  for (const change of changes) {
    const next = produce(base, (draft) => {
      const board = draft.projects[0].boards[0]
      board.blocks[0].x++
      change(board)
    })
    assert.equal(boardSave(base, next)?.board, next.projects[0].boards[0])
  }
  const mixed = produce(base, (draft) => {
    draft.projects[0].boards[0].blocks[0].x++
    draft.projects[0].threads[0].messages[0].pinned = true
  })
  assert.equal(boardSave(base, mixed), undefined)
})

test('small graphs with long notes or strokes avoid resending their contents on every nudge', () => {
  for (const heavyweight of ['note', 'stroke']) {
    const project = exampleProject()
    const block = project.boards[0].blocks[0]
    if (heavyweight === 'note') block.body = 'A'.repeat(50_000)
    else block.points = Array.from({ length: 2500 }, (_, i) => [i, i])
    const base: Workspace = { schema: 1, projects: [project] }
    const next = produce(base, (w) => {
      w.projects[0].boards[0].blocks[0].x++
    })
    const edit = boardSave(base, next)!
    assert('positions' in edit.board)
    assert.deepEqual(replaceBoard(base, project.id, edit.board).workspace, next)
  }
})
