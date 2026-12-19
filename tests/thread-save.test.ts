import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { produce } from 'immer'
import { Storage } from '../server/storage.ts'
import { blankProject, exampleProject, newThread } from '../src/lib/example.ts'
import { maxRequestBytes } from '../src/lib/limits.ts'
import { uid, type Decision, type Job, type Message, type Workspace } from '../src/lib/model.ts'
import {
  applyJobResult,
  applyThreadUpdate,
  completedJobSchema,
  threadSave,
  threadUpdateSchema,
} from '../src/lib/thread-save.ts'

const base: Workspace = { schema: 1, projects: [exampleProject(), blankProject('Second')] }
const project = base.projects[0]
const first = project.threads[0]
const message = first.messages[1]
const choice: Decision = {
  id: 'reason',
  quote: 'Keep the core small.',
  refs: [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }],
  createdAt: 5,
}
const request: Message = {
  id: 'request',
  role: 'user',
  mode: 'ask',
  text: 'Show me the boundary.',
  createdAt: 7,
}
const pending: Message = { id: 'pending', role: 'assistant', runId: 'run', text: '', createdAt: 8 }
const local: Message = { ...request, mode: 'decision', local: true, decisions: [choice] }

function roundTrip(before: Workspace, next: Workspace) {
  const edit = threadSave(before, next)!
  assert(edit)
  const update = threadUpdateSchema.parse(JSON.parse(JSON.stringify(edit.thread)))
  const result = applyThreadUpdate(before, edit.projectId, update)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(next)))
  assert.equal(result.projects[1], before.projects[1])
  assert.equal(result.projects[0].boards, before.projects[0].boards)
  assert.equal(result.projects[0].versions, before.projects[0].versions)
  assert.equal(result.projects[0].threads.at(-1), before.projects[0].threads.at(-1))
  return edit.thread
}

test('a new discussion, its first title, later messages and a local decision round-trip without prior history', () => {
  for (const messages of [[], [local], [request, pending]]) {
    const thread = { ...newThread(), messages }
    const added = produce(base, (w) => {
      w.projects[0].threads.unshift(thread)
    })
    assert.deepEqual(roundTrip(base, added), { kind: 'create', thread })
    if (messages.length) continue
    const sent = produce(added, (w) => {
      const t = w.projects[0].threads[0]
      t.title = request.text
      t.messages.push(request, pending)
      t.updatedAt++
    })
    const append = roundTrip(added, sent)
    assert.equal(append.kind, 'append')
    assert.equal(append.after, null)
    assert.equal(append.title, request.text)
  }
  for (const messages of [[local], [request, pending]]) {
    const sent = produce(base, (w) => {
      const t = w.projects[0].threads[0]
      t.messages.push(...messages)
      t.updatedAt++
    })
    const edit = roundTrip(base, sent)
    assert.equal(edit.kind, 'append')
    assert.equal(edit.after, first.messages.at(-1)?.id)
    assert.deepEqual(edit.messages, messages)
  }
})

test('pin and single-decision edits never transmit a long reply, its previous decisions, or command output', () => {
  const big = produce(base, (w) => {
    const m = w.projects[0].threads[0].messages[1]
    m.text = 'A'.repeat(500_000)
    m.activities = [
      { id: 'test', kind: 'command', state: 'completed', title: 'Trial', detail: 'B'.repeat(500_000) },
    ]
    m.decisions = [{ ...choice, id: 'other', quote: 'C'.repeat(90_000) }]
  })
  const pinned = produce(big, (w) => {
    w.projects[0].threads[0].messages[1].pinned = true
  })
  const kept = produce(pinned, (w) => {
    w.projects[0].threads[0].messages[1].decisions!.push(choice)
  })
  const removed = produce(kept, (w) => {
    w.projects[0].threads[0].messages[1].decisions!.shift()
  })
  const target = { id: first.id, messageId: message.id }
  assert.deepEqual(roundTrip(big, pinned), { kind: 'pin', ...target, pinned: true })
  assert.deepEqual(roundTrip(pinned, kept), { kind: 'keep', ...target, decision: choice })
  assert.deepEqual(roundTrip(kept, removed), { kind: 'remove', ...target, decisionId: 'other' })
})

test('mixed changes, edits to a reply, reordered threads and changed history all require a full save', () => {
  const changes: ((w: Workspace) => void)[] = [
    (w) => {
      w.projects.reverse()
    },
    (w) => {
      w.projects.pop()
    },
    (w) => {
      w.projects[1].name = 'Changed'
    },
    (w) => {
      w.projects[0].versions[0].name = 'Changed'
    },
    (w) => {
      w.projects[0].boards[0].title = 'Changed'
    },
    (w) => {
      w.projects[0].threads.reverse()
    },
    (w) => {
      w.projects[0].threads[1].title = 'Changed'
    },
    (w) => {
      w.projects[0].threads[0].title = 'Changed'
    },
    (w) => {
      w.projects[0].threads[0].messages.reverse()
    },
    (w) => {
      w.projects[0].threads[0].messages[0].pinned = true
    },
    (w) => {
      w.projects[0].threads[0].messages[1].text = 'Changed'
    },
    (w) => {
      w.projects[0].threads[0].messages[1].decisions = [choice]
    },
    (w) => {
      w.projects[0].threads[0].messages.push(request, pending)
    },
  ]
  const pinned = produce(base, (w) => {
    w.projects[0].threads[0].messages[1].pinned = true
  })
  for (const change of changes) assert.equal(threadSave(base, produce(pinned, change)), undefined)
  for (const messages of [
    [pending],
    [request],
    [request, pending, local],
    [request, { ...pending, text: 'Replacement' }],
  ]) {
    const changed = produce(base, (w) => {
      w.projects[0].threads[0].messages.push(...messages)
    })
    assert.equal(threadSave(base, changed), undefined)
  }
  assert.equal(threadSave(undefined, pinned), undefined)
  assert.equal(threadSave(base, base), undefined)
})

test('a terminal job updates exactly the placeholder and preserves concurrent pins, decisions and references', () => {
  const started = produce(base, (w) => {
    w.projects[0].threads[0].messages.push(request, { ...pending, pinned: true, decisions: [choice] })
  })
  for (const state of ['completed', 'stopped', 'failed'] as const) {
    const job: Job = {
      state,
      id: 'run',
      projectId: project.id,
      threadId: first.id,
      createdAt: 8,
      text: 'The result',
      model: 'model',
      activities: [{ kind: 'command', id: 'check', title: 'Trial', state: 'completed' }],
      ...(state === 'completed' && { proposal: first.messages[3].proposal }),
      ...(state === 'failed' && { error: 'Failed attempt' }),
    }
    const finishedAt = first.updatedAt + 1
    const next = applyJobResult(started, completedJobSchema.parse(job), finishedAt)
    const t = next.projects[0].threads[0]
    const reply = t.messages.at(-1)!
    assert.equal(t.updatedAt, finishedAt)
    assert.equal(t.messages.at(-2), request)
    assert.equal(reply.finishedAt, finishedAt)
    assert.equal(reply.pinned, true)
    assert.deepEqual(reply.decisions, [choice])
    assert.equal(reply.model, job.model)
    assert.deepEqual(reply.activities, job.activities)
    assert.deepEqual(reply.proposal, job.proposal)
    assert.equal(reply.text, job.text)
    assert.equal(reply.stopped, state === 'stopped' ? true : undefined)
    assert.equal(reply.error, job.error)
    assert.equal(applyJobResult(next, { ...job, text: 'Other' }, finishedAt + 1), next)
    assert.equal(applyJobResult(started, { ...job, id: 'absent' }, finishedAt), started)
    assert.equal(applyJobResult(started, { ...job, state: 'running' }, finishedAt), started)
  }
})

test('an incremental pin must still fit a full UTF-8 workspace save and fail atomically when it does not', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'strata-thread-size-'))
  const store = new Storage(folder)
  t.after(() => {
    store.close()
    rmSync(folder, { recursive: true, force: true })
  })
  const project = blankProject('Large')
  const w: Workspace = { schema: 1, projects: [project] }
  const log = { id: 'test', kind: 'command', title: 'Output', state: 'completed', detail: '' } as const
  const activity = { ...log, detail: '' }
  project.threads[0].messages.push({ ...request, activities: [activity] })
  const envelope = { workspace: w, revision: Number.MAX_SAFE_INTEGER, client: uid() }
  const size = Buffer.byteLength(JSON.stringify(envelope))
  activity.detail = '界'.repeat(Math.floor((maxRequestBytes - size) / 3))
  store.save(0, w)
  const next = applyThreadUpdate(w, project.id, {
    kind: 'pin',
    id: project.threads[0].id,
    messageId: request.id,
    pinned: true,
  })
  assert.throws(() => store.save(1, next, undefined, true), /64 MiB workspace limit/)
  assert.equal(store.revision, 1)
  assert.equal(store.workspace, w)
  assert.equal(store.db.prepare('SELECT rev FROM workspace').get()?.rev, 1)
})
