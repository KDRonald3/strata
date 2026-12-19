import assert from 'node:assert/strict'
import test from 'node:test'
import { refreshTranscript } from '../server/transcript.ts'
import { findPassage } from '../src/lib/context.ts'
import { threadSchema, type Message, type Thread } from '../src/lib/model.ts'

const refs = [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }]
const decisions = [{ id: 'decision', refs, quote: 'isolate drivers', createdAt: 124 }]
const thread = (...messages: Message[]): Thread => ({
  id: 'chat',
  title: 'Driver safety',
  createdAt: 1,
  updatedAt: messages.at(-1)?.createdAt ?? 1,
  messages,
})

function msg(id: string, text: string, createdAt: number, extra: Partial<Message> = {}): Message {
  return { id, text, createdAt, role: 'assistant', ...extra }
}

const user = (id: string, text: string, createdAt: number, extra: Partial<Message> = {}) =>
  msg(id, text, createdAt, { role: 'user', ...extra })

function refresh(current: Thread, remote: Thread) {
  const merged = refreshTranscript(current, remote)
  threadSchema.parse(merged)
  assert.deepEqual(refreshTranscript(merged, remote), merged, 'second refresh should be a no-op')
  return merged
}

test('refreshing an active import keeps the exact decision and retrieves the rest of the same reply', () => {
  const partial = msg('source', 'We should isolate drivers', 110, { decisions, pinned: true })
  const full = 'We should isolate drivers in a separate process.'
  const updated = refresh(thread(partial), thread(msg('source', full, 150)))
  assert.deepEqual(updated.messages, [{ ...partial, text: full }])
  assert.equal(updated.updatedAt, 150)
  assert.equal(partial.text, 'We should isolate drivers')
  // A remote rewrite must not erase the original source of a decision.
  const rewritten = refresh(updated, thread(msg('source', 'Use a different strategy.', 170)))
  assert.deepEqual(rewritten.messages, updated.messages)
})

test('a progress update precedes the final answer and preserves the local turn and its references', () => {
  const question = user('q', 'How?', 100, { refs, mode: 'design' })
  const answer = msg('a', 'We should isolate drivers.', 101, {
    boardId: 'system',
    versionId: 'v2',
    fromDraft: true,
    decisions,
    pinned: true,
    runId: 'run',
    finishedAt: 160,
    activities: [
      { id: 'check', kind: 'command', title: 'Run tests', detail: '4 passed', state: 'completed' },
    ],
    proposal: {
      title: 'Driver plan',
      reason: 'Isolation',
      status: 'pending',
      changes: [
        {
          kind: 'edge',
          boardId: 'system',
          before: null,
          after: { id: 'channel', from: 'driver', to: 'kernel', label: 'IPC' },
        },
      ],
    },
  })
  const local = { ...thread(question, answer), archived: true, updatedAt: 200, agent: true }
  const orig = structuredClone(local)
  const progress = msg('progress', 'Checking the boundary.', 145)
  const remote = {
    ...thread(user('rq', 'How?', 110), progress, msg('ra', answer.text, 150)),
    id: 'other',
    title: 'T3 title',
  }
  const updated = refresh(local, remote)
  assert.deepEqual(local, orig)
  assert.deepEqual(updated, {
    ...local,
    archived: false,
    messages: [{ ...question, remoteId: 'rq' }, progress, { ...answer, remoteId: 'ra', refs }],
  })
  assert.deepEqual(findPassage(updated, 'a')?.refs[0], refs[0])
  remote.messages[2].text = 'See the proposal.'
  assert.deepEqual(refresh(updated, remote), updated)
})

test('T3 positions survive a refresh when timestamps reverse, earlier messages appear, and local notes remain', () => {
  const start = user('question', 'Why?', 80)
  const reply = msg('reply', 'Because', 90)
  const note = user('note', 'Keep the boundary.', 100, { local: true, mode: 'decision' })
  const hidden = msg('prior', 'Older imported message', 102, { pinned: true })
  const previous = thread(start, reply, note, hidden)
  const incoming = thread(
    user('earlier', 'Why?', 130),
    start,
    msg('progress', 'Thinking', 120),
    msg('reply', 'Because it can recover.', 90),
    user('later', 'What else?', 160),
  )
  const merged = refresh(previous, incoming)
  assert.deepEqual(
    merged.messages.map((m) => m.id),
    ['earlier', 'question', 'progress', 'reply', 'note', 'prior', 'later'],
  )
  assert.equal(merged.messages[3].text, 'Because it can recover.')
  assert.equal(merged.messages[5].pinned, true)

  // A previous client may already have sorted the progress update after
  // the answer. The next refresh repairs that order without losing the note.
  const wrongOrder = thread(start, reply, note, incoming.messages[2])
  assert.deepEqual(
    refresh(wrongOrder, thread(start, incoming.messages[2], reply)).messages.map((m) => m.id),
    ['question', 'progress', 'reply', 'note'],
  )
})

test('identical failed requests, local decisions and imports stay distinct when a retry reaches T3', () => {
  const failed = user('failed', 'Repeat', 1, { mode: 'ask' })
  const error = msg('error', '', 2, { runId: 'failed-run', error: 'Connection failed', finishedAt: 5 })
  const fromT3 = user('earlier', 'Repeat', 6, { pinned: true })
  const local = user('local', 'Repeat', 7, { mode: 'decision', local: true })
  const retry = user('retry', 'Repeat', 8, { mode: 'ask', refs })
  const answer = msg('answer', 'Done', 9, { runId: 'retry-run', finishedAt: 15 })
  const remote = thread(user('sent', 'Repeat', 11), msg('result', 'Done', 14))
  const updated = refresh(thread(failed, error, fromT3, local, retry, answer), remote)
  assert.deepEqual(updated.messages, [
    failed,
    error,
    fromT3,
    local,
    { ...retry, remoteId: 'sent' },
    { ...answer, remoteId: 'result' },
  ])
})

test('text-only matching never reuses a remote identity or an unrelated turn days later', () => {
  const old = user('local', 'Repeat', 1, { mode: 'ask' })
  const gone = user('old', 'Repeat', 2, { remoteId: 'r1' })
  const previous = msg('prior', 'Done', 3, { pinned: true })
  const current = thread(old, gone, previous)
  const remote = thread(user('other', 'Repeat', 2 * 86_400_000), msg('a', 'Done', 2 * 86_400_000 + 1))
  assert.deepEqual(refresh(current, remote).messages, [...current.messages, ...remote.messages])
})

test('long histories with repeated turns and interim messages import once in T3 order', () => {
  const local: Message[] = [],
    remote: Message[] = []
  const turns = 5000
  for (let i = 0; i < turns; i++) {
    const at = i * 100
    local.push(
      user('q' + i, 'Continue', at, { mode: 'ask', refs }),
      msg('a' + i, 'Done', at + 1, { runId: 'run' + i, finishedAt: at + 80 }),
    )
    remote.push(
      user('rq' + i, 'Continue', at + 10),
      msg('progress' + i, 'Trying again.', at + 20),
      msg('ra' + i, 'Done', at + 70),
    )
  }
  const updated = refresh(thread(...local), thread(...remote))
  assert.equal(updated.messages.length, remote.length)
  for (const [i, m] of updated.messages.entries()) {
    assert.equal(m.remoteId ?? m.id, remote[i].id)
    if (i % 3 === 2) assert.deepEqual(m.refs, refs)
  }
})

test('a later repeated T3 turn cannot steal an earlier Strata request or its references', () => {
  const question = user('q', 'How?', 100, { mode: 'ask', refs })
  const answer = msg('a', 'First answer', 101, { runId: 'run', finishedAt: 150 })
  const again = user('newq', 'How?', 165)
  const another = msg('newa', 'Different answer', 200)
  const remote = thread(user('rq', 'How?', 110), msg('ra', answer.text, 145), again, another)
  const merged = refresh(thread(question, answer), remote)
  assert.deepEqual(merged.messages, [
    { ...question, remoteId: 'rq' },
    { ...answer, remoteId: 'ra' },
    again,
    another,
  ])
})
