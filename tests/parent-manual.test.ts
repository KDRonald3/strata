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
import { exampleProject, newThread } from '../src/lib/example.ts'
import type { Consultation, Job } from '../src/lib/model.ts'
import type { RemoteBinding } from '../src/lib/remote.ts'
import type { WorkspaceData } from '../src/lib/startup.ts'

const question = 'Which interrupt vector should the driver reserve?'
const answer = 'Reserve vector 72.'
const binding: RemoteBinding = {
  threadId: 'native-parent',
  instanceId: 'mock',
  environmentLabel: 'Primary',
  projectId: 'native-project',
  model: 'parent-model',
  runtimeMode: 'auto',
  worktreePath: null,
}

// Model the two child messages persisted by the browser before POST /run.
// The child has no T3 target or thread, even though both canvases allow edits.
async function fixture(t: TestContext, options: { busy?: boolean; hold?: boolean; access?: string } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'strata-manual-parent-'))
  const original = process.env.STRATA_MODEL_DIR
  process.env.STRATA_MODEL_DIR = join(folder, 'no-model')
  const primary = remoteT3('https://fixture.tail000000.ts.net', randomUUID())!
  const os = exampleProject()
  const parent = newThread('Architecture', 'system')
  parent.canvasAccess = 'parent-grant'
  os.threads = [parent]
  const linked = changeProjectLink(
    { schema: 1, projects: [os] },
    { projectId: os.id, boardId: 'system', blockId: 'kernel' },
    undefined,
    { kind: 'create', name: 'Microkernel', includeCanvas: true },
  )
  const workspace = structuredClone(linked.workspace)
  const child = workspace.projects.find((p) => p.id === linked.link!.projectId)!
  child.boards = structuredClone(child.boards)
  const board = child.boards[0]
  board.title = 'private-child-canvas'
  const [source] = child.threads
  source.title = 'IRQ planning'
  source.canvasAccess = 'child-grant'
  const consultation: Consultation = {
    direction: 'toParent',
    exchangeId: 'manual',
    projectId: os.id,
    projectName: os.name,
    threadId: parent.id,
    threadTitle: parent.title,
  }
  source.messages = [
    { id: 'prior', role: 'user', text: 'private-child-history', createdAt: 1 },
    {
      id: 'old-reply',
      role: 'assistant',
      text: 'private-child-answer',
      createdAt: 2,
      decisions: [
        {
          id: 'prior-decision',
          createdAt: 2,
          quote: 'private-child-decision',
          refs: [{ boardId: board.id, title: board.title }],
        },
      ],
    },
    {
      id: 'request',
      role: 'user',
      text: question,
      boardId: board.id,
      createdAt: 3,
      mode: 'ask',
      refs: [],
      consultation,
    },
    {
      id: 'reply',
      role: 'assistant',
      text: '',
      boardId: board.id,
      createdAt: 4,
      runId: 'manual',
      model: binding.model,
      consultation,
    },
  ]
  const store = new Storage(folder, primary.environmentId)
  const revision = store.save(0, workspace)
  store.binding(os.id, parent.id, binding)
  store.close()
  const request = {
    revision,
    id: 'manual',
    mode: 'ask',
    viaEnvironmentId: primary.environmentId,
    boundThreadId: null,
    projectId: child.id,
    threadId: source.id,
    boardId: board.id,
    parentAgent: { projectId: os.id, threadId: parent.id, binding },
  }

  t.mock.method(T3Mcp.prototype, 'discover', async () => ({
    ...primary,
    available: true,
    connected: true,
    access: options.access ?? 'auto',
  }))
  const receipt = { threadId: binding.threadId, runId: 'native-turn' }
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let complete = false
  const sent: Record<string, string>[] = []
  const stops: Record<string, string>[] = []
  const transport = t.mock.method(
    T3Mcp.prototype,
    'call',
    async (name: string, args: Record<string, string>) => {
      if (name === 't3_thread_send') {
        sent.push(args)
        return receipt
      }
      if (name === 't3_thread_interrupt') {
        stops.push(args)
        release()
        return { ...receipt, status: 'interrupted' }
      }
      if (name === 't3_thread_wait') {
        if (options.hold) await pending
        complete = !stops.length
        return { ...receipt, status: complete ? 'completed' : 'interrupted', timedOut: false }
      }
      assert.equal(name, 't3_thread_read')
      const items = complete
        ? [
            {
              position: 1,
              itemId: 'native-answer',
              sourceThreadId: binding.threadId,
              runId: receipt.runId,
              visibility: 'local',
              type: 'assistant_message',
              status: 'completed',
              text: answer,
            },
          ]
        : []
      return {
        thread: {
          ...binding,
          providerInstanceId: binding.instanceId,
          archived: false,
          pendingRequestCount: 0,
          status: options.busy ? 'running' : 'idle',
          activeRunId: options.busy ? 'unrelated-run' : null,
        },
        items,
        hasMore: false,
        nextPosition: items.length || null,
      }
    },
  )
  const api = new Api(folder, undefined, primary)
  const server = createServer((req, res) => api.handle(req, res, req.url!))
  t.after(async () => {
    api.close()
    release()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    if (original === undefined) delete process.env.STRATA_MODEL_DIR
    else process.env.STRATA_MODEL_DIR = original
    await rm(folder, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/api/'
  async function post<T>(path: string, data: unknown = {}, expected = 200) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-strata': '1' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(5000),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result).slice(0, 300))
    return result as T
  }
  async function state() {
    const data = await post<WorkspaceData>('state')
    const parent = data.workspace.projects.find((p) => p.id === os.id)!
    const source = data.workspace.projects.find((p) => p.id === child.id)!
    return { ...data, parent, child: source }
  }
  return { request, post, state, sent, stops, transport, workspace, receipt }
}

test('a direct question reaches the selected parent without sharing child history or binding the child', async (t) => {
  const { request, post, state, sent, workspace } = await fixture(t)
  const job = await post<Job>('run', request)
  assert.equal(job.projectId, request.projectId)
  assert.equal(job.threadId, request.threadId)
  assert.equal(job.model, binding.model)
  const { parent, child, connections, jobs } = await state()
  assert.deepEqual(jobs, [])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].threadId, binding.threadId)
  assert.equal(sent[0].outputSchema, undefined)
  const prompt = sent[0].message
  for (const expected of [question, 'inquiryFrom', child.name, child.threads[0].title])
    assert.ok(prompt.includes(expected))
  assert.doesNotMatch(
    prompt,
    /private-child|parent-grant|child-grant|canvas_snapshot|ask_project_agent|list_project_agents/,
  )
  assert.deepEqual(connections[child.id], { bindings: {} })
  assert.equal(connections[parent.id].bindings[parent.threads[0].id].threadId, binding.threadId)
  assert.equal(parent.threads[0].messages.length, 2)
  assert.equal(child.threads[0].messages.length, 4)
  assert.equal(parent.threads[0].messages[0].consultation?.direction, 'fromChild')
  assert.equal(parent.threads[0].messages[0].consultation?.threadId, request.threadId)
  for (const project of [parent, child]) {
    const before = workspace.projects.find((p) => p.id === project.id)!
    assert.deepEqual(project.boards, before.boards)
    assert.equal(project.threads[0].canvasAccess, before.threads[0].canvasAccess)
    const reply = project.threads[0].messages.at(-1)!
    assert.equal(reply.text, answer)
    assert.equal(reply.consultation?.exchangeId, request.id)
    assert.equal(reply.edit, undefined)
    assert.equal(reply.proposal, undefined)
  }
})

test('a changed native destination or mismatched saved exchange cannot redirect a parent question', async (t) => {
  const { request, post, state, transport, workspace } = await fixture(t)
  // A client cannot omit the route and replay the exchange as an ordinary
  // child prompt, which would include its private design and recent messages.
  const ordinary = { ...request, parentAgent: undefined, target: binding }
  const refused = await post<{ error: string }>('run', ordinary, 400)
  assert.match(refused.error, /agent/i)
  for (const patch of [{ threadId: 'other' }, { worktreePath: '/changed' }, { model: 'replacement' }]) {
    const parentAgent = { ...request.parentAgent, binding: { ...binding, ...patch } }
    const failure = await post<{ error: string }>('run', { ...request, parentAgent }, 400)
    assert.match(failure.error, /agent/i)
  }
  const child = workspace.projects.find((p) => p.id === request.projectId)!
  const reply = child.threads[0].messages.at(-1)!
  reply.consultation = { ...reply.consultation!, exchangeId: 'other-question' }
  const { revision } = await post<{ revision: number }>('save', {
    revision: request.revision,
    client: 'editor',
    workspace,
  })
  const mismatch = await post<{ error: string }>('run', { ...request, revision }, 400)
  assert.match(mismatch.error, /agent/i)
  const result = await state()
  assert.deepEqual(result.jobs, [])
  assert.deepEqual(result.parent.threads[0].messages, [])
  assert.equal(transport.mock.callCount(), 0)
})

test('the current T3 access limit applies to direct questions even when the child is unbound', async (t) => {
  const { request, post, state, transport } = await fixture(t, { access: 'approval-required' })
  const failure = await post<{ error: string }>('run', request, 400)
  assert.match(failure.error, /access|permission/i)
  assert.equal(transport.mock.callCount(), 0)
  assert.deepEqual((await state()).parent.threads[0].messages, [])
})

test('a busy native parent is left alone and the child sees the reason', async (t) => {
  const { request, post, state, sent, stops } = await fixture(t, { busy: true })
  await post('run', request)
  const { child, jobs } = await state()
  assert.deepEqual(jobs, [])
  assert.deepEqual(sent, [])
  assert.deepEqual(stops, [])
  assert.match(child.threads[0].messages.at(-1)?.error ?? '', /busy/i)
})

test('stopping a manual question cancels only the corresponding native parent turn', async (t) => {
  const { request, post, state, sent, stops, receipt } = await fixture(t, { hold: true })
  await post('run', request)
  // An identical launch replay must be idempotent while we await the reply.
  await post('run', request)
  assert.equal(sent.length, 1)
  const active = await state()
  assert.deepEqual(active.jobs.map((job) => job.projectId).sort(), [active.child.id, active.parent.id].sort())
  active.child.threads[0].messages.at(-1)!.consultation!.threadId = 'another-parent'
  await post('save', { workspace: active.workspace, client: 'editor', revision: active.revision }, 400)
  await post('cancel', { id: request.id })
  const { jobs, child, parent } = await state()
  assert.deepEqual(jobs, [])
  assert.equal(stops.length, 1)
  assert.equal(stops[0].threadId, receipt.threadId)
  assert.equal(stops[0].runId, receipt.runId)
  assert.equal(child.threads[0].messages.at(-1)?.stopped, true)
  assert.equal(parent.threads[0].messages.at(-1)?.stopped, true)
})
