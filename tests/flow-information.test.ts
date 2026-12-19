import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { comparisonContext, referenceLine, resolveComparison } from '../server/version-context.ts'
import { sameBoardSearchContent } from '../src/lib/board-save.ts'
import { applyChanges, boardChanges, designDiff } from '../src/lib/changes.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { reference } from '../src/lib/context.ts'
import { cachedProjectEntries, embeddingDocuments } from '../src/lib/documents.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Block, Project, Workspace } from '../src/lib/model.ts'
import { backup, fromCanvas, restoreProjects, toCanvas, toMarkdown } from '../src/lib/portable.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'
import { reviewFields } from '../src/lib/review.ts'
import { SearchIndex } from '../src/lib/search.ts'

function save(project: Project) {
  const count = project.versions.length + 1
  const id = 'snapshot-' + count
  project.versions.push({
    id,
    name: 'Design ' + count,
    note: '',
    parentId: project.baseVersionId,
    createdAt: count,
    boards: structuredClone(project.boards),
  })
  project.baseVersionId = id
}

function component(id: string, title: string, child?: Project): Block {
  return {
    id,
    title,
    body: '',
    kind: 'component',
    glyph: 'box',
    color: 'blue',
    x: 30,
    y: 40,
    width: 140,
    height: 80,
    ...(child && { projectLink: projectPin(child, child.versions[0].id) }),
  }
}

const route = 'I/O → Microkernel › Interrupts › Receive queue'
function fixture() {
  const irq = blankProject('Interrupts')
  const kernel = blankProject('Microkernel')
  const parent = blankProject('Orbit OS')
  const inner = irq.boards[0],
    core = kernel.boards[0],
    board = parent.boards[0]
  inner.id = 'private-interrupt'
  inner.blocks = [component('private-receive', 'Receive queue'), component('private-send', 'Send queue')]
  save(irq)
  core.id = 'private-kernel'
  core.blocks = [component('private-irq', 'Interrupts', irq)]
  save(kernel)
  board.blocks = [
    component('io', 'I/O'),
    component('kernel', 'Microkernel', kernel),
    component('other', 'Spare', kernel),
  ]
  board.edges = [{ id: 'interrupt', from: 'io', to: 'kernel', label: 'Signal' }]
  save(parent)
  const part = { boardId: core.id, blockId: core.blocks[0].id, title: core.blocks[0].title }
  const choices = inner.blocks.map(({ id, title }) => [part, { boardId: inner.id, blockId: id, title }])
  board.edges[0].toPart = choices[0]
  save(parent)
  const workspace: Workspace = { schema: 1, projects: [parent, kernel, irq] }
  assertProjectLinks(workspace)
  return { workspace, parent, kernel, board, choices }
}

test('search and references follow both named and unlabeled flows, including saved routes after edits', () => {
  const { workspace, parent, board, choices } = fixture()
  const ref = reference(board, 'interrupt')!
  assert.equal(ref.title, 'Signal · ' + route)
  parent.threads[0].messages.push({
    id: 'prompt',
    role: 'user',
    createdAt: 1,
    text: 'Trace this event',
    refs: [ref],
  })
  const cache = cachedProjectEntries(parent)
  assert.equal(cache.entries.find((d) => d.itemId === 'interrupt' && d.kind === 'component')?.body, route)
  const first = new SearchIndex(cache.entries).search('"Receive queue"')
  assert(first.some((r) => r.doc.kind === 'component' && r.doc.itemId === 'interrupt'))
  assert(first.some((r) => r.doc.kind === 'version' && r.doc.versionId === 'snapshot-2'))
  const embeddings = embeddingDocuments(workspace).filter((d) => d.metadata.projectId === parent.id)
  assert(embeddings.some((d) => d.text.includes(route)))
  assert.doesNotMatch(JSON.stringify(embeddings), /private-/)
  const edited = produce(parent, (d) => {
    d.boards[0].edges[0].toPart = choices[1]
  })
  assert(!sameBoardSearchContent(board, edited.boards[0]))
  const next = cachedProjectEntries(edited, cache)
  const keywords = next.entries.find((d) => d.messageId === 'prompt')!.keywords!.join(' ')
  assert.match(keywords, /Receive queue/)
  assert.match(keywords, /Send queue/)
  assert(
    next.entries.some((d) => d.versionId === 'snapshot-2' && d.itemId === 'interrupt' && d.body === route),
  )
  board.edges[0].label = ''
  assert.equal(reference(board, 'interrupt')?.title, route)
  const e = board.edges[0]
  Object.assign(e, { from: 'kernel', to: 'io', fromPart: choices[0], toPart: undefined })
  assert.equal(reference(board, e.id)?.title, 'Microkernel › Interrupts › Receive queue → I/O')
})

test('field review and T3 version comparisons distinguish an internal rewire from a style change', () => {
  const { parent, board, choices } = fixture()
  board.edges[0].toPart = choices[1]
  save(parent)
  const before = parent.versions[1].boards
  const changes = boardChanges(before[0], board)
  const [summary] = designDiff(before, [board])
  assert.equal(summary.label, 'Signal')
  assert.match(summary.detail, /Microkernel › Interrupts › Send queue/)
  assert(summary.detail.includes('Previously ' + route))
  assert.deepEqual(reviewFields(changes[0], before, [board]), [
    { label: 'Destination part', before: 'Interrupts › Receive queue', after: 'Interrupts › Send queue' },
  ])
  const pair = resolveComparison(parent.versions, { from: 'snapshot-2', to: 'snapshot-3' })
  const comparison = comparisonContext(pair, board.id, [], 3500).savedComparison
  assert.equal(comparison.appearanceOnly, 0)
  assert.equal(comparison.changes.length, 1)
  const value = referenceLine(comparison)
  assert.match(value, /Receive queue/)
  assert.match(value, /Send queue/)
  assert.doesNotMatch(value, /private-/)
})

test('a rewire cannot merge onto an unexpected component, path or pinned project', () => {
  const { parent, board, choices } = fixture()
  const before = parent.versions[0].boards[0]
  const routePatch = boardChanges(before, board)
  const rewire = produce(before, (d) => {
    d.edges[0].to = 'other'
  })
  assert.throws(() => applyChanges([rewire], routePatch), /destination/)
  assert.throws(() => applyChanges([board], boardChanges(before, rewire)), /destination/)
  const otherPin = produce(before, (d) => {
    d.blocks[1].projectLink!.projectId = 'another-project'
  })
  assert.throws(() => applyChanges([otherPin], routePatch), /linked project version/)
  const changedWhileClearing = produce(board, (d) => {
    d.blocks[1].projectLink!.projectId = 'another-project'
  })
  assert.throws(
    () => applyChanges([changedWhileClearing], boardChanges(board, before)),
    /linked project version/,
  )
  const otherPath = produce(board, (d) => {
    d.edges[0].toPart = choices[1]
  })
  assert.throws(() => applyChanges([otherPath], routePatch), /destination/)
  const relabeled = produce(before, (d) => {
    d.edges[0].label = 'Interrupt request'
  })
  const [merged] = applyChanges([relabeled], routePatch)
  assert.equal(merged.edges[0].label, 'Interrupt request')
  assert.deepEqual(merged.edges[0].toPart, choices[0])
  assert.deepEqual(applyChanges([board], routePatch), [board])
})

test('text exports show the endpoint without child IDs and project backup preserves the precise path and pending pin checks', () => {
  const { workspace, parent, board, choices } = fixture()
  const next = produce(board, (d) => {
    d.edges[0].toPart = choices[1]
  })
  parent.threads[0].messages.push({
    id: 'pending',
    role: 'assistant',
    text: 'Move the connection',
    createdAt: 2,
    proposal: {
      title: 'Route change',
      reason: 'Handle outgoing data',
      status: 'pending',
      changes: boardChanges(board, next),
    },
  })
  const markdown = toMarkdown(parent)
  assert(markdown.includes(route + ' — Signal'))
  assert.doesNotMatch(markdown, /private-/)
  const canvas = toCanvas(board)
  assert.doesNotMatch(canvas, /private-/)
  const flat = fromCanvas(canvas, 'Standalone')
  assert.equal(flat.edges[0].label, 'Signal · ' + route)
  assert.equal(flat.edges[0].toPart, undefined)
  const raw = backup(parent, workspace)
  assert.equal(JSON.parse(raw).schema, 3)
  const restored = restoreProjects(raw)
  assertProjectLinks({ schema: 1, projects: restored })
  const [os, kernel] = restored
  assert.deepEqual(os.versions[1].boards[0].edges[0].toPart, choices[0])
  assert.deepEqual(os.boards[0].edges[0].toPart, choices[0])
  const changes = os.threads[0].messages[0].proposal!.changes
  const [patch] = changes
  assert(patch.kind === 'edge')
  assert.equal(patch.toPin!.projectId, kernel.id)
  assert.deepEqual(applyChanges(os.boards, changes)[0].edges[0].toPart, choices[1])
  assert.throws(() => applyChanges(parent.boards, changes), /linked project version/)
})

test('long labels and shared outer names leave both routed leaves legible in references and flat exports', () => {
  const { board, choices } = fixture()
  board.blocks[1].title = board.blocks[2].title = '🔧'.repeat(75)
  const edge = board.edges[0]
  edge.from = 'other'
  edge.fromPart = choices[1]
  edge.label = '⚡'.repeat(200)
  const saved = reference(board, edge.id)!.title
  const plain = fromCanvas(toCanvas(board), 'Single board').edges[0].label
  assert(saved.length <= 150 && plain.length <= 200)
  for (const name of [saved, plain]) {
    assert.match(name, /Send queue → .*Receive queue/)
    assert.equal(name, Buffer.from(name).toString())
  }
})
