import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Storage } from '../server/storage.ts'
import { blankProject } from '../src/lib/example.ts'
import { uid } from '../src/lib/model.ts'
import type { T3Target } from '../src/lib/remote.ts'

const target = (environmentLabel: string): T3Target => ({
  environmentLabel,
  runtimeMode: 'approval-required',
  instanceId: 'codex',
  model: 'test',
})

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'strata-t3-storage-'))
  let current: Storage | undefined
  t.after(() => {
    current?.close()
    rmSync(folder, { recursive: true, force: true })
  })
  return (environmentId?: string) => {
    current?.close()
    current = undefined
    current = new Storage(folder, environmentId)
    return current
  }
}

test('pinning another T3 host keeps the design and isolates defaults and thread links', (t) => {
  const open = fixture(t)
  const hostA = uid(),
    hostB = uid()
  const local = open()
  const { id, threads } = local.workspace.projects[0]
  const discussion = threads[0].id
  local.useEnvironment('local')
  local.binding(id, '', target('local'))
  local.binding(id, discussion, { ...target('local'), threadId: 'local-thread' })
  const prior = local.config(id)
  const original = JSON.stringify(local.workspace)

  const a = open(hostA)
  a.useEnvironment(hostA)
  assert.equal(a.config(id).target, undefined)
  assert.deepEqual(Object.keys(a.config(id).bindings), [])
  a.binding(id, '', target('A'))
  a.binding(id, discussion, { ...target('A'), threadId: 'A-thread' })
  assert.throws(() => a.useEnvironment(hostB), /configured environment/)
  const saved = a.config(id)
  assert.equal(saved.bindings[discussion].threadId, 'A-thread')

  const b = open(hostB)
  b.useEnvironment(hostB)
  assert.equal(b.config(id).target, undefined)
  assert.deepEqual(Object.keys(b.config(id).bindings), [])
  b.binding(id, '', target('B'))
  b.binding(id, discussion, { ...target('B'), threadId: 'B-thread' })
  b.binding(id, discussion, null)
  assert.deepEqual(Object.keys(b.config(id).bindings), [])
  assert.deepEqual(open(hostA).config(id), saved)

  const restored = open()
  assert.deepEqual(restored.config(id), prior)
  assert.equal(restored.revision, 0)
  assert.deepEqual(restored.workspace, JSON.parse(original))
  assert.equal(restored.db.prepare('SELECT data FROM workspace WHERE id=1').get()?.data, original)
  assert.throws(() => restored.config(hostA + ':' + id), /Invalid project ID/)
  restored.useEnvironment('different-local-installation')
  assert.equal(restored.config(id).target, undefined)
  assert.deepEqual(Object.keys(restored.config(id).bindings), [])
  assert.deepEqual(open(hostA).config(id), saved)
  assert.deepEqual(open(hostB).config(id).target, target('B'))
  assert.throws(() => open(''), /Invalid T3/)
  assert.throws(() => open('invalid:prefix'), /Invalid T3/)
})

test('deleting a discussion or project removes every host’s links only for the deleted items', (t) => {
  const open = fixture(t)
  const hosts = [undefined, uid(), uid()]
  const project = { ...blankProject('One'), id: 'test_one' }
  const other = { ...blankProject('Two'), id: 'testXone' }
  const thread = project.threads[0].id
  other.threads[0].id = thread
  open().save(0, { schema: 1, projects: [project, other] })
  for (const host of hosts) {
    const store = open(host)
    for (const p of [project, other]) {
      const choice = target(host ?? 'local')
      store.binding(p.id, '', choice)
      store.binding(p.id, thread, { ...choice, threadId: 'native' })
    }
  }
  open(hosts[1]).save(1, { schema: 1, projects: [{ ...project, threads: [] }, other] })
  for (const host of hosts) {
    const store = open(host)
    assert.deepEqual(store.config(project.id).target, target(host ?? 'local'))
    assert.deepEqual(Object.keys(store.config(project.id).bindings), [])
    assert.equal(store.config(other.id).bindings[thread].threadId, 'native')
  }
  open().save(2, { schema: 1, projects: [other] })
  for (const host of hosts) {
    const store = open(host)
    assert.equal(store.config(project.id).target, undefined)
    assert.deepEqual(store.config(other.id).target, target(host ?? 'local'))
    assert.equal(store.config(other.id).bindings[thread].threadId, 'native')
  }
})

test('canvas read keys follow one native agent and are cleared by rebind, deletion and host change', (t) => {
  const open = fixture(t)
  const db = open()
  db.useEnvironment('main')
  const [one, two] = [blankProject('One'), blankProject('Two')]
  db.save(0, { schema: 1, projects: [one, two] })
  const native = 'native'
  const agent = { ...target('Laptop'), threadId: native }
  const thread = one.threads[0].id
  const alternate = two.threads[0].id
  db.binding(one.id, thread, agent)
  db.binding(two.id, alternate, agent)
  const issue = () => db.setCanvasKey(one.id, thread, 'main', native, null, 'tree')
  const key = () => db.canvasKey('main', native)
  issue()
  const first = key()!
  assert(!db.canvasKey('peer', native))
  db.binding(one.id, thread, { ...agent, environmentLabel: 'Renamed' })
  assert.deepEqual(key(), first)
  db.setCanvasKey(two.id, alternate, 'main', native, first.id, 'all')
  assert.equal(key()!.projectId, one.id)
  assert.throws(() => db.setCanvasKey(two.id, alternate, 'main', native, first.id, null))
  db.binding(one.id, thread, { ...agent, environmentId: 'peer' })
  assert(!key())
  db.binding(one.id, thread, agent)
  issue()
  db.binding(one.id, thread, { ...agent, threadId: 'different' })
  assert(!key())
  db.binding(one.id, thread, agent)
  issue()
  db.deleteProject(db.revision, one.id)
  assert(!key())
  db.setCanvasKey(two.id, alternate, 'main', native, null, 'project')
  assert(key())
  db.useEnvironment('different')
  assert(!key())
})
