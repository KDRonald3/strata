import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finishTurn, linkCatalog } from '../server/canvas-results.ts'
import { publicJob, type RunRecord } from '../server/runs.ts'
import { buildCanvasEdit } from '../src/lib/canvas-edit.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { boardEvidence } from '../src/lib/context.ts'
import { projectEntries } from '../src/lib/documents.ts'
import { blankProject, exampleProject } from '../src/lib/example.ts'
import { workspaceSchema, type Workspace } from '../src/lib/model.ts'
import { backup, restoreProjects } from '../src/lib/portable.ts'

function example(id: string, name: string) {
  return { ...exampleProject(), id, name }
}
const endedAt = 1976336876456
function fixture() {
  const workspace = workspaceSchema.parse({
    schema: 1,
    projects: [example('main', 'Orbit OS'), example('other', 'Tablet OS')],
  })
  const [os] = workspace.projects
  const thread = os.threads[0]
  thread.canvasAccess = 'switch-id'
  thread.messages.push(
    { id: 'request', role: 'user', mode: 'edit', text: 'Save the new router.', createdAt: endedAt - 3 },
    { id: 'response', role: 'assistant', text: '', runId: 'run-id', createdAt: endedAt - 2 },
  )
  const desired = structuredClone(workspace)
  const [board] = desired.projects[0].boards
  board.blocks.push({ ...board.blocks[0], kind: 'component', id: 'router', title: 'Message router' })
  board.edges.push({ id: 'route', from: 'kernel', to: 'router', label: 'R'.repeat(180) })
  const edit = buildCanvasEdit(workspace, desired, os.id, {
    title: 'Route replies',
    reason: 'Avoid stale handles.',
    saveVersion: { name: 'Routing', note: 'Keep replies isolated.' },
  })
  const record: RunRecord = {
    id: 'run-id',
    createdAt: endedAt - 1,
    projectId: os.id,
    threadId: thread.id,
    text: '',
    state: 'completed',
    activities: [],
    canvasWrite: { grant: thread.canvasAccess, edit },
  }
  return { workspace, os, thread, record, edit }
}

test('a terminal edit and its references commit once, even after a crash before acknowledgement', () => {
  const { workspace, record, edit } = fixture()
  const journal = JSON.stringify(record)
  const result = finishTurn(workspace, JSON.parse(journal), endedAt)
  const restored = workspaceSchema.parse(JSON.parse(JSON.stringify(result.workspace)))
  const [os] = restored.projects
  const reply = os.threads[0].messages.at(-1)!
  assert.equal(reply.finishedAt, endedAt)
  assert.equal(reply.edit?.status, 'applied')
  assert.equal(reply.versionId, edit.saveVersion?.id)
  assert.equal(os.versions.at(-1)!.id, reply.versionId)
  assert.equal(os.versions.length, 4)
  assert.equal(reply.refs?.find((r) => r.blockId === 'router')?.title, 'Message router')
  assert.equal(reply.refs?.find((r) => r.edgeId === 'route')?.title.length, 150)
  const trace = boardEvidence(os, os.boards[0], {})
  const hit = projectEntries(os).find((doc) => doc.messageId === reply.id)
  assert.match(hit!.body, /Route replies\nAvoid stale handles/)
  assert.equal(hit!.itemId, 'router')
  assert.equal(hit!.versionId, reply.versionId)
  for (const id of ['router', 'route']) assert.equal(trace.byItem.get(id)?.at(-1)?.message.id, reply.id)
  assert.equal(finishTurn(restored, JSON.parse(journal), endedAt + 10).workspace, restored)
  assert.equal(JSON.stringify(record), journal)
  assert.doesNotMatch(
    JSON.stringify([result.job, publicJob(record)]),
    /canvasWrite|switch-id|saveVersion|digest/,
  )
  assert.equal(workspace.projects[0].versions.length, 3)
})

test('revocation, reactivation, archiving and an ordinary request all prevent an older grant from committing', () => {
  for (const flag of ['off', 'reactivated', 'archived', 'mode', 'other-project']) {
    const { workspace, os, thread, record } = fixture()
    if (flag === 'off') delete thread.canvasAccess
    if (flag === 'reactivated') thread.canvasAccess = 'replacement'
    if (flag === 'archived') thread.archived = true
    if (flag === 'mode') thread.messages.at(-2)!.mode = 'ask'
    if (flag === 'other-project') record.canvasWrite!.edit.projectId = 'other'
    const { job, workspace: next } = finishTurn(workspace, record, endedAt)
    assert.equal(job.edit?.status, 'conflict', flag)
    assert.equal(next.projects[0].boards, os.boards)
    assert.equal(next.projects[0].versions, os.versions)
    const reply = next.projects[0].threads[0].messages.at(-1)!
    assert.equal(reply.edit?.status, 'conflict')
    assert.equal(reply.refs, undefined)
    assert.equal(reply.finishedAt, endedAt)
    assert.equal(finishTurn(next, record, endedAt + 1).workspace, next)
  }
})
test('cancelled runs, unrecognized threads and missing placeholders never move an edit', () => {
  for (const scenario of ['stopped', 'failed', 'other-thread', 'missing'] as const) {
    const { workspace, thread, record, os } = fixture()
    if (scenario === 'stopped' || scenario === 'failed') record.state = scenario
    else if (scenario === 'other-thread') record.threadId = os.threads[1].id
    else thread.messages.pop()
    const { workspace: next, job } = finishTurn(workspace, record, endedAt)
    assert.equal(job.edit, undefined)
    assert.equal(next.projects[0].versions, os.versions)
    assert.equal(next.projects[0].boards, os.boards)
    if (scenario === 'other-thread' || scenario === 'missing') assert.equal(next, workspace)
  }
})
test('a backup retains the edit receipt without enabling any restored discussion', () => {
  const { workspace, record } = fixture()
  const { workspace: next } = finishTurn(workspace, record, endedAt)
  const os = next.projects[0]
  const exported = backup(os, next)
  assert.doesNotMatch(exported, /canvasAccess|switch-id/)
  const contents = JSON.parse(exported)
  contents.project.threads[0].canvasAccess = 'imported-grant'
  const [restored] = restoreProjects(JSON.stringify(contents))
  assert.equal(restored.threads[0].canvasAccess, undefined)
  assert.equal(os.threads[0].canvasAccess, 'switch-id')
  const m = restored.threads[0].messages.at(-1)!
  assert.equal(m.edit?.status, 'applied')
  assert.equal(m.stopped, undefined)
  assert.equal(m.runId, undefined)
})
test('the link catalog shares only the current pins and recently named targets with usable versions', () => {
  const self = example('main', 'Current')
  const linked = example('pinned', 'Current kernel')
  const candidate = example('mod', 'IPC Gateway')
  const byId = example('p-07', 'By identifier')
  const ancestor = example('parent', 'Device')
  const hidden = example('os', 'Hidden notes')
  const empty = blankProject('Empty')
  const workspace: Workspace = {
    schema: 1,
    projects: [self, linked, candidate, byId, ancestor, empty, hidden],
  }
  self.boards[0].blocks.find((b) => b.id === 'kernel')!.projectLink = projectPin(linked, 'v1')
  ancestor.versions[0].boards[0].blocks.find((b) => b.kind === 'component')!.projectLink = projectPin(
    self,
    'v1',
  )
  const thread = self.threads[0]
  thread.messages = [
    { id: 'a', role: 'assistant', text: 'Hidden notes', createdAt: 0 },
    { id: 'b', role: 'user', text: 'Hidden notes', createdAt: 1, local: true },
    {
      id: 'consult',
      role: 'user',
      text: 'Does Hidden notes define this protocol?',
      createdAt: 1,
      consultation: {
        direction: 'fromChild',
        projectId: linked.id,
        projectName: linked.name,
        threadId: 'source',
        threadTitle: 'Kernel design',
        exchangeId: 'question',
      },
    },
    {
      id: 'c',
      role: 'user',
      text: 'Compare microcosms, modern designs, Device and Empty with IPC-gateway or p-07.',
      createdAt: 2,
    },
  ]
  const catalog = linkCatalog(workspace, self, thread)
  assert.deepEqual(
    catalog.map((x) => x.id),
    [linked.id, candidate.id, byId.id],
  )
  assert.equal(catalog[0].versions[0].number, 1)
  assert.doesNotMatch(JSON.stringify(catalog), /messages|threads|body|Hidden notes|boards/)
  thread.messages.push(
    ...Array.from({ length: 8 }, (_, i) => ({
      id: 'm' + i,
      role: 'user' as const,
      text: 'Modern ecosystems.',
      createdAt: i + 3,
    })),
  )
  assert.deepEqual(
    linkCatalog(workspace, self, thread).map((x) => x.id),
    [linked.id],
  )
})
