import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import {
  changeProjectLink,
  componentAt,
  linkedComponents,
  projectPin,
  samePin,
} from '../src/lib/component-projects.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import { workspaceSchema, type Board, type Project, type Workspace } from '../src/lib/model.ts'
import { assertValidDesign } from '../src/lib/portable.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'

const kernel = { projectId: 'os', boardId: 'system', blockId: 'kernel' }
const create = { kind: 'create', name: ' Microkernel ', includeCanvas: true } as const

function fixture(...others: Project[]): Workspace {
  const os = { ...exampleProject(), id: kernel.projectId }
  return { schema: 1, projects: [os, ...others] }
}

function project(workspace: Workspace, id: string) {
  return workspace.projects.find((p) => p.id === id)!
}

function part(board: Board, title: string) {
  const block = board.blocks.find((b) => b.kind === 'component' && b.title === title)
  assert(block, 'Missing internal component ' + title)
  return block
}

function save(workspace: Workspace, projectId: string, name: string) {
  const { boards, baseVersionId, versions } = project(workspace, projectId)
  const id = 'v' + (versions.length + 1)
  return produce(workspace, (draft) => {
    const target = project(draft, projectId)
    target.versions.push({ id, name, createdAt: Date.now(), parentId: baseVersionId, boards, note: '' })
    target.baseVersionId = id
  })
}

test('the example kernel opens on connected internals and copies only reachable detail canvases', () => {
  const workspace = fixture()
  const os = workspace.projects[0]
  const original = componentAt(os.boards, kernel)!
  const ipc = os.boards.find((b) => b.id === 'ipc')!
  const boot = os.boards.find((b) => b.id === 'boot')!
  ipc.blocks[0].linkedBoardId = ipc.blocks[1].linkedBoardId = boot.id
  ipc.blocks[2].linkedBoardId = kernel.boardId
  boot.blocks[0].linkedBoardId = ipc.id
  const before = structuredClone(workspace)
  const { workspace: next, link } = changeProjectLink(workspace, kernel, undefined, create)
  assert.deepEqual(workspace, before)
  assert(link)
  const child = project(next, link.projectId)
  const parent = project(next, os.id)
  assert.equal(next.projects.length, 2)
  assert.deepEqual(componentAt(parent.boards, kernel), { ...original, projectLink: link })
  assert.equal(parent.versions, os.versions)
  assert.equal(parent.threads, os.threads)
  assert.equal(child.name, 'Microkernel')
  assert.equal(child.color, original.color)
  assert.equal(child.sample, undefined)
  assert.equal(child.interior?.title, original.title)
  assert.equal(child.interior?.body, original.body)
  assert.equal(child.interior?.example, true)
  assertValidDesign(child.boards)
  assert.deepEqual(
    child.boards.map((b) => b.title),
    ['Internals', 'IPC flow', 'Boot sequence'],
  )
  const [home, copiedIPC, copiedBoot] = child.boards
  assert.equal(
    home.blocks.some((b) => b.title === original.title),
    false,
  )
  for (const title of [
    'Trap handler',
    'Capability checks',
    'IPC',
    'Memory management',
    'Scheduler',
    'Interrupts & I/O',
  ]) {
    const { id } = part(home, title)
    assert(
      home.edges.some((edge) => edge.from === id || edge.to === id),
      title + ' is disconnected',
    )
  }
  assert.equal(part(home, 'IPC').linkedBoardId, copiedIPC.id)
  assert.notEqual(copiedIPC.blocks[0], ipc.blocks[0])
  assert.deepEqual(copiedIPC.edges, ipc.edges)
  assert.deepEqual(copiedBoot, boot)
  assert.equal(copiedIPC.blocks[0].linkedBoardId, boot.id)
  assert.equal(copiedIPC.blocks[2].linkedBoardId, undefined)
  assert.equal(ipc.blocks[2].linkedBoardId, kernel.boardId)
  assert.equal(child.threads.length, 1)
  assert.equal(child.threads[0].boardId, home.id)
  assert.deepEqual(child.threads[0].messages, [])
  assert.equal(child.versions.length, 1)
  assert.equal(child.baseVersionId, child.versions[0].id)
  assert.deepEqual(child.versions[0].boards, child.boards)
  assert.deepEqual(link, {
    projectId: child.id,
    projectName: 'Microkernel',
    versionId: child.baseVersionId,
    versionNumber: 1,
    versionName: 'Initial design',
  })
  assertProjectLinks(workspaceSchema.parse(JSON.parse(JSON.stringify(next))), before)
})

test('excluding details or a self-link leaves no dangling links on the internal canvas', () => {
  for (const includeCanvas of [false, true]) {
    const workspace = fixture()
    const source = componentAt(workspace.projects[0].boards, kernel)!
    if (includeCanvas) source.linkedBoardId = kernel.boardId
    const { workspace: next, link } = changeProjectLink(workspace, kernel, undefined, {
      ...create,
      includeCanvas,
    })
    const child = project(next, link!.projectId)
    assert.equal(child.boards.length, 1)
    assert.equal(child.boards[0].title, 'Internals')
    assert(child.boards[0].blocks.every((b) => !b.linkedBoardId))
    assertValidDesign(child.boards)
    assert.equal(componentAt(project(next, 'os').boards, kernel)!.linkedBoardId, source.linkedBoardId)
  }
})

test('a custom component starts empty even when its name and IDs match an example', () => {
  for (const title of ['Microkernel', 'Engine']) {
    const parent = { ...blankProject(title === 'Engine' ? 'Car' : 'Design'), id: kernel.projectId }
    parent.boards[0].id = kernel.boardId
    parent.threads[0].boardId = kernel.boardId
    parent.threads[0].canvasAccess = 'parent-only'
    const source = { ...componentAt(exampleProject().boards, kernel)!, title }
    if (title === 'Engine') source.body = 'Provide power to the transmission.'
    delete source.linkedBoardId
    parent.boards[0].blocks.push(source)
    const { workspace, link } = changeProjectLink({ schema: 1, projects: [parent] }, kernel, undefined, {
      ...create,
      name: title + ' prototype',
    })
    assert(link)
    const child = project(workspaceSchema.parse(JSON.parse(JSON.stringify(workspace))), link.projectId)
    assert.equal(child.interior?.title, title)
    assert.equal(child.interior?.body, source.body)
    assert(!child.interior?.example)
    assert.deepEqual(child.boards, [
      { id: child.threads[0].boardId, title: 'Internals', blocks: [], edges: [] },
    ])
    assert.equal(child.threads[0].canvasAccess, undefined)
    assert.deepEqual(child.versions[0].boards, child.boards)
    assert.equal(child.versions[0].id, link.versionId)
    assert.deepEqual(componentAt(project(workspace, parent.id).boards, kernel), {
      ...source,
      projectLink: link,
    })
  }
})

test('editing an internal part and its copied detail changes neither the parent nor the first design', () => {
  const { workspace, link } = changeProjectLink(fixture(), kernel, undefined, create)
  const original = project(workspace, link!.projectId)
  const parent = project(workspace, kernel.projectId)
  const changed = produce(workspace, (draft) => {
    const [home, detail] = project(draft, original.id).boards
    part(home, 'IPC').title = 'Message queues'
    part(detail, 'Reply endpoint').title = 'Reply queue'
  })
  const updated = save(changed, original.id, 'Asynchronous messages')
  const child = project(updated, original.id)
  assert.equal(project(updated, parent.id), parent)
  assert.equal(componentAt(parent.boards, kernel)?.projectLink?.versionId, original.versions[0].id)
  assert.deepEqual(child.versions[0].boards, original.boards)
  assert.deepEqual(child.versions[1].boards, child.boards)
  assert.equal(part(child.versions[1].boards[0], 'Message queues').linkedBoardId, 'ipc')
  assert.equal(part(child.versions[1].boards[1], 'Reply queue').id, 'endpoint')
  assert.equal(
    part(
      parent.boards.find((b) => b.id === 'ipc')!,
      'Reply endpoint',
    ).id,
    'endpoint',
  )
  assertProjectLinks(updated, workspace)
})

test('two OS releases can use the same kernel while a newer kernel adds its own subproject', () => {
  const first = changeProjectLink(fixture(), kernel, undefined, create)
  const kernelId = first.link!.projectId
  const location = { projectId: kernelId, boardId: 'ipc', blockId: 'endpoint' }
  const v4 = save(first.workspace, 'os', 'Keep the first kernel')
  const nested = changeProjectLink(v4, location, undefined, { ...create, name: 'Reply endpoint' })
  const v2 = save(nested.workspace, kernelId, 'Split the endpoint')
  const v5 = save(v2, 'os', 'Keep the same kernel again')
  const child = project(v5, kernelId)
  assert.deepEqual(linkedComponents(child.versions[0].boards), [])
  assert.deepEqual(linkedComponents(child.versions[1].boards), [
    {
      boardId: 'ipc',
      boardTitle: 'IPC flow',
      block: componentAt(child.boards, location),
      link: nested.link,
    },
  ])
  const newer = changeProjectLink(v5, kernel, first.link, {
    kind: 'existing',
    projectId: kernelId,
    versionId: child.versions[1].id,
  })
  const v6 = save(newer.workspace, 'os', 'Adopt the split endpoint')
  const os = project(v6, 'os')
  assert.deepEqual(
    os.versions.slice(3).map((v) => componentAt(v.boards, kernel)?.projectLink),
    [first.link, first.link, projectPin(child, child.versions[1].id)],
  )
  assert.equal(newer.link!.versionNumber, 2)
  assert.deepEqual(project(v6, kernelId), child)
  assertProjectLinks(v6, v4)
  const endpoint = project(v6, nested.link!.projectId)
  const home = endpoint.boards[0]
  assert.equal(home.title, 'Internals')
  assert.equal(
    home.blocks.some((b) => b.title === 'Reply endpoint'),
    false,
  )
  assertValidDesign(endpoint.boards)
  const slot = part(home, 'Reply slot')
  assert(home.edges.some((edge) => edge.from === slot.id || edge.to === slot.id))
  const leaf = {
    projectId: endpoint.id,
    boardId: home.id,
    blockId: slot.id,
  }
  assert.throws(
    () => changeProjectLink(v6, leaf, undefined, { kind: 'existing', projectId: os.id, versionId: 'v6' }),
    /cycle/,
  )
  assert.deepEqual(linkedComponents(endpoint.boards), [])
})

test('copying a canvas with a subproject preserves its saved version instead of duplicating its project', () => {
  const endpoint = { projectId: 'os', boardId: 'ipc', blockId: 'endpoint' }
  const leaf = changeProjectLink(fixture(), endpoint, undefined, { ...create, name: 'Reply endpoint' })
  const next = changeProjectLink(leaf.workspace, kernel, undefined, create)
  assert.equal(next.workspace.projects.length, 3)
  const child = project(next.workspace, next.link!.projectId)
  assert.deepEqual(componentAt(child.boards, endpoint)?.projectLink, leaf.link)
  assert.deepEqual(componentAt(child.versions[0].boards, endpoint)?.projectLink, leaf.link)
  assert.deepEqual(componentAt(project(next.workspace, 'os').boards, endpoint)?.projectLink, leaf.link)
})

test('two components can use different versions of the same subproject and update just one pin', () => {
  const child = exampleProject()
  const gate = { projectId: 'os', boardId: 'ipc', blockId: 'gate' }
  const choice = { kind: 'existing', projectId: child.id } as const
  const first = changeProjectLink(fixture(child), kernel, undefined, { ...choice, versionId: 'v1' })
  const second = changeProjectLink(first.workspace, gate, undefined, { ...choice, versionId: 'v2' })
  const saved = save(second.workspace, 'os', 'Different versions per component')
  const updated = changeProjectLink(saved, gate, second.link, { ...choice, versionId: 'v3' })
  const os = project(updated.workspace, 'os')
  assert.deepEqual(
    linkedComponents(os.boards).map((entry) => entry.link),
    [first.link, updated.link],
  )
  assert.deepEqual(
    linkedComponents(os.versions.at(-1)!.boards).map((entry) => entry.link),
    [first.link, second.link],
  )
  assert.equal(project(updated.workspace, child.id), child)
})

test('linking a versionless project requires a named first snapshot and never implicitly chooses a later one', () => {
  const child = blankProject('Kernel lab')
  const workspace = fixture(child)
  const choice = { kind: 'existing', projectId: child.id } as const
  for (const firstVersionName of [undefined, '  ', 'x'.repeat(151)])
    assert.throws(
      () => changeProjectLink(workspace, kernel, undefined, { ...choice, firstVersionName }),
      /name for v1/,
    )
  const initialized = changeProjectLink(workspace, kernel, undefined, {
    ...choice,
    firstVersionName: '  Core  ',
  })
  const target = project(initialized.workspace, child.id)
  assert.equal(child.versions.length, 0)
  assert.equal(target.versions.length, 1)
  assert.equal(target.versions[0].name, 'Core')
  assert.equal(target.baseVersionId, target.versions[0].id)
  assert.deepEqual(target.boards, child.boards)
  assert.deepEqual(initialized.link, projectPin(target, target.baseVersionId!))
  assert.throws(
    () => changeProjectLink(initialized.workspace, kernel, initialized.link, choice),
    /choose it/i,
  )
  assert.throws(
    () =>
      changeProjectLink(initialized.workspace, kernel, initialized.link, { ...choice, versionId: 'missing' }),
    /version is no longer available/,
  )
  const noChange = changeProjectLink(initialized.workspace, kernel, initialized.link, {
    ...choice,
    versionId: target.baseVersionId!,
  })
  assert.equal(noChange.workspace, initialized.workspace)
})

test('replacing and unlinking only affect the working copy, and stale dialogs cannot overwrite a new choice', () => {
  const other = exampleProject()
  const original = changeProjectLink(fixture(other), kernel, undefined, create)
  const saved = save(original.workspace, 'os', 'Original choice')
  const replacement = changeProjectLink(saved, kernel, original.link, {
    kind: 'existing',
    projectId: other.id,
    versionId: 'v2',
  })
  assert.deepEqual(replacement.link, projectPin(other, 'v2'))
  assert.equal(samePin(original.link, replacement.link), false)
  for (const stale of [undefined, original.link, projectPin(other, 'v1')])
    assert.throws(
      () => changeProjectLink(replacement.workspace, kernel, stale, { kind: 'unlink' }),
      /another window/,
    )
  const detached = changeProjectLink(replacement.workspace, kernel, replacement.link, { kind: 'unlink' })
  assert.equal(detached.link, undefined)
  assert.equal(detached.workspace.projects.length, 3)
  const parent = project(detached.workspace, 'os')
  assert.deepEqual(linkedComponents(parent.boards), [])
  assert.deepEqual(componentAt(parent.versions.at(-1)!.boards, kernel)?.projectLink, original.link)
  assert.equal(project(detached.workspace, other.id), other)
  assertProjectLinks(detached.workspace, saved)
})

test('unavailable components, missing detail canvases and invalid names fail before adding a project', () => {
  const workspace = fixture()
  for (const blockId of ['kernel-space', 'deleted'])
    assert.throws(
      () => changeProjectLink(workspace, { ...kernel, blockId }, undefined, create),
      /original component/,
    )
  for (const name of [' ', 'x'.repeat(151)])
    assert.throws(() => changeProjectLink(workspace, kernel, undefined, { ...create, name }), /project name/)
  for (const projectId of ['os', 'deleted'])
    assert.throws(
      () => changeProjectLink(workspace, kernel, undefined, { kind: 'existing', projectId, versionId: 'v3' }),
      /different project/,
    )
  componentAt(workspace.projects[0].boards, kernel)!.linkedBoardId = 'removed'
  assert.throws(() => changeProjectLink(workspace, kernel, undefined, create), /linked canvas/)
  assert.equal(workspace.projects.length, 1)
  assert.deepEqual(linkedComponents(workspace.projects[0].boards), [])
})
