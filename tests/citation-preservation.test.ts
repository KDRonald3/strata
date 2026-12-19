import assert from 'node:assert/strict'
import { test } from 'node:test'
import { produce } from 'immer'
import { embeddingDocuments, projectEntries } from '../src/lib/documents.ts'
import {
  confirmDraft,
  emptyDraft,
  hasDraft,
  loadDrafts,
  storeDraft,
  submissionStatus,
} from '../src/lib/drafts.ts'
import { blankProject, newThread } from '../src/lib/example.ts'
import { mergeWorkspace } from '../src/lib/merge.ts'
import type { Citation, Message, Workspace } from '../src/lib/model.ts'
import { backup, restoreBackup, toMarkdown } from '../src/lib/portable.ts'
import { SearchIndex } from '../src/lib/search.ts'
import { applyThreadUpdate, threadSave, threadUpdateSchema } from '../src/lib/thread-save.ts'

function fixture() {
  const p = blankProject('Architecture')
  const t = p.threads[0]
  const source = newThread('Interrupt delivery')
  source.agent = true
  source.archived = true
  const quote = 'Receive a notification\nfrom the interrupt controller.'
  const answer: Message = { id: 'answer', role: 'assistant', text: 'First. ' + quote, createdAt: 1 }
  source.messages.push(answer)
  p.threads.push(source)
  const citation: Citation = {
    threadId: source.id,
    messageId: answer.id,
    quote,
    start: 7,
    end: 7 + quote.length,
  }
  const reply: Message = {
    id: 'reply',
    role: 'user',
    text: 'Does that differ for a timer?',
    mode: 'ask',
    citations: [citation],
    createdAt: 2,
  }
  const workspace: Workspace = { schema: 1, projects: [p] }
  return { workspace, p, t, source, citation, reply }
}

function commentOnly() {
  const data = fixture()
  const { source, reply, citation } = data
  source.messages.push({ id: 'next', role: 'assistant', text: 'Notify the driver.', createdAt: 2 })
  reply.text = ''
  reply.citations = [
    { ...citation, position: 0, comment: 'Keep the priority ceiling.\nWhat if another device is waiting?' },
    {
      threadId: source.id,
      messageId: 'next',
      quote: 'Notify the driver.',
      position: 0,
      comment: 'Use a dedicated mailbox instead.',
    },
  ]
  return data
}

function temporaryStorage(): Storage {
  return {
    get length() {
      return Object.keys(this).length
    },
    getItem(key) {
      return this[key] ?? null
    },
    setItem(key, value) {
      this[key] = value
    },
    removeItem(key) {
      delete this[key]
    },
    clear() {},
    key() {
      return null
    },
  }
}

test('a quote alone keeps a draft, survives reload and clears only after the correct submission', () => {
  const { workspace, p, t, citation, reply } = fixture()
  const storage = temporaryStorage()
  const key = p.id + '/' + t.id
  const draft = { ...emptyDraft, citations: [citation] }
  assert.equal(hasDraft(draft), true)
  storeDraft(key, draft, storage)
  assert.deepEqual(loadDrafts(workspace, storage)[key], draft)
  storeDraft(key, emptyDraft, storage)
  assert.deepEqual(loadDrafts(workspace, storage), {})
  const typed = { ...draft, text: reply.text }
  storeDraft(key, { ...typed, submitting: reply.id }, storage)
  confirmDraft(key, 'different', storage)
  assert.deepEqual(loadDrafts(workspace, storage)[key], typed)
  t.messages.push(reply)
  assert.deepEqual(loadDrafts(workspace, storage), {})
})

test('editing the second comment survives reload and a stale submit without moving the first', () => {
  const { workspace, p, t, reply } = commentOnly()
  const storage = temporaryStorage()
  const key = p.id + '/' + t.id
  const draft = { ...emptyDraft, citations: reply.citations! }
  storeDraft(key, { ...draft, submitting: reply.id }, storage)
  const recovered = loadDrafts(workspace, storage)[key]
  assert.deepEqual(recovered, draft)
  recovered.citations![1].comment = 'Batch the notifications.'
  storeDraft(key, recovered, storage)
  confirmDraft(key, reply.id, storage)
  const restored = loadDrafts(workspace, storage)[key]
  assert.equal(restored.text, '')
  assert.deepEqual(restored.citations, [
    draft.citations[0],
    { ...draft.citations[1], comment: 'Batch the notifications.' },
  ])
})

test('a lost follow-up receipt clears only the submitted draft on its original discussion', () => {
  const { workspace, p, t, source, reply } = commentOnly()
  const storage = temporaryStorage()
  const key = p.id + '/' + t.id
  const other = p.id + '/' + source.id
  const draft = { ...emptyDraft, citations: reply.citations! }
  const submitting = { ...draft, submitting: reply.id }
  const queued = {
    ...draft,
    id: reply.id,
    projectId: p.id,
    threadId: t.id,
    boardId: p.boards[0].id,
    mode: 'ask' as const,
    createdAt: 1,
  }
  const job = {
    id: 'run',
    projectId: p.id,
    threadId: t.id,
    state: 'running' as const,
    text: '',
    createdAt: 1,
    activities: [],
    steers: [{ ...reply, mode: undefined, steering: true }],
  }
  for (const live of [{ jobs: [], queue: [queued] }, { jobs: [job] }, { jobs: [] }]) {
    if (!live.queue && !live.jobs.length) t.messages.push(reply)
    storeDraft(key, submitting, storage)
    storeDraft(other, submitting, storage)
    assert.equal(submissionStatus(workspace, key, reply.id, live), live.queue ? 'queued' : 'sent')
    assert.deepEqual(loadDrafts(workspace, storage, live), { [other]: draft })
    assert.equal(storage.getItem('strata.compose/' + key), null)
    const edited = { ...draft, text: 'A newer thought.' }
    storeDraft(key, edited, storage)
    confirmDraft(key, reply.id, storage, emptyDraft)
    assert.deepEqual(loadDrafts(workspace, storage, live)[key], edited)
  }
  const canvas = p.id + '/canvas/' + p.boards[0].id
  storeDraft(canvas, submitting, storage)
  assert.equal(loadDrafts(workspace, storage)[canvas], undefined)
})

test('an interrupted queue edit recovers its original canvas only after removal', () => {
  const { workspace, p, t, reply } = commentOnly()
  const storage = temporaryStorage()
  const key = p.id + '/' + t.id
  const boardId = p.boards[0].id
  const draft = {
    ...emptyDraft,
    queuedBoardId: boardId,
    mode: 'delegate' as const,
    citations: reply.citations,
  }
  const queued = {
    id: reply.id,
    projectId: p.id,
    threadId: t.id,
    boardId,
    mode: 'edit' as const,
    delegate: true,
    text: '',
    citations: reply.citations,
    refs: [],
    createdAt: 1,
  }
  storeDraft(key, { ...draft, submitting: reply.id }, storage)
  assert.deepEqual(loadDrafts(workspace, storage, { jobs: [], queue: [queued] }), {})
  storeDraft(key, { ...draft, submitting: reply.id }, storage)
  assert.deepEqual(loadDrafts(workspace, storage, { jobs: [], queue: [] })[key], draft)
  const edited = { ...draft, text: 'Include a timeout.' }
  storeDraft(key, edited, storage)
  confirmDraft(key, reply.id, storage, draft)
  assert.deepEqual(loadDrafts(workspace, storage)[key], edited)
})

test('backup remaps citations to their own archived and active replies without sharing chat in Markdown', () => {
  const { p, t, source, reply, citation } = fixture()
  assert.equal(JSON.parse(backup(p)).schema, 1)
  t.messages.push({ id: 'answer', role: 'assistant', text: 'Local timer', createdAt: 1 })
  reply.citations!.push({ threadId: t.id, messageId: 'answer', quote: 'Local timer' })
  t.messages.push(reply)
  const raw = backup(p)
  assert.equal(JSON.parse(raw).schema, 4)
  const copy = restoreBackup(raw)
  const [local, other] = copy.threads
  assert.notEqual(other.id, source.id)
  assert.notEqual(local.id, t.id)
  assert.equal(other.archived, true)
  assert.deepEqual(local.messages[1].citations, [
    { ...citation, threadId: other.id },
    { threadId: local.id, messageId: 'answer', quote: 'Local timer' },
  ])
  assert.equal(citation.threadId, source.id)
  assert.doesNotMatch(toMarkdown(copy), /interrupt controller|Local timer|Does that differ/)
})

test('a commented backup preserves each comment, source and inline placement across a project restore', () => {
  const { p, t, reply } = commentOnly()
  reply.text = 'Check both cases.'
  reply.citations![1].position = reply.text.length
  t.messages.push(reply)
  const raw = backup(p)
  assert.equal(JSON.parse(raw).schema, 5)
  const copy = restoreBackup(raw)
  const [local, source] = copy.threads
  assert.deepEqual(
    local.messages[0].citations,
    reply.citations!.map((c) => ({ ...c, threadId: source.id })),
  )
  assert.doesNotMatch(toMarkdown(copy), /priority ceiling|dedicated mailbox/)
})

test('incremental updates and concurrent pins preserve both commented quotes without a general prompt', () => {
  const { workspace, p, t, reply } = commentOnly()
  const next = produce(workspace, (w) => {
    w.projects[0].threads[0].messages.push(reply, {
      id: 'pending',
      runId: 'run',
      role: 'assistant',
      text: '',
      createdAt: 3,
    })
  })
  const edit = threadSave(workspace, next)!
  assert.equal(edit.thread.kind, 'append')
  assert.equal(edit.thread.id, t.id)
  const invalid = {
    ...edit.thread,
    messages: [reply, { ...edit.thread.messages[1], citations: reply.citations }],
  }
  assert.equal(threadUpdateSchema.safeParse(invalid).success, false)
  const update = threadUpdateSchema.parse(JSON.parse(JSON.stringify(edit.thread)))
  const synced = applyThreadUpdate(workspace, p.id, update)
  assert.deepEqual(synced, next)
  const pinned = produce(workspace, (w) => {
    w.projects[0].threads[1].messages[0].pinned = true
  })
  const merged = mergeWorkspace(workspace, synced, pinned)
  assert.equal(merged.projects[0].threads[1].messages[0].pinned, true)
  assert.deepEqual(merged.projects[0].threads[0].messages[0], reply)
})

test('search finds the reply by its cited passage after the source changes', () => {
  const { workspace, p, t, source, reply } = fixture()
  t.messages.push(reply)
  source.messages[0].text = 'Revised explanation.'
  const [hit] = new SearchIndex(projectEntries(p)).search('"interrupt controller"')
  assert.equal(hit.doc.messageId, reply.id)
  assert.equal(hit.doc.threadId, t.id)
  assert.ok(hit.doc.body.startsWith(reply.text))
  const passage = embeddingDocuments(workspace).find((doc) => doc.id === hit.doc.id + '#0')
  assert.ok(passage?.text.includes('interrupt controller'))
})

test('search indexes each comment beside its quote when the general prompt is empty', () => {
  const { workspace, p, t, source, reply } = commentOnly()
  t.messages.push(reply)
  source.messages[0].text = 'Revised explanation.'
  const entries = projectEntries(p)
  const index = new SearchIndex(entries)
  const entry = entries.find((d) => d.messageId === reply.id)!
  assert.equal(
    entries.find((d) => d.kind === 'thread' && d.threadId === t.id)?.body,
    reply.citations![0].comment,
  )
  for (const phrase of ['priority ceiling', 'dedicated mailbox', 'interrupt controller']) {
    const [hit] = index.search('"' + phrase + '"', { filter: (d) => d.kind === 'message' })
    assert.equal(hit.doc.id, entry.id)
    assert.ok(hit.snippet.includes(phrase))
  }
  const passage = embeddingDocuments(workspace).find((doc) => doc.id === entry.id + '#0')
  for (const { quote, comment } of reply.citations!) {
    const pair = comment + '\n“' + quote + '”'
    assert.ok(entry.body.includes(pair))
    assert.ok(passage?.text.includes(pair))
  }
})
