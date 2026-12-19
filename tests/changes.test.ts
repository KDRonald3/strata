import assert from 'node:assert/strict'
import test from 'node:test'
import { designTools } from '../server/design-tools.ts'
import { applyChanges, boardChanges, describeChanges, designDiff } from '../src/lib/changes.ts'
import type { Block, Change, Design, Proposal } from '../src/lib/model.ts'

function block(id: string, x = 0): Block {
  return {
    id,
    title: id,
    kind: 'component',
    glyph: 'cpu',
    body: 'Original',
    color: 'blue',
    x,
    y: 20,
    width: 178,
    height: 96,
  }
}

function sample(): Design {
  return [
    {
      id: 'arch',
      title: 'Architecture',
      blocks: [block('Kernel'), block('Scheduler', 220), block('Drivers', 440)],
      edges: [
        { id: 'call', from: 'Kernel', to: 'Scheduler', label: 'Run queue' },
        { id: 'timer', from: 'Scheduler', to: 'Drivers', label: '' },
      ],
    },
    { id: 'boot', title: 'Boot', blocks: [], edges: [] },
  ]
}

function harness(boards = sample()) {
  const proposals: Proposal[] = []
  const [read, write] = designTools(boards, 'arch', (proposal) => proposals.push(proposal))
  assert.equal(read.name, 'read_design')
  assert.equal(write.name, 'propose_changes')
  return {
    read: async (input: unknown = {}) => JSON.parse(await read.call(input)),
    submit: async (...operations: unknown[]) => {
      await write.call({ title: 'Kernel update', reason: 'Separate privileges.', operations })
      return proposals.at(-1)!
    },
    proposals,
  }
}

test('merges disjoint or converged edits without mutating either input', () => {
  const boards = sample()
  const target = structuredClone(boards[0])
  target.blocks[0].body = 'New text'
  target.edges[0].dashed = true
  const changes = boardChanges(boards[0], target)
  boards[0].blocks[0].x = 105
  boards[0].edges[0].label = 'Schedule'
  const before = structuredClone({ boards, changes })
  const merged = applyChanges(boards, changes)
  assert.deepEqual(merged[0].blocks[0], { ...target.blocks[0], x: 105 })
  assert.deepEqual(merged[0].edges[0], { ...target.edges[0], label: 'Schedule' })
  assert.deepEqual(applyChanges(merged, changes), merged)
  merged[0].blocks[1].body = 'Test isolation'
  assert.deepEqual({ boards, changes }, before)
})

test('same-field conflict rejects the entire batch, including otherwise valid edits', () => {
  const boards = sample()
  const target = structuredClone(boards[0])
  target.blocks[0].body = 'New text'
  target.edges[0].label = 'Proposed label'
  const changes = boardChanges(boards[0], target)
  boards[0].edges[0].label = 'New manual label'
  const before = structuredClone(boards)
  assert.throws(() => applyChanges(boards, changes), /label.+changed/)
  assert.deepEqual(boards, before)
  assert.throws(() => applyChanges([boards[1]], changes), /canvas.+removed/i)
})

test('blocks stale removals and preserves new links instead of deleting them silently', async () => {
  const boards = sample()
  const { changes } = await harness(boards).submit({ op: 'remove_block', id: 'Scheduler' })
  assert.equal(changes.length, 3)
  assert.deepEqual(applyChanges(boards, changes)[0].edges, [])
  boards[0].blocks[1].x = 200
  assert.throws(() => applyChanges(boards, changes), /edited/)
  boards[0].blocks[1].x = 220
  boards[0].edges[0].path = 'curve'
  assert.throws(() => applyChanges(boards, changes), /edited/)
  delete boards[0].edges[0].path
  boards[0].edges.push({ id: 'new', from: 'Kernel', to: 'Scheduler', label: 'Dispatch' })
  assert.throws(() => applyChanges(boards, changes), /missing block/)
})

test('checks IDs, links, bounds and duplicate edits even on imported proposals', () => {
  const boards = sample()
  const add = (value: Block): Change => ({ kind: 'block', boardId: 'arch', before: null, after: value })
  assert.throws(() => applyChanges(boards, [add(block('call'))]), /share an ID/)
  assert.throws(() => applyChanges(boards, [add(block('Kernel'))]), /exists/)
  assert.throws(() => applyChanges(boards, [add(block('__proto__'))]), /invalid/i)
  assert.throws(() => applyChanges(boards, [add(block('New')), add(block('New'))]), /once/)
  assert.throws(() => applyChanges(boards, [add({ ...block('New'), width: -4 })]), /invalid/)
  assert.throws(() => applyChanges(boards, [add({ ...block('New'), linkedBoardId: 'absent' })]), /missing/)
  assert.throws(
    () =>
      applyChanges(boards, [
        { kind: 'block', boardId: 'arch', before: block('Kernel'), after: block('New') },
      ]),
    /ID/,
  )
  assert.throws(() => applyChanges([boards[0], boards[0]], []), /Duplicate canvas ID/)
  assert.deepEqual(applyChanges(boards, []), boards)
})

test('reads an immutable snapshot and paginates blocks, edges, long descriptions and board indexes', async () => {
  const boards = sample()
  const longText = 'x'.repeat(15000)
  boards[0].blocks[0].body = longText
  for (let i = 0; i < 28; i++) boards[0].blocks.push(block('Task' + i))
  for (let i = 0; i < 52; i++) boards.push({ ...boards[1], id: 'b' + i })
  const { read } = harness(boards)
  boards[0].blocks[0].body = 'Post-snapshot edit'
  const { board, nextOffset } = await read()
  assert.equal(board.blocks[0].bodyLength, longText.length)
  assert.equal(board.blocks.length + board.edges.length, nextOffset)
  assert.equal((await read({ offset: nextOffset })).board.edges[0].id, 'timer')
  const first = await read({ itemId: 'Kernel' })
  const last = await read({ itemId: 'Kernel', offset: first.nextOffset })
  assert.equal(first.block.body + last.block.body, longText)
  assert.equal((await read({ boardId: 'boot' })).board.title, 'Boot')
  const overview = await read({ overview: true })
  assert.equal((await read({ overview: true, offset: overview.nextOffset })).boards.length, 4)
  await assert.rejects(read({ itemId: 'unknown' }), /missing/)
  await assert.rejects(read({ offset: -1 }), /offset/)
})

test('can link new IDs before declaration, rewire an existing edge and cascade a deletion', async () => {
  const boards = sample()
  const { submit } = harness(boards)
  const proposal = await submit(
    { op: 'remove_block', id: 'Scheduler' },
    { op: 'update_edge', id: 'call', edge: { to: 'Queue' } },
    { op: 'add_edge', id: 'new', edge: { from: 'Queue', to: 'Drivers' } },
    { op: 'add_block', id: 'Queue', block: { title: 'Priority queue', linkedBoardId: 'boot' } },
    { op: 'add_block', boardId: 'boot', id: 'Queue', block: { title: 'Startup', kind: 'note' } },
  )
  assert.equal(proposal.status, 'pending')
  const output = applyChanges(boards, proposal.changes)
  assert.deepEqual(
    output[0].edges.map((e) => [e.from, e.to]),
    [
      ['Kernel', 'Queue'],
      ['Queue', 'Drivers'],
    ],
  )
  assert.equal(output[1].blocks[0].kind, 'note')
  assert.deepEqual(boards, sample())
  const summaries = describeChanges(boards, proposal.changes)
  assert.ok(summaries.find((s) => s.id === 'call')!.detail.includes('Priority queue'))
  assert.ok(summaries.some((s) => s.id === 'timer' && s.action === 'removed'))
  const unlink = await harness(output).submit({
    op: 'update_block',
    id: 'Queue',
    block: { linkedBoardId: '' },
  })
  assert.equal(applyChanges(output, unlink.changes)[0].blocks.at(-1)!.linkedBoardId, undefined)
})

test('omitted positions pack without overlaps and explicit coordinates take priority', async () => {
  const boards = sample()
  const { submit } = harness(boards)
  const additions = ['component', 'group', 'note', 'text'].map((kind) => ({
    op: 'add_block',
    id: kind,
    block: { kind, title: kind },
  }))
  const { changes } = await submit(
    ...additions,
    { op: 'add_block', id: 'side', block: { title: 'Side', y: 20 } },
    { op: 'add_block', id: 'fixed', block: { title: 'Fixed', x: 0, y: 148 } },
    { op: 'add_block', id: 'below', block: { title: 'Below', x: 30 } },
  )
  const blocks = applyChanges(boards, changes)[0].blocks
  assert.equal(blocks.at(-3)!.y, 20)
  assert.equal(blocks.at(-2)!.y, 148)
  assert.equal(blocks.at(-1)!.x, 30)
  for (const [i, a] of blocks.entries())
    for (const b of blocks.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
      )
})

test('bad tool input is rejected without affecting earlier proposals, new proposals start fresh', async () => {
  const { submit, proposals } = harness()
  await submit({ op: 'update_block', id: 'Kernel', block: { title: 'First' } })
  const invalid = [
    { op: 'remove_edge', id: 'unknown' },
    { op: 'add_block', id: 'bad', block: {} },
    { op: 'add_block', id: 'bad', block: { title: 'Invalid', kind: 'drawing' } },
    { op: 'add_block', id: 'Kernel', block: { title: 'Second' } },
    { op: 'add_edge', id: 'bad', edge: { from: 'Kernel', to: 'ghost' } },
    { op: 'update_block', id: 'Kernel', block: { title: 'Kernel' } },
    { op: 'update_block', id: 'Kernel', block: { unknown: true } },
    { op: 'update_block', id: 'Kernel', block: { kind: 'note' } },
    { op: 'remove_block', id: 'Kernel', edge: { label: 'Ignored' } },
    { op: 'add_block', id: 'bad', block: { title: 'Too long', body: 'x'.repeat(10001) } },
    { op: 'update_edge', id: 'call', edge: { label: 'Retargeted' }, boardId: 'missing' },
  ]
  for (const input of invalid) await assert.rejects(submit(input))
  await assert.rejects(submit(...Array(101).fill({ op: 'remove_edge', id: 'call' })))
  assert.equal(proposals.length, 1)
  const second = await submit({ op: 'remove_edge', id: 'call' })
  assert.equal(second.changes.length, 1)
  assert.equal(applyChanges(sample(), second.changes)[0].blocks[0].title, 'Kernel')
})

test('version summaries identify changed canvases, labels, dimensions and contents', () => {
  const boards = sample()
  assert.deepEqual(designDiff(boards, structuredClone(boards)), [])
  const next = structuredClone(boards)
  next[0].title = 'System'
  next[0].blocks[0].title = 'Microkernel'
  next[0].blocks[0].width = 222
  next[0].blocks[0].body = 'Smaller'
  next[1].id = 'replacement'
  const summaries = designDiff(boards, next)
  assert.equal(summaries.length, 4)
  assert.ok(summaries.some((s) => s.label === 'System' && s.detail.includes('Architecture')))
  assert.ok(summaries.some((s) => s.action === 'removed' && s.id === 'boot'))
  assert.ok(summaries.some((s) => s.action === 'added' && s.id === 'replacement'))
  assert.match(summaries.find((s) => s.id === 'Kernel')!.detail, /Kernel.*text.*222/)
})

test('the first sketch layers a dependency map without moving explicit placements', async () => {
  const boards = sample()
  const { submit } = harness(boards)
  const add = (id: string) => ({ boardId: 'boot', op: 'add_block', id, block: { title: id } })
  const link = (from: string, to: string) => ({
    boardId: 'boot',
    op: 'add_edge',
    id: from + '-' + to,
    edge: { from, to },
  })
  const { changes } = await submit(
    add('core'),
    add('input'),
    add('disk'),
    add('shell'),
    add('worker'),
    link('shell', 'core'),
    link('worker', 'core'),
    link('core', 'input'),
    link('core', 'disk'),
  )
  const [core, input, disk, shell, worker] = applyChanges(boards, changes)[1].blocks
  assert.equal(shell.y, worker.y)
  assert.equal(input.y, disk.y)
  assert.ok(shell.y + shell.height < core.y && core.y + core.height < input.y)
  assert.equal(core.x, (input.x + disk.x) / 2)
  assert.equal(core.x, (shell.x + worker.x) / 2)
  const anchored = await submit(
    add('second'),
    { ...add('first'), block: { title: 'First', x: 60, y: 21 } },
    link('first', 'second'),
  )
  const fixed = applyChanges(boards, anchored.changes)[1].blocks[1]
  assert.equal(fixed.x, 60)
  assert.equal(fixed.y, 21)
  assert.equal(boards[1].blocks.length, 0)
})
