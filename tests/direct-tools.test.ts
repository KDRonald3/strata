import assert from 'node:assert/strict'
import test from 'node:test'
import { designTools } from '../server/design-tools.ts'
import { directTools } from '../server/direct-tools.ts'
import { applyCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import { contains } from '../src/lib/geometry.ts'
import { workspaceSchema, type Workspace } from '../src/lib/model.ts'
import { tidyPositions } from '../src/lib/tidy.ts'

function fixture(): Workspace {
  return workspaceSchema.parse({
    schema: 1,
    projects: [
      { ...exampleProject(), id: 'os', name: 'OS' },
      { ...exampleProject(), id: 'core', name: 'Core' },
      { ...blankProject('Unsaved'), id: 'unsaved' },
    ],
  })
}

const project = (w: Workspace, id = 'os') => w.projects.find((p) => p.id === id)!
const board = (w: Workspace, id = 'system') => project(w).boards.find((b) => b.id === id)!
const block = (w: Workspace, id = 'kernel') => board(w).blocks.find((b) => b.id === id)!
const summary = { title: 'Isolate drivers', reason: 'Keep services replaceable.' }
const save = { op: 'save_version', name: 'Isolated drivers', note: 'Promoted the trusted core.' }
const pin = { op: 'link_project', id: 'kernel', projectId: 'core', versionNumber: 1 }
const editBody = { op: 'update_block', id: 'kernel', block: { body: 'Message transport only.' } }

function harness(workspace = fixture(), allowed?: ReadonlySet<string>) {
  const edits: CanvasEdit[] = []
  const [read, write] = directTools(workspace, 'os', 'system', (edit) => edits.push(edit), allowed)
  return {
    edits,
    schema: write.inputSchema,
    read: async (args: unknown) => JSON.parse(await read.call(args)),
    submit: async (...operations: unknown[]) => {
      const response = await write.call({ ...summary, operations })
      assert.deepEqual(JSON.parse(response), { status: 'validated', operations: operations.length })
      const edit = JSON.parse(JSON.stringify(edits.at(-1)))
      return applyCanvasEdit(workspace, 'os', edit, Date.now())
    },
  }
}

test('mixed edits resolve late declarations across canvases and clear deleted detail links', async () => {
  const before = fixture()
  const original = structuredClone(before)
  const { submit } = harness(before)
  const { workspace, receipt } = await submit(
    {
      op: 'add_edge',
      boardId: 'drivers',
      id: 'send',
      edge: { from: 'bus', to: 'disk', fromSide: 'bottom', toSide: 'top', path: 'curve' },
    },
    { op: 'update_edge', id: 'shell-kernel', edge: { from: 'console', dashed: true } },
    { op: 'remove_block', id: 'shell' },
    { op: 'remove_edge', id: 'kernel-ram' },
    { op: 'add_block', id: 'console', block: { title: 'Console', linkedBoardId: 'drivers' } },
    { op: 'add_block', boardId: 'drivers', id: 'bus', block: { title: 'Message bus' } },
    { op: 'add_block', boardId: 'drivers', id: 'disk', block: { title: 'Disk service' } },
    { op: 'remove_canvas', boardId: 'ipc' },
    { op: 'rename_canvas', boardId: 'system', title: 'OS architecture' },
    { op: 'add_canvas', boardId: 'drivers', title: 'Driver services' },
  )
  assert.deepEqual(before, original)
  assert.equal(board(workspace).title, 'OS architecture')
  assert.equal(board(workspace, 'ipc'), undefined)
  assert.equal(block(workspace).linkedBoardId, undefined)
  assert.equal(block(workspace, 'console').linkedBoardId, 'drivers')
  assert.equal(block(workspace, 'shell'), undefined)
  assert.ok(!board(workspace).edges.some((e) => e.id === 'kernel-ram'))
  assert.equal(board(workspace).edges.find((e) => e.id === 'shell-kernel')?.from, 'console')
  const drivers = board(workspace, 'drivers')
  assert.equal(drivers.edges[0].path, 'curve')
  assert.ok(drivers.blocks[0].y < drivers.blocks[1].y)
  assert.equal(project(workspace).versions, project(before).versions)
  assert.equal(receipt.versionId, undefined)
  assert.ok(receipt.changes.some((c) => c.id === 'ipc' && c.action === 'removed'))
})

test('freehand points can be created and redrawn while review mode cannot write strokes', async () => {
  const before = fixture()
  const stroke = {
    op: 'add_block',
    id: 'boundary',
    block: {
      kind: 'drawing',
      width: 260,
      height: 40,
      points: [
        [0, 0],
        [0.4, 1],
        [1, 0],
      ],
    },
  }
  const { workspace } = await harness(before).submit(stroke)
  const drawing = block(workspace, 'boundary')
  assert.equal(drawing.title, 'Drawing')
  assert.equal(drawing.width, 260)
  assert.deepEqual(drawing.points, stroke.block.points)
  const points = [
    [0, 1],
    [1, 0],
  ]
  const redraw = { op: 'update_block', id: drawing.id, block: { points, color: 'rose', x: 240 } }
  const result = await harness(workspace).submit(redraw)
  assert.deepEqual(block(result.workspace, drawing.id), { ...drawing, ...redraw.block })
  assert.match(result.receipt.changes[0].detail, /Redrew stroke/)
  const [, review] = designTools(project(workspace).boards, 'system', () =>
    assert.fail('Review accepted a direct-only operation'),
  )
  for (const action of [stroke, redraw, pin, save])
    await assert.rejects(review.call({ ...summary, operations: [action] }))
})

test('invalid and non-drawing points fail atomically', async () => {
  const { edits, submit } = harness()
  const valid = [
    [0, 0],
    [1, 1],
  ]
  for (const points of [
    undefined,
    [],
    [[0, 0]],
    [
      [0, 0],
      [0, 0],
    ],
    [[0, 0], [1]],
    [
      [0, 0],
      [1, 1, 0],
    ],
    [
      [0, 0],
      [-1, 1],
    ],
    [
      [0, 0],
      [1, 1.1],
    ],
    [
      [0, 0],
      [NaN, 1],
    ],
  ])
    await assert.rejects(
      submit(editBody, { op: 'add_block', id: 'line', block: { kind: 'drawing', points } }),
    )
  await assert.rejects(
    submit({ op: 'update_block', id: 'kernel', block: { points: valid } }),
    /Only drawings/,
  )
  assert.deepEqual(edits, [])
})

test('arrange uses the editor layout and keeps items inside their original frames', async () => {
  const before = fixture()
  const original = structuredClone(before)
  const { submit, read } = harness(before)
  const { workspace } = await submit({ op: 'arrange', layout: 'grid' })
  for (const frame of board(before).blocks.filter((b) => b.kind === 'group')) {
    assert.deepEqual(block(workspace, frame.id), frame)
    const items = board(before).blocks.filter((b) => b.kind !== 'group' && contains(frame, b))
    const expected = tidyPositions(board(before), items, 'grid')
    for (const item of items) {
      const next = block(workspace, item.id)
      assert.ok(contains(frame, next))
      assert.deepEqual(next, { ...item, ...expected.get(item.id) })
    }
  }
  assert.deepEqual(before, original)
  assert.equal((await read({ itemId: 'shell' })).block.x, block(before, 'shell').x)
  const result = await submit({ op: 'arrange', layout: 'flow', ids: ['applications', 'shell', 'services'] })
  assert.deepEqual(block(result.workspace), block(before))
  assert.deepEqual(board(result.workspace).edges, board(before).edges)
  for (const ids of [
    ['shell'],
    ['shell', 'shell'],
    ['shell', 'ghost'],
    ['kernel', 'shell'],
    ['kernel-space', 'kernel'],
  ])
    await assert.rejects(submit({ op: 'arrange', layout: 'grid', ids }))
  await assert.rejects(submit({ op: 'arrange', boardId: 'none', layout: 'flow' }))
})

test('a frame move includes its contents once, with internal wires and unrelated blocks unchanged', async () => {
  const before = fixture()
  const frame = block(before, 'kernel-space')
  const { submit, read } = harness(before)
  const { workspace } = await submit({ op: 'move', ids: [frame.id, 'kernel'], dx: -60 }, editBody)
  for (const b of board(before).blocks) {
    const body = b.id === 'kernel' ? editBody.block.body : b.body
    const x = contains(frame, b) ? b.x - 60 : b.x
    assert.deepEqual(block(workspace, b.id), { ...b, x, body })
  }
  assert.deepEqual(board(workspace).edges, board(before).edges)
  assert.equal((await read({ itemId: 'kernel' })).block.x, block(before).x)
  const second = await submit({ op: 'move', ids: ['kernel'], dy: 60 })
  assert.equal(block(second.workspace).x, block(before).x)
  assert.equal(block(second.workspace).y, block(before).y + 60)
})

test('duplicates keep full strokes, descriptions, saved pins and only the edges between copied items', async () => {
  const before = fixture()
  const kernel = block(before)
  kernel.projectLink = projectPin(project(before, 'core'), 'v2')
  kernel.body = 'x'.repeat(100000)
  const ink = {
    ...block(before, 'scheduler'),
    kind: 'drawing' as const,
    id: 'ink',
    points: Array.from({ length: 300 }, (_, i): [number, number] => [i / 300, i % 2]),
  }
  board(before).blocks.push(ink)
  const duplicate = { op: 'duplicate', ids: ['kernel-space'], dx: 0, dy: -200, toBoardId: 'detail' }
  const create = { op: 'add_canvas', boardId: 'detail', title: 'Details' }
  const { submit } = harness(before, new Set(['core']))
  const { workspace } = await submit(duplicate, create)
  const detail = board(workspace, 'detail')
  assert.equal(detail.blocks.length, 5)
  assert.equal(detail.edges.length, 2)
  const copied = new Map<string, string>()
  for (const b of detail.blocks) {
    const old = board(before).blocks.find((item) => item.kind === b.kind && item.title === b.title)!
    assert.notEqual(b.id, old.id)
    assert.deepEqual(b, { ...old, id: b.id, y: old.y - 200 })
    copied.set(old.id, b.id)
  }
  assert.deepEqual(
    detail.edges.map(({ from, to }) => [from, to]),
    [
      [copied.get('scheduler'), copied.get('kernel')],
      [copied.get('kernel'), copied.get('virtual-memory')],
    ],
  )
  assert.deepEqual(board(workspace), board(before))
  const local = await submit({ op: 'duplicate', ids: ['ink'] })
  const stroke = board(local.workspace).blocks.at(-1)!
  assert.notEqual(stroke.id, ink.id)
  assert.deepEqual(stroke, { ...ink, id: stroke.id, x: ink.x + 28, y: ink.y + 28 })
  const restricted = harness(before, new Set())
  await assert.rejects(restricted.submit(create, duplicate), /outside this request/)
  assert.deepEqual(restricted.edits, [])
})

test('selection edits reject missing or duplicate IDs, empty moves and invalid destinations', async () => {
  const { submit, edits } = harness()
  for (const action of [
    { op: 'move', ids: ['kernel'] },
    { op: 'move', ids: ['kernel'], dx: 1e6 },
    { op: 'move', ids: ['kernel'], dy: 20, toBoardId: 'ipc' },
    { op: 'duplicate', ids: ['kernel', 'kernel'] },
    { op: 'duplicate', ids: ['shell', 'ghost'] },
    { op: 'duplicate', ids: ['shell-kernel'] },
    { op: 'duplicate', ids: ['kernel'], toBoardId: 'missing' },
    { op: 'duplicate', ids: [] },
    { op: 'duplicate' },
  ])
    await assert.rejects(submit(editBody, action))
  assert.deepEqual(edits, [])
})

test('promoting and sharing a new subproject uses the edited component and saves the final parent pins', async () => {
  const before = fixture()
  const create = { op: 'create_subproject', id: 'kernel', name: 'Microkernel' }
  const reuse = { op: 'link_project', id: 'shell', projectName: 'MICROKERNEL', versionNumber: 1 }
  const { workspace, receipt } = await harness(before, new Set()).submit(save, create, reuse, editBody)
  const child = project(workspace, block(workspace).projectLink!.projectId)
  const parent = project(workspace)
  assert.equal(child.name, 'Microkernel')
  assert.equal(child.versions.length, 1)
  assert.equal(child.interior?.body, editBody.block.body)
  assert.equal(child.boards[0].title, 'Internals')
  assert(!child.boards[0].blocks.some((part) => part.title === 'Microkernel'))
  assert.equal(child.boards[0].blocks.find((part) => part.title === 'IPC')?.linkedBoardId, 'ipc')
  const original = board(before, 'ipc')
  const expected = structuredClone(original)
  expected.blocks.find((part) => part.id === 'gate')!.title = 'IPC dispatcher'
  assert.deepEqual(child.boards[1], expected)
  assert.equal(original.blocks.find((part) => part.id === 'gate')!.title, 'Microkernel')
  assert.equal(child.threads[0].messages.length, 0)
  assert.deepEqual(block(workspace, 'shell').projectLink, projectPin(child, child.versions[0].id))
  assert.equal(parent.versions.length, 4)
  assert.equal(parent.versions.at(-1)?.id, receipt.versionId)
  assert.equal(parent.versions.at(-1)?.note, save.note)
  assert.deepEqual(parent.versions.at(-1)?.boards, parent.boards)
  assert.equal(project(before).versions.length, 3)
  assert.equal(block(before).projectLink, undefined)
  const standalone = await harness(before).submit({ ...create, includeCanvas: false })
  const copy = project(standalone.workspace, block(standalone.workspace).projectLink!.projectId)
  assert.equal(copy.boards.length, 1)
  assert(copy.boards[0].blocks.every((part) => !part.linkedBoardId))
})

test('ordinary edits preserve pins, version switching and unlinking leave older releases intact', async () => {
  const before = fixture()
  const linked = (await harness(before).submit(pin, save)).workspace
  const originalPin = projectPin(project(before, 'core'), 'v1')
  assert.deepEqual(block(linked).projectLink, originalPin)
  const edited = (await harness(linked, new Set()).submit(editBody)).workspace
  assert.deepEqual(block(edited).projectLink, originalPin)
  const switched = (
    await harness(edited, new Set(['core'])).submit({
      op: 'link_project',
      id: 'kernel',
      projectName: 'core',
      versionNumber: 3,
    })
  ).workspace
  assert.deepEqual(block(switched).projectLink, projectPin(project(switched, 'core'), 'v3'))
  const unlinked = (await harness(switched, new Set()).submit({ op: 'unlink_project', id: 'kernel' }))
    .workspace
  assert.equal(block(unlinked).projectLink, undefined)
  assert.equal(block(unlinked).linkedBoardId, 'ipc')
  assert.equal(project(unlinked, 'core'), project(before, 'core'))
  assert.equal(project(unlinked).versions, project(linked).versions)
  assert.deepEqual(
    project(unlinked)
      .versions.at(-1)!
      .boards[0].blocks.find((b) => b.id === 'kernel')?.projectLink,
    originalPin,
  )
})

test('a standalone save makes a named snapshot, with no synthetic item edits', async () => {
  const before = fixture()
  const { workspace, receipt } = await harness(before).submit({ op: 'save_version', name: 'Before changes' })
  assert.deepEqual(receipt.changes, [])
  assert.equal(project(workspace).baseVersionId, receipt.versionId)
  assert.equal(project(workspace).versions.at(-1)?.name, 'Before changes')
  assert.equal(project(workspace).versions.at(-1)?.note, '')
  assert.deepEqual(project(workspace).boards, project(before).boards)
})

test('only permitted, unambiguous saved targets can be linked and the allowlist is fixed for the turn', async () => {
  const before = fixture()
  const allowed = new Set<string>()
  const { submit, edits } = harness(before, allowed)
  allowed.add('core')
  await assert.rejects(submit(pin), /unique saved project/)
  await assert.rejects(
    submit({ op: 'link_project', id: 'kernel', projectName: 'Core', versionNumber: 1 }),
    /unique saved project/,
  )
  assert.deepEqual(edits, [])
  before.projects.push({ ...exampleProject(), id: 'other', name: 'CORE' })
  const restricted = harness(before, allowed)
  allowed.clear()
  await assert.rejects(
    restricted.submit({ op: 'link_project', id: 'kernel', projectName: 'core', versionNumber: 1 }),
    /unique saved project/,
  )
  assert.equal(block((await restricted.submit(pin)).workspace).projectLink?.projectId, 'core')
  const unrestricted = harness(before)
  for (const action of [
    { ...pin, projectId: 'unsaved' },
    { ...pin, projectId: 'os' },
    { ...pin, versionNumber: 4 },
    { ...pin, versionNumber: 0 },
    { ...pin, projectName: 'Core' },
    { ...pin, id: 'hardware' },
    { op: 'link_project', id: 'kernel', projectId: 'core' },
  ])
    await assert.rejects(unrestricted.submit(editBody, action))
  assert.deepEqual(unrestricted.edits, [])
  const cyclic = fixture()
  project(cyclic, 'core').boards[0].blocks.find((b) => b.id === 'kernel')!.projectLink = projectPin(
    project(cyclic),
    'v1',
  )
  await assert.rejects(harness(cyclic).submit(pin), /cycle/)
})

test('bad actions and incomplete batches never stage a partial edit or replace a prior valid batch', async () => {
  const before = fixture()
  const original = structuredClone(before)
  const { submit, edits } = harness(before)
  await submit(editBody)
  const staged = structuredClone(edits[0])
  const remove = { op: 'remove_canvas', boardId: 'ipc' }
  const invalid = [
    { op: 'add_canvas', boardId: 'system', title: 'Duplicate' },
    { op: 'add_canvas', boardId: 'bad name', title: 'Invalid' },
    { op: 'rename_canvas', boardId: 'unknown', title: 'Missing' },
    { op: 'remove_canvas', id: 'ipc' },
    { ...remove, title: 'Ignored' },
    { op: 'remove_project', projectId: 'core' },
    { op: 'add_block', id: '__proto__', block: { title: 'Invalid' } },
    { op: 'update_block', id: 'shell', block: { projectLink: projectPin(project(before, 'core'), 'v1') } },
    { op: 'update_block', id: 'shell', block: { linkedBoardId: 'missing' } },
    { op: 'add_edge', id: 'missing', edge: { from: 'kernel', to: 'ghost' } },
    { op: 'add_edge', id: 'foreign', boardId: 'core', edge: { from: 'kernel', to: 'shell' } },
    { op: 'unlink_project', id: 'kernel', projectId: 'core' },
    { op: 'create_subproject', id: 'kernel', name: '' },
    { op: 'save_version' },
    { ...save, projectId: 'core' },
  ]
  for (const action of invalid) await assert.rejects(submit(editBody, action))
  await assert.rejects(submit(remove, remove))
  await assert.rejects(submit(pin, pin))
  await assert.rejects(submit(save, save))
  await assert.rejects(
    submit(...project(before).boards.map(({ id }) => ({ op: 'remove_canvas', boardId: id }))),
  )
  await assert.rejects(submit({ op: 'unlink_project', id: 'kernel' }), /does not change/)
  await assert.rejects(
    submit({ op: 'update_block', id: 'kernel', block: { title: 'Microkernel' } }),
    /does not change/,
  )
  await assert.rejects(
    submit(
      { op: 'create_subproject', id: 'kernel', name: 'Will roll back' },
      { ...pin, id: 'shell', versionNumber: 100 },
    ),
  )
  assert.deepEqual(edits, [staged])
  assert.deepEqual(before, original)
})

test('the direct schema stays compact, provider compatible and locally strict about IDs', async () => {
  const { schema, submit, read } = harness()
  const wire = JSON.stringify(schema)
  assert.ok(wire.length < 5000)
  assert.doesNotMatch(wire, /"pattern"|"oneOf"|"anyOf"|"allOf"|"projectLink"/)
  assert.match(wire, /"points"/)
  await assert.rejects(submit({ op: 'add_block', id: 'a/b', block: { title: 'Invalid' } }), /Invalid/)
  await assert.rejects(read({ boardId: 'prototype' }), /Invalid/)
  await assert.rejects(submit(...Array(101).fill(editBody)))
})

test('an agent can specify internal parts and connections without reproducing an exterior', async () => {
  const before = fixture()
  const create = {
    op: 'create_subproject',
    id: 'shell',
    name: 'Shell',
    parts: 'Lexer -> Parser -> Executor, Parser -> Diagnostics',
  }
  const { submit, edits } = harness(before)
  const { workspace } = await submit(create)
  const shell = project(workspace, block(workspace, 'shell').projectLink!.projectId)
  const [home] = shell.boards
  assert.equal(shell.interior?.body, block(before, 'shell').body)
  assert.equal(home.title, 'Internals')
  assert.deepEqual(
    home.blocks.map((part) => part.title),
    ['Lexer', 'Parser', 'Executor', 'Diagnostics'],
  )
  assert.equal(home.edges.length, 3)
  assert.deepEqual(shell.versions[0].boards, [home])
  assert.equal(shell.threads[0].boardId, home.id)
  assert.equal(shell.threads[0].canvasAccess, undefined)
  assert.equal(
    project(before).boards[0].blocks.some((part) => part.title === 'Parser'),
    false,
  )
  for (const invalid of [
    { ...create, parts: 'Lexer -> ' },
    { ...create, parts: 'a'.repeat(6001) },
    { ...create, useExample: true },
    { ...editBody, parts: 'A -> B' },
  ])
    await assert.rejects(submit(editBody, invalid))
  assert.equal(edits.length, 1)
})

test('the Orbit example is opt-in outside Orbit and an empty parts list always starts blank', async () => {
  const before = fixture()
  delete project(before).sample
  const action = { op: 'create_subproject', id: 'kernel', name: 'Custom kernel', includeCanvas: false }
  const normal = await harness(before).submit(action)
  assert.deepEqual(normal.workspace.projects[0].boards[0].blocks, [])
  const explicit = await harness(before).submit({ ...action, useExample: true })
  const kernel = explicit.workspace.projects[0]
  assert.equal(kernel.interior?.example, true)
  assert(kernel.boards[0].blocks.some((b) => b.title === 'Memory management'))
  assert(!kernel.boards[0].blocks.some((b) => b.title === 'Microkernel'))
  const custom = await harness(fixture()).submit({ ...action, parts: '' })
  assert.deepEqual(custom.workspace.projects[0].boards[0].blocks, [])
  await assert.rejects(
    harness(before).submit({ ...action, id: 'shell', useExample: true }),
    /matching Orbit example/,
  )
})

test('a linked parts diagram opens directly and retains its identity without importing the parent', async () => {
  const before = fixture()
  const outer = block(before, 'shell')
  outer.linkedBoardId = 'boot'
  const detail = board(before, 'boot')
  detail.blocks[0].linkedBoardId = 'system'
  const action = { op: 'create_subproject', id: 'shell', name: 'Shell' }
  const { workspace } = await harness(before).submit(action)
  const child = workspace.projects[0]
  assert.equal(child.boards.length, 1)
  assert.equal(child.boards[0].id, detail.id)
  assert.equal(child.threads[0].boardId, detail.id)
  assert.equal(child.boards[0].blocks[0].linkedBoardId, undefined)
  assert.deepEqual(child.boards[0].edges, detail.edges)
  assert.equal(board(workspace, 'boot').blocks[0].linkedBoardId, 'system')
  assert.deepEqual(child.versions[0].boards, child.boards)
  const manual = await harness(before).submit({ ...action, parts: 'Input, Output' })
  assert.deepEqual(
    manual.workspace.projects[0].boards.map((b) => b.title),
    ['Internals', 'Boot sequence'],
  )
  const boundary = structuredClone(before)
  board(boundary, 'boot').blocks[0].title = 'Shell'
  const withContext = await harness(boundary).submit(action)
  assert.deepEqual(
    withContext.workspace.projects[0].boards.map((b) => b.title),
    ['Internals', 'Boot sequence'],
  )
  assert.deepEqual(withContext.workspace.projects[0].boards[0].blocks, [])
})
