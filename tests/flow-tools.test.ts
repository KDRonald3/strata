import assert from 'node:assert/strict'
import test from 'node:test'
import { designTools, flowDirectory } from '../server/design-tools.ts'
import { directTools } from '../server/direct-tools.ts'
import { t3Runner } from '../server/t3-runner.ts'
import { applyCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { applyChanges } from '../src/lib/changes.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import { workspaceSchema, type Proposal, type Workspace } from '../src/lib/model.ts'

function fixture() {
  return workspaceSchema.parse({ schema: 1, projects: [{ ...exampleProject(), id: 'os' }] })
}
const parent = (w: Workspace) => w.projects.find((p) => p.id === 'os')!
const current = (w: Workspace) => parent(w).boards[0]
const anchor = (w: Workspace) => current(w).blocks.find((b) => b.id === 'kernel')!
const wire = (w: Workspace) => current(w).edges.find((e) => e.id === 'kernel-devices')!
const summary = { title: 'Interrupt path', reason: 'Signal only the interrupt handler.' }
const create = { op: 'create_subproject', id: 'kernel', name: 'Microkernel', includeCanvas: false }
const route = {
  op: 'update_edge',
  id: 'kernel-devices',
  edge: { from: 'devices', to: 'kernel', toPart: [{ title: 'Interrupts & I/O' }] },
}

function harness(w: Workspace, projectId = 'os', boardId = 'system') {
  const edits: CanvasEdit[] = []
  const [read, write] = directTools(w, projectId, boardId, (edit) => edits.push(edit))
  return {
    edits,
    read: async (itemId: string) => JSON.parse(await read.call({ itemId, parts: true })),
    submit: async (...operations: unknown[]) => {
      await write.call({ ...summary, operations })
      return applyCanvasEdit(w, projectId, JSON.parse(JSON.stringify(edits.at(-1))), 100).workspace
    },
  }
}

async function nested() {
  const linked = await harness(fixture()).submit(create)
  const kernel = linked.projects[0]
  const w = await harness(linked, kernel.id, kernel.boards[0].id).submit(
    { op: 'create_subproject', id: 'interrupts', name: 'Interrupts', parts: 'Vector table -> Handler' },
    { op: 'save_version', name: 'Routed interrupts' },
  )
  return harness(w).submit({ op: 'link_project', id: 'kernel', projectId: kernel.id, versionNumber: 2 })
}

test('T3 can create subprojects and route both endpoints atomically in either operation order', async () => {
  const w = fixture()
  const devices = { op: 'create_subproject', id: 'devices', name: 'I/O', parts: 'Device -> IRQ line' }
  const edit = { ...route, edge: { ...route.edge, fromPart: [{ title: 'IRQ line' }] } }
  const updated = await harness(w).submit(edit, create, devices, {
    op: 'save_version',
    name: 'Interrupt path',
  })
  const edge = wire(updated)
  assert.equal(edge.from, 'devices')
  assert.equal(edge.to, 'kernel')
  assert.equal(edge.fromPart?.[0].title, 'IRQ line')
  assert.equal(edge.toPart?.[0].blockId, 'interrupts')
  assert.equal(wire(w).toPart, undefined)
  assert.deepEqual(parent(updated).versions.at(-1)!.boards, parent(updated).boards)
  const reversed = await harness(updated).submit({ ...route, edge: { from: 'kernel', to: 'devices' } })
  assert.deepEqual(wire(reversed).fromPart, edge.toPart)
  assert.deepEqual(wire(reversed).toPart, edge.fromPart)
  const cleared = await harness(reversed).submit({ ...route, edge: { fromPart: [], to: 'ram' } })
  assert.equal(wire(cleared).fromPart, undefined)
  assert.equal(wire(cleared).toPart, undefined)
  assert.deepEqual(parent(cleared).versions, parent(updated).versions)
})

test('review and direct turns discover nested saved components, with no child bodies, chat or working copy', async () => {
  const w = structuredClone(await nested())
  const kernel = w.projects.find((p) => p.name === 'Microkernel')!
  const irq = w.projects.find((p) => p.name === 'Interrupts')!
  irq.boards = structuredClone(irq.boards)
  irq.boards[0].blocks[0].title = 'Unsaved part'
  irq.threads[0].title = 'Private conversation'
  irq.versions[0].boards[0].blocks[0].body = 'Private child body'
  const flowTargets = flowDirectory(w, parent(w).boards, 'system', [], 'Connect I/O to the Vector table')
  const target = flowTargets[0]
  assert.deepEqual(
    target.path.map((step) => step.title),
    ['Interrupts & I/O', 'Vector table'],
  )
  assert.equal(target.itemId, 'kernel')
  const { read, submit } = harness(w)
  const result = await read('kernel')
  assert(result.parts.some((p: unknown) => JSON.stringify(p) === JSON.stringify(target.path)))
  await assert.rejects(read('devices'))
  const proposals: Proposal[] = []
  const [, review] = designTools(parent(w).boards, 'system', (p) => proposals.push(p), w)
  const operation = { ...route, edge: { ...route.edge, toPart: target.path } }
  await review.call({ ...summary, operations: [operation] })
  const next = await submit(operation)
  assert.deepEqual(wire(next).toPart, target.path)
  assert.deepEqual(applyChanges(parent(w).boards, proposals[0].changes), parent(next).boards)
  const old = structuredClone(w)
  anchor(old).projectLink = projectPin(kernel, kernel.versions[0].id)
  assert.throws(() => applyChanges(parent(old).boards, proposals[0].changes), /version/)
  let message = ''
  const runner = t3Runner(
    {
      async call(name, args) {
        assert.equal(name, 't3_thread_launch')
        message = String(args.message)
        throw new Error('Captured')
      },
    },
    {
      target: {
        environmentLabel: 'Test',
        runtimeMode: 'approval-required',
        instanceId: 'fake',
        model: 'fake',
      },
      title: 'I/O',
      requestId: 'turn',
      projectName: 'OS',
      boards: parent(w).boards,
      boardId: 'system',
      mode: 'design',
      request: 'Connect the Vector table',
      flowTargets,
      thread: newThread('Design', 'system'),
      onBind: () => assert.fail(),
    },
  )
  await assert.rejects(
    runner.run({ signal: new AbortController().signal, tools: [review], onEvent: () => {} }),
    /Captured/,
  )
  assert.match(message, /flowTarget/)
  assert.match(message, /Vector table/)
  assert.doesNotMatch(message, /Private conversation|Private child body|Unsaved part/)
  for (const child of [kernel, irq]) {
    assert(!message.includes(child.id))
    for (const version of child.versions) assert(!message.includes(version.id))
  }
})

test('invalid, missing or ambiguous part requests reject the complete edit in review and direct mode', async () => {
  const w = structuredClone(await harness(fixture()).submit(create))
  const board = w.projects[0].versions[0].boards[0]
  const irq = board.blocks.find((b) => b.id === 'interrupts')!
  board.blocks.push({ ...irq, id: 'other' })
  const { edits, submit } = harness(w)
  const [, review] = designTools(
    parent(w).boards,
    'system',
    () => assert.fail('Accepted invalid proposal'),
    w,
  )
  for (const toPart of [
    [{ title: 'Missing' }],
    [{ title: irq.title }],
    [{ title: irq.title, blockId: 'memory' }],
    [{ title: irq.title, boardId: 'no-board' }],
    [{ title: 'IPC', projectId: 'outside' }],
    [{ title: 'Memory management' }, { title: 'IPC' }],
  ]) {
    const op = { ...route, edge: { ...route.edge, toPart } }
    await assert.rejects(submit({ op: 'add_block', id: 'test', block: { title: 'Test' } }, op))
    await assert.rejects(review.call({ ...summary, operations: [op] }))
  }
  assert.equal(edits.length, 0)
  const explicit = await submit({
    ...route,
    edge: { ...route.edge, toPart: [{ blockId: irq.id, boardId: board.id, title: irq.title }] },
  })
  assert.equal(wire(explicit).toPart?.[0].blockId, 'interrupts')
  await assert.rejects(harness(fixture()).submit(route), /pinned version/)
})

test('a concurrent repin or rewire cannot silently redirect a staged endpoint', async () => {
  const w = await harness(fixture()).submit(create)
  const { edits, submit } = harness(w)
  await submit({
    op: 'update_edge',
    id: 'kernel-devices',
    edge: { fromPart: [{ title: 'Interrupts & I/O' }] },
  })
  const alternate = structuredClone(w)
  const copy = structuredClone(alternate.projects[0])
  copy.id = 'second'
  alternate.projects.push(copy)
  anchor(alternate).projectLink = projectPin(copy, copy.versions[0].id)
  assert.throws(() => applyCanvasEdit(alternate, 'os', edits[0], 1), /changed while/)
  const rewired = structuredClone(w)
  wire(rewired).from = 'shell'
  assert.throws(() => applyCanvasEdit(rewired, 'os', edits[0], 1), /changed while/)
  const latest = structuredClone(w)
  wire(latest).label = 'Concurrent label'
  const merged = applyCanvasEdit(latest, 'os', edits[0], 1).workspace
  assert.equal(wire(merged).label, 'Concurrent label')
  assert.equal(wire(merged).fromPart?.[0].blockId, 'interrupts')
})

test('unpinning or reverting a nested project clears only the affected working flow endpoint', async () => {
  const w = await nested()
  const target = flowDirectory(w, parent(w).boards, 'system', [], 'Handler')[0]
  const updated = await harness(w).submit(
    { ...route, edge: { ...route.edge, toPart: target.path } },
    { op: 'save_version', name: 'Signals' },
  )
  assert.equal(wire(updated).toPart?.length, 2)
  for (const op of [
    { op: 'unlink_project', id: 'kernel' },
    { op: 'link_project', id: 'kernel', projectName: 'Microkernel', versionNumber: 1 },
  ]) {
    const changed = await harness(updated).submit(op)
    assert.equal(wire(changed).toPart, undefined)
    assert.equal(wire(changed).to, 'kernel')
    assert.deepEqual(parent(changed).versions, parent(updated).versions)
  }
})

test('an agent switching projects cannot redirect an internal flow added while it worked', async () => {
  const w = structuredClone(await harness(fixture()).submit(create))
  const other = structuredClone(w.projects[0])
  other.id = 'second-kernel'
  w.projects.push(other)
  const { edits, submit } = harness(w)
  await submit({ op: 'link_project', id: 'kernel', projectId: other.id, versionNumber: 1 })
  const latest = await harness(w).submit(route)
  assert.throws(() => applyCanvasEdit(latest, 'os', edits[0], 1), /changed while/)
  const labelOnly = structuredClone(w)
  wire(labelOnly).label = 'Concurrent annotation'
  const merged = applyCanvasEdit(labelOnly, 'os', edits[0], 1).workspace
  assert.equal(wire(merged).label, 'Concurrent annotation')
  assert.equal(anchor(merged).projectLink?.projectId, other.id)
})
