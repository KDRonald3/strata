import assert from 'node:assert/strict'
import test from 'node:test'
import { SnapshotError } from '../server/snapshot-mcp.ts'
import { previewBoard, type SnapshotScope } from '../server/snapshot-preview.ts'
import { exampleProject } from '../src/lib/example.ts'
import type { Board, ImageAsset } from '../src/lib/model.ts'

function fixture(mode: SnapshotScope['mode']): SnapshotScope {
  const current = { ...exampleProject(), id: 'os' }
  const other = { ...exampleProject(), id: 'other', name: 'Private project' }
  other.boards[0].title = 'Private canvas'
  other.boards.push({ id: 'outside', title: 'Off limits', blocks: [], edges: [] })
  return {
    workspace: { schema: 1, projects: [other, current] },
    projectId: current.id,
    boardId: current.boards[0].id,
    mode,
  }
}

const kernel = (board: Board) => board.blocks.find((b) => b.id === 'kernel')!
const rename = { op: 'update_block', id: 'kernel', block: { title: 'Trusted core' } }
const image: ImageAsset = {
  id: 'a'.repeat(64),
  name: 'reference.png',
  width: 480,
  height: 360,
  sizeBytes: 12040,
  mimeType: 'image/png',
}
const addPicture = { op: 'add_block', id: 'photo', block: { kind: 'image', attachment: 1, width: 240 } }

test('a snapshot reads only a working canvas of this project and returns an independent copy', async () => {
  const scope = fixture('ask')
  const current = scope.workspace.projects[1]
  const active = await previewBoard(scope)
  assert.deepEqual(active, current.boards[0])
  kernel(active).title = 'Detached'
  assert.equal(kernel(current.boards[0]).title, 'Microkernel')
  assert.deepEqual(
    await previewBoard(scope, 'ipc'),
    current.boards.find((b) => b.id === 'ipc'),
  )
  for (const key of ['outside', '..', 'constructor', '', 'v1', 'x'.repeat(101)])
    await assert.rejects(previewBoard(scope, key), /canvas/)
  await assert.rejects(previewBoard({ ...scope, projectId: 'absent' }), /canvas/)
  await assert.rejects(previewBoard({ ...scope, boardId: 'outside' }, 'system'), /canvas/)
  await assert.rejects(previewBoard(scope, undefined, [rename]), /Ask/)
})

test('each review or delegate preview uses the original design and the same proposal rules', async () => {
  for (const mode of ['design', 'delegate'] as const) {
    const scope = fixture(mode)
    const before = structuredClone(scope.workspace)
    const batch = [rename, { op: 'remove_block', id: 'shell' }]
    const board = await previewBoard(scope, undefined, batch)
    assert.equal(kernel(board).title, 'Trusted core')
    assert.ok(!board.blocks.some((b) => b.id === 'shell'))
    assert.ok(!board.edges.some((e) => e.from === 'shell' || e.to === 'shell'))
    assert.deepEqual(await previewBoard(scope), before.projects[1].boards[0])
    await assert.rejects(previewBoard(scope, undefined, [{ op: 'move', ids: ['kernel'], dx: 10 }]))
    await assert.rejects(previewBoard(scope, undefined, [rename, rename]))
    assert.deepEqual(scope.workspace, before)
  }
})

test('a direct preview can render a new canvas and its arranged flows without saving a version', async () => {
  const scope = fixture('edit')
  const before = structuredClone(scope.workspace)
  const boardId = 'path'
  const batch = [
    rename,
    { op: 'add_canvas', boardId, title: 'Interrupt path' },
    { op: 'add_block', boardId, id: 'irq', block: { title: 'IRQ' } },
    { op: 'add_block', boardId, id: 'handler', block: { title: 'Handler' } },
    {
      op: 'add_edge',
      boardId,
      id: 'signal',
      edge: { from: 'irq', to: 'handler', fromSide: 'bottom', toSide: 'top' },
    },
    { op: 'save_version', name: 'Preview version' },
  ]
  const [board, system] = await Promise.all([
    previewBoard(scope, boardId, batch),
    previewBoard(scope, undefined, batch),
  ])
  assert.equal(kernel(system).title, 'Trusted core')
  assert.equal(board.title, 'Interrupt path')
  assert.deepEqual(
    board.blocks.map((b) => b.id),
    ['irq', 'handler'],
  )
  assert.ok(board.blocks[0].y < board.blocks[1].y)
  assert.equal(board.edges[0].id, 'signal')
  await assert.rejects(previewBoard(scope, boardId), /canvas/)
  await assert.rejects(previewBoard(scope, 'ipc', [{ op: 'remove_canvas', boardId: 'ipc' }]), /canvas/)
  assert.deepEqual(scope.workspace, before)
})

test('links in a temporary edit require the current turn’s catalog and never expose a child canvas', async () => {
  const scope = fixture('edit')
  const before = structuredClone(scope.workspace)
  const pin = { op: 'link_project', id: 'kernel', projectId: 'other', versionNumber: 1 }
  await assert.rejects(previewBoard(scope, undefined, [pin]), /project/)
  scope.allowedProjects = new Set(['other'])
  const board = await previewBoard(scope, undefined, [pin])
  assert.equal(kernel(board).projectLink?.versionId, 'v1')
  await assert.rejects(previewBoard(scope, 'outside', [pin]), /canvas/)
  await assert.rejects(previewBoard(scope, undefined, [{ ...pin, versionNumber: 99 }]), /version/)
  const route = {
    op: 'update_edge',
    id: 'kernel-devices',
    edge: { fromPart: [{ title: 'Interrupts & I/O' }] },
  }
  const create = { op: 'create_subproject', id: 'kernel', name: 'Microkernel', includeCanvas: false }
  const routed = await previewBoard(scope, undefined, [route, create])
  assert.equal(routed.edges.find((e) => e.id === route.id)?.fromPart?.[0].blockId, 'interrupts')
  assert.deepEqual(scope.workspace, before)
})

test('preview images come only from the request and keep the same sizing rules as a real edit', async () => {
  for (const mode of ['design', 'edit'] as const) {
    const scope = fixture(mode)
    await assert.rejects(previewBoard(scope, undefined, [addPicture]), /attached/)
    scope.images = [image]
    const preview = await previewBoard(scope, undefined, [addPicture])
    const photo = preview.blocks.find((b) => b.id === 'photo')!
    assert.deepEqual(photo.image, image)
    assert.equal(photo.width, 240)
    assert.equal(photo.height, 180)
    const forged = { ...addPicture, block: { ...addPicture.block, image } }
    await assert.rejects(previewBoard(scope, undefined, [forged]), /operations\.0\.block/)
    const next = await previewBoard(scope)
    assert.equal(
      next.blocks.find((b) => b.id === 'photo'),
      undefined,
    )
  }
})

test('invalid operations never echo arbitrary inputs or workspace details', async () => {
  const scope = fixture('edit')
  const secret = 'abcdef0123456789'.repeat(2)
  scope.workspace.projects[1].boards[0].title = secret
  for (const invalid of [
    [],
    Array(101).fill(rename),
    [null],
    [{ ...rename, [secret]: true }],
    [{ ...rename, id: secret }],
    [{ op: 'add_edge', id: 'bad', edge: { from: 'shell', to: 'unknown' } }],
    [{ op: 'update_block', boardId: 'outside', id: 'shell', block: { title: 'Secret' } }],
  ]) {
    await assert.rejects(previewBoard(scope, undefined, invalid), (error: Error) => {
      assert.ok(error instanceof SnapshotError)
      assert.doesNotMatch(error.message, new RegExp(secret + '|Private|outside'))
      return true
    })
  }
})
