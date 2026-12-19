import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blankProject, exampleProject, newThread } from '../src/lib/example.ts'
import type { Project } from '../src/lib/model.ts'
import { currentParents, linkedProjects, parentAgents, sameParentAgent } from '../src/lib/parent-agents.ts'
import type { ProjectConnection, RemoteBinding } from '../src/lib/remote.ts'

const source: RemoteBinding = {
  threadId: 'native',
  environmentLabel: 'Primary',
  runtimeMode: 'approval-required',
  model: 'demo',
  instanceId: 'codex',
}

function pin(parent: Project, child: Project, i = 0) {
  const block = exampleProject().boards[0].blocks.find((b) => b.kind === 'component')!
  parent.boards[0].blocks.push({
    ...block,
    id: 'part-' + i,
    projectLink: {
      projectId: child.id,
      projectName: child.name,
      versionId: 'saved-' + i,
      versionNumber: i + 1,
      versionName: 'Used version',
    },
  })
}

test('the direct parent helper groups repeated live pins and skips historical links', () => {
  const [a, b, c, d] = ['OS', 'Test OS', 'Kernel', 'Computer'].map((name) => blankProject(name))
  pin(a, c)
  pin(a, c, 1)
  pin(b, c)
  pin(d, a)
  const workspace = { schema: 1 as const, projects: [a, b, c, d] }
  const connections: Record<string, ProjectConnection> = {}
  for (const p of workspace.projects)
    connections[p.id] = { bindings: { [p.threads[0].id]: { ...source, threadId: p.id } } }
  const list = () => parentAgents(currentParents(workspace, c.id), connections)
  assert.equal(list().length, 2)
  assert.deepEqual(
    list()
      .find((agent) => agent.projectId === a.id)
      ?.links.map((l) => l.versionNumber),
    [1, 2],
  )
  assert.deepEqual(currentParents(workspace, d.id), [])
  assert.deepEqual(currentParents(workspace, 'missing'), [])
  const original = list().find((agent) => agent.projectId === a.id)!
  a.versions.push({
    id: 'os-v1',
    createdAt: 1,
    name: 'v1',
    boards: structuredClone(a.boards),
    note: '',
    parentId: null,
  })
  a.boards[0].blocks = []
  assert.deepEqual(
    list().map((agent) => agent.projectId),
    [b.id],
  )
  assert.equal(sameParentAgent(original, list()[0]), false)
})

test('both parent chats and agent tasks are eligible, excluding the same native conversation and read-only or archived threads', () => {
  const parent = blankProject('Parent'),
    child = blankProject('Child')
  pin(parent, child)
  const workspace = { schema: 1 as const, projects: [child, parent] }
  const bindings: ProjectConnection['bindings'] = {}
  parent.threads = ['chat', 'task', 'archive', 'readonly', 'unbound', 'same'].map((name, i) => {
    const thread = newThread(name)
    thread.updatedAt = i
    thread.archived = name === 'archive'
    thread.agent = name === 'task'
    if (name !== 'unbound')
      bindings[thread.id] = {
        ...source,
        threadId: name === 'same' ? source.threadId : name,
        readOnly: name === 'readonly',
      }
    return thread
  })
  const list = () => parentAgents(currentParents(workspace, child.id), { [parent.id]: { bindings } }, source)
  assert.deepEqual(
    list().map((agent) => agent.title),
    ['task', 'chat'],
  )
  const target = list()[0]
  assert.equal(sameParentAgent(target, structuredClone(target)), true)
  for (const patch of [
    { threadId: 'other' },
    { environmentId: 'remote' },
    { worktreePath: '/elsewhere' },
    { model: 'other' },
    { runtimeMode: 'full-access' as const },
  ]) {
    assert.equal(sameParentAgent(target, { ...target, binding: { ...target.binding, ...patch } }), false)
  }
})

test('a single directory covers deep projects, siblings and shared branches without historical access', () => {
  const chain = Array.from({ length: 13 }, (_, i) => blankProject('Layer ' + i))
  const root = chain[0],
    leaf = chain.at(-1)!
  for (let i = 1; i < chain.length; i++) pin(chain[i - 1], chain[i])
  const sibling = blankProject('Sibling'),
    cousin = blankProject('Cousin'),
    detached = blankProject('Old')
  pin(chain[11], sibling, 1)
  pin(chain[11], sibling, 2)
  pin(sibling, cousin)
  pin(detached, leaf)
  detached.versions.push({
    id: 'old',
    createdAt: 1,
    name: 'old',
    note: '',
    parentId: null,
    boards: structuredClone(detached.boards),
  })
  detached.boards[0].blocks = []
  const workspace = { schema: 1 as const, projects: [...chain, sibling, cousin, detached] }
  const directory = linkedProjects(workspace, leaf.id)
  const at = (project: Project) => directory.find((d) => d.project === project)!
  assert.equal(directory.length, 15)
  assert.equal(at(detached), undefined)
  assert.equal(at(root).relation, 'ancestor')
  assert.equal(at(root).distance, 12)
  assert.equal(at(root).links[0].blockId, 'part-0')
  assert.equal(at(sibling).relation, 'sibling')
  assert.equal(at(cousin).relation, 'related')
  assert.equal(at(leaf).relation, 'same')
  assert.deepEqual(at(sibling).links, [])
  const below = linkedProjects(workspace, root.id).find((d) => d.project === leaf)!
  assert.equal(below.relation, 'descendant')
  assert.equal(below.distance, 12)
  assert.deepEqual(below.links, [])
  pin(sibling, leaf, 1)
  const shared = linkedProjects(workspace, leaf.id)
  assert.equal(shared.length, 15)
  assert.equal(shared.filter((d) => d.relation === 'parent').length, 2)
})
