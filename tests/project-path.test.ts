import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { componentAt, projectPin } from '../src/lib/component-projects.ts'
import { exampleProject } from '../src/lib/example.ts'
import type { Workspace } from '../src/lib/model.ts'
import {
  comparisonSource,
  defaultPath,
  initialPath,
  projectStepSource,
  reconcilePath,
  rememberPath,
  workingPath,
  type ProjectStep,
} from '../src/lib/project-path.ts'

const orbitCore = { projectId: 'orbit', boardId: 'system', blockId: 'kernel' }
const novaCore = { ...orbitCore, projectId: 'nova' }
const endpoint = { projectId: 'core', boardId: 'ipc', blockId: 'endpoint' }

function fixture() {
  const [orbit, nova, core, reply] = ['orbit', 'nova', 'core', 'reply'].map((id) => ({
    ...exampleProject(),
    id,
    name: id,
  }))
  componentAt(orbit.boards, orbitCore)!.projectLink = projectPin(core, 'v1')
  componentAt(nova.boards, novaCore)!.projectLink = projectPin(core, 'v2')
  componentAt(core.boards, endpoint)!.projectLink = projectPin(reply, 'v3')
  componentAt(nova.versions[1].boards, novaCore)!.projectLink = projectPin(core, 'v3')
  componentAt(core.versions[2].boards, endpoint)!.projectLink = projectPin(reply, 'v1')
  const workspace: Workspace = { schema: 1, projects: [orbit, nova, core, reply] }
  return { orbit, nova, core, reply, workspace }
}

// Exercise tab restoration without reading or writing any real browser storage.
function tab(t: TestContext, blocked = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      if (blocked) throw new Error('Storage disabled')
      return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key),
      }
    },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  })
  return data
}

test('shared subprojects follow the selected branch and default to the first working parent only', () => {
  const { orbit, nova, core, reply, workspace } = fixture()
  const first = { ...orbitCore, childId: core.id, pinnedId: 'v1' }
  const second = { ...novaCore, childId: core.id, pinnedId: 'v2' }
  const last = { ...endpoint, childId: reply.id, pinnedId: 'v3' }
  assert.deepEqual(defaultPath(workspace, orbit.id), [])
  assert.deepEqual(defaultPath(workspace, reply.id), [first, last])
  assert.deepEqual(workingPath(workspace, [novaCore, endpoint]), [second, last])
  delete componentAt(orbit.boards, orbitCore)!.projectLink
  assert.deepEqual(defaultPath(workspace, reply.id), [second, last])
  delete componentAt(nova.boards, novaCore)!.projectLink
  assert.deepEqual(defaultPath(workspace, core.id), [])
  assert.deepEqual(defaultPath(workspace, reply.id), [last])
})

test('working trails reject missing projects, moved components and disconnected hops', () => {
  const { workspace, core } = fixture()
  for (const path of [
    [{ ...orbitCore, projectId: 'unknown' }],
    [{ ...orbitCore, blockId: 'missing' }],
    [{ ...orbitCore, boardId: 'removed' }],
    [orbitCore, novaCore],
  ])
    assert.throws(() => workingPath(workspace, path), /subproject moved/)
  workspace.projects = workspace.projects.filter((p) => p !== core)
  assert.throws(() => workingPath(workspace, [orbitCore]), /subproject moved/)
})

test('reconciliation keeps the selected branch and original pin until a removed link forces a new route', () => {
  const { workspace, orbit, nova, core, reply } = fixture()
  const trail = workingPath(workspace, [novaCore, endpoint])
  componentAt(nova.boards, novaCore)!.projectLink = projectPin(core, 'v1')
  assert.equal(reconcilePath(workspace, reply.id, trail), trail)
  assert.equal(trail[0].pinnedId, 'v2')
  delete componentAt(nova.boards, novaCore)!.projectLink
  const rerouted = reconcilePath(workspace, reply.id, trail)
  assert.deepEqual(rerouted, workingPath(workspace, [orbitCore, endpoint]))
  assert.equal(rerouted[1], trail[1])
  delete componentAt(orbit.boards, orbitCore)!.projectLink
  assert.deepEqual(reconcilePath(workspace, reply.id, rerouted), [trail[1]])
  delete componentAt(core.boards, endpoint)!.projectLink
  assert.deepEqual(reconcilePath(workspace, reply.id, rerouted), [])
})

test('reconciliation adds newly linked ancestors above an open project and preserves a historical branch', () => {
  const { workspace, orbit, nova, core, reply } = fixture()
  const trail: ProjectStep[] = [
    { ...novaCore, childId: core.id, pinnedId: 'v3', versionId: 'v2', compare: 'v1' },
    { ...endpoint, childId: reply.id, pinnedId: 'v1', versionId: 'v3', left: true, history: true },
  ]
  delete componentAt(nova.boards, novaCore)!.projectLink
  delete componentAt(core.boards, endpoint)!.projectLink
  assert.equal(reconcilePath(workspace, reply.id, trail), trail)
  componentAt(orbit.boards, orbitCore)!.projectLink = projectPin(nova, 'v1')
  const outer = workingPath(workspace, [orbitCore])
  assert.deepEqual(reconcilePath(workspace, nova.id, []), outer)
  const nested = reconcilePath(workspace, reply.id, trail)
  assert.deepEqual(nested, [...outer, ...trail])
  assert.equal(nested[1], trail[0])
  assert.equal(nested[2], trail[1])
  workspace.projects = workspace.projects.filter((p) => p !== orbit)
  assert.deepEqual(reconcilePath(workspace, reply.id, nested), trail)
})

test('a replacement project cannot inherit the former child’s return location', () => {
  const { workspace, nova, core, reply } = fixture()
  const trail = workingPath(workspace, [novaCore])
  componentAt(nova.boards, novaCore)!.projectLink = projectPin(reply, 'v1')
  assert.deepEqual(reconcilePath(workspace, core.id, trail), workingPath(workspace, [orbitCore]))
  assert.deepEqual(reconcilePath(workspace, reply.id, []), workingPath(workspace, [novaCore]))
})

test('a reload restores both historical parents, including the selected branch, after live links are removed', (t) => {
  const data = tab(t)
  const { nova, core, reply, workspace } = fixture()
  const trail: ProjectStep[] = [
    {
      ...novaCore,
      childId: core.id,
      pinnedId: 'v3',
      versionId: 'v2',
      compare: 'v1',
      history: true,
      left: true,
      layout: 'split',
      threadId: nova.threads[0].id,
    },
    { ...endpoint, childId: reply.id, pinnedId: 'v1', versionId: 'v3', history: true, layout: 'canvas' },
  ]
  rememberPath(reply.id, 'v1', trail)
  delete componentAt(nova.boards, novaCore)!.projectLink
  delete componentAt(core.boards, endpoint)!.projectLink
  const restored = initialPath(workspace, reply)
  assert.deepEqual(restored, { projectTrail: trail, versionId: 'v1' })
  assert.deepEqual(projectStepSource(nova, restored.projectTrail[0])?.projectLink, projectPin(core, 'v3'))
  assert.deepEqual(projectStepSource(core, restored.projectTrail[1])?.projectLink, projectPin(reply, 'v1'))
  assert.equal(projectStepSource(nova, { ...trail[0], versionId: 'missing' }), undefined)
  assert.deepEqual(initialPath(workspace, core), { projectTrail: defaultPath(workspace, core.id) })
  rememberPath(nova.id, undefined, [])
  assert.equal(data.size, 0)
  assert.deepEqual(initialPath(workspace, reply), { projectTrail: [] })
})

test('changing a pin in another window does not silently rewrite which version this tab opened', (t) => {
  tab(t)
  const { workspace, nova, core } = fixture()
  const trail = workingPath(workspace, [novaCore])
  rememberPath(core.id, 'v2', trail)
  componentAt(nova.boards, novaCore)!.projectLink = projectPin(core, 'v3')
  const restored = initialPath(workspace, core)
  assert.equal(restored.versionId, 'v2')
  assert.equal(restored.projectTrail[0].pinnedId, 'v2')
  assert.equal(projectStepSource(nova, restored.projectTrail[0])?.projectLink?.versionId, 'v3')
  assert.equal(workingPath(workspace, [novaCore])[0].pinnedId, 'v3')
})

test('only a valid, explicit baseline survives navigation back to a saved parent', (t) => {
  const storage = tab(t)
  const { workspace, nova, core } = fixture()
  const frame = { ...novaCore, childId: core.id, pinnedId: 'v3', versionId: 'v2' }
  for (const compare of [undefined, null, 'v1', 'v2', 'gone', 'draft']) {
    rememberPath(core.id, 'v3', [{ ...frame, compare }])
    const path = initialPath(workspace, core)
    assert.equal(path.versionId, 'v3')
    const expected = compare === null || compare === 'v1' ? compare : undefined
    assert.equal(path.projectTrail[0].compare, expected)
    assert.equal(comparisonSource(nova, frame.versionId, compare), expected)
    assert.equal(comparisonSource(nova, undefined, compare), undefined)
  }
  // Old tabs used a string for the working copy. The same string is also a
  // legal imported snapshot ID and must remain addressable after migration.
  const legacy = JSON.stringify({ id: core.id, versionId: 'v3', trail: [{ ...frame, compare: 'draft' }] })
  storage.set('strata.projectPath', legacy)
  assert.equal(initialPath(workspace, core).projectTrail[0].compare, null)
  nova.versions.push({ ...nova.versions[0], id: 'draft' })
  assert.equal(initialPath(workspace, core).projectTrail[0].compare, 'draft')
  rememberPath(core.id, 'v3', [{ ...frame, compare: 'draft' }])
  assert.equal(initialPath(workspace, core).projectTrail[0].compare, 'draft')
  nova.versions.pop()
  assert.equal(initialPath(workspace, core).projectTrail[0].compare, undefined)
})

test('a broken or malformed stored route falls back to a valid working path without leaking a preview', (t) => {
  const data = tab(t)
  const { workspace, nova, core, reply } = fixture()
  const [parent, child] = workingPath(workspace, [novaCore, endpoint])
  const fallback = { projectTrail: defaultPath(workspace, reply.id) }
  for (const trail of [
    [{ ...parent, projectId: 'missing' }, child],
    [{ ...parent, versionId: 'gone' }, child],
    [{ ...parent, childId: reply.id }, child],
    [parent, { ...child, blockId: 'removed' }],
    [parent, { ...child, childId: core.id }],
    [parent, { ...child, projectId: '__proto__' }],
  ]) {
    rememberPath(reply.id, 'v1', trail)
    assert.deepEqual(initialPath(workspace, reply), fallback)
  }
  const key = [...data.keys()][0]
  data.set(key, '{')
  assert.deepEqual(initialPath(workspace, reply), fallback)
  rememberPath(reply.id, 'gone', [parent, child])
  assert.deepEqual(initialPath(workspace, reply), { projectTrail: [parent, child], versionId: undefined })
  componentAt(nova.boards, novaCore)!.projectLink = projectPin(reply, 'v1')
  assert.deepEqual(initialPath(workspace, reply), { projectTrail: defaultPath(workspace, reply.id) })
})

test('blocked tab storage still allows navigation to shared subprojects', (t) => {
  tab(t, true)
  const { workspace, reply } = fixture()
  const trail = workingPath(workspace, [novaCore, endpoint])
  rememberPath(reply.id, 'v2', trail)
  assert.deepEqual(initialPath(workspace, reply), {
    projectTrail: workingPath(workspace, [orbitCore, endpoint]),
  })
  rememberPath(reply.id, undefined, [])
})
