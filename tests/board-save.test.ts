import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { produce } from 'immer'
import { Conflict, Storage } from '../server/storage.ts'
import { boardEdit, sameBoardSearchContent } from '../src/lib/board-save.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import { maxRequestBytes } from '../src/lib/limits.ts'
import { uid, type Workspace } from '../src/lib/model.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'strata-board-save-'))
  const opened: Storage[] = []
  const open = () => {
    const store = new Storage(dir)
    opened.push(store)
    return store
  }
  t.after(() => {
    for (const store of opened) if (store.db.isOpen) store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { open, file: join(dir, 'workspace.sqlite') }
}

test('only an isolated edit to one existing canvas uses the smaller save', () => {
  const initial: Workspace = { schema: 1, projects: [exampleProject(), blankProject('Second')] }
  const moved = produce(initial, (draft) => {
    draft.projects[0].boards[0].blocks[0].x += 10
  })
  const project = moved.projects[0]
  const edit = boardEdit(initial, moved)
  assert.deepEqual(edit, { projectId: project.id, board: project.boards[0] })
  assert.equal(edit?.board, project.boards[0])
  assert.equal(boardEdit(undefined, moved), undefined)
  assert.equal(boardEdit(initial, initial), undefined)
  const mixed: ((w: Workspace) => void)[] = [
    (w) => {
      w.projects[0].threads[0].messages[0].pinned = true
    },
    (w) => {
      w.projects[0].versions[0].note += 'why'
    },
    (w) => {
      w.projects[0].baseVersionId = null
    },
    (w) => {
      w.projects[0].boards[1].title += 'too'
    },
    (w) => {
      w.projects[0].boards[0].id = 'different'
    },
    (w) => {
      w.projects[0].boards.reverse()
    },
    (w) => {
      w.projects[0].boards.pop()
    },
    (w) => {
      w.projects[1].name = 'Renamed'
    },
    (w) => {
      w.projects.reverse()
    },
    (w) => {
      w.projects.pop()
    },
  ]
  for (const change of mixed) assert.equal(boardEdit(initial, produce(moved, change)), undefined)
})

test('geometry and style leave search alone while text, references and connections refresh it', () => {
  const board = exampleProject().boards[0]
  const styled = produce(board, (b) => {
    b.blocks[0].x++
    b.blocks[0].width++
    b.blocks[0].color = 'mint'
    b.edges[0].dashed = true
  })
  assert(sameBoardSearchContent(board, styled))
  for (const patch of [
    produce(board, (b) => {
      b.title += '!'
    }),
    produce(board, (b) => {
      b.blocks[0].title += '!'
    }),
    produce(board, (b) => {
      b.blocks[0].body += '!'
    }),
    produce(board, (b) => {
      b.blocks[0].id += '-changed'
    }),
    produce(board, (b) => {
      b.edges[0].arrow = 'both'
    }),
    produce(board, (b) => {
      b.edges[0].label += '!'
    }),
    produce(board, (b) => {
      b.edges[0].to = 'other'
    }),
    produce(board, (b) => {
      b.edges.pop()
    }),
  ])
    assert.equal(sameBoardSearchContent(board, patch), false)
})

test('the newest copy of each canvas replays after a crash and folds into a legacy snapshot on close', (t) => {
  const { open, file } = fixture(t)
  const store = open()
  const project = store.workspace.projects[0]
  const [a, b] = project.boards
  store.saveBoard(0, project.id, { ...a, title: 'Earlier' })
  store.saveBoard(1, project.id, { ...b, title: 'Another board' })
  store.saveBoard(2, project.id, { ...a, title: 'Latest' })
  assert.equal(store.project(project.id).threads, project.threads)
  assert.equal(store.project(project.id).versions, project.versions)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM board_edits').get()?.n, 2)
  assert.throws(() => store.db.exec('UPDATE workspace SET rev=rev+1'), /recover recent canvas edits/)
  const expected = JSON.parse(JSON.stringify(store.workspace))
  // Bypass the server's shutdown checkpoint, just like a lost process.
  store.db.close()
  const recovered = open()
  assert.deepEqual(recovered.workspace, expected)
  assert.equal(recovered.revision, 3)
  recovered.close()
  const db = new DatabaseSync(file)
  try {
    const snapshot = db.prepare('SELECT rev, data FROM workspace WHERE id=1').get()
    assert.equal(snapshot?.rev, 3)
    assert.deepEqual(JSON.parse(String(snapshot?.data)), expected)
    assert.equal(db.prepare('SELECT count(*) AS n FROM board_edits').get()?.n, 0)
  } finally {
    db.close()
  }
})

test('stale and failed writes preserve the same committed board, including during a full save', (t) => {
  const { open } = fixture(t)
  const store = open(),
    stale = open()
  const project = store.workspace.projects[0]
  const board = { ...project.boards[0], title: 'Saved' }
  store.saveBoard(0, project.id, board)
  const saved = store.workspace
  assert.throws(() => store.saveBoard(0, project.id, board), Conflict)
  assert.throws(() => stale.saveBoard(0, project.id, board), Conflict)
  assert.throws(() => stale.save(0, stale.workspace), Conflict)
  assert.throws(() => store.saveBoard(1, 'missing', board), /Project not found/)
  assert.throws(() => store.saveBoard(1, project.id, { ...board, id: 'missing' }), /Canvas not found/)
  const broken = structuredClone(board)
  broken.blocks[0].linkedBoardId = 'missing'
  assert.throws(() => store.saveBoard(1, project.id, broken), /missing canvas/)
  store.db.exec(`
    CREATE TEMP TRIGGER fail_patch BEFORE INSERT ON board_edits BEGIN SELECT RAISE(ABORT,'full'); END;
    CREATE TEMP TRIGGER fail_merge BEFORE UPDATE ON workspace BEGIN SELECT RAISE(ABORT,'full'); END;
  `)
  assert.throws(() => store.saveBoard(1, project.id, { ...board, title: 'Lost' }), /full/)
  assert.throws(() => store.save(1, saved), /full/)
  assert.equal(store.workspace, saved)
  assert.equal(store.revision, 1)
  assert.equal(store.db.isTransaction, false)
  const warn = t.mock.method(console, 'warn', () => {})
  store.close()
  assert.equal(warn.mock.callCount(), 1)
  const recovered = open()
  assert.equal(recovered.project(project.id).boards[0].title, 'Saved')
  assert.equal(recovered.revision, 1)
  const next = produce(recovered.workspace, (w) => {
    w.projects[0].name = 'New name'
  })
  assert.equal(recovered.save(1, next), 2)
  assert.equal(recovered.db.prepare('SELECT count(*) AS n FROM board_edits').get()?.n, 0)
  recovered.db.close()
  const final = open()
  assert.equal(final.project(project.id).name, 'New name')
  assert.equal(final.project(project.id).boards[0].title, 'Saved')
})

test('incremental saves count all UTF-8 bytes including existing history and the full-save envelope', (t) => {
  const { open } = fixture(t)
  const store = open()
  const project = blankProject('Large workspace')
  const board = project.boards[0]
  board.title = 'a'
  const workspace: Workspace = { schema: 1, projects: [project] }
  const activity = { id: 'log', kind: 'command', title: 'Output', state: 'completed', detail: '' } as const
  const message = {
    id: 'answer',
    role: 'assistant' as const,
    createdAt: 1,
    text: '',
    activities: [{ ...activity, detail: '' }],
  }
  project.threads[0].messages.push(message)
  const envelope = { workspace, revision: Number.MAX_SAFE_INTEGER, client: uid() }
  const size = Buffer.byteLength(JSON.stringify(envelope))
  message.activities[0].detail = 'x'.repeat(maxRequestBytes - size - 2)
  store.save(0, workspace)
  // Three UTF-8 bytes replace one on the first edit. The second adds one.
  store.saveBoard(1, project.id, { ...board, title: '界' })
  assert.throws(() => store.saveBoard(2, project.id, { ...board, title: '界x' }), /64 MiB workspace limit/)
  assert.equal(store.revision, 2)
  assert.equal(store.project(project.id).boards[0].title, '界')
  store.saveBoard(2, project.id, { ...board, title: 'ab' })
})
