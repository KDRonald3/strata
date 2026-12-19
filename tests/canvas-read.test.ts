import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canvasRead, readCanvas } from '../server/canvas-read.ts'
import { SnapshotError } from '../server/snapshot-error.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Project, Workspace } from '../src/lib/model.ts'
import { partSketch } from '../src/lib/part-sketch.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'
import type { CanvasKey } from '../src/lib/remote.ts'

const key: CanvasKey = { id: 'grant', projectId: 'root', scope: 'project', createdAt: 1 }
const tree: CanvasKey = { ...key, scope: 'tree' }
const all: CanvasKey = { ...key, scope: 'all' }
const board = { projectId: 'root', boardId: 'home' }

function project(id: string) {
  return { ...blankProject('Shared name'), id, boards: [partSketch('A -> B', 'home')] }
}

function pin(p: Project) {
  p.versions.push({
    id: 'first',
    name: 'First',
    boards: structuredClone(p.boards),
    createdAt: 1,
    parentId: null,
    note: '',
    proposalSource: { threadId: 'private', messageId: 'private' },
  })
  return projectPin(p, 'first')
}

function pages(w: Workspace, args: Parameters<typeof readCanvas>[2], grant = tree) {
  let offset = 0
  const result = []
  for (;;) {
    const { text } = readCanvas(w, grant, { ...args, offset })
    assert(text.length < 20000)
    const page = JSON.parse(text)
    result.push(page)
    if (page.nextOffset === undefined) return result
    assert(page.nextOffset > offset)
    offset = page.nextOffset
  }
}

test('current links limit reads even when names, board IDs, versions and component IDs collide', () => {
  const root = project('root'),
    child = project('child'),
    peer = project('peer')
  const w: Workspace = { schema: 1, projects: [peer, root, child] }
  const source = root.boards[0]
  const target = { ...board, projectId: child.id }
  const linked = pin(child)
  source.blocks[0].projectLink = linked
  source.edges[0].fromPart = [{ boardId: 'home', blockId: 'part-1', title: 'A' }]
  peer.boards[0].blocks[0].projectLink = linked
  child.boards[0].blocks[0].title = 'Changed'
  pin(root)
  assertProjectLinks(w)
  const ids = (grant: CanvasKey) =>
    pages(w, {}, grant)[0].projects.map((p: { projectId: string }) => p.projectId)
  assert.deepEqual(ids(key), ['root'])
  assert.deepEqual(ids(tree), ['root', 'child'])
  assert.deepEqual(ids(all), ['peer', 'root', 'child'])
  assert.throws(() => readCanvas(w, key, target), SnapshotError)
  assert.throws(() => readCanvas(w, tree, { ...board, projectId: peer.id, image: true }), SnapshotError)
  assert.throws(() => readCanvas(w, all, { ...board, versionId: 'missing' }), SnapshotError)
  assert.throws(() => readCanvas(w, all, { ...board, boardId: 'missing' }), SnapshotError)
  assert.throws(() => readCanvas(w, { ...all, projectId: 'missing' }, {}), SnapshotError)
  assert.equal(pages(w, board, key)[0].blocks[0].projectLink.projectId, undefined)
  const view = pages(w, board)[0]
  assert.deepEqual(view.blocks[0].projectLink, linked)
  assert.deepEqual(view.edges[0], source.edges[0])
  assert.equal(pages(w, target)[0].blocks[0].title, 'Changed')
  assert.equal(pages(w, { ...target, versionId: linked.versionId })[0].blocks[0].title, 'A')
  const region = { x: -30, y: 0, width: 10, height: 20 }
  assert.equal(
    readCanvas(w, tree, { ...target, versionId: linked.versionId, region }).board,
    child.versions[0].boards[0],
  )
  root.boards = [partSketch('Detached', 'home')]
  assertProjectLinks(w)
  assert.deepEqual(ids(tree), ['root'])
  assert.throws(() => readCanvas(w, tree, { ...target, versionId: linked.versionId, region }), SnapshotError)
})

test('canvas pages omit discussions, proposal sources, image storage details and drawing points', () => {
  const root = project('root')
  const w: Workspace = { schema: 1, projects: [root] }
  root.threads[0].title = 'private'
  root.threads[0].canvasAccess = 'private'
  const [picture, drawing] = root.boards[0].blocks
  picture.kind = 'image'
  picture.image = {
    id: 'b'.repeat(64),
    name: 'private.png',
    mimeType: 'image/png',
    width: 25,
    height: 43,
    sizeBytes: 210,
  }
  drawing.kind = 'drawing'
  drawing.points = [
    [1, 1],
    [2, 2],
  ]
  pin(root)
  const index = pages(w, { projectId: root.id })[0]
  assert.equal(index.boards[0].boardId, board.boardId)
  assert.equal(index.versions[0].versionId, 'first')
  const data = pages(w, board)[0]
  assert.deepEqual(data.blocks[0].image, { width: 25, height: 43 })
  assert.doesNotMatch(
    JSON.stringify([index, data, pages(w, { ...board, versionId: 'first' })]),
    /private|b{64}|points/,
  )
  assert.equal(readCanvas(w, key, { ...board, image: true }).board, root.boards[0])
  assert.equal(readCanvas(w, key, board).board, undefined)
})

test('large notes, deep flow paths and nested projects remain readable across bounded pages', () => {
  const root = project('root')
  const w: Workspace = { schema: 1, projects: [root] }
  const home = root.boards[0]
  const path = []
  let previous = project('leaf')
  for (let i = 0; i < 180; i++) {
    w.projects.push(previous)
    const parent = i === 179 ? root : project('branch' + i)
    parent.boards[0].blocks[0].projectLink = pin(previous)
    path.push({ boardId: 'home', blockId: 'part-1', title: 'A' })
    previous = parent
  }
  home.edges[0].fromPart = path
  home.blocks[1].body = 'x'.repeat(1999) + '🌒' + '\u0000'.repeat(8100) + 'y'.repeat(89000)
  assertProjectLinks(w)
  assert.equal(pages(w, { projectId: 'leaf' })[0].boards[0].boardId, 'home')
  const data = pages(w, board)
  assert(data.length > 5)
  const parts = data.flatMap((page) => page.blocks).filter((b) => b.id === 'part-2')
  assert(parts.every((b) => b.body.isWellFormed()))
  assert.equal(parts.map((b) => b.body).join(''), home.blocks[1].body)
  assert.deepEqual(
    data.flatMap((page) => page.edges).flatMap((e) => e.fromPart),
    path,
  )
})

test('the canvas reader rejects extra fields and invalid image options', () => {
  for (const args of [{ key: 'token' }, { operations: [] }, { offset: -1 }, { projectId: 'constructor' }])
    assert.equal(canvasRead.safeParse(args).success, false)
  const w: Workspace = { schema: 1, projects: [project('root')] }
  for (const args of [
    { boardId: 'home' },
    { versionId: 'first' },
    { image: true },
    { ...board, image: true, offset: 1 },
  ])
    assert.throws(() => readCanvas(w, key, args), SnapshotError)
})

test('an index continues from its last canvas into saved versions without dropping a row', () => {
  const root = project('root')
  const seed = root.boards[0]
  pin(root)
  root.boards = Array.from({ length: 250 }, (_, i) => ({ ...seed, id: 'board-' + i, title: 'a'.repeat(95) }))
  const data = pages({ schema: 1, projects: [root] }, { projectId: root.id })
  assert(data.length > 1)
  assert.deepEqual(
    data.flatMap((p) => p.boards).map((b) => b.boardId),
    root.boards.map((b) => b.id),
  )
  assert.deepEqual(
    data.flatMap((p) => p.versions),
    [{ versionId: 'first', name: 'First', number: 1 }],
  )
})
