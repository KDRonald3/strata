import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { designTools } from '../server/design-tools.ts'
import { directTools } from '../server/direct-tools.ts'
import { Runs } from '../server/runs.ts'
import { comparisonContext, referenceLine, resolveComparison } from '../server/version-context.ts'
import { applyCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { applyChanges, boardChanges } from '../src/lib/changes.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Block, ImageAsset, Proposal, Version, Workspace } from '../src/lib/model.ts'
import { reviewFields } from '../src/lib/review.ts'

const original: ImageAsset = {
  id: 'a'.repeat(64),
  name: 'private.png',
  mimeType: 'image/png',
  sizeBytes: 1000,
  width: 1280,
  height: 720,
}
const second = { ...original, id: 'b'.repeat(64), name: 'later.png' }
const summary = { title: 'Add reference', reason: 'Illustrate the interrupt path.' }
const picture: Block = {
  id: 'diagram',
  kind: 'image',
  title: 'Message flow',
  body: '',
  glyph: 'display',
  color: 'slate',
  image: original,
  x: 40,
  y: 20,
  width: 320,
  height: 180,
}
const add = {
  op: 'add_block',
  id: 'new',
  block: { kind: 'image', attachment: 2, title: 'Revised diagram', width: 400 },
}

function fixture(): Workspace {
  const project = blankProject('Microkernel')
  project.boards[0].blocks.push(structuredClone(picture))
  return { schema: 1, projects: [project] }
}

function harness(workspace = fixture(), images = [original, second]) {
  const [project] = workspace.projects
  const [{ id }] = project.boards
  const edits: CanvasEdit[] = []
  const proposals: Proposal[] = []
  const [read, review] = designTools(project.boards, id, (p) => proposals.push(p), workspace, images)
  const [, direct] = directTools(workspace, project.id, id, (e) => edits.push(e), undefined, images)
  return {
    proposals,
    edits,
    read,
    review,
    direct,
    project,
    propose: async (...operations: unknown[]) => {
      await review.call({ ...summary, operations })
      return applyChanges(project.boards, proposals.at(-1)!.changes)
    },
    apply: async (...operations: unknown[]) => {
      await direct.call({ ...summary, operations })
      return applyCanvasEdit(workspace, project.id, edits.at(-1)!, Date.now()).workspace
    },
  }
}

test('review and direct edits resolve a 1-based attachment into an immutable image reference', async () => {
  const { project, apply, propose, proposals } = harness()
  const proposed = await propose(add)
  const applied = await apply(add)
  assert.deepEqual(applied.projects[0].boards, proposed)
  const item = proposed[0].blocks[1]
  assert.equal(item.title, 'Revised diagram')
  assert.equal(item.width, 400)
  assert.equal(item.height, 225)
  assert.deepEqual(item.image, second)
  assert.ok(!('attachment' in item))
  const review = reviewFields(proposals[0].changes[0], project.boards, proposed)
  assert.equal(review.find((field) => field.label === 'Image')?.after, 'later.png · 1280 × 720 px')
  assert.deepEqual(project.boards[0].blocks, [picture])
})

test('model inputs cannot invent, retarget or recover stored image locations', async () => {
  const { read, review, direct, proposals, edits } = harness()
  for (const query of [{}, { itemId: picture.id }]) {
    const result = await read.call(query)
    assert.doesNotMatch(result, /private\.png|a{64}|sizeBytes|mimeType/)
    const page = JSON.parse(result)
    assert.deepEqual((page.block ?? page.board.blocks[0]).image, { width: 1280, height: 720 })
  }
  for (const tool of [review, direct]) {
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"image":|sizeBytes|mimeType/)
    for (const block of [
      { kind: 'image' },
      { ...add.block, image: original },
      { ...add.block, id: original.id },
      { ...add.block, url: 'https://invalid.test/diagram.png' },
      { ...add.block, attachment: 3 },
      { ...add.block, attachment: 1.5 },
      { ...add.block, attachment: 0 },
      { ...add.block, attachment: original.id },
      { ...add.block, kind: 'component' },
    ]) {
      await assert.rejects(tool.call({ ...summary, operations: [add, { ...add, id: 'bad', block }] }))
    }
    for (const block of [{ image: second }, { attachment: 1 }, { kind: 'component' }]) {
      await assert.rejects(
        tool.call({ ...summary, operations: [{ op: 'update_block', id: picture.id, block }] }),
      )
    }
  }
  assert.deepEqual([...proposals, ...edits], [])
  await assert.rejects(harness(fixture(), []).propose(add), /attached to this request/)
})

test('images retain their source through proportional resizing, a move, a copy, a snapshot and removal', async () => {
  const before = fixture()
  const { apply, propose } = harness(before)
  const resize = { op: 'update_block', id: picture.id, block: { height: 90, body: 'Annotated' } }
  const [proposed] = await propose(resize)
  assert.deepEqual(proposed.blocks[0], { ...picture, width: 160, height: 90, body: 'Annotated' })
  const changed = await apply(
    resize,
    { op: 'move', ids: [picture.id], dx: 10 },
    { op: 'duplicate', ids: [picture.id], dx: 200, dy: 0 },
    { op: 'save_version', name: 'Two references' },
  )
  const [item, copy] = changed.projects[0].boards[0].blocks
  assert.deepEqual(item, { ...proposed.blocks[0], x: 50 })
  assert.notEqual(item.id, copy.id)
  assert.deepEqual(copy, { ...item, id: copy.id, x: 250 })
  const removed = await harness(changed).apply({ op: 'remove_block', id: item.id })
  assert.deepEqual(removed.projects[0].boards[0].blocks, [copy])
  assert.deepEqual(removed.projects[0].versions[0].boards[0].blocks, [item, copy])
  assert.deepEqual(before.projects[0].boards[0].blocks, [picture])
})

test('saved design comparisons distinguish replacement pixels from layout without publishing storage IDs', () => {
  const { boards } = fixture().projects[0]
  const from: Version = { id: 'first', name: 'Initial', createdAt: 1, parentId: null, note: '', boards }
  const to: Version = { ...from, id: 'second', name: 'Revised', boards: structuredClone(boards) }
  const pair = resolveComparison([from, to], { from: from.id, to: to.id })
  const compare = () => comparisonContext(pair, boards[0].id, [], 3000).savedComparison
  to.boards[0].blocks[0].x = 0
  assert.equal(compare().appearanceOnly, 1)
  // Clipboard screenshots often have the same filename and dimensions.
  to.boards[0].blocks[0].image = { ...second, name: original.name }
  const result = compare()
  assert.equal(result.appearanceOnly, 0)
  assert.equal(result.changes.length, 1)
  assert.match(referenceLine(result), /"replacedImage":true/)
  assert.doesNotMatch(referenceLine(result), /a{64}|b{64}|private\.png|later\.png/)
  const [delta] = boardChanges(boards[0], to.boards[0])
  const fields = reviewFields(delta, boards, to.boards)
  assert.deepEqual(
    fields.find((field) => field.label === 'Image'),
    {
      label: 'Image',
      before: 'private.png · 1280 × 720 px',
      after: 'private.png · 1280 × 720 px (different image)',
    },
  )
})

test('only the user turn paired with this run can supply an image to a proposal or direct edit', async (t) => {
  const db = new DatabaseSync(':memory:')
  const runs = new Runs(db, () => {})
  t.after(() => {
    runs.close()
    db.close()
  })
  const workspace = fixture()
  const [project] = workspace.projects
  const [thread] = project.threads
  thread.canvasAccess = 'grant'
  for (const mode of ['design', 'edit'] as const) {
    for (const current of [true, false]) {
      const id = mode + '-' + current
      thread.messages = [
        { id: 'prior', role: 'user', text: '', createdAt: 1, images: [original] },
        { id: 'answer', role: 'assistant', text: 'Prior response', createdAt: 2 },
        {
          id: 'now',
          role: 'user',
          text: 'Add this image',
          createdAt: 3,
          images: current ? [second] : undefined,
        },
        { id: 'pending', role: 'assistant', text: '', createdAt: 4, runId: id },
      ]
      runs.start(project, thread.id, project.boards[0].id, {
        id,
        mode,
        workspace,
        direct: { workspace, canvasAccess: 'grant', allowedProjects: new Set() },
        runner: {
          async run({ tools }) {
            await tools[1].call({
              ...summary,
              operations: [{ ...add, block: { kind: 'image', attachment: 1 } }],
            })
            return 'Ready'
          },
        },
      })
      await nextTick()
      const job = runs.get(id)!
      if (current) {
        assert.equal(job.state, 'completed')
        const [change] = mode === 'edit' ? job.canvasWrite!.edit.boards[0].changes : job.proposal!.changes
        assert.ok(change.kind === 'block')
        assert.deepEqual(change.after?.image, second)
      } else {
        assert.equal(job.state, 'failed')
        assert.match(job.error!, /attached to this request/)
        assert.equal(job.canvasWrite, undefined)
        assert.equal(job.proposal, undefined)
      }
    }
  }
})
