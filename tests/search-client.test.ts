import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { type Hit, projectEntries } from '../src/lib/documents.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import type { Workspace } from '../src/lib/model.ts'
import { SearchIndex } from '../src/lib/search.ts'
import { SearchClient } from '../src/lib/search-client.ts'
import {
  changes,
  SearchEngine,
  type SearchQuery,
  type SearchResponse,
  type SearchWork,
} from '../src/lib/search-engine.ts'

const prompt = 'granular kernel architecture'
const vague: SearchQuery = { text: prompt, filter: 'All' }
const workspace = (): Workspace => ({ schema: 1, projects: [exampleProject()] })
const query = (client: SearchClient, ws: Workspace, request: SearchQuery) =>
  new Promise<Hit[]>((resolve) => client.query(ws, request, resolve))

test('only finished rankings skip inference, scoped to the query, filter, project and searchable content', async (t) => {
  const client = new SearchClient()
  t.after(() => client.dispose())
  const source = workspace()
  const project = source.projects[0]
  const scoped = { ...vague, projectId: project.id }
  const matches = await query(client, source, scoped)
  assert.equal(client.peekRanked(source, scoped), undefined)
  const vectors = [{ id: matches[1].doc.id + '#0', score: 0.94 }]
  await query(client, source, { ...scoped, vectors, partial: true })
  assert.equal(client.peekRanked(source, scoped), undefined)
  const complete = await query(client, source, { ...scoped, vectors, partial: false })
  assert.equal(client.peekRanked(source, scoped), complete)
  assert.equal(client.peekRanked(source, vague), undefined)
  assert.equal(client.peekRanked(source, { ...scoped, filter: 'Messages' }), undefined)
  assert.equal(client.peekRanked(source, { ...scoped, text: 'kernel' }), undefined)
  // A long query generates many previews. Keep the final ranking on return.
  for (let length = 1; length < prompt.length; length++)
    await query(client, source, { ...scoped, text: prompt.slice(0, length) })
  assert.equal(client.peekRanked(source, scoped), complete)
  const missing = { ...scoped, text: 'absentneedle392048' }
  await query(client, source, { ...missing, vectors: [] })
  assert.deepEqual(client.peekRanked(source, missing), [])
  const moved = produce(source, (draft) => {
    draft.projects[0].boards[0].blocks[0].x += 10
  })
  client.warm(moved)
  assert.equal(client.peekRanked(moved, scoped), complete)
  const revised = produce(moved, (draft) => {
    draft.projects[0].threads[0].messages[0].text = 'The modularity requirement has changed.'
  })
  client.warm(revised)
  assert.equal(client.peekRanked(revised, scoped), undefined)
  assert.equal(client.peekRanked(revised, missing), undefined)
})

test('moving an item reuses cached search results until a searchable field changes', async (t) => {
  const sent: SearchWork[] = []
  const worker = {
    postMessage: (msg: SearchWork) => sent.push(msg),
    terminate: () => {},
  } as unknown as Worker
  const client = new SearchClient(() => worker)
  t.after(() => client.dispose())
  const initial = workspace()
  const answer = query(client, initial, vague)
  worker.onmessage?.({ data: { id: 1, hits: [] } } as MessageEvent)
  const original = await answer
  const moved = produce(initial, (draft) => {
    draft.projects[0].boards[0].blocks[0].x += 30
  })
  assert.equal(await query(client, moved, vague), original)
  assert.equal(sent.length, 2)
  const renamed = produce(moved, (draft) => {
    draft.projects[0].boards[0].blocks[0].title = 'New label'
  })
  client.warm(renamed)
  assert.equal(client.peek(renamed, vague), undefined)
  assert.equal(sent.length, 3)
  const update = sent[2]
  assert('projects' in update)
  assert.equal(update.projects[0].boards![0].blocks[0].title, 'New label')
  assert.equal(update.projects[0].threads, undefined)
})

test('subject searches keep a saved reason visible despite many versions of the same object', async () => {
  const ws = workspace()
  const p = ws.projects[0]
  const decision = p.threads.find((t) => t.title === 'Service boundaries')!.messages[0]
  for (let i = 0; i < 120; i++) {
    const v = structuredClone(p.versions[1])
    v.id = 'older' + i
    v.name = 'Interrupt overhead ' + i
    v.boards[0].blocks.find((b) => b.id === 'kernel')!.body = 'Run kernel interrupt measurement ' + i
    p.versions.push(v)
  }
  // The vector index can return nothing but snapshots for a short query.
  const vectors = projectEntries(p)
    .filter((d) => d.kind === 'component' && d.title === 'Kernel')
    .slice(0, 100)
    .map((d, i) => ({ id: d.id + '#0', score: 0.9 - i / 500 }))
  assert.equal(vectors.length, 100)
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response))
  await engine.receive({ projects: changes(undefined, ws) })
  for (const scores of [undefined, vectors]) {
    for (const text of ['kernel', 'why is the kernel shaped that way?', 'shape of kernel']) {
      await engine.receive({ id: 1, text, vectors: scores, filter: 'All' })
      const hits = replies.at(-1)!.hits
      const top = hits.slice(0, text === 'kernel' ? 2 : 1)
      const result = top.find((h) => h.doc.messageId === decision.id)
      assert.equal(result?.doc.decisionLabel, 'Decision · Microkernel', text)
      assert.match(result.snippet, /independent processes/)
      if (text === 'kernel') {
        assert(top.some((h) => h.doc.title === 'Kernel'))
        assert.equal(hits[2].doc.title, 'Microkernel')
        assert.match(hits[2].matchedVersion!, /^Kernel in v\d+$/)
        assert.equal(hits[2].doc.versionId, undefined)
        assert.equal(new Set(hits.map((h) => h.doc.id)).size, hits.length)
        assert(hits.filter((h) => h.doc.title === 'Kernel').length > 1)
      }
    }
  }
  await engine.receive({ id: 2, text: 'kernel', vectors, filter: 'Versions' })
  assert(
    replies
      .at(-1)!
      .hits.slice(0, 6)
      .every((h) => h.doc.title === 'Kernel'),
  )
})

test('a historical exact name adds a route to the same working item across renames and no other projects', async () => {
  const ws = workspace()
  const p = ws.projects[0]
  const base = p.versions.at(-1)!.boards[0]
  const board = p.boards[0]
  const id = base.blocks.find((b) => b.title === 'Shell')!.id
  const link = base.edges.find((e) => e.label === 'System calls')!.id
  const renamed = structuredClone(ws)
  const next = renamed.projects[0].boards[0]
  next.blocks.find((b) => b.id === id)!.title = 'Command broker'
  next.edges.find((e) => e.id === link)!.label = 'User requests'
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response))
  await engine.receive({ projects: changes(undefined, ws) })
  await engine.receive({ projects: changes(ws, renamed) })
  for (const [text, title, item] of [
    ['Shell', 'Command broker', id],
    ['System calls', 'User requests', link],
  ]) {
    await engine.receive({ id: 1, text, filter: 'All' })
    const current = replies.at(-1)!.hits.find((h) => h.matchedVersion)
    assert.equal(current?.matchedVersion, text + ' in v3')
    assert.equal(current.doc.title, title)
    assert.equal(current.doc.itemId, item)
    assert.equal(current.doc.boardId, board.id)
    assert.equal(current.doc.projectId, p.id)
    assert.equal(current.doc.versionId, undefined)
    for (const request of [
      { filter: 'Versions' as const, text },
      { filter: 'All' as const, text: '"' + text + '"' },
      { filter: 'All' as const, text, projectId: 'other' },
    ]) {
      await engine.receive({ id: 2, ...request })
      assert(!replies.at(-1)!.hits.some((h) => h.matchedVersion))
    }
  }
})

test('only a decision linked to the requested subject gets credit, including after saving and removing it', async () => {
  const ws = workspace()
  const p = ws.projects[0]
  const m = p.threads[0].messages[0]
  const refs = [{ boardId: 'system', blockId: 'shell', title: 'Command interpreter' }]
  m.refs = [...refs, { boardId: 'system', blockId: 'scheduler', title: 'Scheduler' }]
  m.text = 'Make every launch revocable.'
  m.pinned = true
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response))
  const lookup = async (text: string) => {
    await engine.receive({ id: 1, text, filter: 'Messages' })
    return replies.at(-1)!.hits.find((h) => h.doc.messageId === m.id)
  }
  await engine.receive({ projects: changes(undefined, ws) })
  assert.equal((await lookup('shell'))?.directDecision, undefined)
  const next = structuredClone(ws)
  next.projects[0].threads[0].messages[0].decisions = [{ id: 'reason', quote: m.text, refs, createdAt: 1 }]
  await engine.receive({ projects: changes(ws, next) })
  for (const text of ['shell', 'command interpreter', 'why the shell design?'])
    assert.equal((await lookup(text))?.directDecision, true, text)
  for (const text of ['scheduler', 'shell boot latency', '"Shell"'])
    assert.equal((await lookup(text))?.directDecision, undefined, text)
  await engine.receive({ projects: changes(next, ws) })
  assert.equal((await lookup('shell'))?.directDecision, undefined)
  assert.equal((await lookup('shell'))?.doc.decisionLabel, undefined)
})

test('a subject lookup previews its saved words even when a different paragraph leads the vectors', async () => {
  const ws = workspace()
  const p = ws.projects[0]
  const reply = p.threads[0].messages[1]
  const quote = 'Reserve the last time slot for the display.'
  reply.text = 'Keep the old API stable. ' + 'Measure boot latency. '.repeat(240) + quote
  reply.decisions = [
    {
      id: 'chosen',
      quote,
      createdAt: 1,
      refs: [
        { boardId: 'system', blockId: 'kernel', title: 'Microkernel' },
        { boardId: 'system', blockId: 'scheduler', title: 'Timer queue' },
      ],
    },
  ]
  const doc = projectEntries(p).find((d) => d.messageId === reply.id)!
  const vectors = [{ id: doc.id + '#900', score: 0.98 }]
  const client = new SearchClient()
  const lookup = async (text: string, source = ws) =>
    (await query(client, source, { text, filter: 'Pinned', vectors })).find((h) => h.doc.id === doc.id)!
  try {
    for (const text of ['scheduler', 'why this scheduler?', '"Timer queue"', 'timer queue']) {
      const result = await lookup(text)
      assert.equal(result.snippet, quote, text)
      assert.deepEqual(result.decision, { id: 'chosen', refIndex: 1, label: 'Scheduler' }, text)
      assert.equal(result.doc.decisionLabel, 'Decision · Scheduler')
      assert.equal(result.doc.decisionSubjects, undefined)
    }
    const unkept = await lookup('"boot latency"')
    assert.equal(unkept.decision, undefined)
    assert.match(unkept.snippet, /boot latency/)
    const next = structuredClone(ws)
    const saved = next.projects[0].threads[0].messages[1].decisions!
    saved[0].quote = 'Keep the old API stable.'
    assert.equal((await lookup('scheduler', next)).snippet, saved[0].quote)
    const ambiguous = structuredClone(next)
    ambiguous.projects[0].threads[0].messages[1].decisions!.push({ ...saved[0], id: 'other', quote })
    assert.equal((await lookup('scheduler', ambiguous)).decision, undefined)
  } finally {
    client.dispose()
  }
})

test('recents and pins work during indexing and only the last typed query runs once ready', async () => {
  const source = workspace()
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response), 0)
  const building = engine.receive({ projects: changes(undefined, source) })
  await engine.receive({ id: 1, filter: 'All', text: '' })
  await engine.receive({ id: 2, filter: 'Pinned', text: '' })
  await engine.receive({ id: 3, filter: 'All', text: 'kern' })
  await engine.receive({ id: 4, ...vague })
  assert.deepEqual(
    replies.map((r) => r.id),
    [1, 2],
  )
  assert.ok(replies[0].hits.length > 0)
  assert.ok(replies[1].hits.length > 0 && replies[1].hits.every((h) => h.doc.pinned))
  await building
  assert.deepEqual(
    replies.map((r) => r.id),
    [1, 2, 4],
  )
  const best = replies[2].hits[0]
  assert.equal(best.doc.source, 'Service boundaries')
  assert.match(best.snippet, /independent processes/)
  assert.equal(best.doc.itemId, 'kernel')
  assert.equal(best.doc.versionId, 'v2')
})

test('incremental updates preserve unchanged history and refresh pins, destinations and filters', async () => {
  const source = workspace()
  const project = source.projects[0]
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response))
  await engine.receive({ projects: changes(undefined, source) })
  const moved: Workspace = {
    ...source,
    projects: [{ ...project, name: 'Renamed', boards: structuredClone(project.boards) }],
  }
  moved.projects[0].boards[0].blocks[0].x += 40
  const delta = changes(source, moved)
  assert.ok(!('threads' in delta[0]) && !('versions' in delta[0]))
  await engine.receive({ projects: delta })
  await engine.receive({ id: 1, ...vague })
  assert.equal(replies[0].hits[0].doc.projectName, 'Renamed')
  const pinned = structuredClone(moved)
  pinned.projects[0].threads[0].messages[0].pinned = true
  const pinnedId = pinned.projects[0].threads[0].messages[0].id
  await engine.receive({ projects: changes(moved, pinned) })
  await engine.receive({ id: 2, text: 'kernel', filter: 'Pinned' })
  assert.ok(replies[1].hits.some((h) => h.doc.messageId === pinnedId))
  await engine.receive({ id: 3, text: '"shared address space"', filter: 'Versions' })
  assert.equal(replies[2].hits[0].doc.versionId, 'v2')
  await engine.receive({ id: 4, ...vague, projectId: 'other' })
  assert.deepEqual(replies[3].hits, [])
})

test('thread deltas preserve unchanged messages across reordering and refresh names on referenced canvases', async () => {
  const original = workspace()
  const project = original.projects[0]
  const decision = project.threads.find((t) => t.title === 'Service boundaries')!
  const unrelated = project.threads.find((t) => t !== decision)!
  const edited = produce(original, (draft) => {
    const p = draft.projects[0]
    p.threads.find((t) => t.id === unrelated.id)!.messages[0].text = 'Remove the interrupt sentinel'
    p.threads.reverse()
    p.boards[0].blocks[0].body = 'Separate launcher privileges'
  })
  const delta = changes(original, edited)[0]
  assert.deepEqual(
    delta.threads?.map((t) => t.id),
    [unrelated.id],
  )
  assert.deepEqual(
    delta.threadOrder,
    edited.projects[0].threads.map((t) => t.id),
  )
  const detached = produce(edited, (draft) => {
    const p = draft.projects[0]
    p.threads = p.threads.filter((t) => t.id !== unrelated.id)
    p.boards[0].blocks.find((b) => b.id === 'kernel')!.title = 'Message supervisor'
  })
  assert.deepEqual(changes(edited, detached)[0].threads, [])
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((r) => replies.push(r))
  let before: Workspace | undefined
  for (const next of [original, edited, detached, original]) {
    // Match the real worker boundary. Unchanged threads must be looked up by ID.
    await engine.receive({ projects: structuredClone(changes(before, next)) })
    const clean = new SearchEngine((r) => replies.push(r))
    await clean.receive({ projects: changes(undefined, next) })
    for (const text of ['', prompt, 'supervisor', 'interrupt sentinel', '"launcher privileges"']) {
      const request = { id: 1, text, filter: 'All' as const }
      await engine.receive(request)
      await clean.receive(request)
      assert.deepEqual(replies.at(-2), replies.at(-1), text)
    }
    before = next
  }
})

test('a workspace replacement cancels obsolete index builds and stale vector hits', async () => {
  const source = workspace()
  const replacement: Workspace = { schema: 1, projects: [blankProject('Fresh')] }
  const obsolete = projectEntries(source.projects[0])[0].id
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response), 0)
  const initial = engine.receive({ projects: changes(undefined, source) })
  await engine.receive({ ...vague, id: 1 })
  const rebuilt = engine.receive({ projects: changes(source, replacement) })
  await engine.receive({ ...vague, id: 2, vectors: [{ id: obsolete + '#0', score: 1 }] })
  await Promise.all([initial, rebuilt])
  assert.deepEqual(replies, [{ id: 2, hits: [] }])
})

test(
  'blocked workers fall back locally and reopening the same query is synchronous',
  { timeout: 5000 },
  async (t) => {
    const client = new SearchClient(() => {
      throw new Error('Worker blocked')
    })
    t.after(() => client.dispose())
    const source = workspace()
    const answer = await query(client, source, vague)
    assert.equal(answer[0].doc.source, 'Service boundaries')
    assert.equal(client.peek(source, vague), answer)
    let reopened: Hit[] | undefined
    client.query(source, vague, (h) => {
      reopened = h
    })
    assert.equal(reopened, answer)
    const updated = structuredClone(source)
    updated.projects[0].threads[0].messages[0].text = 'hypervisor trampoline'
    assert.equal(client.peek(updated, vague), undefined)
    const changed = await query(client, updated, { text: '"hypervisor trampoline"', filter: 'Messages' })
    assert.equal(changed[0].doc.messageId, updated.projects[0].threads[0].messages[0].id)
    assert.equal(client.peek(source, vague), undefined)
  },
)

test(
  'late replies cannot select the wrong result and worker failure replays the active request',
  { timeout: 5000 },
  async (t) => {
    const sent: SearchWork[] = []
    const worker = {
      postMessage: (msg: SearchWork) => sent.push(msg),
      terminate: () => {},
    } as unknown as Worker
    const client = new SearchClient(() => worker)
    t.after(() => client.dispose())
    const source = workspace()
    const off = client.query(source, { text: 'old', filter: 'All' }, () =>
      assert.fail('cancelled query was delivered'),
    )
    off()
    const answer = query(client, source, vague)
    assert.equal(sent.length, 3)
    worker.onmessage?.({ data: { id: 1, hits: [] } } as MessageEvent)
    worker.onerror?.({} as ErrorEvent)
    assert.equal((await answer)[0].doc.source, 'Service boundaries')
  },
)

test('incremental text changes match a clean build after deletions, reordering, keyword and title edits', async () => {
  const originals = projectEntries(exampleProject())
  const initial = new SearchIndex(originals)
  const retained = originals.filter((_, i) => i % 7 !== 0).reverse()
  const changed = retained.map((d, i) => {
    switch (i % 12) {
      case 0:
        return { ...d, title: 'timer calibration' }
      case 1:
        return { ...d, body: 'new bootloader interface' }
      case 2:
        return { ...d, keywords: ['dma fence'] }
      case 3:
        return { ...d, updatedAt: 7 }
      default:
        return d
    }
  })
  changed.splice(4, 0, { ...changed[0], id: 'insert', body: 'An independent module can be hot swapped.' })
  const next = await SearchIndex.prepare(changed, () => false, 8, initial)
  assert.ok(next)
  const rebuilt = new SearchIndex(changed)
  const baseline = new SearchIndex(originals)
  for (const query of [
    '',
    'kernel',
    prompt,
    'IPC',
    '"shared address space"',
    'calibrat',
    'bootloader',
    'dma fence',
    'hot swap',
    'scheduelr',
  ]) {
    assert.deepEqual(next.search(query), rebuilt.search(query), query)
    assert.deepEqual(initial.search(query), baseline.search(query), query)
  }
  const empty = await SearchIndex.prepare([], () => false, 8, next)
  assert.deepEqual(empty?.search('kernel'), [])
})

test('a partially indexed workspace finds related results without promoting recent answers by accident', async () => {
  const source = workspace()
  const replies: SearchResponse[] = []
  const engine = new SearchEngine((response) => replies.push(response))
  const entries = projectEntries(source.projects[0])
  const newer = entries.find((d) => d.kind === 'message' && d.body.includes('replaceable services'))!
  const related = entries.find((d) => d.kind === 'message' && d.body.includes('payload'))!
  await engine.receive({ projects: changes(undefined, source) })
  const vectors = [
    { id: newer.id + '#0', score: 0.861 },
    { id: related.id + '#0', score: 0.81 },
  ]
  await engine.receive({ ...vague, id: 1 })
  await engine.receive({ ...vague, id: 2, vectors, partial: true })
  await engine.receive({ ...vague, id: 3, vectors, partial: false })
  assert.equal(replies[0].hits[0].doc.source, 'Service boundaries')
  assert.equal(replies[1].hits[0].doc.id, replies[0].hits[0].doc.id)
  assert.ok(replies[1].hits.find((h) => h.doc.id === related.id))
  assert.equal(replies[2].hits[0].doc.id, newer.id)
})
