import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inquiryRecord } from '../server/t3-runner.ts'
import { refreshTranscript } from '../server/transcript.ts'
import { referenceLine } from '../server/version-context.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { embeddingDocuments, projectEntries } from '../src/lib/documents.ts'
import { blankProject, newThread } from '../src/lib/example.ts'
import type { Activity, Block, Consultation, ImageAsset, Message, Workspace } from '../src/lib/model.ts'
import {
  backup,
  backupDependencies,
  readProjectArchive,
  restoreBackup,
  restoreProjects,
} from '../src/lib/portable.ts'
import { SearchIndex } from '../src/lib/search.ts'

function fixture() {
  const child = blankProject('Microkernel')
  const parent = blankProject('Aster OS')
  const workspace: Workspace = { schema: 1, projects: [parent, child] }
  const component = (id: string): Block => ({
    id,
    title: id,
    body: '',
    kind: 'component',
    color: 'mint',
    glyph: 'chip',
    x: 0,
    y: 0,
    width: 200,
    height: 80,
  })
  child.boards[0].blocks = [component('Scheduler'), component('IPC')]
  child.versions.push({
    id: 'v1',
    name: 'First',
    parentId: null,
    createdAt: 1,
    note: '',
    boards: child.boards,
  })
  parent.boards[0].blocks = [{ ...component('Kernel'), projectLink: projectPin(child, 'v1') }]
  // IDs need only be unique within one project.
  const chat = child.threads[0],
    agent = parent.threads[0]
  chat.id = agent.id = 'discussion'
  chat.title = 'IPC boundary'
  agent.title = 'Platform contracts'
  agent.agent = true
  agent.canvasAccess = 'grant'
  const toParent: Consultation = {
    direction: 'toParent',
    exchangeId: 'request',
    projectId: parent.id,
    projectName: parent.name,
    threadId: agent.id,
    threadTitle: agent.title,
  }
  const fromChild: Consultation = {
    direction: 'fromChild',
    exchangeId: 'request',
    projectId: child.id,
    projectName: child.name,
    threadId: chat.id,
    threadTitle: chat.title,
  }
  const activity: Activity = {
    id: 'ask',
    kind: 'agent',
    title: 'Asked parent',
    consultation: toParent,
    state: 'completed',
    detail: 'Where is the boundary?\nUse a revocable capability.',
  }
  return { parent, child, workspace, chat, agent, toParent, fromChild, activity }
}

function turn(consultation: Consultation, prefix = 'local'): [Message, Message] {
  return [
    { id: prefix + '-q', role: 'user', text: 'May I?', createdAt: 10, mode: 'ask', consultation },
    {
      id: prefix + '-a',
      role: 'assistant',
      text: 'Yes.',
      createdAt: 11,
      finishedAt: 50,
      runId: 'run',
      consultation,
    },
  ]
}

test('a local consultation stays together and never absorbs a native child turn with identical wording', () => {
  const { chat, toParent } = fixture()
  chat.messages = turn(toParent)
  const remote = newThread('Native')
  remote.messages = [
    { id: 'q', role: 'user', text: 'May I?', createdAt: 20 },
    { id: 'a', role: 'assistant', text: 'Yes.', createdAt: 30 },
  ]
  const merged = refreshTranscript(chat, remote, new Map())
  assert.deepEqual(merged.messages, [...chat.messages, ...remote.messages])
  assert.deepEqual(refreshTranscript(merged, remote, new Map()), merged)
})

test('refresh attaches both sides to the right parent turn despite a closer duplicate and a progress message', () => {
  const { agent, fromChild } = fixture()
  const [request, answer] = turn(fromChild)
  agent.messages = [request, answer]
  const rows = new Map([['pq', referenceLine(inquiryRecord(fromChild))]])
  const text = request.text
  const remote = newThread('Native')
  remote.messages = [
    { id: 'q', role: 'user', text, createdAt: 10 },
    { id: 'a', role: 'assistant', text: answer.text, createdAt: 50 },
    { id: 'pq', role: 'user', text, createdAt: 100 },
    { id: 'status', role: 'assistant', text: 'Checking.', createdAt: 110 },
    { id: 'pa', role: 'assistant', text: answer.text, createdAt: 140 },
  ]
  const merged = refreshTranscript(agent, remote, rows)
  assert.deepEqual(merged.messages, [
    ...remote.messages.slice(0, 2),
    { ...request, remoteId: 'pq' },
    remote.messages[3],
    { ...answer, remoteId: 'pa' },
  ])
  remote.messages[2].text = 'A later T3 summary'
  assert.deepEqual(refreshTranscript(merged, remote, rows), merged)
})

test('a bundled restore relinks both directions, including automated contacts, without restoring access', () => {
  const { parent, child, workspace, chat, agent, toParent, fromChild, activity } = fixture()
  agent.messages = [...turn(fromChild), ...turn({ ...fromChild, exchangeId: 'automated' }, 'auto')]
  chat.messages = [
    ...turn(toParent),
    {
      id: 'task',
      role: 'assistant',
      text: 'I checked.',
      createdAt: 60,
      activities: [{ ...activity, consultation: { ...toParent, exchangeId: 'automated' } }],
    },
  ]
  const raw = backup(parent, workspace)
  assert.equal(JSON.parse(raw).schema, 7)
  assert.equal(JSON.parse(raw).images, undefined)
  const [os, kernel] = restoreProjects(raw)
  const restoredAgent = os.threads[0],
    restoredChat = kernel.threads[0]
  assert.equal(restoredAgent.canvasAccess, undefined)
  assert.notEqual(restoredAgent.id, agent.id)
  assert.notEqual(restoredAgent.id, restoredChat.id)
  assert.notEqual(kernel.id, child.id)
  const exchangeId = restoredAgent.messages[0].consultation!.exchangeId
  assert.notEqual(exchangeId, fromChild.exchangeId)
  for (const message of restoredChat.messages.slice(0, 2)) {
    assert.deepEqual(message.consultation, {
      ...toParent,
      exchangeId,
      projectId: os.id,
      threadId: restoredAgent.id,
    })
    assert.equal(message.runId, undefined)
  }
  for (const message of restoredAgent.messages.slice(0, 2))
    assert.deepEqual(message.consultation, {
      ...fromChild,
      exchangeId,
      projectId: kernel.id,
      threadId: restoredChat.id,
    })
  const automatic = restoredChat.messages[2].activities![0].consultation!
  assert.notEqual(automatic.exchangeId, exchangeId)
  assert.equal(automatic.exchangeId, restoredAgent.messages[3].consultation!.exchangeId)
  assert.equal(automatic.projectId, os.id)
  assert.equal(automatic.threadId, restoredAgent.id)
  assert.equal(agent.canvasAccess, 'grant')
  assert.equal(toParent.projectId, parent.id)
})

test('a standalone child backup omits private parent data and cannot reopen the live parent on restore', () => {
  const { child, workspace, chat, agent, toParent } = fixture()
  chat.messages = turn(toParent)
  agent.messages = [{ id: 'other', role: 'user', text: 'Unrelated parent secret', createdAt: 1 }]
  assert.deepEqual(backupDependencies(child, workspace), [])
  const raw = backup(child, workspace)
  assert.doesNotMatch(raw, /Unrelated parent secret/)
  const copy = restoreBackup(raw)
  const [question, answer] = copy.threads[0].messages
  const link = answer.consultation!
  assert.deepEqual(question.consultation, link)
  assert.equal(link.projectName, toParent.projectName)
  assert.equal(link.threadTitle, toParent.threadTitle)
  assert.notEqual(link.projectId, toParent.projectId)
  assert.notEqual(link.threadId, toParent.threadId)
  assert.notEqual(link.threadId, copy.threads[0].id)
})

test('automated contacts require a compatible reader, including when inline images are present', () => {
  const { child, chat, activity } = fixture()
  const image: ImageAsset = {
    id: 'a'.repeat(64),
    name: 'design.png',
    mimeType: 'image/png',
    sizeBytes: 3,
    width: 1,
    height: 1,
  }
  chat.messages = [
    { id: 'q', role: 'user', text: 'Review', createdAt: 1, images: [image] },
    { id: 'a', role: 'assistant', text: 'OK', createdAt: 2, activities: [activity] },
  ]
  const raw = backup(child, undefined, { [image.id]: 'AAAA' })
  const data = JSON.parse(raw)
  assert.equal(data.schema, 7)
  const restored = readProjectArchive(raw)
  assert.deepEqual([...restored.images], [[image, 'AAAA']])
  assert.equal(restored.projects[0].threads[0].messages[1].activities?.[0].detail, activity.detail)
  delete data.images
  assert.throws(() => readProjectArchive(JSON.stringify(data)), /Missing or incomplete/)
})

test('search keeps native and parent references distinct and indexes parent replies without private command output', () => {
  const { child, chat, toParent, activity, agent, parent, fromChild } = fixture()
  const [request, reply] = turn(toParent)
  const refs = child.boards[0].blocks.map((b) => ({
    boardId: child.boards[0].id,
    blockId: b.id,
    title: b.title,
  }))
  assert.equal(refs.length, 2)
  request.refs = [refs[1]]
  chat.messages = [
    { id: 'native', role: 'user', text: 'Review', createdAt: 1, refs: [refs[0]] },
    request,
    reply,
    {
      id: 'answer',
      role: 'assistant',
      text: 'Reviewed.',
      createdAt: 60,
      activities: [
        activity,
        {
          id: 'other',
          kind: 'command',
          title: 'Run checks',
          state: 'completed',
          detail: 'Private tool output',
        },
      ],
    },
  ]
  agent.messages = turn(fromChild)
  const records = projectEntries(child).filter((entry) => entry.kind === 'message')
  const index = new SearchIndex(records)
  assert.equal(records[2].itemId, refs[1].blockId)
  assert.equal(records[3].itemId, refs[0].blockId)
  assert.equal(records[2].title, parent.name)
  assert.equal(projectEntries(parent).find((d) => d.messageId === 'local-q')?.title, child.name)
  assert.ok(records[2].keywords?.includes(agent.title))
  assert.ok(records[3].keywords?.includes(parent.name))
  assert.equal(index.search('"revocable capability"')[0].doc.messageId, 'answer')
  assert.deepEqual(index.search('"Private tool output"'), [])
  const embedded = embeddingDocuments({ schema: 1, projects: [child] })
  const passage = embedded.find((doc) => doc.text.includes('revocable capability'))!
  assert.ok(passage.text.includes(agent.title))
  assert.ok(passage.text.includes(parent.name))
  assert.ok(!embedded.some((doc) => doc.text.includes('Private tool output')))
})
