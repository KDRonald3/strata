import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Api } from '../server/api.ts'
import { Storage } from '../server/storage.ts'
import { remoteT3, T3Mcp } from '../server/t3-mcp.ts'
import { changeProjectLink } from '../src/lib/component-projects.ts'
import { blankProject, exampleProject, newThread } from '../src/lib/example.ts'
import type { RemoteBinding } from '../src/lib/remote.ts'

const component = { projectId: 'os', boardId: 'system', blockId: 'kernel' }
const question = 'Who owns device interrupt routing?'
const parentAnswer = 'The kernel delivers notifications to a userspace driver.'
const childAnswer = 'I will keep the notification path inside the kernel.'
const parentTitle = 'System architect'
const unrelatedTitle = 'Release coordinator'

// Only the native T3 transport is simulated. Both discussions run through
// the HTTP API, run journal, prompt builder and saved workspace.
async function fixture(
  t: TestContext,
  {
    elevatedParent = false,
    agentTask = false,
    reducedChild = false,
    launch = false,
    relation = 'parent',
  } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), 'strata-parent-run-'))
  const original = process.env.STRATA_MODEL_DIR
  process.env.STRATA_MODEL_DIR = join(folder, 'no-model')
  const primary = remoteT3('https://fixture.tail000000.ts.net', randomUUID())!
  const os = { ...exampleProject(), id: component.projectId }
  const other = blankProject('Unrelated')
  other.threads[0].title = unrelatedTitle
  os.threads = [newThread('OS discussion', component.boardId)]
  const linked = changeProjectLink({ schema: 1, projects: [os, other] }, component, undefined, {
    kind: 'create',
    name: 'Microkernel',
    includeCanvas: true,
  })
  const kernel = linked.workspace.projects.find((p) => p.id === linked.link!.projectId)!
  let leaf = linked
  if (relation === 'ancestor' || relation === 'sibling') {
    const sibling = relation === 'sibling'
    leaf = changeProjectLink(
      linked.workspace,
      sibling
        ? { ...component, blockId: 'shell' }
        : { projectId: kernel.id, boardId: kernel.boards[0].id, blockId: 'interrupts' },
      undefined,
      { kind: 'create', name: sibling ? 'Shell' : 'Interrupts', includeCanvas: false },
    )
  }
  const workspace = structuredClone(leaf.workspace)
  const child = workspace.projects.find((p) => p.id === leaf.link!.projectId)!
  const [thread] = child.threads
  const peer = relation === 'same' || relation === 'sibling'
  const recipient = workspace.projects.find((p) => p.id === (peer ? kernel.id : os.id))!
  const boardId = peer ? recipient.boards.at(-1)!.id : component.boardId
  const architectThread = { ...newThread(parentTitle, boardId), agent: true, canvasAccess: 'parent-grant' }
  recipient.threads = recipient === child ? [thread, architectThread] : [architectThread]
  thread.agent = agentTask
  thread.messages = [
    { id: 'user', role: 'user', text: 'Ask the OS architect about IRQ routing.', mode: 'ask', createdAt: 1 },
    { id: 'reply', role: 'assistant', text: '', runId: 'consult', createdAt: 2 },
  ]
  const source: RemoteBinding = {
    threadId: 'native-child',
    instanceId: 'mock',
    environmentLabel: 'Primary',
    model: 'fixture',
    projectId: 'native-project',
    runtimeMode: reducedChild ? 'auto' : 'approval-required',
  }
  const parent: RemoteBinding = {
    ...source,
    threadId: 'native-parent',
    runtimeMode: elevatedParent ? 'auto' : source.runtimeMode,
  }
  const db = new Storage(folder, primary.environmentId)
  const revision = db.save(0, workspace)
  if (!launch) db.binding(child.id, thread.id, source)
  const middle = relation === 'ancestor' ? kernel : relation === 'sibling' ? os : undefined
  if (middle) db.binding(middle.id, middle.threads[0].id, { ...source, threadId: 'native-middle' })
  db.binding(recipient.id, architectThread.id, parent)
  db.binding(other.id, other.threads[0].id, { ...source, threadId: 'native-other' })
  db.close()

  t.mock.method(T3Mcp.prototype, 'discover', async () => ({
    ...primary,
    available: true,
    connected: true,
    access: 'auto',
  }))
  let finishChild!: () => void
  const childDone = new Promise<void>((resolve) => (finishChild = resolve))
  type Send = { threadId: string; message: string; outputSchema?: unknown }
  const sent: Send[] = []
  const hooks: Partial<Record<'preflight' | 'answer', () => Promise<void>>> = {}
  const finished = new Set<string>()
  t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Send) => {
    const { threadId } = args
    if (name === 't3_thread_send' || name === 't3_thread_launch') sent.push(args)
    if (name === 't3_thread_launch' && launch)
      return { ...source, runId: 'run-' + source.threadId, runtimeMode: 'approval-required' }
    assert.ok(threadId === source.threadId || threadId === parent.threadId, 'Unexpected T3 destination')
    const isChild = threadId === source.threadId
    const binding = isChild ? source : parent
    const runId = 'run-' + threadId
    if (name === 't3_thread_send') return { threadId, runId }
    if (name === 't3_thread_wait') {
      if (isChild) await childDone
      finished.add(threadId)
      return { threadId, runId, status: 'completed', timedOut: false }
    }
    if (name !== 't3_thread_read') throw new Error('Unexpected T3 call ' + name)
    if (!isChild) await hooks[finished.has(threadId) ? 'answer' : 'preflight']?.()
    const items = finished.has(threadId)
      ? [
          {
            position: 1,
            itemId: 'reply-' + threadId,
            sourceThreadId: threadId,
            runId,
            visibility: 'local',
            type: 'assistant_message',
            status: 'completed',
            text: isChild ? childAnswer : parentAnswer,
          },
        ]
      : []
    return {
      thread: {
        ...binding,
        ...(isChild && reducedChild && { runtimeMode: 'approval-required' }),
        providerInstanceId: binding.instanceId,
        status: 'idle',
        activeRunId: null,
        pendingRequestCount: 0,
        archived: false,
      },
      items,
      hasMore: false,
      nextPosition: items.length || null,
    }
  })
  const api = new Api(folder, undefined, primary)
  const server = createServer((req, res) => api.handle(req, res, req.url!))
  t.after(async () => {
    api.close()
    finishChild()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    if (original === undefined) delete process.env.STRATA_MODEL_DIR
    else process.env.STRATA_MODEL_DIR = original
    await rm(folder, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port + '/api/'
  async function post(path: string, body: unknown = {}) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(path !== 'agent/mcp' && { 'x-strata': '1' }) },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result).slice(0, 200))
    return result
  }
  await post('run', {
    revision,
    id: 'consult',
    mode: 'ask',
    viaEnvironmentId: primary.environmentId,
    boundThreadId: launch ? null : source.threadId,
    ...(launch && { target: source }),
    projectId: child.id,
    threadId: thread.id,
    boardId: child.boards[0].id,
  })
  assert.equal(sent[0]?.threadId, launch ? undefined : source.threadId)
  const key = /key="([0-9a-f]{32})"/.exec(sent[0].message)?.[1]
  assert.ok(key)
  let request = 0
  async function tool(name: string, args: object = {}) {
    const { result, error } = await post('agent/mcp', {
      jsonrpc: '2.0',
      id: ++request,
      method: 'tools/call',
      params: { name, arguments: { key, ...args } },
    })
    assert.equal(error, undefined)
    return result
  }
  async function architect() {
    const all = await tool('list_project_agents')
    assert.equal(JSON.parse(all.content[0].text).agents.length, middle ? 2 : 1)
    const directory = await tool('list_project_agents', { query: parentTitle })
    const text = directory.content[0].text
    assert.ok(!directory.isError, text)
    assert.ok(!text.includes(key) && !text.includes('native-') && !text.includes(unrelatedTitle))
    const { agents } = JSON.parse(text)
    assert.equal(agents.length, 1)
    const [{ agent, projectName, title, relation: found, distance }] = agents
    assert.equal(projectName, recipient.name)
    assert.equal(title, parentTitle)
    assert.equal(found, relation)
    assert.equal(distance, relation === 'same' ? 0 : relation === 'parent' ? 1 : 2)
    assert.ok(Number.isInteger(agent) && agent > 0)
    return agent
  }
  async function finish() {
    finishChild()
    const state = await post('state')
    assert.deepEqual(state.jobs, [])
    const saved = new Storage(folder, primary.environmentId)
    try {
      assert.deepEqual(saved.workspace, state.workspace)
      return saved.workspace
    } finally {
      saved.close()
    }
  }
  return {
    post,
    ask: (agent = 1) => tool('ask_project_agent', { agent, question }),
    tool,
    architect,
    finish,
    sent,
    key,
    workspace,
    child,
    os,
    recipient,
    architectThread,
    middle,
    revision,
    link: linked.link!,
    hooks,
  }
}

for (const relation of ['parent', 'ancestor', 'same', 'sibling']) {
  test(
    `Strata discovers an agent and saves a direct exchange in both discussions (${relation} project)`,
    { timeout: 5000 },
    async (t) => {
      const { sent, key, ask, tool, architect, finish, recipient, architectThread, child, middle, post } =
        await fixture(t, { relation })
      const { result } = await post('agent/mcp', { jsonrpc: '2.0', id: 0, method: 'tools/list' })
      for (const name of ['ask_project_agent', 'list_project_agents'])
        assert.ok(result.tools.some((entry: { name: string }) => entry.name === name))
      assert.ok(sent[0].message.includes(parentTitle))
      assert.ok(!sent[0].message.includes(unrelatedTitle))
      assert.ok(!sent[0].message.includes('native-parent'))
      const agent = await architect()
      assert.equal((await ask(999)).isError, true)
      const [reply, duplicate] = await Promise.all([ask(agent), ask(agent)])
      assert.ok(!reply.isError, reply.content[0].text)
      assert.deepEqual(JSON.parse(reply.content[0].text), {
        status: 'answered',
        agent,
        project: recipient.name,
        discussion: parentTitle,
        answer: parentAnswer,
      })
      assert.deepEqual(duplicate, reply)
      assert.deepEqual(await ask(agent), reply)
      if (relation === 'parent') assert.deepEqual(await tool('ask_parent_agent', { agent, question }), reply)
      assert.deepEqual(
        sent.map((s) => s.threadId),
        ['native-child', 'native-parent'],
      )
      assert.equal(sent[1].outputSchema, undefined)
      assert.ok(sent[1].message.includes(question))
      assert.ok(sent[1].message.includes('inquiryFrom'))
      assert.doesNotMatch(sent[1].message, /ask_project_agent|list_project_agents/)
      assert.ok(!sent[1].message.includes(key))
      assert.ok(!sent[1].message.includes('parent-grant'))
      const saved = await finish()
      const target = saved.projects.find((p) => p.id === recipient.id)!
      const destination = target.threads.find((t) => t.id === architectThread.id)!
      const source = saved.projects.find((p) => p.id === child.id)!
      const sender = source.threads.find((t) => t.id === child.threads[0].id)!
      assert.deepEqual(target.boards, recipient.boards)
      assert.deepEqual(source.boards, child.boards)
      assert.equal(destination.canvasAccess, 'parent-grant')
      assert.equal(sender.canvasAccess, undefined)
      const [request, response] = destination.messages
      assert.equal(destination.messages.length, 2)
      assert.equal(request.role, 'user')
      assert.equal(request.mode, 'ask')
      assert.ok(request.text.includes(question))
      assert.equal(request.boardId, architectThread.boardId)
      if (relation === 'same' || relation === 'sibling') assert.deepEqual(request.refs, [])
      else assert.equal(request.refs?.[0].blockId, component.blockId)
      if (middle) assert.deepEqual(saved.projects.find((p) => p.id === middle.id)!.threads[0].messages, [])
      assert.equal(request.consultation?.direction, 'fromChild')
      assert.equal(request.consultation.projectId, child.id)
      assert.equal(request.consultation.threadId, sender.id)
      assert.equal(response.text, parentAnswer)
      assert.deepEqual(response.consultation, request.consultation)
      assert.equal(response.edit, undefined)
      const answer = sender.messages.at(-1)!
      assert.equal(answer.text, childAnswer)
      const contacts = answer.activities?.filter((a) => a.consultation) ?? []
      assert.equal(contacts.length, 1)
      const [contact] = contacts
      assert.equal(contact.state, 'completed')
      assert.equal(contact.consultation?.direction, 'toParent')
      assert.equal(contact.consultation.projectId, recipient.id)
      assert.equal(contact.consultation.threadId, destination.id)
      assert.equal(contact.consultation.exchangeId, request.consultation.exchangeId)
      assert.ok(contact.detail?.includes(question))
      assert.ok(contact.detail?.includes(parentAnswer))
      assert.ok(!JSON.stringify(saved).includes(key))
      assert.equal((await tool('list_project_agents')).isError, true)
      assert.equal((await ask(agent)).isError, true)
      assert.equal(sent.length, 2)
    },
  )
}

test(
  'removing an intermediate link invalidates a discovered agent number during the turn',
  { timeout: 5000 },
  async (t) => {
    const { sent, ask, tool, architect, post, revision, workspace, link, finish, os } = await fixture(t, {
      relation: 'ancestor',
    })
    const agent = await architect()
    const unlinked = changeProjectLink(workspace, component, link, { kind: 'unlink' })
    await post('save', { workspace: unlinked.workspace, revision, client: 'editor' })
    const current = await tool('list_project_agents')
    assert.equal(JSON.parse(current.content[0].text).agents.length, 1)
    assert.ok(!current.content[0].text.includes(parentTitle))
    assert.equal((await ask(agent)).isError, true)
    const saved = await finish()
    assert.equal(sent.length, 1)
    assert.deepEqual(saved.projects.find((p) => p.id === os.id)!.threads[0].messages, [])
  },
)

test('a child agent cannot invoke a parent with broader computer access', { timeout: 5000 }, async (t) => {
  const { sent, ask, finish, os } = await fixture(t, { elevatedParent: true, agentTask: true })
  assert.ok(!sent[0].message.includes(parentTitle))
  assert.equal((await ask()).isError, true)
  const saved = await finish()
  assert.equal(sent.length, 1)
  assert.deepEqual(saved.projects.find((p) => p.id === os.id)!.threads[0].messages, [])
})

test(
  'a T3 permission reduction narrows both the directory and the active child tool',
  { timeout: 5000 },
  async (t) => {
    const { sent, ask, tool, finish } = await fixture(t, { reducedChild: true })
    assert.doesNotMatch(sent[0].message, /ask_project_agent|System architect/)
    assert.ok(!JSON.stringify(await tool('list_project_agents')).includes(parentTitle))
    assert.equal((await ask()).isError, true)
    await finish()
    assert.equal(sent.length, 1)
  },
)

test('a new discussion can only contact agents within its confirmed launch permissions', async (t) => {
  const { sent, ask, tool, finish } = await fixture(t, { launch: true, reducedChild: true })
  assert.match(sent[0].message, /System architect/)
  assert.deepEqual(JSON.parse((await tool('list_project_agents')).content[0].text).agents, [])
  assert.equal((await ask()).isError, true)
  await finish()
  assert.equal(sent.length, 1)
})

for (const [stage, title] of [
  ['preflight', 'unlinking while T3 checks the destination prevents the send'],
  ['answer', 'unlinking after dispatch keeps the late reply in the parent only'],
] as const) {
  test(title, { timeout: 5000 }, async (t) => {
    const { sent, ask, post, link, finish, hooks, child, os } = await fixture(t, { agentTask: true })
    let removed = false
    hooks[stage] = async () => {
      const { workspace, revision } = await post('state')
      const unlinked = changeProjectLink(workspace, component, link, { kind: 'unlink' })
      await post('save', { workspace: unlinked.workspace, revision, client: 'editor' })
      removed = true
    }
    const result = await ask()
    assert.equal(result.isError, true)
    assert.ok(!result.content[0].text.includes(parentAnswer))
    assert.ok(removed)
    const saved = await finish()
    assert.equal(sent.length, stage === 'answer' ? 2 : 1)
    const answer = saved.projects.find((p) => p.id === child.id)!.threads[0].messages.at(-1)!
    assert.equal(answer.activities?.find((a) => a.consultation)?.state, 'failed')
    assert.equal(answer.text, childAnswer)
    assert.ok(!JSON.stringify(answer).includes(parentAnswer))
    if (stage === 'answer') {
      const response = saved.projects.find((p) => p.id === os.id)!.threads[0].messages.at(-1)!
      assert.equal(response.text, parentAnswer)
    }
  })
}
