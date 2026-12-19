import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyCanvasEdit, buildCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { changeProjectLink, componentAt, projectPin } from '../src/lib/component-projects.ts'
import { blankBoard, exampleProject } from '../src/lib/example.ts'
import { canvasReceiptSchema, workspaceSchema, type Project, type Workspace } from '../src/lib/model.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'

const info = { title: 'Give drivers a boundary', reason: 'Keep each service replaceable.' }
const saveVersion = { name: 'Driver isolation', note: 'The kernel owns only the message transport.' }
const finished = 1890000000000
const location = { projectId: 'os', boardId: 'system', blockId: 'kernel' }

function fixture(): Workspace {
  const os = { ...exampleProject(), id: 'os' }
  const driver = { ...exampleProject(), id: 'driver', name: 'Driver' }
  // The example fixture reuses a few block objects in its proposals. Parse
  // the persisted shape so modifying a block leaves those messages alone.
  return workspaceSchema.parse({ schema: 1, projects: [os, driver] })
}

function target(w: Workspace, id = 'os') {
  return w.projects.find((p) => p.id === id)!
}

function kernel(w: Workspace) {
  return componentAt(target(w).boards, location)!
}

function replay(w: Workspace, edit: CanvasEdit) {
  const result = applyCanvasEdit(w, edit.projectId, JSON.parse(JSON.stringify(edit)), finished)
  assertProjectLinks(workspaceSchema.parse(result.workspace), w)
  assert.deepEqual(canvasReceiptSchema.parse(result.receipt), result.receipt)
  return result
}

test('a run contains only item deltas and commits unrelated edits on the same item, edge and thread', () => {
  const before = fixture()
  const desired = structuredClone(before)
  kernel(desired).body = 'Validate the boundary.'
  delete kernel(desired).linkedBoardId
  target(desired).boards[0].edges[0].label = 'Dispatch'
  const edit = buildCanvasEdit(before, desired, 'os', info)
  const payload = JSON.stringify(edit)
  assert.doesNotMatch(
    payload,
    /"threads"|"messages"|First sketch|Kernel architecture|UEFI firmware|Shared buffer|Shell/,
  )
  assert.equal(edit.boards.length, 1)
  assert.equal(edit.boards[0].changes.length, 2)
  // Neither an input alias nor a later user edit can rewrite the journal.
  kernel(desired).body = 'Unrelated'
  const latest = structuredClone(before)
  kernel(latest).x = 151
  target(latest).boards[0].title = 'Architecture'
  target(latest).boards[0].edges[0].dashed = true
  target(latest).threads[0].messages[0].pinned = true
  target(latest, 'driver').boards[0].title = 'Concurrent driver work'
  const previous = structuredClone(latest)
  const { workspace, receipt } = replay(latest, edit)
  assert.deepEqual(latest, previous)
  assert.equal(target(workspace, 'driver'), target(latest, 'driver'))
  assert.equal(target(workspace).versions, target(latest).versions)
  assert.equal(target(workspace).threads, target(latest).threads)
  assert.equal(target(workspace).boards[1], target(latest).boards[1])
  assert.equal(kernel(workspace).body, 'Validate the boundary.')
  assert.equal(kernel(workspace).x, 151)
  assert.equal(Object.hasOwn(kernel(workspace), 'linkedBoardId'), false)
  assert.equal(target(workspace).boards[0].title, 'Architecture')
  assert.equal(target(workspace).boards[0].edges[0].label, 'Dispatch')
  assert.equal(target(workspace).boards[0].edges[0].dashed, true)
  assert.equal(receipt.status, 'applied')
  assert.equal(receipt.title, info.title)
  assert.equal(receipt.reason, info.reason)
  assert.equal(receipt.versionId, undefined)
  assert.deepEqual(
    receipt.changes.map((c) => c.id),
    ['kernel', 'applications-kernel'],
  )
  assert.doesNotMatch(JSON.stringify(receipt), /Validate the boundary|Moved to|Updated style|threads/)
})

test('a batch adds, removes, renames and relinks canvases and validates only the final graph', () => {
  const before = fixture()
  const desired = structuredClone(before)
  const os = target(desired)
  const detail = { ...blankBoard('Driver process'), id: 'boundary' }
  os.boards = os.boards.filter((b) => b.id !== 'ipc')
  os.boards[0].title = 'Revised OS'
  kernel(desired).linkedBoardId = detail.id
  os.boards.push(detail)
  detail.blocks = [{ ...kernel(desired), id: 'return', linkedBoardId: 'system' }]
  const edit = buildCanvasEdit(before, desired, 'os', info)
  assert.doesNotMatch(JSON.stringify(edit), /Reply endpoint|single-use capability/)
  const latest = structuredClone(before)
  kernel(latest).x++
  target(latest).boards.push({ ...blankBoard('Another edit'), id: 'another' })
  const { workspace, receipt } = replay(latest, edit)
  assert.deepEqual(
    target(workspace).boards.map((b) => b.id),
    ['system', 'boot', 'memory', 'another', 'boundary'],
  )
  assert.equal(kernel(workspace).linkedBoardId, 'boundary')
  assert.equal(target(workspace).boards.at(-1)!.blocks[0].linkedBoardId, 'system')
  assert.deepEqual(
    receipt.changes.map((c) => [c.id, c.action]),
    [
      ['system', 'edited'],
      ['boundary', 'added'],
      ['ipc', 'removed'],
      ['kernel', 'edited'],
    ],
  )
  for (const alter of [
    (p: Project) => {
      p.boards.at(-1)!.blocks[1].x++
    },
    (p: Project) => {
      p.boards[0].title = 'Different title'
    },
    (p: Project) => {
      p.boards.push({ ...blankBoard(), id: detail.id })
    },
    (p: Project) => {
      p.boards[1].blocks[0].linkedBoardId = 'ipc'
    },
    (p: Project) => {
      p.boards = p.boards.filter((b) => b.id !== 'system')
    },
  ]) {
    const conflict = structuredClone(before)
    alter(target(conflict))
    const snapshot = structuredClone(conflict)
    assert.throws(() => replay(conflict, edit), /changed while|missing canvas/)
    assert.deepEqual(conflict, snapshot)
  }
})

test('overlapping item edits, missing items, new ID collisions and stale bases fail as a unit', () => {
  const before = fixture()
  const desired = structuredClone(before)
  const board = target(desired).boards[0]
  kernel(desired).title = 'Small core'
  board.blocks = board.blocks.filter((b) => b.id !== 'shell')
  board.edges = board.edges.filter((e) => e.from !== 'shell')
  board.blocks.push({ ...kernel(desired), id: 'new', title: 'Debugger' })
  board.edges.push({ id: 'new-edge', from: 'new', to: 'kernel', label: 'Inspect' })
  const edit = buildCanvasEdit(before, desired, 'os', info)
  const { workspace } = replay(before, edit)
  assert.deepEqual(workspace, desired)
  assert.throws(() => applyCanvasEdit(before, 'driver', edit, finished), /different project/)
  for (const alter of [
    (w: Workspace) => {
      kernel(w).title = 'Another core'
    },
    (w: Workspace) => {
      kernel(w).kind = 'note'
    },
    (w: Workspace) => {
      target(w).baseVersionId = 'v1'
    },
    (w: Workspace) => {
      target(w).boards[0].blocks.find((b) => b.id === 'shell')!.x++
    },
    (w: Workspace) => {
      target(w).boards[0].blocks.push({ ...kernel(w), id: 'new' })
    },
    (w: Workspace) => {
      target(w).boards[0].edges.push({ id: 'also-shell', from: 'shell', to: 'kernel', label: 'Call' })
    },
    (w: Workspace) => {
      target(w).boards[0].edges = target(w).boards[0].edges.filter((e) => e.from !== 'shell')
    },
  ]) {
    const latest = structuredClone(before)
    alter(latest)
    const prior = structuredClone(latest)
    assert.throws(() => replay(latest, edit), /changed while|missing block/)
    assert.deepEqual(latest, prior)
  }
})

test('named saves use the journal ID and commit timestamp and never roll unrelated edits into history', () => {
  const before = fixture()
  for (const saveOnly of [false, true]) {
    const desired = structuredClone(before)
    if (!saveOnly) kernel(desired).body = 'Use message passing.'
    const edit = buildCanvasEdit(before, desired, 'os', { ...info, saveVersion })
    assert.doesNotMatch(JSON.stringify(edit), /"threads"|"messages"|First sketch|UEFI firmware|Shared buffer/)
    const latest = structuredClone(before)
    // A parsed server snapshot may have a different key order than the live one.
    target(latest).boards[0].blocks[0] = Object.fromEntries(
      Object.entries(target(latest).boards[0].blocks[0]).reverse(),
    ) as ReturnType<typeof kernel>
    target(latest).threads[0].messages[0].pinned = true
    const { workspace, receipt } = replay(latest, edit)
    const os = target(workspace)
    const saved = os.versions.at(-1)!
    assert.equal(receipt.versionId, edit.saveVersion!.id)
    assert.equal(receipt.changes.length, saveOnly ? 0 : 1)
    assert.equal(os.baseVersionId, saved.id)
    assert.deepEqual(saved, {
      ...saveVersion,
      id: edit.saveVersion!.id,
      createdAt: finished,
      parentId: 'v3',
      boards: target(desired).boards,
    })
    assert.deepEqual(os.versions.slice(0, -1), target(before).versions)
    assert.deepEqual(replay(latest, edit), { workspace, receipt })
    assert.throws(() => replay(workspace, edit), /base version/)
    const newEdit = structuredClone(before)
    target(newEdit).boards[1].blocks[0].x++
    assert.throws(() => replay(newEdit, edit), /before saving a version/)
    target(newEdit).boards = target(before).boards
    target(newEdit).versions.push({ ...target(before).versions[2], id: 'alternative' })
    assert.throws(() => replay(newEdit, edit), /before saving a version/)
  }
})

test('a child starts at v1, can be shared, and evolves without altering the parent release', () => {
  const before = fixture()
  const first = changeProjectLink(before, location, undefined, {
    kind: 'create',
    name: 'Microkernel',
    includeCanvas: true,
  })
  const childId = first.link!.projectId
  const shared = changeProjectLink(first.workspace, { ...location, blockId: 'shell' }, undefined, {
    kind: 'existing',
    projectId: childId,
    versionId: first.link!.versionId,
  })
  const edit = buildCanvasEdit(before, shared.workspace, 'os', { ...info, saveVersion })
  assert.equal(edit.created.length, 1)
  assert.equal(edit.created[0].threads[0].messages.length, 0)
  const { workspace, receipt } = replay(before, edit)
  const child = target(workspace, childId)
  const parent = target(workspace)
  assert.deepEqual(
    child.boards.map((b) => b.title),
    ['Internals', 'IPC flow'],
  )
  assert.equal(child.versions.length, 1)
  assert.deepEqual(
    receipt.changes.map((c) => c.detail),
    ['Linked Microkernel v1', 'Linked Microkernel v1'],
  )
  const updated = structuredClone(workspace)
  target(updated, childId).boards[0].blocks[0].body = 'Send asynchronous messages.'
  const next = replay(
    workspace,
    buildCanvasEdit(workspace, updated, childId, { ...info, saveVersion }),
  ).workspace
  assert.equal(target(next), parent)
  assert.equal(target(next, childId).versions.length, 2)
  assert.equal(kernel(next).projectLink?.versionNumber, 1)
  assert.equal(componentAt(parent.versions.at(-1)!.boards, location)?.projectLink?.versionNumber, 1)
})

test('creating a subproject checks the copied source while allowing a drag and ordered pin edits', () => {
  const before = fixture()
  const detail = { ...location, boardId: 'ipc', blockId: 'client' }
  const client = (w: Workspace) => componentAt(target(w).boards, detail)!
  client(before).linkedBoardId = 'system'
  client(before).projectLink = projectPin(target(before, 'driver'), 'v1')
  const create = { kind: 'create', name: 'Core', includeCanvas: true } as const
  const first = changeProjectLink(before, location, undefined, create)
  const switched = changeProjectLink(first.workspace, detail, client(before).projectLink, {
    kind: 'existing',
    projectId: 'driver',
    versionId: 'v2',
  })
  const edit = buildCanvasEdit(before, switched.workspace, 'os', info)
  const moved = structuredClone(before)
  kernel(moved).x += 100
  const saved = replay(moved, edit).workspace
  const copied = componentAt(target(saved, first.link!.projectId).boards, detail)!
  assert.equal(copied.linkedBoardId, undefined)
  assert.equal(copied.projectLink?.versionNumber, 1)
  assert.equal(client(saved).projectLink?.versionNumber, 2)
  assert.equal(kernel(saved).x, kernel(moved).x)
  for (const select of [kernel, client]) {
    const latest = structuredClone(before)
    select(latest).body = 'Revised in a different window'
    assert.throws(() => replay(latest, edit), /changed while/)
    assert.equal(latest.projects.length, 2)
    assert.equal(kernel(latest).projectLink, undefined)
  }
  const shallow = changeProjectLink(before, location, undefined, { ...create, includeCanvas: false })
  const shallowEdit = buildCanvasEdit(before, shallow.workspace, 'os', info)
  const updated = structuredClone(before)
  client(updated).body = 'Unrelated to the promoted block'
  assert.equal(replay(updated, shallowEdit).workspace.projects[0].boards.length, 1)
})

test('a link needs its exact saved target at commit and cannot create a cycle or supersede a new pin', () => {
  const before = fixture()
  const desired = structuredClone(before)
  kernel(desired).projectLink = projectPin(target(desired, 'driver'), 'v2')
  const edit = buildCanvasEdit(before, desired, 'os', info)
  const latest = structuredClone(before)
  target(latest, 'driver').boards[0].title = 'Latest design'
  assert.equal(kernel(replay(latest, edit).workspace).projectLink?.versionNumber, 2)
  for (const alter of [
    (w: Workspace) => {
      w.projects.pop()
    },
    (w: Workspace) => {
      kernel(w).projectLink = projectPin(target(w, 'driver'), 'v3')
    },
    (w: Workspace) => {
      componentAt(target(w, 'driver').boards, location)!.projectLink = projectPin(target(w), 'v1')
    },
  ]) {
    const changed = structuredClone(before)
    alter(changed)
    assert.throws(() => replay(changed, edit), /missing or changed|cycle|changed while/)
  }
})

test('the compiler rejects changes to project metadata, history, conversations and unrelated projects', () => {
  const before = fixture()
  const compile = (w: Workspace) => buildCanvasEdit(before, w, 'os', info)
  for (const alter of [
    (w: Workspace) => {
      target(w).name = 'Other'
    },
    (w: Workspace) => {
      target(w).versions[0].note = 'Other'
    },
    (w: Workspace) => {
      target(w).threads[0].messages[0].text = 'Other'
    },
    (w: Workspace) => {
      target(w, 'driver').boards[0].title = 'Other'
    },
    (w: Workspace) => {
      w.projects.pop()
    },
    (w: Workspace) => {
      w.projects.reverse()
    },
  ]) {
    const desired = structuredClone(before)
    kernel(desired).body = 'Requested edit'
    alter(desired)
    assert.throws(() => compile(desired), /working copy/)
  }
  const created = changeProjectLink(before, location, undefined, {
    kind: 'create',
    name: 'Core',
    includeCanvas: true,
  })
  for (const alter of [
    (w: Workspace) => {
      delete kernel(w).projectLink
    },
    (w: Workspace) => {
      w.projects[0].threads[0].canvasAccess = 'unexpected'
    },
    (w: Workspace) => {
      w.projects[0].threads[0].title = 'Unrelated thread'
    },
    (w: Workspace) => {
      w.projects[0].boards[0].blocks[0].body = 'Unrelated component'
    },
    (w: Workspace) => {
      w.projects[0].boards[1].blocks[0].body = 'Unrelated detail'
    },
    (w: Workspace) => {
      w.projects[0].boards.push(target(w).boards[1])
    },
    (w: Workspace) => {
      w.projects[0].threads[0].messages.push(target(w).threads[0].messages[0])
    },
    (w: Workspace) => {
      w.projects[0].versions[0].proposalSource = { threadId: 'other', messageId: 'other' }
    },
  ]) {
    const invalid = structuredClone(created.workspace)
    alter(invalid)
    assert.throws(() => compile(invalid), /new subproject/)
  }
  assert.throws(() => compile(before), /does not change/)
  const large = structuredClone(before)
  target(large).boards[0].blocks.push(
    ...Array.from({ length: 501 }, (_, i) => ({ ...kernel(large), id: 'new-' + i })),
  )
  assert.throws(() => compile(large), /too large/)
})

test('the initial design must match the entered parts, even if a forged v1 is internally consistent', () => {
  const before = fixture()
  const loc = { ...location, blockId: 'shell' }
  const { workspace: after } = changeProjectLink(before, loc, undefined, {
    kind: 'create',
    name: 'Shell',
    includeCanvas: false,
    parts: 'Lexer -> Parser',
  })
  for (const tamper of [
    (p: Project) => {
      p.boards[0].blocks[0].title = 'Shell'
    },
    (p: Project) => {
      p.boards[0].edges.length = 0
    },
    (p: Project) => {
      p.interior!.body = 'Replaced responsibility'
    },
    (p: Project) => {
      p.interior!.parts = 'Lexer -> Unrelated'
    },
    (p: Project) => {
      delete p.interior
    },
  ]) {
    const forged = structuredClone(after)
    const p = forged.projects[0]
    tamper(p)
    p.versions[0].boards = structuredClone(p.boards)
    assert.throws(() => buildCanvasEdit(before, forged, 'os', info), /new subproject/)
  }
  const edit = buildCanvasEdit(before, after, 'os', info)
  const latest = structuredClone(before)
  componentAt(target(latest).boards, loc)!.body = 'A different purpose'
  assert.throws(() => replay(latest, edit), /changed while/)
})
