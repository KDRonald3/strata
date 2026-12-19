import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Storage } from '../server/storage.ts'
import { replaceBoard, sameBoardSearchContent } from '../src/lib/board-save.ts'
import { blankProject } from '../src/lib/example.ts'
import { mergeWorkspace } from '../src/lib/merge.ts'
import {
  workspaceSchema,
  type Block,
  type Project,
  type ProjectLink,
  type Workspace,
} from '../src/lib/model.ts'
import { assertProjectLinks, projectLinkIssue } from '../src/lib/project-integrity.ts'

function snapshot(project: Project, name: string) {
  const id = 'v' + (project.versions.length + 1)
  project.versions.push({
    id,
    name,
    parentId: project.baseVersionId,
    note: '',
    boards: structuredClone(project.boards),
    createdAt: 10 + project.versions.length,
  })
  project.baseVersionId = id
}

function createProject(id: string) {
  const project = blankProject(id)
  project.id = id
  project.boards[0].blocks.push({
    id: 'boundary',
    title: 'Boundary',
    body: 'Isolate users',
    color: 'blue',
    kind: 'component',
    glyph: 'chip',
    width: 120,
    height: 80,
    x: 10,
    y: 20,
  })
  snapshot(project, 'Initial design')
  return project
}

const component = (project: Project) => project.boards[0].blocks[0]

function pin(target: Project, number = 1): ProjectLink {
  const version = target.versions[number - 1]
  return {
    projectId: target.id,
    projectName: target.name,
    versionId: version.id,
    versionName: version.name,
    versionNumber: number,
  }
}

function workspace(...projects: Project[]): Workspace {
  return { schema: 1, projects }
}

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'strata-links-'))
  const stores: Storage[] = []
  t.after(() => {
    for (const store of stores) if (store.db.isOpen) store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return () => {
    const store = new Storage(dir)
    stores.push(store)
    return store
  }
}

test('saving a child, restoring its base or switching implementations leaves parent snapshots untouched', (t) => {
  const open = database(t)
  const store = open()
  const os = createProject('OS')
  const kernel = createProject('Microkernel')
  const other = createProject('Other')
  const driver = createProject('Driver')
  component(kernel).projectLink = pin(driver)
  snapshot(kernel, 'Drivers')
  component(os).projectLink = pin(kernel)
  snapshot(os, 'Core')
  const initial = workspace(os, kernel, other, driver)
  store.save(0, initial)
  const next = structuredClone(initial)
  const [newOS, newKernel, newOther] = next.projects
  newKernel.name = 'Renamed'
  component(newKernel).body = 'Replaceable parts'
  snapshot(newKernel, 'Replace parts')
  newKernel.baseVersionId = kernel.versions[0].id
  newKernel.boards = structuredClone(kernel.versions[0].boards)
  store.save(1, next)
  assert.deepEqual(store.project(os.id), os)
  const final = structuredClone(next)
  const os3 = final.projects[0]
  component(os3).x++
  snapshot(os3, 'Old kernel, new layout')
  component(os3).projectLink = pin(newKernel, 2)
  snapshot(os3, 'Driver update')
  component(os3).projectLink = pin(newOther)
  snapshot(os3, 'Different kernel')
  store.save(2, workspaceSchema.parse(JSON.parse(JSON.stringify(final))))
  assert.equal(newOS.versions.length, 2)
  store.close()
  const restored = open()
  assert.equal(restored.revision, 3)
  const links = restored.project(os.id).versions.map((v) => v.boards[0].blocks[0].projectLink)
  assert.deepEqual(links, [undefined, pin(kernel), pin(kernel), pin(newKernel, 2), pin(other)])
  assert.deepEqual(restored.project(kernel.id), newKernel)
})

test('linked versions remain addressable by number and ID and saved designs cannot be rewritten', (t) => {
  const store = database(t)()
  const parent = createProject('OS'),
    child = createProject('Microkernel')
  snapshot(child, 'New core')
  component(parent).projectLink = pin(child, 2)
  snapshot(parent, 'Uses second core')
  delete component(parent).projectLink
  const saved = workspace(parent, child)
  store.save(0, saved)
  const invalid: Array<(p: Project, c: Project) => void> = [
    (_, c) => {
      c.versions.reverse()
    },
    (_, c) => {
      c.versions.pop()
      c.baseVersionId = 'v1'
    },
    (_, c) => {
      c.versions[1].id = 'other'
      c.baseVersionId = 'other'
    },
    (_, c) => {
      c.versions[1].boards[0].blocks[0].body = 'Changed in place'
    },
    (p) => {
      delete p.versions[1].boards[0].blocks[0].projectLink
    },
    (p) => {
      p.versions[1].boards[0].blocks[0].projectLink = pin(child)
    },
  ]
  for (const rewrite of invalid) {
    const next = structuredClone(saved)
    rewrite(next.projects[0], next.projects[1])
    assert.throws(() => store.save(1, next), /version/i)
    assert.equal(store.revision, 1)
    assert.equal(store.workspace, saved)
  }
  assert.throws(() => store.save(1, workspace(parent)), /OS.*v2.*Microkernel.*v2/)
  assert.equal(store.revision, 1)
  // Removing the entire referring project is legitimate.
  store.save(1, workspace(child))
})

test('invalid and stale pins fail on full and incremental writes, but stale proposals never prevent deletion', (t) => {
  const store = database(t)()
  const os = createProject('OS'),
    kernel = createProject('Microkernel')
  const attached = pin(kernel)
  const discarded: Block = { ...component(os), projectLink: attached }
  os.threads[0].messages.push({
    role: 'assistant',
    id: 'proposal',
    text: 'Old design',
    createdAt: 2,
    proposal: {
      status: 'dismissed',
      reason: 'Before unlinking',
      title: 'Replace',
      changes: [{ kind: 'block', boardId: os.boards[0].id, before: discarded, after: null }],
    },
  })
  const initial = workspace(os, kernel)
  store.save(0, initial)
  const invalid: Partial<Block>[] = [
    { kind: 'note', projectLink: attached },
    { projectLink: pin(os) },
    { projectLink: { ...attached, versionId: 'gone' } },
    { projectLink: { ...attached, versionNumber: 2 } },
    { projectLink: { ...attached, versionName: 'Another name' } },
    { projectLink: { ...attached, projectId: 'gone' } },
  ]
  for (const patch of invalid) {
    const next = structuredClone(initial)
    Object.assign(component(next.projects[0]), patch)
    assert.throws(() => store.save(1, next), /project|version/i)
    assert.throws(() => store.saveBoard(1, os.id, next.projects[0].boards[0]), /project|version/i)
    assert.equal(store.revision, 1)
    assert.equal(store.workspace, initial)
    assert.equal(store.db.prepare('select count(*) n from board_edits').get()!.n, 0)
  }
  store.save(1, workspace(os))
  assertProjectLinks(store.workspace)
})

test('cycle checks include immutable histories, restored designs and transitive links', () => {
  const os = createProject('OS'),
    kernel = createProject('Core'),
    ipc = createProject('IPC')
  component(os).projectLink = pin(kernel)
  snapshot(os, 'Using Core')
  delete component(os).projectLink
  component(kernel).projectLink = pin(ipc)
  const w = workspace(os, kernel, ipc)
  assert.equal(projectLinkIssue(w, os.id, ipc.id), undefined)
  assert.match(projectLinkIssue(w, os.id, os.id)!, /own project/)
  assert.match(projectLinkIssue(w, ipc.id, os.id)!, /cycle/)
  assert.match(projectLinkIssue(w, ipc.id, 'missing')!, /available/)
  component(ipc).projectLink = pin(os)
  assert.throws(() => assertProjectLinks(w), /cycle/)
  delete component(ipc).projectLink
  assertProjectLinks(w)
  component(os).projectLink = pin(ipc)
  assertProjectLinks(w)
})

test('recover the final set of canvas edits even if the latest rows replay out of dependency order', (t) => {
  const open = database(t)
  const store = open()
  const a = createProject('A'),
    b = createProject('B')
  component(a).projectLink = pin(b)
  store.save(0, workspace(a, b))
  const boardA = structuredClone(a.boards[0])
  delete boardA.blocks[0].projectLink
  store.saveBoard(1, a.id, boardA)
  const boardB = structuredClone(b.boards[0])
  boardB.blocks[0].projectLink = pin(a)
  store.saveBoard(2, b.id, boardB)
  assert.throws(() => store.saveBoard(3, a.id, a.boards[0]), /cycle/)
  store.saveBoard(3, a.id, { id: boardA.id, positions: [{ id: component(a).id, x: 60, y: 80 }] })
  // B now replays first against the original A -> B snapshot. The final
  // A edit supersedes the unlink, so this temporary cycle is not an error.
  const saved = store.workspace
  store.db.close()
  const recovered = open()
  assert.deepEqual(recovered.workspace, saved)
  assert.equal(recovered.revision, 4)
  recovered.close()
  assert.deepEqual(open().workspace, saved)
})

test('a stale pin or a cycle cannot survive an otherwise valid two-window merge', () => {
  const a = createProject('A'),
    b = createProject('B')
  const base = workspace(a, b)
  const mine = structuredClone(base)
  const theirs = structuredClone(base)
  component(mine.projects[0]).projectLink = pin(b)
  component(theirs.projects[1]).projectLink = pin(a)
  assert.throws(() => mergeWorkspace(base, mine, theirs), /cycle.*reload/)
  theirs.projects.pop()
  assert.throws(() => mergeWorkspace(base, mine, theirs), /missing.*reload/)
  const fresh = structuredClone(base)
  snapshot(fresh.projects[1], 'Another kernel')
  const merged = mergeWorkspace(base, mine, fresh)
  assert.equal(merged.projects[1].versions.length, 2)
  assert.deepEqual(component(merged.projects[0]).projectLink, pin(b))
})

test('two windows cannot silently choose different versions for the same component', () => {
  const os = createProject('OS'),
    kernel = createProject('Microkernel')
  snapshot(kernel, 'Second')
  snapshot(kernel, 'Third')
  component(os).projectLink = pin(kernel)
  const base = workspace(os, kernel)
  const mine = structuredClone(base)
  const theirs = structuredClone(base)
  component(mine.projects[0]).projectLink = pin(kernel, 2)
  component(theirs.projects[0]).projectLink = pin(kernel, 3)
  assert.throws(() => mergeWorkspace(base, mine, theirs), /same block project link changed.*reload/)
  component(theirs.projects[0]).projectLink = pin(kernel, 2)
  component(theirs.projects[0]).body = 'A compatible edit'
  const merged = mergeWorkspace(base, mine, theirs)
  assert.deepEqual(component(merged.projects[0]).projectLink, pin(kernel, 2))
  assert.equal(component(merged.projects[0]).body, 'A compatible edit')
})

test('position edits preserve project references and skip history walks even on tiny canvases', () => {
  const os = createProject('OS'),
    kernel = createProject('Kernel')
  const before = structuredClone(os.boards[0])
  component(os).projectLink = pin(kernel)
  const board = os.boards[0]
  assert.equal(sameBoardSearchContent(before, board), false)
  const w = workspace(os, kernel)
  const moved = structuredClone(board)
  moved.blocks[0].x = 60
  assert(sameBoardSearchContent(board, moved))
  Object.defineProperty(kernel, 'versions', {
    get() {
      throw new Error('Unexpected history walk')
    },
  })
  assert.deepEqual(replaceBoard(w, os.id, moved).board, moved)
  const nudge = { id: board.id, positions: [{ id: component(os).id, x: 60, y: component(os).y }] }
  assert.deepEqual(replaceBoard(w, os.id, nudge).board, moved)
})

test('deep nesting and shared targets are checked without depending on the call stack', () => {
  const chain = Array.from({ length: 12000 }, (_, index) => createProject('p' + index))
  for (let i = 1; i < chain.length; i++) component(chain[i - 1]).projectLink = pin(chain[i])
  const w = workspace(...chain)
  assertProjectLinks(w)
  assert.match(projectLinkIssue(w, chain.at(-1)!.id, chain[0].id)!, /cycle/)
  component(chain.at(-1)!).projectLink = pin(chain[0])
  assert.throws(() => assertProjectLinks(w), /cycle/)
})
