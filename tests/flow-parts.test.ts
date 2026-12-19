import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replaceBoard } from '../src/lib/board-save.ts'
import { changeProjectLink, projectPin } from '../src/lib/component-projects.ts'
import { blankProject } from '../src/lib/example.ts'
import { countFlowResets, flowEndpoint, reconcileFlowParts, resolvePartPath } from '../src/lib/flow-parts.ts'
import { mergeWorkspace } from '../src/lib/merge.ts'
import {
  partPathSchema,
  workspaceSchema,
  type Board,
  type Project,
  type Workspace,
} from '../src/lib/model.ts'
import { partSketch } from '../src/lib/part-sketch.ts'
import { backup, restoreProjects } from '../src/lib/portable.ts'
import { addsProjectLinks, assertProjectLinks } from '../src/lib/project-integrity.ts'

function project(id: string, names: string) {
  const p = blankProject(id)
  p.id = id
  p.boards = [partSketch(names, 'home')]
  p.threads[0].boardId = 'home'
  return p
}

function save(p: Project) {
  const id = 'v' + (p.versions.length + 1)
  p.versions.push({
    id,
    name: id,
    note: '',
    createdAt: p.versions.length,
    parentId: p.baseVersionId,
    boards: structuredClone(p.boards),
  })
  p.baseVersionId = id
  return projectPin(p, id)
}

const kernel = { projectId: 'OS', boardId: 'home', blockId: 'part-2' }
function fixture() {
  const os = project('OS', 'I/O -> Microkernel')
  const io = project('IO', 'Device')
  const core = project('Kernel', 'Scheduler')
  const irq = project('IRQ', 'Vector table')
  core.boards.push(partSketch('Interrupts', 'devices'))
  core.boards[1].blocks[0].projectLink = save(irq)
  const board = os.boards[0]
  board.blocks[0].projectLink = save(io)
  const pin = (board.blocks[1].projectLink = save(core))
  const edge = board.edges[0]
  edge.fromPart = [{ boardId: 'home', blockId: 'part-1', title: 'Device' }]
  edge.toPart = [
    { boardId: 'devices', blockId: 'part-1', title: 'Interrupts' },
    { boardId: 'home', blockId: 'part-1', title: 'Vector table' },
  ]
  save(os)
  const workspace: Workspace = { schema: 1, projects: [os, io, core, irq] }
  return { workspace, os, core, irq, board, pin, edge }
}

test('both ends follow their own pinned snapshots on any canvas, including after backup and import', () => {
  const { workspace, os, core, irq, edge, pin } = fixture()
  core.boards.pop()
  irq.boards[0].blocks[0].title = 'Unpublished'
  save(irq)
  const path = edge.toPart!
  assert.equal(resolvePartPath(workspace, pin, path), path)
  assert.equal(flowEndpoint('Microkernel', path), 'Microkernel › Interrupts › Vector table')
  assert.equal(flowEndpoint('I/O'), 'I/O')
  assertProjectLinks(workspaceSchema.parse(workspace))
  const copies = restoreProjects(backup(os, workspace))
  assertProjectLinks({ schema: 1, projects: copies })
  const copy = copies[0]
  assert.notEqual(copy.boards[0].blocks[1].projectLink!.projectId, core.id)
  assert.deepEqual(copy.boards[0].edges[0], edge)
  assert.deepEqual(copy.versions[0].boards[0].edges[0], edge)
})

test('repins refresh internal names without changing parent history, even across two levels', () => {
  const { workspace, core, irq, board, pin, edge } = fixture()
  irq.boards[0].blocks[0].title = 'IRQ mapping'
  core.boards[1].blocks[0].projectLink = save(irq)
  core.boards[1].blocks[0].title = 'IRQ handler'
  const next = save(core)
  assert.equal(countFlowResets(workspace, board, kernel.blockId, next), 0)
  const result = changeProjectLink(workspace, kernel, pin, {
    kind: 'existing',
    projectId: core.id,
    versionId: next.versionId,
  })
  const parent = result.workspace.projects[0]
  const updated = parent.boards[0].edges[0]
  assert.equal(flowEndpoint('Kernel', updated.toPart), 'Kernel › IRQ handler › IRQ mapping')
  assert.deepEqual(updated.fromPart, edge.fromPart)
  assert.deepEqual(parent.versions[0].boards[0].edges[0], edge)
  assert.equal(edge.toPart![1].title, 'Vector table')
  assertProjectLinks(result.workspace, workspace)
})

test('a missing part, unlink or different project with identical IDs resets only that end', () => {
  for (const scenario of ['missing', 'unlink', 'switch', 'nested-switch', 'noncomponent', 'missing-pin']) {
    const { workspace, core, irq, board, pin, edge } = fixture()
    let next
    const child = core.boards[1].blocks[0]
    switch (scenario) {
      case 'missing':
        core.boards.pop()
        break
      case 'noncomponent':
        child.kind = 'note'
        delete child.projectLink
        break
      case 'missing-pin':
        delete child.projectLink
        break
      case 'nested-switch': {
        const other = { ...structuredClone(irq), id: 'irq-copy' }
        workspace.projects.push(other)
        child.projectLink = projectPin(other, 'v1')
        break
      }
      case 'switch': {
        const other = { ...structuredClone(core), id: 'kernel-copy' }
        workspace.projects.push(other)
        next = projectPin(other, 'v1')
      }
    }
    if (scenario !== 'unlink') next ??= save(core)
    assert.equal(countFlowResets(workspace, board, kernel.blockId, next), 1, scenario)
    const { workspace: result } = changeProjectLink(
      workspace,
      kernel,
      pin,
      next ? { kind: 'existing', projectId: next.projectId, versionId: next.versionId } : { kind: 'unlink' },
    )
    const { toPart, ...outer } = edge
    assert.deepEqual(result.projects[0].boards[0].edges[0], outer, scenario)
    assert.deepEqual(result.projects[0].versions[0].boards[0].edges[0].toPart, toPart)
    assertProjectLinks(result, workspace)
  }
})

test('a newly chosen flow in the same edit takes precedence over inherited targets', () => {
  const { workspace, core, board } = fixture()
  core.boards.pop()
  const updated = structuredClone(board)
  updated.blocks[1].projectLink = save(core)
  updated.edges[0].toPart = [{ boardId: 'home', blockId: 'part-1', title: 'Scheduler' }]
  assert.equal(reconcileFlowParts(workspace, board, updated), updated)
  assertProjectLinks(replaceBoard(workspace, kernel.projectId, updated).workspace)
})

test('two windows cannot accidentally apply a new path to a different project with matching IDs', () => {
  const { workspace, core, edge } = fixture()
  const copy = { ...structuredClone(core), id: 'other' }
  workspace.projects.push(copy)
  const path = edge.toPart!
  delete edge.toPart
  const route = structuredClone(workspace)
  route.projects[0].boards[0].edges[0].toPart = path
  const repin = structuredClone(workspace)
  repin.projects[0].boards[0].blocks[1].projectLink = projectPin(copy, 'v1')
  assertProjectLinks(route)
  assertProjectLinks(repin)
  assert.throws(() => mergeWorkspace(workspace, route, repin), /flow.*pinned version.*reload/)
  assert.throws(() => mergeWorkspace(workspace, repin, route), /flow.*pinned version.*reload/)

  const moved = structuredClone(workspace)
  moved.projects[0].boards[0].blocks[1].x += 10
  delete moved.projects[0].boards[0].edges[0].fromPart
  const merged = mergeWorkspace(workspace, route, moved)
  const result = merged.projects[0].boards[0]
  assert.deepEqual(result.edges[0].toPart, path)
  assert.equal(result.edges[0].fromPart, undefined)
  assert.equal(result.blocks[1].x, moved.projects[0].boards[0].blocks[1].x)
})

test('full, historical and incremental saves reject stale paths, unlinked outer blocks and incorrect titles', () => {
  const { workspace, os, board } = fixture()
  assert.equal(partPathSchema.safeParse([]).success, false)
  const invalid: ((b: Board) => void)[] = [
    (b) => {
      delete b.blocks[1].projectLink
    },
    (b) => {
      b.edges[0].toPart![0].boardId = 'missing'
    },
    (b) => {
      b.edges[0].toPart![1].blockId = 'missing'
    },
    (b) => {
      b.edges[0].toPart![1].title = 'Spoofed'
    },
    (b) => {
      b.edges[0].fromPart![0].title = 'Another device'
    },
    (b) => {
      b.edges[0].toPart!.push({ ...b.edges[0].toPart![1] })
    },
    (b) => {
      ;[b.edges[0].from, b.edges[0].to] = [b.edges[0].to, b.edges[0].from]
    },
  ]
  for (const mutate of invalid) {
    const bad = structuredClone(board)
    mutate(bad)
    assert(addsProjectLinks(board, bad))
    assert.throws(() => replaceBoard(workspace, os.id, bad), /flow.*pinned project version/)
    const copy = structuredClone(workspace)
    copy.projects[0].versions[0].boards[0] = bad
    assert.throws(() => assertProjectLinks(copy), /flow.*pinned project version/)
  }
  const moved = structuredClone(board)
  moved.blocks[0].x++
  moved.edges[0].label = 'Signal'
  assert(!addsProjectLinks(board, moved))
})
