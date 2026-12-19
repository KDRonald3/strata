import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeWorkspace } from '../src/lib/merge.ts'
import type { Block, Message, Project, Thread, Workspace } from '../src/lib/model.ts'

function block(id: string): Block {
  return {
    id,
    kind: 'component',
    title: id,
    body: '',
    glyph: 'cpu',
    color: 'mint',
    x: 0,
    y: 0,
    width: 160,
    height: 80,
  }
}

function thread(id: string): Thread {
  return {
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    messages: [
      { id: id + '-prompt', role: 'user', text: 'What should be isolated?', createdAt: 1 },
      { id: id + '-reply', role: 'assistant', text: '', createdAt: 2, runId: id + '-run' },
    ],
  }
}

function project(id: string): Project {
  return {
    id,
    name: id,
    color: 'mint',
    createdAt: 1,
    versions: [],
    baseVersionId: null,
    boards: [
      { id: 'overview', title: 'Overview', blocks: [block('core'), block('mmu'), block('clock')], edges: [] },
      { id: 'ipc', title: 'IPC', blocks: [], edges: [] },
    ],
    threads: [thread('design'), thread('experiment'), thread('audit')],
  }
}

function fixture() {
  const base: Workspace = { schema: 1, projects: [project('Orbit')] }
  const local = structuredClone(base),
    remote = structuredClone(base)
  const mine = local.projects[0],
    theirs = remote.projects[0]
  const merge = () => mergeWorkspace(base, local, remote)
  return { base, local, remote, mine, theirs, merge }
}

function save(p: Project, id: string) {
  p.versions.push({
    id,
    parentId: p.baseVersionId,
    name: id,
    note: '',
    boards: structuredClone(p.boards),
    createdAt: 8,
  })
  p.baseVersionId = id
}

test('unchanged and converged snapshots retain their input references across JSON round trips', () => {
  const { base, mine, local, remote, merge } = fixture()
  mine.boards[0].blocks[0].linkedBoardId = undefined
  remote.projects[0].name = 'Orbit OS'
  assert.equal(merge(), remote)
  mine.name = 'Orbit OS'
  assert.equal(merge(), remote)
  assert.equal(mergeWorkspace(base, local, structuredClone(base)), local)
  // A pin can reach the server just before the terminal event arrives.
  mine.threads[0].messages[0].pinned = true
  remote.projects[0].threads[0].messages[0].pinned = true
  remote.projects[0].threads[0].messages[1].text = 'Result'
  assert.equal(merge(), remote)
  assert.equal(mergeWorkspace(base, remote, local), remote)
})

test('a completed turn preserves local pins, references, queued turns, and unsaved design edits', () => {
  const { base, local, remote, mine, theirs, merge } = fixture()
  const request = mine.threads[0].messages[0]
  request.refs = [{ boardId: 'overview', blockId: 'core', title: 'Kernel' }]
  request.pinned = true
  mine.threads[0].messages[1].pinned = true
  mine.threads[0].updatedAt = 7
  mine.threads[1].messages[1].text = 'Experiment complete'
  mine.boards[0].blocks[0].x = 42
  const done = theirs.threads[0].messages[1]
  done.text = 'Keep drivers outside the kernel.'
  done.activities = [{ id: 'command', kind: 'command', title: 'Test', state: 'completed', detail: 'Passed' }]
  done.proposal = {
    title: 'Add driver host',
    status: 'pending',
    reason: 'Isolate faults',
    changes: [{ kind: 'block', boardId: 'overview', before: null, after: block('host') }],
  }
  theirs.threads[0].updatedAt = 9
  theirs.threads[0].title = 'Isolation'
  const before = structuredClone([base, local, remote])
  const result = merge().projects[0]
  assert.equal(result.boards, mine.boards)
  assert.equal(result.threads[0].updatedAt, 9)
  assert.equal(result.threads[0].title, 'Isolation')
  assert.deepEqual(result.threads[0].messages, [request, { ...done, pinned: true }])
  assert.equal(result.threads[1].messages[1].text, 'Experiment complete')
  assert.equal(result.threads[2].messages[1].runId, 'audit-run')
  assert.equal(result.threads[2].messages[1].text, '')
  assert.deepEqual([base, local, remote], before)
  assert.deepEqual(mergeWorkspace(base, remote, local), { schema: 1, projects: [result] })
})

test('successive completions rebase a queued turn without duplicating or dropping a response', () => {
  const { mine, remote, theirs, merge } = fixture()
  mine.threads.unshift(thread('queued'))
  mine.threads[1].messages[1].pinned = true
  Object.assign(theirs.threads[0].messages[1], { text: 'First result', finishedAt: 30 })
  const first = merge()
  const secondRemote = structuredClone(remote)
  Object.assign(secondRemote.projects[0].threads[1].messages[1], {
    error: 'Experiment failed',
    finishedAt: 40,
  })
  const second = mergeWorkspace(remote, first, secondRemote)
  const threads = second.projects[0].threads
  assert.deepEqual(
    threads.map((t) => t.id),
    ['queued', 'design', 'experiment', 'audit'],
  )
  assert.equal(threads[0].messages.at(-1)?.runId, 'queued-run')
  assert.deepEqual(threads[1].messages[1], { ...theirs.threads[0].messages[1], pinned: true })
  assert.equal(threads[2].messages[1].error, 'Experiment failed')
  assert.equal(threads[3].messages[1].finishedAt, undefined)
  assert.equal(mergeWorkspace(remote, second, secondRemote), second)
})

test('independent additions retain both insertion sequences and message pairs', () => {
  const { mine, theirs, local, remote, merge } = fixture()
  local.projects.unshift(project('New'))
  remote.projects.unshift(project('Other'))
  mine.threads.unshift(thread('local'))
  theirs.threads.unshift(thread('remote'))
  mine.threads[1].messages.push(...thread('second').messages)
  const note: Message = { id: 'note', role: 'user', createdAt: 3, text: 'Scope note', local: true }
  theirs.threads[1].messages.push(note)
  mine.boards[0].blocks.splice(1, 0, block('timer'))
  theirs.boards[0].blocks.push(block('service'))
  const result = merge()
  assert.deepEqual(
    result.projects.map((p) => p.id),
    ['Other', 'New', 'Orbit'],
  )
  const p = result.projects[2]
  assert.deepEqual(
    p.threads.map((t) => t.id),
    ['remote', 'local', 'design', 'experiment', 'audit'],
  )
  assert.deepEqual(p.threads[2].messages.slice(2), [note, ...thread('second').messages])
  assert.deepEqual(
    p.boards[0].blocks.map((n) => n.id),
    ['core', 'timer', 'mmu', 'clock', 'service'],
  )
})

test('independent fields merge on the same block, including removal of an optional field', () => {
  const { base, local, remote, mine, theirs, merge } = fixture()
  for (const w of [base, local, remote]) w.projects[0].boards[0].blocks[0].style = 'icon'
  delete mine.boards[0].blocks[0].style
  mine.boards[0].blocks[0].x = 100
  theirs.boards[0].blocks[0].body = 'New description'
  assert.deepEqual(merge().projects[0].boards[0].blocks[0], {
    ...block('core'),
    x: 100,
    body: 'New description',
  })
})

test('two annotations of the same response survive by decision ID', () => {
  const { mine, theirs, merge } = fixture()
  const refs = [{ boardId: 'overview', title: 'Overview' }]
  mine.threads[0].messages[0].decisions = [
    { id: 'first', quote: 'Keep drivers isolated', refs, createdAt: 5 },
  ]
  theirs.threads[0].messages[0].decisions = [{ id: 'other', quote: 'Support restarts', refs, createdAt: 4 }]
  assert.deepEqual(
    merge().projects[0].threads[0].messages[0].decisions?.map((d) => d.id),
    ['other', 'first'],
  )
})

test('accepts one-sided reordering, simultaneous removals and converged insertions', () => {
  const { mine, theirs, merge } = fixture()
  mine.boards[0].blocks.reverse()
  theirs.boards[0].blocks[1].title = 'Memory manager'
  mine.threads.pop()
  theirs.threads.pop()
  mine.threads.unshift(thread('joint'))
  theirs.threads.unshift(thread('joint'))
  mine.threads[1].title = 'New title'
  const result = merge().projects[0]
  assert.deepEqual(
    result.boards[0].blocks.map((b) => b.title),
    ['clock', 'Memory manager', 'core'],
  )
  assert.deepEqual(
    result.threads.map((t) => t.title),
    ['joint', 'New title', 'experiment'],
  )
})

test('rejects incompatible reorders, ID collisions, field conflicts and edits to deleted items', () => {
  const { mine, theirs, merge } = fixture()
  const a = mine.boards[0].blocks,
    b = theirs.boards[0].blocks
  a.reverse()
  b.unshift(b.pop()!)
  assert.throws(merge, /order.+reload/)
  a.reverse()
  b.push(b.shift()!)
  a.push(block('added'))
  b.push({ ...block('added'), x: 42 })
  assert.throws(merge, /same ID/)
  a.pop()
  b.pop()
  a[0].title = 'Microkernel'
  b[0].title = 'Kernel'
  assert.throws(merge, /title.+reload/)
  a.shift()
  assert.throws(merge, /deleted.+edited/)
})

test('rejects invalid connections, links to removed canvases and deleting every project', () => {
  const { base, local, remote, mine, theirs, merge } = fixture()
  mine.boards[0].blocks.pop()
  theirs.boards[0].edges.push({ id: 'timer', from: 'core', to: 'clock', label: 'tick' })
  assert.throws(merge, /invalid canvas|broken connection/)
  theirs.boards[0].edges.pop()
  mine.boards.pop()
  theirs.boards[0].blocks[0].linkedBoardId = 'ipc'
  assert.throws(merge, /invalid canvas|broken connection/)
  base.projects.push(project('Other'))
  local.projects = [structuredClone(base.projects[0])]
  remote.projects = [structuredClone(base.projects[1])]
  assert.throws(merge, /every project/)
})

test('a version save can merge with chat but never absorbs another draft or concurrent save', () => {
  const { mine, theirs, merge } = fixture()
  save(mine, 'first')
  theirs.threads[1].messages[1].text = 'Tests passed'
  const result = merge().projects[0]
  assert.equal(result.baseVersionId, 'first')
  assert.equal(result.versions[0], mine.versions[0])
  assert.equal(result.threads[1].messages[1].text, 'Tests passed')
  theirs.boards[0].blocks[0].body = 'Concurrent draft'
  assert.throws(merge, /version.+reload/)
  theirs.boards[0].blocks[0].body = ''
  save(theirs, 'other')
  assert.throws(merge, /version.+reload/)
})
