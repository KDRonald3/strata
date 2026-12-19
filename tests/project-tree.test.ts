import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blankBoard, blankProject } from '../src/lib/example.ts'
import type { Project } from '../src/lib/model.ts'
import { projectPath, projectRows, projectTree } from '../src/lib/project-tree.ts'

function project(id: string) {
  return { ...blankProject(id), id }
}
function pin(parent: Project, child: Project, version = 1, board = parent.boards[0]) {
  const id = 'component-' + board.blocks.length
  board.blocks.push({
    id,
    title: 'Component',
    color: 'blue',
    glyph: 'chip',
    kind: 'component',
    body: '',
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    projectLink: {
      projectId: child.id,
      projectName: child.name,
      versionNumber: version,
      versionName: 'Version ' + version,
      versionId: 'v' + version,
    },
  })
  return { projectId: parent.id, boardId: board.id, blockId: id }
}

test('current working links set the hierarchy, even when the target predates a rename or shares a name', () => {
  const os = project('OS'),
    kernel = project('Kernel'),
    other = project('Other')
  const first = pin(os, kernel, 3)
  const second = blankBoard()
  os.boards.push(second)
  pin(os, kernel, 1, second)
  pin(os, kernel, 3, second)
  kernel.name = other.name
  const projects = [kernel, os, other]
  const rows = projectRows(projectTree(projects), kernel.id, [])
  assert.deepEqual(
    rows.map((row) => row.key),
    ['/OS', 'OS/Kernel', '/Other'],
  )
  assert.equal(rows[1].current, true)
  assert.equal(rows[1].node.duplicateName, true)
  assert.equal(rows[2].node.duplicateName, true)
  assert.deepEqual(rows[1].branch?.versions, new Set([1, 3]))
  assert.deepEqual(projectPath(rows[1]), [first])
  assert.equal(rows[1].node.parents.size, 1)

  os.versions.push({
    id: 'saved',
    name: 'Initial',
    boards: os.boards,
    note: '',
    createdAt: 0,
    parentId: null,
  })
  os.boards = [blankBoard()]
  assert.deepEqual(
    projectTree(projects).roots.map((r) => r.project.id),
    ['Kernel', 'OS', 'Other'],
  )
})

test('the path of a shared project follows its chosen parent through nested subprojects', () => {
  const a = project('A'),
    b = project('B'),
    kernel = project('Kernel'),
    timers = project('Timers')
  const aLoc = pin(a, kernel, 1)
  const bLoc = pin(b, kernel, 2)
  const tick = pin(kernel, timers, 1)
  const tree = projectTree([a, b, kernel, timers])
  const trail = [{ projectId: b.id, childId: kernel.id }]
  const rows = projectRows(tree, kernel.id, trail)
  assert.deepEqual(
    rows.map((row) => row.key),
    ['/A', 'A/Kernel', '/B', 'B/Kernel', 'Kernel/Timers'],
  )
  assert.deepEqual(
    rows.map((row) => row.current),
    [false, false, false, true, false],
  )
  assert.equal(rows[1].node.parents.size, 2)
  assert.equal(rows[1].expanded, false)
  assert.equal(rows[3].expanded, true)
  assert.deepEqual(projectPath(rows[4]), [bLoc, tick])
  const moves = new Map<string, string | null>([[kernel.id, a.id]])
  const changed = projectRows(tree, kernel.id, trail, moves)
  assert.deepEqual(projectPath(changed[2]), [aLoc, tick])
  moves.set(kernel.id, null)
  assert.equal(projectRows(tree, timers.id, trail, moves).length, 4)
  moves.set(a.id, null)
  assert.deepEqual(
    projectRows(tree, timers.id, trail, moves).map((r) => r.key),
    ['/A', '/B', 'B/Kernel'],
  )
})

test('deep, repeatedly shared branches stay linear and avoid traversing snapshots', () => {
  let last = project('root')
  const list = [last]
  for (let i = 0; i < 1000; i++) {
    const a = project('a' + i),
      b = project('b' + i),
      next = project('c' + i)
    pin(last, a)
    pin(last, b)
    pin(a, next)
    pin(b, next)
    list.push(a, b, next)
    last = next
  }
  Object.defineProperty(last, 'versions', {
    get() {
      throw new Error('History access')
    },
  })
  const rows = projectRows(projectTree(list), last.id, [])
  assert.equal(rows.length, 4001)
  const selected = rows.filter((r) => r.current)
  assert.equal(selected.length, 1)
  assert.equal(projectPath(selected[0]).length, 2000)
})
