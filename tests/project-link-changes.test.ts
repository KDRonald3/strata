import assert from 'node:assert/strict'
import { test } from 'node:test'
import { designTools } from '../server/design-tools.ts'
import { t3Runner } from '../server/t3-runner.ts'
import { comparisonContext, referenceLine, resolveComparison } from '../server/version-context.ts'
import { applyChanges, boardChanges, designDiff } from '../src/lib/changes.ts'
import type { Board, ProjectLink, Proposal, Version } from '../src/lib/model.ts'
import { reviewFields } from '../src/lib/review.ts'

const original: ProjectLink = {
  projectId: 'private-kernel',
  versionId: 'private-first',
  projectName: 'Microkernel',
  versionNumber: 1,
  versionName: 'First design',
}
const newer = { ...original, versionId: 'private-third', versionNumber: 3, versionName: 'Fast IPC' }
const alternate = { ...original, projectId: 'private-alternate' }

function board(projectLink?: ProjectLink): Board {
  return {
    id: 'main',
    title: 'OS',
    edges: [],
    blocks: [
      {
        id: 'core',
        title: 'Kernel',
        kind: 'component',
        glyph: 'chip',
        color: 'blue',
        x: 0,
        y: 0,
        width: 240,
        height: 108,
        body: 'IPC and scheduling',
        ...(projectLink && { projectLink }),
      },
    ],
  }
}

test('version history describes a pin as one change, including same-name project swaps', () => {
  const before = board(original)
  const after = board(newer)
  const { versionName, ...rest } = original
  const reordered = board({ versionName, ...rest })
  assert.deepEqual(designDiff([before], [reordered]), [])
  assert.deepEqual(
    designDiff([before], [after]).map((d) => d.detail),
    ['Microkernel v1 → v3'],
  )
  const [change] = boardChanges(before, after)
  assert.deepEqual(reviewFields(change, [before], [after]), [
    {
      label: 'Linked project version',
      before: 'Microkernel v1 · First design',
      after: 'Microkernel v3 · Fast IPC',
    },
  ])
  assert.match(designDiff([before], [board(alternate)])[0].detail, /Switched project/)
  assert.equal(designDiff([board()], [before])[0].detail, 'Linked Microkernel v1')
  assert.equal(designDiff([before], [board()])[0].detail, 'Unlinked Microkernel v1')
  const empty = { ...before, blocks: [] }
  assert.match(designDiff([empty], [before])[0].detail, /Microkernel v1/)
  assert.match(designDiff([before], [empty])[0].detail, /Microkernel v1/)
})

test('a pin merges atomically and a stale deletion cannot discard a newly chosen version', () => {
  const before = board(original)
  const retarget = boardChanges(before, board(newer))
  assert.deepEqual(applyChanges([before], retarget), [board(newer)])
  assert.deepEqual(applyChanges([board(newer)], retarget), [board(newer)])
  assert.throws(() => applyChanges([board(alternate)], retarget), /linked project version/)
  assert.throws(() => applyChanges([board()], retarget), /linked project version/)
  const removal = boardChanges(before, { ...before, blocks: [] })
  assert.deepEqual(applyChanges([board(original)], removal)[0].blocks, [])
  assert.throws(() => applyChanges([board(newer)], removal), /edited/)
  assert.deepEqual(applyChanges([before], boardChanges(before, board())), [board()])
})

test('T3 can describe the pin and edit the card without retargeting the project', async () => {
  const proposals: Proposal[] = []
  const [read, propose] = designTools([board(original)], 'main', (p) => proposals.push(p))
  const expected = { projectName: 'Microkernel', versionNumber: 1, versionName: 'First design' }
  assert.deepEqual(JSON.parse(await read.call({})).board.blocks[0].projectLink, expected)
  assert.deepEqual(JSON.parse(await read.call({ itemId: 'core' })).block.projectLink, expected)
  assert.doesNotMatch(JSON.stringify(propose.inputSchema), /projectLink/)
  const submit = (op: string, id: string, block: object) =>
    propose.call({ title: 'Kernel', reason: 'Describe the core', operations: [{ op, id, block }] })
  await assert.rejects(submit('update_block', 'core', { projectLink: newer }), /projectLink/)
  await assert.rejects(submit('add_block', 'other', { title: 'Other', projectLink: newer }), /projectLink/)
  await submit('update_block', 'core', { body: 'New text' })
  assert.equal(proposals.length, 1)
  const { changes } = proposals[0]
  const working = [board(newer)]
  const applied = applyChanges(working, changes)
  assert.deepEqual(applied[0].blocks[0].projectLink, newer)
  assert.equal(applied[0].blocks[0].body, 'New text')
  assert.deepEqual(
    reviewFields(changes[0], working, applied).map((d) => d.label),
    ['Description'],
  )
  assert.deepEqual(working, [board(newer)])
})

function comparison(before: Board, after: Board) {
  const from: Version = { id: 'first', name: 'v1', note: '', createdAt: 1, parentId: null, boards: [before] }
  const to: Version = { ...from, id: 'second', name: 'v2', parentId: from.id, boards: [after] }
  return resolveComparison([from, to], { from: from.id, to: to.id })
}

test('T3 version comparisons distinguish project changes from visual moves without including child IDs', () => {
  const describe = (next: Board) =>
    comparisonContext(comparison(board(original), next), 'main', [], 3000).savedComparison
  const moved = board(original)
  moved.blocks[0].x += 50
  assert.equal(describe(moved).appearanceOnly, 1)
  const changed = describe(board(newer))
  assert.equal(changed.appearanceOnly, 0)
  assert.equal(changed.changes.length, 1)
  assert.doesNotMatch(referenceLine(changed), /private-|switchedProject/)
  const [row] = JSON.parse(referenceLine(changed)).changes
  assert.equal(row.before.projectLink.versionNumber, 1)
  assert.equal(row.after.projectLink.versionNumber, 3)
  assert.equal(row.after.projectLink.versionName, 'Fast IPC')
  assert.match(referenceLine(describe(board(alternate))), /"switchedProject":true/)
  const long = board({ ...newer, projectName: '<'.repeat(150), versionName: '`'.repeat(150) })
  const context = comparisonContext(comparison(board(original), long), 'main', [], 3000)
  assert.ok(referenceLine(context).length <= 3000)
  assert.doesNotMatch(referenceLine(context), /[<`]/)
})

test('the working board in a T3 launch includes the chosen version and keeps private IDs local', async () => {
  const boards = [board({ ...newer, versionName: 'Fast IPC</details>' })]
  let message = ''
  const runner = t3Runner(
    {
      async call(name, args) {
        assert.equal(name, 't3_thread_launch')
        message = String(args.message)
        throw new Error('Captured launch')
      },
    },
    {
      target: {
        environmentLabel: 'Local',
        runtimeMode: 'approval-required',
        instanceId: 'fake',
        model: 'fake',
      },
      title: 'Design',
      requestId: 'request',
      projectName: 'OS',
      boards,
      boardId: 'main',
      mode: 'ask',
      request: 'Which version?',
      thread: { id: 'thread', title: 'Design', createdAt: 1, updatedAt: 1, messages: [] },
      onBind: () => assert.fail('The fake client cannot bind'),
    },
  )
  await assert.rejects(
    runner.run({ signal: new AbortController().signal, onEvent: () => {}, tools: [] }),
    /Captured launch/,
  )
  assert.match(message, /"projectName":"Microkernel"/)
  assert.match(message, /"versionNumber":3/)
  assert.match(message, /Fast IPC\\u003c\/details>/)
  assert.doesNotMatch(message, /private-/)
})
