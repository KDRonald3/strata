import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { embeddingDocuments, projectEntries, type Hit } from '../src/lib/documents.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Block, ProjectLink, Workspace } from '../src/lib/model.ts'
import { SearchClient } from '../src/lib/search-client.ts'
import { accepts, type SearchQuery } from '../src/lib/search-engine.ts'
import { SearchIndex } from '../src/lib/search.ts'

function pin(versionNumber: number): ProjectLink {
  return {
    projectId: 'kernel',
    projectName: 'Microkernel',
    versionId: 'kernel-' + versionNumber,
    versionNumber,
    versionName: ['Synchronous services', 'Portals', 'Broker capabilities'][versionNumber - 1],
  }
}
function fixture(): Workspace {
  const p = blankProject('Orbit OS')
  const component = (n: number): Block => ({
    id: 'core',
    kind: 'component',
    title: 'Trusted core',
    body: 'Validate requests.',
    color: 'blue',
    glyph: 'chip',
    x: 0,
    y: 0,
    width: 130,
    height: 60,
    projectLink: pin(n),
  })
  p.boards[0].blocks = [component(3)]
  p.versions = [2, 1, 2].map((n, i) => ({
    id: 'os-' + (i + 1),
    name: 'Build ' + (i + 1),
    note: '',
    createdAt: i,
    parentId: i ? 'os-' + i : null,
    boards: [{ ...p.boards[0], blocks: [component(n)] }],
  }))
  const child = blankProject('Microkernel')
  child.id = 'kernel'
  child.threads[0].messages.push({
    id: 'secret',
    role: 'user',
    text: 'Unrelated child discussion.',
    createdAt: 1,
  })
  child.versions = [1, 2, 3].map((n) => ({
    id: pin(n).versionId,
    name: pin(n).versionName,
    note: '',
    createdAt: n,
    parentId: null,
    boards: child.boards,
  }))
  return { schema: 1, projects: [p, child] }
}

test('a child version lookup finds each parent snapshot that used it, independent of the parent number', () => {
  const ws = fixture()
  const parent = ws.projects[0]
  const docs = projectEntries(parent)
  const index = new SearchIndex(docs)
  const versions = index.search('"Microkernel v2"', { filter: (d) => d.kind === 'version' })
  assert.deepEqual(
    versions.map((r) => r.doc.versionId),
    ['os-3', 'os-1'],
  )
  assert.equal(index.search('v2')[0].doc.versionId, 'os-2')
  for (const query of [
    'Microkernel v2',
    'Microkernel version 2',
    'kernel v2',
    'kernel version 2',
    '"Portals"',
  ]) {
    const list = index.search(query, { filter: (d) => accepts({ filter: 'Versions' }, d) })
    assert(
      list.slice(0, 3).every((r) => r.snippet.includes('Microkernel v2 · Portals')),
      query,
    )
    assert(
      list.slice(0, 3).some((r) => r.doc.itemId === 'core' && r.doc.versionId === 'os-3'),
      query,
    )
  }
  const [live] = index.search('Microkernel v3')
  assert.equal(live.doc.versionId, undefined)
  assert.equal(live.doc.itemId, 'core')
  assert.equal(live.doc.projectId, parent.id)
  assert.match(live.snippet, /Microkernel v3 · Broker capabilities/)
  const [older] = index.search('Microkernel v1')
  assert.equal(older.doc.versionId, 'os-2')
  assert(!index.search('"Unrelated child discussion"').length)
  assert(!docs.some((d) => d.pinned))
  assert(!JSON.stringify(docs).includes('kernel-3'))
})

test('child pin text reaches the same scoped semantic destinations without child content or duplicate links', () => {
  const ws = fixture()
  const p = ws.projects[0]
  const first = p.versions[0].boards[0]
  first.blocks.push({ ...first.blocks[0], id: 'also-core' })
  const docs = embeddingDocuments(ws).filter((d) => d.metadata.projectId === p.id)
  const linked = docs.filter(
    (d) => d.metadata.kind === 'version' && d.text.includes('Microkernel v2 · Portals'),
  )
  assert.deepEqual(
    linked.map((d) => d.metadata.versionId),
    ['os-3', 'os-1'],
  )
  assert(linked.every((d) => d.text.match(/Microkernel v2/g)?.length === 1))
  assert(
    docs.some(
      (d) => d.metadata.kind === 'component' && !d.metadata.versionId && d.text.includes('Microkernel v3'),
    ),
  )
  assert(docs.every((d) => !d.text.includes('Unrelated child discussion.')))
  const newerChild = produce(ws, (draft) => {
    const child = draft.projects[1]
    child.name = 'Renamed child'
    child.threads[0].messages[0].text = 'Later decision.'
  })
  assert.deepEqual(
    embeddingDocuments(newerChild).filter((d) => d.metadata.projectId === p.id),
    docs,
  )
})

test('switching or clearing a component link updates cached search without editing parent versions', async (t) => {
  const client = new SearchClient()
  t.after(() => client.dispose())
  const ws = fixture()
  const projectId = ws.projects[0].id
  const search = (source: Workspace, request: SearchQuery) =>
    new Promise<Hit[]>((done) => client.query(source, { ...request, projectId }, done))
  const request = { text: '"Broker capabilities"', filter: 'Canvas' as const }
  const initial = await search(ws, request)
  assert.equal(initial[0].doc.itemId, 'core')
  assert.equal(initial[0].doc.componentVersions, undefined)
  const changed = produce(ws, (draft) => {
    draft.projects[0].boards[0].blocks[0].projectLink = pin(1)
  })
  assert.deepEqual(await search(changed, request), [])
  const found = await search(changed, { filter: 'Canvas', text: '"Synchronous services"' })
  assert.equal(found[0].doc.versionId, undefined)
  const removed = produce(changed, (draft) => {
    delete draft.projects[0].boards[0].blocks[0].projectLink
  })
  const older = await search(removed, { filter: 'Canvas', text: '"Synchronous services"' })
  assert.equal(older[0].doc.versionId, 'os-2')
  const hybrid = await search(removed, {
    filter: 'Versions',
    text: 'Microkernel v2',
    vectors: [{ id: projectId + '/v/os-2#0', score: 0.99 }],
  })
  assert.match(hybrid[0].snippet, /Microkernel v2 · Portals/)
})
