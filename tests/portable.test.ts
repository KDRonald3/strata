import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertImportFits,
  assertValidDesign,
  backup,
  fromCanvas,
  restoreBackup,
  toCanvas,
  toMarkdown,
} from '../src/lib/portable.ts'
import { colors, type Block, type Board, type Project, type Workspace } from '../src/lib/model.ts'
import { maxRequestBytes } from '../src/lib/limits.ts'

const geometry = { x: -10, y: 20, width: 200, height: 120 }
const block: Block = {
  id: 'shell',
  kind: 'component',
  ...geometry,
  x: -3.7,
  width: 195.25,
  glyph: 'terminal',
  color: 'mint',
  style: 'icon',
  title: 'Shell',
  body: 'Read a line.\n\nParse it.',
}
const board: Board = {
  id: 'overview',
  title: 'Overview',
  blocks: [
    { ...block, id: 'users', kind: 'group', body: 'Low privilege', title: 'User space' },
    block,
    { ...block, id: 'cpu', glyph: 'cpu', title: 'Kernel', color: 'blue', linkedBoardId: 'details' },
    {
      ...block,
      id: 'path',
      kind: 'drawing',
      points: [
        [0, 0],
        [1, 9],
        [4, 3],
      ],
      title: 'Signal path',
    },
  ],
  edges: [
    {
      id: 'one',
      from: 'shell',
      to: 'cpu',
      fromSide: 'right',
      toSide: 'left',
      label: 'IPC',
      arrow: 'both',
      color: 'rose',
      path: 'curve',
      dashed: true,
    },
    { id: 'two', from: 'users', to: 'cpu', label: 'Call' },
    { id: 'three', from: 'shell', to: 'users', label: '', arrow: 'none', dashed: false },
  ],
}
const details = { id: 'details', title: 'Kernel plan', blocks: [], edges: [] }
const project: Project = {
  id: 'project',
  name: 'Aster OS',
  color: 'mint',
  createdAt: 1,
  boards: [board, details],
  baseVersionId: 'v1',
  versions: [
    { id: 'v1', name: 'First', note: 'Initial', createdAt: 1, parentId: null, boards: [board, details] },
  ],
  threads: [
    {
      id: 'thread',
      title: 'Scheduler',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'message',
          role: 'assistant',
          createdAt: 2,
          text: 'Private notes',
          runId: 'job',
          refs: [{ boardId: 'overview', blockId: 'cpu', title: 'Kernel' }],
        },
      ],
    },
  ],
}

test('JSON Canvas exports interoperable integer geometry and preserves Strata features', () => {
  const raw = toCanvas(board)
  const data = JSON.parse(raw)
  assert.equal(data.nodes[0].label, 'User space')
  assert.equal(data.nodes[1].text, '# Shell\n\nRead a line.\n\nParse it.')
  assert.equal(data.nodes[1].x, -4)
  assert.equal(data.nodes[1].width, 195)
  assert.equal(data.edges[0].fromEnd, 'arrow')
  assert.equal(data.edges[0].toEnd, 'arrow')
  assert.equal(data.edges[2].toEnd, 'none')
  const result = fromCanvas(raw, '')
  assert.notEqual(result.id, board.id)
  assert.deepEqual(result, { ...board, id: result.id })
})

test('external edits take precedence over metadata and unresolved links are dropped at destination', () => {
  const data = JSON.parse(toCanvas(board))
  data.nodes[1].x = 99
  data.nodes[1].text = '# Console\n\nRun commands'
  data.nodes[1].color = '1'
  const result = fromCanvas(JSON.stringify(data), 'Console.canvas', [])
  assert.equal(result.title, 'Console')
  assert.deepEqual(result.blocks[1], {
    ...block,
    title: 'Console',
    body: 'Run commands',
    x: 99,
    color: 'rose',
  })
  assert.equal(result.blocks[2].linkedBoardId, undefined)
  assertValidDesign([result])
  const linked = fromCanvas(toCanvas(board), 'Copy', [details])
  assert.equal(linked.blocks[2].linkedBoardId, 'details')
  assertValidDesign([linked, details])
})

test('roundtrips all colors, multiline titles and self references', () => {
  const testBoard = {
    ...board,
    blocks: colors.map((color, i) => ({
      ...block,
      id: 'n' + i,
      color,
      title: 'Part\nA',
      body: '\n\n# body',
      linkedBoardId: board.id,
    })),
    edges: [],
  }
  const copy = fromCanvas(toCanvas(testBoard), 'New')
  assert.deepEqual(
    copy.blocks,
    testBoard.blocks.map((b) => ({ ...b, linkedBoardId: copy.id })),
  )
})

test('third-party nodes stay inert, foreign IDs map consistently and reverse arrows flip sides', () => {
  const data = {
    nodes: [
      { id: 'file 1', type: 'file', ...geometry, file: 'docs/kernel.md', subpath: '#IPC' },
      { id: '__proto__', type: 'link', ...geometry, url: 'javascript:alert(1)' },
      { id: 'other', type: 'text', ...geometry, text: '### Heading\r\n\r\nBody', color: '6' },
    ],
    edges: [
      {
        id: 'constructor',
        fromNode: 'file 1',
        toNode: '__proto__',
        fromEnd: 'arrow',
        toEnd: 'none',
        fromSide: 'bottom',
        toSide: 'top',
      },
    ],
  }
  const { blocks, edges } = fromCanvas('\ufeff' + JSON.stringify(data), 'Project')
  assert.equal(blocks[0].body, 'docs/kernel.md#IPC')
  assert.equal(blocks[1].body, 'javascript:alert(1)')
  assert.equal(blocks[2].title, 'Heading')
  assert.equal(blocks[2].body, 'Body')
  assert.equal(blocks[2].color, 'violet')
  assert.notEqual(edges[0].id, 'constructor')
  assert.notEqual(blocks[1].id, '__proto__')
  assert.deepEqual(edges[0], {
    id: edges[0].id,
    from: blocks[1].id,
    to: blocks[0].id,
    fromSide: 'top',
    toSide: 'bottom',
    label: '',
    arrow: 'end',
  })
})

test('rejects malformed files, duplicate IDs, broken or dangling graph references and unsafe IDs', () => {
  assert.throws(() => fromCanvas('[', 'broken'), /valid JSON/)
  assert.throws(() => fromCanvas(backup(project), 'Wrong file'), /Invalid JSON Canvas/)
  assert.deepEqual(fromCanvas('{}', 'Empty').blocks, [])
  const node = { id: 'a', ...geometry, type: 'text', text: 'Test' }
  assert.throws(() => fromCanvas(JSON.stringify({ nodes: [node, node] }), 'Test'), /Duplicate/)
  assert.throws(
    () => fromCanvas(JSON.stringify({ edges: [{ id: 'e', fromNode: 'a', toNode: 'z' }] }), 'Test'),
    /missing node/,
  )
  assert.throws(() => assertValidDesign([board]), /missing canvas/)
  assert.throws(() => assertValidDesign([{ ...details, id: '__proto__' }]))
  assert.throws(
    () => assertValidDesign([{ ...board, edges: [{ ...board.edges[0], to: 'unknown' }] }, details]),
    /missing block/,
  )
  assert.throws(
    () => assertValidDesign([{ ...board, edges: [{ ...board.edges[0], id: 'shell' }] }, details]),
    /share an ID/,
  )
})

test('backup roundtrip gives a new project with history and references but no live state or permissions', () => {
  const raw = backup({ ...project, folder: '/private', grant: 'write' } as Project)
  assert.equal(project.threads[0].messages[0].runId, 'job')
  assert.equal(raw.includes('runId'), false)
  assert.equal(raw.includes('/private'), false)
  const data = JSON.parse(raw)
  data.project.folder = '/permission'
  const message = data.project.threads[0].messages[0]
  message.runId = 'old-job'
  message.activities = [{ id: 'a', kind: 'command', title: 'node', state: 'running' }]
  const copy = restoreBackup(JSON.stringify(data))
  assert.notEqual(copy.id, project.id)
  assert.notEqual(copy.id, restoreBackup(raw).id)
  assert.deepEqual(copy.versions, project.versions)
  assert.deepEqual(copy.boards, project.boards)
  assert.ok(!('folder' in copy))
  const restored = copy.threads[0].messages[0]
  assert.deepEqual(restored.refs, project.threads[0].messages[0].refs)
  assert.equal(restored.runId, undefined)
  assert.equal(restored.stopped, true)
  assert.equal(restored.activities?.[0].state, 'failed')
})

test('drawings and repeated snapshots export without multiplying whitespace per point', () => {
  const stroke: Block = {
    ...block,
    kind: 'drawing',
    points: Array.from({ length: 200 }, (_, i) => [i / 200, (200 - i) / 200]),
  }
  const canvas = { ...details, blocks: [stroke] }
  const boards = [canvas]
  const versions = Array.from({ length: 12 }, (_, i) => ({
    ...project.versions[0],
    id: 'v' + (i + 1),
    boards,
  }))
  const source = { ...project, boards, versions, threads: [] }
  const raw = backup(source)
  assert.ok(Buffer.byteLength(raw) <= Buffer.byteLength(JSON.stringify(source)) + 100)
  assert.deepEqual(restoreBackup(raw).versions, versions)
  const canvasFile = toCanvas(canvas)
  assert.equal(canvasFile, JSON.stringify(JSON.parse(canvasFile)))
  assert.deepEqual(fromCanvas(canvasFile, '').blocks, canvas.blocks)
})

test('preflight accepts both formats without editing the destination and checks the canvas count', () => {
  const workspace: Workspace = { schema: 1, projects: [project] }
  const before = structuredClone(workspace)
  assertImportFits(workspace, restoreBackup(backup(project)))
  const item = { projectId: project.id, board: fromCanvas(toCanvas(board), 'Copy', project.boards) }
  assertImportFits(workspace, item)
  assert.deepEqual(workspace, before)
  assert.throws(() => assertImportFits(workspace, { ...item, projectId: 'gone' }), /no longer available/)
  const boards = Array.from({ length: 250 }, (_, i) => ({ ...details, id: 'b' + i }))
  const full = { ...workspace, projects: [{ ...project, boards }] }
  assert.throws(() => assertImportFits(full, item), /canvas limit/)
  assert.equal(boards.length, 250)
})

test('a small addition that would overflow the UTF-8 save request is refused for either format', () => {
  const text = '界'.repeat(Math.floor((maxRequestBytes - 20_000) / (32 * 3)))
  const messages = Array.from({ length: 32 }, (_, i) => ({
    id: 'm' + i,
    role: 'user' as const,
    text,
    createdAt: i,
  }))
  const existing = { ...project, threads: [{ ...project.threads[0], messages }] }
  const workspace: Workspace = { schema: 1, projects: [existing] }
  const extra = { ...details, id: 'extra', blocks: [{ ...block, body: '界'.repeat(10_000) }] }
  const copy = { ...project, id: 'copy', boards: [extra] }
  assert.throws(() => assertImportFits(workspace, copy), /workspace limit/)
  assert.throws(() => assertImportFits(workspace, { projectId: project.id, board: extra }), /workspace limit/)
  assert.equal(workspace.projects.length, 1)
  assert.equal(existing.boards.length, 2)
})

test('each restore isolates all thread keys after validating the originals', () => {
  const original = structuredClone(project)
  original.threads.push({ ...original.threads[0], id: 'archived', agent: true, archived: true, messages: [] })
  const raw = backup(original)
  const first = restoreBackup(raw)
  const second = restoreBackup(raw)
  const keys = [original, first, second].flatMap((p) => p.threads.map((t) => t.id))
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(first.threads[1].archived, true)
  assert.equal(first.threads[1].agent, true)
  const data = JSON.parse(raw)
  data.project.threads[1].id = data.project.threads[0].id
  assert.throws(() => restoreBackup(JSON.stringify(data)), /Duplicate thread ID/)
})

test('restores a pinned decision with historical references without replaying the applied edit', () => {
  const source = structuredClone(project)
  const thread = source.threads[0]
  source.boards = structuredClone(source.boards)
  const before = source.boards[0].edges.shift()!
  const edgeRef = { boardId: 'overview', edgeId: before.id, title: before.label }
  const quote = 'Block until a reply arrives.'
  const decision = {
    id: 'decision',
    role: 'assistant' as const,
    createdAt: 3,
    text: quote,
    boardId: 'overview',
    versionId: 'v1',
    fromDraft: false,
    local: true,
    pinned: true,
    refs: [edgeRef],
    decisions: [
      {
        id: 'blocking',
        quote,
        refs: [edgeRef, { boardId: 'overview', blockId: 'cpu', title: 'Kernel' }],
        createdAt: 4,
      },
    ],
    proposal: {
      title: 'Label synchronous calls',
      reason: 'Make blocking behavior explicit.',
      status: 'applied' as const,
      changes: [
        {
          kind: 'edge' as const,
          boardId: 'overview',
          before,
          after: { ...before, label: 'Synchronous IPC' },
        },
      ],
    },
  }
  thread.boardId = 'details'
  thread.messages.push(decision)
  const copy = restoreBackup(backup(source))
  assert.deepEqual(copy.threads[0].messages[1], decision)
  assert.equal(copy.threads[0].boardId, 'details')
  assert.deepEqual(copy.boards, source.boards)
  assert.deepEqual(copy.versions, project.versions)
})

test('restore validates format, historical graphs and version ancestry', () => {
  const data = JSON.parse(backup(project))
  assert.throws(() => restoreBackup(JSON.stringify({ ...data, schema: 8 })), /Invalid/)
  data.project.versions[0].parentId = 'v1'
  assert.throws(() => restoreBackup(JSON.stringify(data)), /cycle/)
  data.project.versions[0].parentId = 'other'
  assert.throws(() => restoreBackup(JSON.stringify(data)), /parent version/)
  data.project.versions[0].parentId = null
  data.project.versions[0].boards[0].blocks = []
  assert.throws(() => restoreBackup(JSON.stringify(data)), /missing block/)
})

test('versions can branch from any earlier snapshot but cannot precede their parent', () => {
  const root = project.versions[0]
  const child = { ...root, id: 'v2', parentId: root.id }
  const branch = { ...child, id: 'v3' }
  const fork = { ...project, baseVersionId: branch.id, versions: [root, child, branch] }
  const raw = backup(fork)
  assert.deepEqual(restoreBackup(raw).versions, fork.versions)
  const data = JSON.parse(raw)
  data.project.versions = [branch, root, child]
  assert.throws(() => restoreBackup(JSON.stringify(data)), /out-of-order parent version/)
  assert.throws(() => backup(data.project), /out-of-order parent version/)
})

test('restored proposals remain data and cannot carry ambiguous IDs or object prototypes', () => {
  const data = JSON.parse(backup(project))
  const message = data.project.threads[0].messages[0]
  const change = { kind: 'block', boardId: 'overview', before: block, after: { ...block, id: 'changed' } }
  message.proposal = { title: 'Edit', reason: 'Example', status: 'pending', changes: [change] }
  assert.throws(() => restoreBackup(JSON.stringify(data)), /Invalid change/)
  change.after.id = '__proto__'
  assert.throws(() => restoreBackup(JSON.stringify(data)), /Invalid Strata project/)
  change.after.id = block.id
  const copy = restoreBackup(JSON.stringify(data))
  assert.equal(copy.threads[0].messages[0].proposal?.status, 'pending')
  assert.deepEqual(copy.boards, project.boards)
})

test('shareable Markdown includes the current architecture, without private chat or past versions', () => {
  const text = toMarkdown(project)
  assert.match(text, /# Aster OS/)
  assert.match(text, /Shell ↔ Kernel — IPC/)
  assert.match(text, /See \*\*Kernel plan\*\*/)
  assert.doesNotMatch(text, /Private notes|Initial|runId/)
})

test('proposal versions keep a link to their own copy of the discussion through backup and restore', () => {
  const original = structuredClone(project)
  original.versions[0].proposalSource = { threadId: 'thread', messageId: 'message' }
  const copy = restoreBackup(backup(original))
  assert.notEqual(copy.threads[0].id, 'thread')
  assert.deepEqual(copy.versions[0].proposalSource, { threadId: copy.threads[0].id, messageId: 'message' })
  assert.equal(original.versions[0].proposalSource.threadId, 'thread')
})
