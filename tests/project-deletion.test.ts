import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectPin } from '../src/lib/component-projects.ts'
import { blankProject } from '../src/lib/example.ts'
import { workspaceSchema, type Project, type Workspace } from '../src/lib/model.ts'
import { partSketch } from '../src/lib/part-sketch.ts'
import { backup, restoreProjects } from '../src/lib/portable.ts'
import { planProjectDeletion } from '../src/lib/project-deletion.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'

function project(id: string, parts: string) {
  const p = blankProject(id)
  p.id = id
  p.boards = [partSketch(parts, 'home')]
  p.threads[0].boardId = 'home'
  return p
}

function save(p: Project) {
  const id = 'v' + (p.versions.length + 1)
  p.versions.push({
    id,
    name: id,
    note: 'Snapshot of ' + p.name,
    createdAt: p.versions.length,
    parentId: p.baseVersionId,
    boards: structuredClone(p.boards),
  })
  p.baseVersionId = id
  return projectPin(p, id)
}

function plan(workspace: Workspace, target: Project) {
  assertProjectLinks(workspace)
  const before = structuredClone(workspace)
  const result = planProjectDeletion(workspace, target.id)
  assert.deepEqual(workspace, before)
  assert.deepEqual(
    result.projects.map((p) => p.id),
    workspace.projects.filter((p) => p !== target).map((p) => p.id),
  )
  if (result.projects.length)
    assertProjectLinks(workspaceSchema.parse({ schema: 1, projects: result.projects }))
  return result
}

const step = (title: string, boardId = 'home') => ({ boardId, blockId: 'part-1', title })

test('deleting a shared dependency keeps both components and the flow between them in working and saved copies', () => {
  const child = project('child', 'Queue')
  const parent = project('parent', 'Reader -> Writer')
  const other = project('other', 'Unrelated')
  const board = parent.boards[0]
  board.blocks[0].projectLink = save(child)
  child.boards[0].blocks[0].title = 'Ring buffer'
  board.blocks[1].projectLink = save(child)
  child.name = 'Renamed after pinning'
  board.blocks[0].body = 'Keep this description'
  board.blocks[0].linkedBoardId = 'detail'
  parent.boards.push(partSketch('Details', 'detail'))
  Object.assign(board.edges[0], {
    label: 'Transfer',
    dashed: true,
    arrow: 'both',
    path: 'curve',
    fromPart: [step('Queue')],
    toPart: [step('Ring buffer')],
  })
  save(parent)
  // A newly saved snapshot can still share its board objects with the live design.
  parent.versions[0].boards = parent.boards
  const {
    projects: [updated, untouched],
    references,
  } = plan({ schema: 1, projects: [parent, child, other] }, child)
  assert.deepEqual(references, [
    { projectId: 'parent', name: 'parent', working: true, saved: ['v1 · v1'], flowEnds: 4 },
  ])
  const expected = structuredClone(board)
  for (const block of expected.blocks) delete block.projectLink
  delete expected.edges[0].fromPart
  delete expected.edges[0].toPart
  assert.deepEqual(updated.boards[0], expected)
  assert.deepEqual(updated.versions[0], { ...parent.versions[0], boards: [expected, parent.boards[1]] })
  assert.equal(updated.boards[1], parent.boards[1])
  assert.equal(updated.baseVersionId, parent.baseVersionId)
  assert.equal(updated.threads, parent.threads)
  assert.equal(untouched, other)
})

test('all parents are reported by name and ID, with working and historical links listed separately', () => {
  const child = project('child', 'Code')
  const pin = save(child)
  const live = project('beta', 'Component')
  const archive = project('alpha', 'Component')
  const both = project('z', 'Component')
  live.name = archive.name = 'Same name'
  both.name = 'First'
  save(live)
  live.boards[0].blocks[0].projectLink = pin
  archive.boards[0].blocks[0].projectLink = pin
  save(archive)
  save(archive)
  delete archive.boards[0].blocks[0].projectLink
  both.boards[0].blocks[0].projectLink = pin
  save(both)
  const projects = [live, child, both, archive]
  const result = plan({ schema: 1, projects }, child)
  assert.deepEqual(result.references, [
    { projectId: 'z', name: 'First', working: true, saved: ['v1 · v1'], flowEnds: 0 },
    { projectId: 'alpha', name: 'Same name', working: false, saved: ['v1 · v1', 'v2 · v2'], flowEnds: 0 },
    { projectId: 'beta', name: 'Same name', working: true, saved: [], flowEnds: 0 },
  ])
  assert.deepEqual(
    plan({ schema: 1, projects: [...projects].reverse() }, child).references,
    result.references,
  )
  assert.equal(result.projects[0].versions, live.versions)
  assert.equal(result.projects[2].boards, archive.boards)
  for (const version of result.projects[2].versions) assert(!('projectLink' in version.boards[0].blocks[0]))
})

function nested() {
  const os = project('OS', 'I/O -> Microkernel -> Client')
  const io = project('IO', 'Device')
  const core = project('Kernel', 'Scheduler')
  const irq = project('IRQ', 'Vector table')
  const alternative = project('Other', 'Vector table')
  const table = project('Table', 'Entry')
  irq.boards[0].blocks[0].projectLink = save(table)
  alternative.boards[0].blocks[0].projectLink = projectPin(table, 'v1')
  // Matching IDs and names on an unrelated branch are not evidence of a link.
  alternative.name = irq.name
  core.boards.push(partSketch('Interrupts', 'devices'))
  const interrupts = core.boards[1].blocks[0]
  interrupts.projectLink = save(irq)
  const first = save(core)
  interrupts.projectLink = save(alternative)
  const second = save(core)
  const board = os.boards[0]
  board.blocks[0].projectLink = save(io)
  board.blocks[1].projectLink = first
  board.edges[0].fromPart = [step('Device')]
  board.edges[0].toPart = [step('Interrupts', 'devices'), step('Vector table'), step('Entry')]
  board.edges[1].fromPart = [step('Interrupts', 'devices')]
  save(os)
  board.blocks[1].projectLink = second
  save(os)
  const workspace: Workspace = { schema: 1, projects: [os, io, core, irq, alternative, table] }
  return { workspace, os, io, core, irq, alternative, table }
}

test('indirect flows trim to the deepest surviving component in the exact pinned snapshot', () => {
  const { workspace, os, io, core, irq, alternative, table } = nested()
  const { projects, references } = plan(workspace, irq)
  const [root, device, kernel] = projects
  assert.deepEqual(references, [
    { projectId: 'Kernel', name: 'Kernel', working: false, saved: ['v1 · v1'], flowEnds: 0 },
    { projectId: 'OS', name: 'OS', working: false, saved: ['v1 · v1'], flowEnds: 1 },
  ])
  assert.equal(kernel.boards, core.boards)
  assert.equal(kernel.versions[1], core.versions[1])
  assert.equal(kernel.versions[0].boards[0], core.versions[0].boards[0])
  assert(!('projectLink' in kernel.versions[0].boards[1].blocks[0]))
  assert.equal(root.boards, os.boards)
  assert.equal(root.versions[1], os.versions[1])
  const old = os.versions[0].boards[0]
  const updated = root.versions[0].boards[0]
  assert.equal(updated.blocks, old.blocks)
  assert.equal(updated.edges[1], old.edges[1])
  assert.equal(updated.edges[0].fromPart, old.edges[0].fromPart)
  assert.deepEqual(updated.edges[0].toPart, [step('Interrupts', 'devices')])
  assert.equal(device, io)
  assert.equal(projects[3], alternative)
  assert.equal(projects[4], table)

  const restored = restoreProjects(backup(root, { schema: 1, projects }))
  assert.equal(restored.length, 5)
  assertProjectLinks({ schema: 1, projects: restored })
  assert.deepEqual(restored[0].versions[0].boards[0].edges, updated.edges)
  assert.deepEqual(restored[0].boards[0].edges, os.boards[0].edges)
})

test('trimming three levels deep preserves both surviving steps in every working and saved route', () => {
  const { workspace, table } = nested()
  const {
    projects: [os],
    references,
  } = plan(workspace, table)
  assert.deepEqual(references, [
    { projectId: 'IRQ', name: 'IRQ', working: true, saved: ['v1 · v1'], flowEnds: 0 },
    { projectId: 'Other', name: 'IRQ', working: true, saved: ['v1 · v1'], flowEnds: 0 },
    { projectId: 'OS', name: 'OS', working: true, saved: ['v1 · v1', 'v2 · v2'], flowEnds: 3 },
  ])
  for (const { boards } of [os, ...os.versions]) {
    assert.deepEqual(boards[0].edges[0].toPart, [step('Interrupts', 'devices'), step('Vector table')])
    assert.deepEqual(boards[0].edges[1].fromPart, [step('Interrupts', 'devices')])
  }
})

test('deleting the outer link removes only its own endpoints and never deletes its children', () => {
  const { workspace, core, irq, alternative, table } = nested()
  const { projects, references } = plan(workspace, core)
  assert.deepEqual(references, [
    { projectId: 'OS', name: 'OS', working: true, saved: ['v1 · v1', 'v2 · v2'], flowEnds: 6 },
  ])
  const os = projects[0]
  for (const { boards } of [os, ...os.versions]) {
    const [first, second] = boards[0].edges
    assert.deepEqual(first.fromPart, [step('Device')])
    assert(!('toPart' in first))
    assert(!('fromPart' in second))
  }
  assert.equal(projects[2], irq)
  assert.equal(projects[3], alternative)
  assert.equal(projects[4], table)
})

test('an unreferenced root leaves its children and their historical conversations intact', () => {
  const { workspace, os, io } = nested()
  const pin = projectPin(os, 'v1')
  io.threads[0].messages.push({
    id: 'reply',
    role: 'assistant',
    createdAt: 1,
    text: 'Previous proposal',
    proposal: {
      status: 'dismissed',
      title: 'Older suggestion',
      reason: '',
      changes: [
        {
          kind: 'block',
          boardId: 'home',
          before: null,
          after: { ...io.boards[0].blocks[0], projectLink: pin },
        },
      ],
    },
  })
  const { projects, references } = plan(workspace, os)
  assert.deepEqual(references, [])
  projects.forEach((project, i) => assert.equal(project, workspace.projects[i + 1]))
  const [restored] = restoreProjects(backup(io, { schema: 1, projects }))
  const change = restored.threads[0].messages[0].proposal!.changes[0]
  assert.equal(change.kind, 'block')
  assert.equal(change.after?.projectLink, undefined)
})

test('the final project needs no links, and trying to delete an absent project fails explicitly', () => {
  const only = project('only', 'Single')
  const workspace: Workspace = { schema: 1, projects: [only] }
  assert.deepEqual(plan(workspace, only), { projects: [], references: [] })
  assert.throws(() => planProjectDeletion(workspace, 'missing'), /no longer available/)
  assert.throws(() => planProjectDeletion({ schema: 1, projects: [only, only] }, only.id), /unique ID/)
})
