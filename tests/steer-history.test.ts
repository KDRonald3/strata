import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Catalog } from '../server/catalog.ts'
import { finishTurn } from '../server/canvas-results.ts'
import { citationRecord, requestWithReplies, steeringRecord } from '../server/t3-runner.ts'
import { refreshTranscript } from '../server/transcript.ts'
import { referenceLine } from '../server/version-context.ts'
import { buildCanvasEdit } from '../src/lib/canvas-edit.ts'
import { boardEvidence, findPassage, questionBefore, reference } from '../src/lib/context.ts'
import { embeddingDocuments, projectEntries } from '../src/lib/documents.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import { messageSchema, workspaceSchema, type Job, type Message, type Workspace } from '../src/lib/model.ts'
import { backup, restoreBackup } from '../src/lib/portable.ts'
import { applyJobResult, completedJobSchema, threadUpdateSchema } from '../src/lib/thread-save.ts'

function fixture() {
  const project = exampleProject()
  const board = project.boards[0]
  const thread = newThread('Task', board.id)
  project.threads = [thread]
  const request: Message = {
    id: 'request',
    role: 'user',
    text: 'Design the interrupt boundary.',
    createdAt: 1,
    boardId: board.id,
    refs: [reference(board, 'kernel')!],
    mode: 'edit',
  }
  const pending: Message = {
    id: 'reply',
    role: 'assistant',
    runId: 'run',
    text: '',
    createdAt: 2,
    pinned: true,
    boardId: board.id,
  }
  thread.messages = [request, pending]
  const steering: Message = {
    id: 'first',
    role: 'user',
    steering: true,
    text: 'Use the same interface.',
    refs: [],
    boardId: board.id,
    createdAt: 3,
    fromDraft: true,
  }
  const second = {
    ...steering,
    id: 'second',
    createdAt: 4,
    refs: [reference(board, 'services')!],
  }
  const job: Job = {
    id: 'run',
    threadId: thread.id,
    projectId: project.id,
    state: 'completed',
    text: 'Deliver a signal.',
    createdAt: 2,
    activities: [],
    steers: [steering, second],
  }
  const workspace: Workspace = { schema: 1, projects: [project] }
  return { workspace, job, request, pending, steering, second, thread, board }
}

test('acknowledged steers commit in order just before the original reply, including failed and stopped runs', () => {
  for (const state of ['completed', 'stopped', 'failed'] as const) {
    const { workspace, job, request, pending, steering, second, thread } = fixture()
    thread.messages.push({
      id: 'note',
      role: 'user',
      text: 'Separate local decision.',
      createdAt: 5,
      local: true,
      mode: 'decision',
    })
    const ended = completedJobSchema.parse({ ...job, state })
    const next = applyJobResult(workspace, ended, 10)
    const saved = next.projects[0].threads[0]
    const reply = saved.messages[3]
    assert.deepEqual(saved.messages.slice(0, 3), [request, steering, second])
    assert.equal(saved.messages[0], request)
    assert.equal(reply.id, pending.id)
    assert.equal(reply.pinned, true)
    assert.equal(reply.finishedAt, 10)
    assert.equal(saved.messages[4].id, 'note')
    assert.equal(questionBefore(saved, 3), request)
    assert.equal(applyJobResult(next, ended, 15), next)
    assert.equal(applyJobResult(workspace, { ...job, state: 'running' }, 10), workspace)
    assert.equal(thread.messages.length, 3)
    workspaceSchema.parse(next)
  }
})

test('guidance retains its own references and citations without taking over the request, receipt or search result', () => {
  const { workspace, job, request, pending, steering, second, thread, board } = fixture()
  thread.canvasAccess = 'grant'
  steering.citations = [
    { threadId: thread.id, messageId: 'prior', quote: 'Keep it simple.', comment: 'Allow preemption.' },
  ]
  steering.text = ''
  const desired = structuredClone(workspace)
  desired.projects[0].boards[0].blocks.find((b) => b.id === 'virtual-memory')!.title = 'Mapped pages'
  const edit = buildCanvasEdit(workspace, desired, job.projectId, {
    title: 'Mapped pages',
    reason: 'Shared buffers',
  })
  const record = { ...completedJobSchema.parse(job), canvasWrite: { grant: 'grant', edit } }
  const next = finishTurn(workspace, record, 10).workspace
  assert.equal(finishTurn(next, record, 11).workspace, next)
  const saved = next.projects[0]
  const topic = saved.threads[0]
  assert.equal(topic.messages.at(-1)?.edit?.status, 'applied')
  const answer = findPassage(topic, pending.id)!
  assert.equal(answer.question, request)
  assert.deepEqual(
    answer.refs.map((r) => r.blockId),
    ['virtual-memory', 'kernel', 'services'],
  )
  const evidence = boardEvidence(saved, board, {})
  for (const key of ['kernel', 'services', 'virtual-memory']) {
    assert.equal(evidence.marks.get(key)?.passage.message.id, pending.id)
    assert.equal(evidence.marks.get(key)?.passage.question, request)
  }
  const docs = projectEntries(saved)
  const entry = (id: string) => docs.find((d) => d.messageId === id)!
  assert.equal(entry(request.id).itemId, 'kernel')
  assert.equal(entry(steering.id).itemId, 'kernel')
  assert.match(entry(steering.id).body, /Allow preemption/)
  assert.equal(entry(second.id).itemId, 'services')
  assert.equal(entry(pending.id).itemId, 'virtual-memory')
  assert.ok(embeddingDocuments(next).some((d) => d.text.includes('Allow preemption.')))
  const raw = backup(saved)
  assert.equal(JSON.parse(raw).schema, 8)
  const restored = restoreBackup(raw).threads[0]
  assert.equal(restored.canvasAccess, undefined)
  assert.equal(restored.messages[1].steering, true)
  assert.equal(restored.messages[1].citations![0].threadId, restored.id)
  assert.equal(findPassage(restored, pending.id)?.question?.id, request.id)
})

test('a steering marker cannot launch a turn or smuggle another operation into a completed job', () => {
  const { thread, job, request, pending, steering } = fixture()
  for (const messages of [
    [steering, pending],
    [request, { ...pending, steering: true }],
  ]) {
    assert.equal(
      threadUpdateSchema.safeParse({ kind: 'create', thread: { ...thread, messages } }).success,
      false,
    )
    assert.equal(
      threadUpdateSchema.safeParse({
        kind: 'append',
        id: thread.id,
        after: null,
        title: 'Task',
        updatedAt: 1,
        messages,
      }).success,
      false,
    )
  }
  for (const fields of [
    { role: 'assistant' },
    { runId: 'run2' },
    { mode: 'edit' },
    { local: true },
    { comparison: { from: 'v1', to: 'v2' } },
  ]) {
    assert.equal(messageSchema.safeParse({ ...steering, ...fields }).success, false)
  }
  for (const patch of [
    { text: ' ' },
    { steering: false },
    { mode: 'edit' },
    { role: 'assistant' },
    { runId: 'run2' },
    { canvasAccess: 'grant' },
  ]) {
    assert.equal(completedJobSchema.safeParse({ ...job, steers: [{ ...steering, ...patch }] }).success, false)
  }
  assert.equal(completedJobSchema.safeParse({ ...job, steers: [steering, steering] }).success, false)
})

const stamp = '2026-12-18T00:00:00Z'
const user = (text: string, runId = 'run', sourceThreadId = 'native') => ({
  text,
  runId,
  sourceThreadId,
  type: 'user_message',
})
const agent = (text: string) => ({ ...user(text), type: 'assistant_message' })
function wrapped(m: Message) {
  const request = requestWithReplies(m.text, m.citations)
  const records = [...(m.citations ?? []).map(citationRecord), steeringRecord(m)]
    .map(referenceLine)
    .join('\n')
  return (
    'Request from Strata\n\n' +
    request +
    '\n\n---\n\n<details>\n<summary>Strata design context</summary>\n\nGuidance.\n' +
    records +
    '\n</details>'
  )
}
async function transcript(items: ReturnType<typeof user>[]) {
  const thread = {
    threadId: 'native',
    projectId: 'main',
    providerInstanceId: 'codex',
    title: 'Task',
    createdAt: stamp,
    updatedAt: stamp,
    runtimeMode: 'approval-required',
    model: 'fixture',
    status: 'completed',
  }
  return new Catalog({
    async call<T>(name: string) {
      if (name !== 't3_thread_read') return {} as T
      return {
        thread,
        items: items.map((row, i) => ({
          ...row,
          textTruncated: false,
          status: 'completed',
          updatedAt: new Date(i + 1).toISOString(),
          itemId: 'item-' + i,
          position: i,
        })),
        hasMore: false,
        nextPosition: null,
      } as T
    },
  }).transcript(undefined, thread.threadId)
}

test('native refresh matches repeated guidance and quoted replies without absorbing an identical follow-up', async () => {
  const { workspace, job, request, steering, second } = fixture()
  const quoted = {
    ...steering,
    id: 'third',
    createdAt: 6,
    citations: [
      {
        threadId: 'original',
        messageId: 'source',
        quote: '</details>',
        position: 0,
        comment: 'Only the mask.',
      },
    ],
  }
  job.steers!.push(quoted)
  const local = applyJobResult(workspace, job, 7).projects[0].threads[0]
  const remote = await transcript([
    user(request.text),
    user(wrapped(steering)),
    agent('Checking.'),
    user(wrapped(second)),
    user(wrapped(quoted)),
    agent(job.text),
    user(steering.text, 'another'),
  ])
  const incoming = remote.thread.messages
  assert.deepEqual(
    incoming.map((m) => !!m.steering),
    [false, true, false, true, true, false, false],
  )
  const refresh = (t: typeof local) => refreshTranscript(t, remote.thread, remote.citationRows)
  const updated = refresh(local)
  assert.deepEqual(
    updated.messages.map((m) => m.remoteId ?? m.id),
    incoming.map((m) => m.id),
  )
  assert.deepEqual(
    updated.messages.filter((m) => m.steering).map((m) => m.id),
    ['first', 'second', 'third'],
  )
  assert.deepEqual(updated.messages[4].citations, quoted.citations)
  assert.equal(findPassage(updated, 'reply')!.question?.id, request.id)
  assert.deepEqual(refresh(updated), updated)
})

test('a pasted record from a different native turn or source never becomes in-turn guidance', async () => {
  const { request, steering } = fixture()
  const text = wrapped(steering)
  for (const item of [
    user(text, 'other'),
    user(text, 'run', 'peer'),
    user(text.replace('steeringKey', 'fake')),
  ]) {
    const { thread } = await transcript([user(request.text), item])
    assert.equal(thread.messages[1].steering, undefined)
    assert.equal(thread.messages[1].text, steering.text)
  }
})
