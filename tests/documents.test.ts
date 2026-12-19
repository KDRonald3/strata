import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { combineResults, embeddingDocuments, projectEntries, type SearchEntry } from '../src/lib/documents.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import type { Block, Board, Message, Project, Version } from '../src/lib/model.ts'
import { SearchIndex } from '../src/lib/search.ts'

function fixture() {
  const project = blankProject('Test system')
  const block = (id: string, title: string, body: string): Block => ({
    id,
    title,
    body,
    kind: 'component',
    glyph: 'chip',
    color: 'blue',
    x: 0,
    y: 0,
    width: 140,
    height: 60,
  })
  const board: Board = {
    id: 'core',
    title: 'System',
    blocks: [
      block('a', 'Driver', 'New interface.'),
      block('b', 'Core', 'Validates requests.'),
      { ...block('draw', 'Sketch', ''), kind: 'drawing' },
    ],
    edges: [
      { id: 'call', from: 'a', to: 'b', label: 'Dispatch' },
      { id: 'back', from: 'b', to: 'a', label: '' },
    ],
  }
  const legacy = structuredClone(board)
  legacy.blocks[0].title = 'Transport'
  legacy.blocks[0].body = 'Only retain the legacy transport handle.'
  legacy.edges[0].label = 'Forward call'
  const retired: Board = {
    id: 'removed',
    title: 'Retired',
    blocks: [block('b', 'Core', 'Validates requests.')],
    edges: [],
  }
  const snapshot = (id: string, createdAt: number, boards: Board[]): Version => ({
    id,
    name: 'Snapshot ' + createdAt,
    note: '',
    parentId: null,
    createdAt,
    boards: structuredClone(boards),
  })
  project.boards = [board]
  project.versions = [
    snapshot('one', 1, [legacy, retired]),
    snapshot('two', 2, [legacy, retired]),
    snapshot('three', 3, [board]),
  ]
  project.versions[0].boards[0].blocks[0].x = 721
  project.versions[1].boards[0].edges[1].dashed = true
  project.versions[2].boards[0].blocks[1].color = 'rose'
  project.threads[0].boardId = 'core'
  return project
}

function message(id: string, role: Message['role'], opts: Partial<Message> = {}): Message {
  return { id, role, text: id, createdAt: 10, ...opts }
}

function messages(project: Project, ...turns: Message[]) {
  project.threads[0].messages = turns
  return projectEntries(project).filter((d) => d.kind === 'message')
}

function where(d: SearchEntry) {
  return [d.versionId, d.boardId, d.itemId]
}

test('current content wins, otherwise the newest snapshot containing distinct text is linked', () => {
  const p = fixture()
  const before = structuredClone(p)
  const docs = projectEntries(p)
  assert.deepEqual(p, before)
  assert.equal(new Set(docs.map((d) => d.id)).size, docs.length)
  assert.equal(docs.filter((d) => d.kind === 'version').length, 3)
  const items = docs.filter((d) => d.kind === 'component')
  assert.deepEqual(items.filter((d) => d.itemId === 'a').map(where), [
    [undefined, 'core', 'a'],
    ['two', 'core', 'a'],
  ])
  // The same ID and text on a different board are independent destinations.
  assert.deepEqual(items.filter((d) => d.itemId === 'b').map(where), [
    [undefined, 'core', 'b'],
    ['two', 'removed', 'b'],
  ])
  assert.ok(!items.some((d) => d.itemId === 'draw'))
  const [legacy] = new SearchIndex(docs).search('"legacy transport handle"')
  assert.deepEqual(where(legacy.doc), ['two', 'core', 'a'])
  assert.match(legacy.doc.source, /v2.*System/)
  const [connector] = new SearchIndex(docs).search('"forward call"')
  assert.deepEqual(where(connector.doc), ['two', 'core', 'call'])
  assert.equal(connector.doc.body, 'Transport → Core')
  assert.deepEqual(
    items.filter((d) => d.itemId === 'back').map((d) => d.body),
    ['Core → Driver', 'Core → Transport'],
  )
})

test('a changed body is searchable even if the title stays put, and moving an item makes no extra hit', () => {
  const p = fixture()
  const board = p.versions[0].boards[0]
  board.blocks[1].body = 'Legacy cost accounting'
  board.edges[1].arrow = 'both'
  const docs = projectEntries(p)
  const old = docs.find((d) => d.body === 'Legacy cost accounting')!
  assert.equal(old.title, 'Core')
  assert.deepEqual(where(old), ['one', 'core', 'b'])
  assert.equal(docs.find((d) => d.versionId === 'one' && d.itemId === 'back')!.body, 'Core ↔ Transport')
  assert.equal(docs.filter((d) => d.boardId === 'core' && d.itemId === 'a').length, 2)
})

test('historical vector passages and exact search share a single destination', () => {
  const p = fixture()
  const docs = projectEntries(p)
  const entries = new Map(docs.map((d) => [d.id, d]))
  const passages = embeddingDocuments({ schema: 1, projects: [p] })
  const target = passages.filter((d) => d.text.includes('legacy transport handle'))
  assert.equal(target.length, 1)
  const connector = passages.filter((d) => d.text.includes('Forward call'))
  assert.equal(connector.length, 1)
  const vectors = [
    { id: target[0].id, score: 0.89 },
    { id: connector[0].id, score: 0.86 },
  ]
  const semantic = combineResults([], vectors, entries, () => true, 'old device protocol')
  assert.deepEqual(
    semantic.map((h) => where(h.doc)),
    [
      ['two', 'core', 'a'],
      ['two', 'core', 'call'],
    ],
  )
  const lexical = new SearchIndex(docs).search('legacy transport handle')
  const combined = combineResults(lexical, vectors, entries, () => true, 'legacy transport handle')
  assert.equal(combined.filter((h) => h.doc.itemId === 'a' && h.doc.versionId === 'two').length, 1)
  assert.deepEqual(
    combineResults([], vectors, entries, () => true, '“unmatched phrase”'),
    [],
  )
})

test('a paired reply follows the original reference to the exact version, not the latest similar one', () => {
  const p = fixture()
  const [question, answer] = messages(
    p,
    message('ask', 'user', {
      versionId: 'one',
      refs: [{ boardId: 'core', blockId: 'a', title: 'Transport' }],
    }),
    message('reply', 'assistant'),
  )
  for (const d of [question, answer]) {
    assert.deepEqual(where(d), ['one', 'core', 'a'])
    assert.equal(d.threadId, p.threads[0].id)
    assert.ok(d.keywords?.includes('Transport'))
    assert.ok(d.keywords?.includes('Driver'))
  }
  assert.equal(answer.messageId, 'reply')
  assert.equal(question.messageId, 'ask')
})

test('decisions can be retrieved by the original or current label of the same component or connection', () => {
  const p = fixture()
  const other = structuredClone(p.boards[0])
  other.id = 'other'
  other.blocks[0].title = 'Unrelated console'
  other.edges[0].label = 'Unrelated request'
  p.boards.push(other)
  const refs = [
    { boardId: 'core', blockId: 'a', title: 'Transport' },
    { boardId: 'core', edgeId: 'call', title: 'Forward call' },
  ]
  const docs = messages(
    p,
    ...refs.map((ref, i) =>
      message('note-' + i, 'user', {
        text: 'Deliver each request independently.',
        local: true,
        versionId: 'one',
        decisions: [
          { id: 'link-' + i, quote: 'Deliver each request independently.', createdAt: 14, refs: [ref] },
        ],
      }),
    ),
  )
  const index = new SearchIndex(docs)
  const embeddings = embeddingDocuments({ schema: 1, projects: [p] })
  for (const [i, current] of ['Driver', 'Dispatch'].entries()) {
    const doc = docs[i]
    const vector = embeddings.find((v) => v.id === doc.id + '#0')
    assert.ok(doc.pinned)
    assert.deepEqual(where(doc), ['one', 'core', i === 0 ? 'a' : 'call'])
    for (const label of [refs[i].title, current]) {
      assert.equal(index.search('"' + label + '"')[0]?.doc.id, doc.id)
      assert.ok(vector?.text.includes(label))
    }
    assert.ok(!doc.keywords?.some((value) => value.includes('Unrelated')))
  }
  assert.equal(index.search('Unrelated').length, 0)
})

test('decision references direct navigation and pin only their source message', () => {
  const p = fixture()
  const [question, answer] = messages(
    p,
    message('ask', 'user', {
      versionId: 'two',
      refs: [{ boardId: 'core', blockId: 'a', title: 'Transport' }],
    }),
    message('reply', 'assistant', {
      text: 'Save the return path.',
      decisions: [
        {
          id: 'decision',
          quote: 'Save the return path.',
          createdAt: 12,
          refs: [{ boardId: 'core', edgeId: 'back', title: 'Reverse channel' }],
        },
      ],
    }),
  )
  assert.deepEqual(where(question), ['two', 'core', 'a'])
  assert.deepEqual(where(answer), ['two', 'core', 'back'])
  assert.ok(!question.pinned)
  assert.ok(answer.pinned)
  assert.equal(answer.body, 'Save the return path.')
  const [hit] = new SearchIndex([question, answer]).search('"reverse channel"', { filter: (d) => !!d.pinned })
  assert.equal(hit.doc.messageId, 'reply')
  const vector = embeddingDocuments({ schema: 1, projects: [p] }).find((d) => d.id === answer.id + '#0')
  assert.ok(vector?.text.includes('Reverse channel'))
})

test('proposal navigation identifies removed edges, falls through missing additions and keeps the pair together', () => {
  const p = fixture()
  const board = p.versions[0].boards[0]
  const turn = messages(
    p,
    message('ask', 'user', { versionId: 'one' }),
    message('reply', 'assistant', {
      proposal: {
        title: 'Simplify the call sequence',
        reason: 'The return path is redundant.',
        status: 'pending',
        changes: [
          {
            kind: 'block',
            boardId: 'core',
            before: null,
            after: { ...board.blocks[0], id: 'pending-addition' },
          },
          { kind: 'edge', boardId: 'core', before: board.edges[1], after: null },
        ],
      },
    }),
  )
  for (const d of turn) assert.deepEqual(where(d), ['one', 'core', 'back'])
})

test('draft context and nearby revisions never produce a nonexistent focus', () => {
  const p = fixture()
  const docs = messages(
    p,
    message('draft', 'user', {
      fromDraft: true,
      versionId: 'two',
      refs: [{ boardId: 'core', blockId: 'a', title: 'Driver' }],
    }),
    message('answer', 'assistant', { versionId: 'two' }),
    message('local', 'user', {
      local: true,
      versionId: 'one',
      refs: [{ boardId: 'removed', blockId: 'b', title: 'Core' }],
    }),
    message('unrelated', 'assistant', { boardId: 'core' }),
    message('legacy', 'user', { refs: [{ boardId: 'removed', blockId: 'b', title: 'Core' }] }),
    message('stale', 'user', {
      local: true,
      versionId: 'missing',
      refs: [{ boardId: 'core', edgeId: 'a', title: 'Wrong type' }],
    }),
  )
  assert.deepEqual(docs.map(where), [
    [undefined, 'core', 'a'],
    [undefined, 'core', 'a'],
    ['one', 'removed', 'b'],
    [undefined, 'core', undefined],
    ['two', 'removed', 'b'],
    [undefined, 'core', undefined],
  ])
  assert.ok(!docs[3].keywords?.includes('Core'))
  assert.ok(!docs[5].keywords?.includes('Driver'))
})

test('vague modularity search still reaches the historical kernel discussion in the example project', () => {
  const p = exampleProject()
  const index = new SearchIndex(projectEntries(p))
  const [requirement] = index.search('granular kernel architecture')
  assert.equal(requirement.doc.kind, 'message')
  assert.match(requirement.doc.body, /independent.*swap/i)
  assert.deepEqual(where(requirement.doc), ['v2', 'system', 'kernel'])
  const [original] = index.search('"shared address space"')
  assert.deepEqual(where(original.doc), ['v2', 'system', 'kernel'])
})

test('board-only links prefer the captured board and can reopen a deleted canvas', () => {
  const p = fixture()
  const docs = messages(
    p,
    message('explicit', 'user', { boardId: 'removed', versionId: 'one' }),
    message('paired', 'assistant'),
    message('fallback', 'user', { local: true, refs: [{ boardId: 'removed', title: 'Retired' }] }),
  )
  assert.deepEqual(docs.map(where), [
    ['one', 'removed', undefined],
    ['one', 'removed', undefined],
    ['two', 'removed', undefined],
  ])
})

test('a new proposal item can be focused in the draft when it is absent from the recorded snapshot', () => {
  const p = fixture()
  const added = { ...p.boards[0].blocks[0], id: 'watchdog', title: 'Timeout sentinel' }
  p.boards[0].blocks.push(added)
  const [question, reply] = messages(
    p,
    message('ask', 'user', { versionId: 'three' }),
    message('reply', 'assistant', {
      proposal: {
        title: 'Detect timeouts',
        reason: 'Warn about unresponsive devices.',
        status: 'applied',
        changes: [{ kind: 'block', boardId: 'core', before: null, after: added }],
      },
    }),
  )
  for (const doc of [question, reply]) {
    assert.deepEqual(where(doc), [undefined, 'core', 'watchdog'])
    assert.ok(doc.keywords?.includes('Timeout sentinel'))
  }
})

test('long messages keep their final passage, Unicode and source offsets through hybrid ranking', () => {
  const p = fixture()
  const tail = 'Our services can exchange resources independently, without broad authority.'
  const header = 'x' + '🧪'.repeat(24500) + ' ' + 'trace '.repeat(100)
  const text = header + '\n\n' + tail
  p.threads[0].title = 'Capability design'
  const [doc] = messages(p, message('late', 'assistant', { text, pinned: true }))
  const passages = embeddingDocuments({ schema: 1, projects: [p] }).filter((d) =>
    d.id.startsWith(doc.id + '#'),
  )
  const offsets = new Set<number>()
  let last = 0
  for (const d of passages) {
    const start = Number(d.id.split('#')[1])
    assert.ok(!offsets.has(start))
    offsets.add(start)
    const body = d.text.slice(d.text.indexOf('\n') + 1)
    assert.ok(body.length <= 900)
    assert.equal(Buffer.from(body).toString('utf8'), body)
    assert.ok(text.slice(start).startsWith(body))
    assert.ok(!text.slice(last, start).trim(), 'No content was skipped')
    last = start + body.length
    assert.equal(d.metadata.projectId, p.id)
    assert.equal(d.metadata.pinned, true)
  }
  assert.equal(last, text.length)
  const result = passages.at(-1)!
  assert.ok(result.text.endsWith(tail))
  assert.ok(Number(result.id.split('#')[1]) > 48000)
  const query = 'Capability'
  const lexical = new SearchIndex([doc]).search(query)
  assert.equal(lexical.length, 1)
  const before = lexical[0].snippet
  const [best] = combineResults(
    lexical,
    [{ id: result.id, score: 0.84 }],
    new Map([[doc.id, doc]]),
    () => true,
    query,
  )
  assert.ok(best.snippet.includes(tail))
  assert.equal(lexical[0].snippet, before)
})

test('a title without body text is still indexed exactly once', () => {
  const p = fixture()
  p.versions[0].note = ''
  const passages = embeddingDocuments({ schema: 1, projects: [p] }).filter((d) => d.id.includes('/v/one#'))
  assert.equal(passages.length, 1)
  assert.ok(passages[0].text.includes('Snapshot 1'))
})

test('search follows a T3 turn past progress updates and keeps local notes independent', () => {
  const p = fixture()
  const [question, progress, note, final] = messages(
    p,
    message('question', 'user', {
      versionId: 'one',
      refs: [{ boardId: 'core', blockId: 'a', title: 'Transport' }],
    }),
    message('progress', 'assistant'),
    message('note', 'user', { local: true, boardId: 'removed', versionId: 'two' }),
    message('final', 'assistant', { runId: 'run', finishedAt: 200, boardId: 'core' }),
  )
  for (const d of [question, progress, final]) {
    assert.deepEqual(where(d), ['one', 'core', 'a'])
    assert.ok(d.keywords?.includes('Transport'))
  }
  assert.deepEqual(where(note), ['two', 'removed', undefined])
  assert.ok(!note.keywords?.includes('Transport'))
  assert.equal(final.updatedAt, 200)
})
