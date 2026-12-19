import test from 'node:test'
import assert from 'node:assert/strict'
import { boardEvidence, createEvidenceSelector, findPassage, reference } from '../src/lib/context.ts'
import { exampleProject } from '../src/lib/example.ts'
import { projectSchema } from '../src/lib/model.ts'

test('a diagram-wide proposal has one marker, with evidence on every affected part', () => {
  const p = exampleProject()
  const t = p.threads[0],
    b = p.boards[0]
  const answer = t.messages[3]
  t.messages = [answer]
  p.threads = [t]
  const evidence = () => boardEvidence(p, b, {})
  let result = evidence()
  assert.equal(result.marks.size, 1)
  assert.equal(result.marks.get('services')?.kind, 'proposal')
  assert.equal(result.byItem.get('kernel')?.[0].message.id, answer.id)
  assert.equal(result.byItem.get('services-kernel')?.[0].message.id, answer.id)
  answer.proposal!.status = 'applied'
  result = evidence()
  assert.equal(result.marks.size, 1)
  assert.equal(result.marks.get('services')?.kind, 'discussion')
  assert.equal(result.byItem.get('kernel')?.length, 1)
  answer.refs = [reference(b, 'kernel')!]
  assert.equal(evidence().marks.get('kernel')?.kind, 'discussion')
  answer.decisions = [
    { id: 'choice', createdAt: Date.now(), refs: [reference(b, 'services-kernel')!], quote: 'IPC endpoint' },
  ]
  assert.equal(evidence().marks.get('services-kernel')?.kind, 'decision')
})

test('every connector label can be saved as a direct or proposed reference', () => {
  const p = exampleProject()
  const t = p.threads[0],
    b = p.boards[0]
  const answer = t.messages[3],
    change = answer.proposal!.changes[1]
  assert(change.kind === 'edge' && change.after)
  for (const label of [' '.repeat(200), 'a'.repeat(200), '  duplex  ']) {
    change.after.label = label
    b.edges[2].label = label
    const ref = reference(b, b.edges[2].id)!
    const refs = findPassage(t, answer.id)!.refs
    for (const r of [ref, ...refs]) assert(r.title.trim() && r.title.length <= 150)
    answer.decisions = [{ id: 'decision', quote: answer.text, createdAt: 1, refs: [ref, ...refs] }]
    assert.doesNotThrow(() => projectSchema.parse(p))
    delete answer.decisions
  }
})

test('T3 progress messages keep their question and the completed answer stays most recent', () => {
  const p = exampleProject()
  const t = p.threads[0],
    b = p.boards[0]
  const [prompt, answer] = t.messages
  const progress = {
    ...answer,
    id: 'progress',
    text: 'Checking the scheduler.',
    createdAt: answer.createdAt + 10,
  }
  const note = { ...prompt, id: 'note', text: 'Independent local decision', local: true, refs: [] }
  answer.finishedAt = progress.createdAt + 12
  t.messages = [prompt, progress, note, answer]
  p.threads = [t]
  const result = boardEvidence(p, b, {})
  assert.equal(result.marks.get('kernel')?.passage.message.id, answer.id)
  assert.deepEqual(
    result.byItem.get('kernel')?.map((row) => row.message.id),
    [prompt.id, progress.id, answer.id],
  )
  assert.equal(findPassage(t, answer.id)?.question?.id, prompt.id)
})

test('canvas history survives motion and streamed text while thread, subject and run changes refresh markers', () => {
  const read = createEvidenceSelector()
  const p = exampleProject()
  const b = p.boards[0]
  const t = p.threads[0]
  const answer = { ...t.messages[1], runId: 'run', refs: [reference(b, 'kernel')!] }
  p.threads = [{ ...t, messages: [t.messages[0], answer] }]
  const initial = read(p, b, {})
  const moved = { ...b, blocks: b.blocks.map((n) => ({ ...n, x: n.x + 5, title: 'New name' })) }
  assert.equal(read(p, moved, {}), initial)
  const job = {
    id: 'run',
    projectId: p.id,
    threadId: t.id,
    createdAt: 3,
    state: 'running' as const,
    text: 'Working',
    activities: [],
  }
  const active = read(p, moved, { run: job })
  assert.equal(active.marks.get('kernel')?.kind, 'running')
  assert.equal(read(p, b, { run: { ...job, text: 'Working on the plan' } }), active)
  const unrelated = read(p, b, { another: { ...job, id: 'another' } })
  assert.notEqual(unrelated, active)
  assert.equal(unrelated.marks.get('kernel')?.kind, 'discussion')
  const empty = { ...b, blocks: b.blocks.filter((n) => n.id !== 'kernel') }
  assert.equal(read(p, empty, {}).marks.has('kernel'), false)
  assert.equal(read(p, { ...b, id: 'elsewhere' }, {}).byItem.size, 0)
  const current = read(p, b, {})
  const fresh = {
    ...p,
    threads: p.threads.map((t) => ({ ...t, messages: [...t.messages, { ...answer, id: 'third' }] })),
  }
  assert.equal(read(fresh, b, {}).byItem.get('kernel')!.length, current.byItem.get('kernel')!.length + 1)
})
