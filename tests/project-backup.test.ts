import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blankProject } from '../src/lib/example.ts'
import type { Block, Project, Workspace } from '../src/lib/model.ts'
import {
  assertImportFits,
  backup,
  backupDependencies,
  fromCanvas,
  restoreBackup,
  restoreProjects,
  toCanvas,
  toMarkdown,
} from '../src/lib/portable.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'

function project(name: string) {
  const p = blankProject(name)
  // Local IDs need only be unique inside their own project.
  p.threads[0].id = 'reasoning'
  p.threads[0].messages.push({
    id: 'm',
    role: 'assistant',
    createdAt: 1,
    text: 'Private discussion in ' + name,
    runId: 'job-' + p.id,
  })
  return p
}

function save(p: Project) {
  const index = p.versions.length + 1
  const id = 'snapshot-' + index
  p.versions.push({
    id,
    parentId: p.baseVersionId,
    name: p.name + ' release ' + index,
    note: '',
    createdAt: index,
    boards: structuredClone(p.boards),
    proposalSource: { threadId: 'reasoning', messageId: 'm' },
  })
  p.baseVersionId = id
}

function component(target: Project, number = 1, id = 'part'): Block {
  const version = target.versions[number - 1]
  return {
    kind: 'component',
    id,
    title: 'Part',
    body: 'Parent description',
    x: 5,
    y: 8,
    width: 220,
    height: 110,
    glyph: 'chip',
    color: 'blue',
    projectLink: {
      projectId: target.id,
      versionId: version.id,
      versionNumber: number,
      projectName: target.name,
      versionName: version.name,
    },
  }
}

function fixture() {
  const os = project('OS')
  const scheduler = project('Scheduler')
  const kernel = project('Microkernel')
  const alternative = project('Alternative')
  const other = project('Unrelated')
  save(scheduler)
  save(kernel)
  kernel.boards[0].blocks = [component(scheduler)]
  save(kernel)
  save(alternative)
  os.boards[0].blocks = [component(kernel)]
  save(os)
  os.boards[0].blocks = [component(kernel, 2), component(kernel, 1, 'reused')]
  save(os)
  os.boards[0].blocks = [component(alternative)]
  kernel.name = 'Kernel renamed later'
  const workspace: Workspace = { schema: 1, projects: [scheduler, os, other, kernel, alternative] }
  return { workspace, os, kernel, scheduler, other, alternative }
}

test('one backup carries each linked project once, including dependencies used only in saved versions', () => {
  const { workspace, os, kernel, scheduler, alternative } = fixture()
  const before = structuredClone(workspace)
  Object.assign(kernel, { target: 'live-target', folder: '/private/source', grant: 'shell-access' })
  assert.deepEqual(backupDependencies(os, workspace), [alternative, kernel, scheduler])
  const raw = backup(os, workspace)
  assert.doesNotMatch(raw, /Unrelated|shell-access|live-target|private\/source|runId/)
  assert.equal(JSON.parse(raw).schema, 2)
  assert.throws(() => restoreBackup(raw), /linked projects/)
  const first = restoreProjects(raw)
  const second = restoreProjects(raw)
  const [parent, replacement, child, nested] = first
  assert.equal(first.length, 4)
  const all = workspace.projects.concat(first, second)
  assert.equal(new Set(all.map((p) => p.id)).size, all.length)
  assert.equal(new Set([...first, ...second].map((p) => p.threads[0].id)).size, 8)
  assertProjectLinks({ schema: 1, projects: all })
  assert.equal(parent.boards[0].blocks[0].projectLink?.projectId, replacement.id)
  const pin = parent.versions[0].boards[0].blocks[0].projectLink!
  assert.equal(pin.projectId, child.id)
  assert.equal(pin.projectName, 'Microkernel')
  assert.equal(child.name, 'Kernel renamed later')
  assert.equal(pin.versionId, child.versions[0].id)
  const [updated, reused] = parent.versions[1].boards[0].blocks
  assert.equal(updated.projectLink?.projectId, child.id)
  assert.equal(updated.projectLink?.versionId, child.versions[1].id)
  assert.deepEqual(reused.projectLink, pin)
  assert.equal(child.versions[1].boards[0].blocks[0].projectLink?.projectId, nested.id)
  assert.equal(child.boards[0].blocks[0].projectLink?.projectId, nested.id)
  for (const copy of first) {
    assert.equal(copy.threads[0].messages[0].runId, undefined)
    assert.match(copy.threads[0].messages[0].text, /Private discussion/)
    for (const version of copy.versions) assert.equal(version.proposalSource?.threadId, copy.threads[0].id)
  }
  assertImportFits(workspace, first)
  assert.deepEqual(
    workspace.projects.map((p) => p.boards),
    before.projects.map((p) => p.boards),
  )
  assert.deepEqual(
    workspace.projects.map((p) => p.threads),
    before.projects.map((p) => p.threads),
  )
})

test('both sides of a pending proposal point only to restored projects and old links to deleted projects stay inert', () => {
  const { workspace, os, kernel, alternative } = fixture()
  os.versions = []
  os.baseVersionId = null
  os.threads[0].messages[0].proposal = {
    title: 'Replace kernel',
    reason: 'Test',
    status: 'pending',
    changes: [
      {
        kind: 'block',
        boardId: os.boards[0].id,
        before: component(alternative),
        after: component(kernel, 2),
      },
    ],
  }
  const original = structuredClone(os)
  const raw = backup(os, workspace)
  const [parent, replacement, child] = restoreProjects(raw)
  const change = parent.threads[0].messages[0].proposal!.changes[0]
  assert.equal(change.kind, 'block')
  assert.equal(change.before?.projectLink?.projectId, replacement.id)
  assert.equal(change.after?.projectLink?.projectId, child.id)
  const invalid = JSON.parse(raw)
  invalid.project.threads[0].messages[0].proposal.changes[0].after.projectLink.projectId = 'local-project'
  assert.throws(() => restoreProjects(JSON.stringify(invalid)), /invalid project link/)
  const removed = { ...workspace, projects: [os, alternative] }
  assert.deepEqual(backupDependencies(os, removed), [alternative])
  const [without] = restoreProjects(backup(os, removed))
  const old = without.threads[0].messages[0].proposal!.changes[0]
  assert.equal(old.kind, 'block')
  assert.equal(old.after?.projectLink, undefined)
  assert.deepEqual(os, original)
})

test('links resolve inside a complete, acyclic backup only, with no fallback to existing projects', () => {
  const { workspace, os, kernel, other } = fixture()
  const raw = backup(os, workspace)
  assert.throws(() => backup(os), /invalid project link/)
  const legacy = { format: 'strata-project', schema: 1, project: os }
  assert.throws(() => restoreProjects(JSON.stringify(legacy)), /invalid project link/)
  const incomplete = JSON.parse(raw)
  incomplete.dependencies.pop()
  assert.throws(() => restoreProjects(JSON.stringify(incomplete)), /invalid project link/)
  const duplicate = JSON.parse(raw)
  duplicate.dependencies.push(kernel)
  assert.throws(() => restoreProjects(JSON.stringify(duplicate)), /Duplicate project ID/)
  const extras = JSON.parse(raw)
  extras.dependencies.push(other)
  assert.throws(() => restoreProjects(JSON.stringify(extras)), /unrelated project/)
  for (const change of [
    { versionId: 'gone' },
    { versionNumber: 2 },
    { versionName: 'unrelated' },
    { projectId: 'local-project' },
  ]) {
    const damaged = JSON.parse(raw)
    Object.assign(damaged.project.versions[0].boards[0].blocks[0].projectLink, change)
    assert.throws(() => restoreProjects(JSON.stringify(damaged)), /invalid project link/)
  }
  const cyclic = JSON.parse(raw)
  cyclic.dependencies[0].boards[0].blocks = [component(os)]
  assert.throws(() => restoreProjects(JSON.stringify(cyclic)), /cycle/)
  const invalid = JSON.parse(raw)
  invalid.dependencies[0].threads.push(invalid.dependencies[0].threads[0])
  assert.throws(() => restoreProjects(JSON.stringify(invalid)), /Duplicate thread ID/)
})

test('Markdown records the chosen version and a single canvas cannot bind a local project', () => {
  const { os, alternative } = fixture()
  const markdown = toMarkdown(os)
  assert.match(markdown, /Component project \*\*Alternative\*\* · v1 · Alternative release 1/)
  assert.doesNotMatch(markdown, /Private discussion|Microkernel/)
  const raw = toCanvas(os.boards[0])
  assert(!raw.includes(alternative.id))
  const data = JSON.parse(raw)
  data.nodes[0].strata.projectLink = component(alternative).projectLink
  data.nodes[0].projectLink = component(alternative).projectLink
  assert.equal(fromCanvas(JSON.stringify(data), 'External').blocks[0].projectLink, undefined)
})

test('the import size check counts every linked project alongside the existing workspace', () => {
  const existing = project('Existing')
  const parent = project('Operating system')
  const child = project('Kernel')
  save(child)
  parent.boards[0].blocks.push(component(child))
  // Each 23 MB project fits on its own. Adding both to the existing
  // workspace would exceed the 64 MiB save limit.
  const text = 'x'.repeat(1_920_000)
  for (const entry of [existing, parent, child])
    entry.threads[0].messages = Array.from({ length: 12 }, (_, i) => ({
      id: 'm' + i,
      createdAt: i,
      role: 'user',
      text,
    }))
  const workspace: Workspace = { schema: 1, projects: [existing] }
  assert.throws(() => assertImportFits(workspace, [parent, child]), /workspace limit/)
  assert.equal(workspace.projects.length, 1)
})
