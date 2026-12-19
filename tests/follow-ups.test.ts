import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Api } from '../server/api.ts'
import { Storage } from '../server/storage.ts'
import { remoteT3, T3Mcp, type RemoteT3 } from '../server/t3-mcp.ts'
import { strataRequest } from '../server/t3-runner.ts'
import { changeProjectLink } from '../src/lib/component-projects.ts'
import { blankProject, exampleProject, newThread } from '../src/lib/example.ts'
import type { QueuedMessage } from '../src/lib/follow-ups.ts'
import type { Project } from '../src/lib/model.ts'
import type { T3Target } from '../src/lib/remote.ts'
import type { WorkspaceData } from '../src/lib/startup.ts'

type State = WorkspaceData & { queue: QueuedMessage[] }
const ids = (items: { id: string }[]) => items.map((item) => item.id)
const messages = (state: State) => state.workspace.projects[0].threads[0].messages

function assertPaused({ jobs, queue }: State, ...expected: string[]) {
  assert.deepEqual(jobs, [])
  assert.deepEqual(ids(queue), expected)
  assert.ok(queue.every((item) => item.paused))
}

function assertUnchanged(before: State, after: State) {
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.connections, before.connections)
  assert.deepEqual(after.workspace, before.workspace)
  assert.deepEqual(after.queue, before.queue)
  assert.deepEqual(ids(after.jobs), ids(before.jobs))
}

const target: T3Target = {
  environmentId: 'fixture-linked',
  environmentLabel: 'Linked computer',
  instanceId: 'fixture',
  projectId: 'native-project',
  model: 'scripted-only',
  runtimeMode: 'auto',
}
const nativeId = 'native-child'
const grant = 'canvas-grant'
const prompt = 'Design interrupt delivery.'
const edit = {
  title: 'Route device interrupts',
  reason: 'Keep driver details outside the kernel.',
  operations: [{ op: 'add_block', id: 'irq', block: { title: 'Interrupt broker' } }],
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>((done) => (release = done))
  return { release, wait }
}

function consultation(child: Project) {
  const os = exampleProject()
  const parent = newThread('Architecture', 'system')
  os.threads = [parent]
  for (const message of child.threads[0].messages)
    message.consultation = {
      direction: 'toParent',
      exchangeId: 'original',
      projectId: os.id,
      projectName: os.name,
      threadId: parent.id,
      threadTitle: parent.title,
    }
  const { workspace } = changeProjectLink(
    { schema: 1, projects: [child, os] },
    { projectId: os.id, boardId: 'system', blockId: 'kernel' },
    undefined,
    { kind: 'existing', projectId: child.id, firstVersionName: 'Initial design' },
  )
  const parentAgent = { projectId: os.id, threadId: parent.id, binding: { ...target, threadId: nativeId } }
  return { workspace, parentAgent }
}

// Each native turn stays open until the test supplies a result. Only T3's
// transport is replaced. Strata handles the real HTTP requests, SQLite
// journal, canvas commits, queue dispatch and restart recovery.
function scriptedT3(t: TestContext, primary: RemoteT3) {
  const sends: { mode: string; message: string; outputSchema?: unknown }[] = []
  const stops: string[] = []
  const turns: {
    runId: string
    status: string
    gate: ReturnType<typeof gate>
    output: { answer: string; proposal?: typeof edit }
  }[] = []
  function finish(status = 'completed', proposal?: typeof edit) {
    const turn = turns.at(-1)!
    assert.equal(turn.status, 'running')
    turn.status = status
    turn.output.proposal = proposal
    turn.gate.release()
  }
  type Delay = 'steer' | 'discover' | 'interrupt'
  const hooks: Partial<Record<Delay, Promise<void>>> = {}
  async function during<T>(operation: Delay, action: () => Promise<T>) {
    const pending = gate()
    hooks[operation] = pending.wait
    try {
      return await action()
    } finally {
      pending.release()
    }
  }
  t.mock.method(T3Mcp.prototype, 'discover', async () => {
    await hooks.discover
    return { ...primary, connected: true, available: true, access: 'auto' }
  })
  t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Record<string, string>) => {
    assert.equal(args.environmentId, target.environmentId)
    assert.equal(args.threadId, nativeId)
    const turn = turns.at(-1)
    const active = turn?.status === 'running'
    if (name === 't3_thread_send') {
      sends.push({ mode: args.mode, message: args.message, outputSchema: args.outputSchema })
      if (args.mode === 'steer') {
        assert.ok(active)
        await hooks.steer
        return { threadId: nativeId, runId: turn.runId, delivery: 'steered' }
      }
      assert.equal(args.mode, 'queue')
      assert.ok(!active, 'Queue cannot start a concurrent native turn')
      const runId = 'turn-' + (turns.length + 1)
      turns.push({ runId, status: 'running', gate: gate(), output: { answer: 'Finished ' + runId } })
      return { threadId: nativeId, runId, delivery: 'started' }
    }
    if (name === 't3_thread_read') {
      const items = turns.flatMap((row, position) => {
        if (row.status !== 'completed' || position <= Number(args.afterPosition ?? -1)) return []
        return {
          itemId: 'answer-' + position,
          position,
          runId: row.runId,
          sourceThreadId: nativeId,
          visibility: 'local',
          type: 'assistant_message',
          status: row.status,
          text: row.output.answer,
        }
      })
      return {
        thread: {
          ...target,
          threadId: nativeId,
          providerInstanceId: target.instanceId,
          status: active ? 'running' : 'idle',
          activeRunId: active ? turn.runId : null,
          pendingRequestCount: 0,
          archived: false,
        },
        items,
        hasMore: false,
        nextPosition: items.at(-1)?.position ?? null,
      }
    }
    assert.ok(turn)
    assert.equal(args.runId, turn.runId)
    if (name === 't3_thread_interrupt') {
      stops.push(turn.runId)
      await hooks.interrupt
      if (turn.status === 'running') finish('interrupted')
    } else {
      assert.equal(name, 't3_thread_wait')
      await turn.gate.wait
    }
    return {
      threadId: nativeId,
      runId: turn.runId,
      timedOut: false,
      status: turn.status,
      output: turn.output,
    }
  })

  const waitTurn = (n: number) => t.waitFor(() => assert.equal(turns.length, n))
  return { sends, stops, turns, finish, during, waitTurn }
}

async function fixture(t: TestContext, action: 'ask' | 'edit' | 'consult' = 'ask') {
  const folder = await mkdtemp(join(tmpdir(), 'strata-follow-ups-'))
  const env = process.env
  process.env = {
    ...env,
    HOME: folder,
    T3CODE_HOME: join(folder, 'no-live-t3'),
    STRATA_MODEL_DIR: join(folder, 'no-model'),
    STRATA_T3_BINARY: join(folder, 'no-t3'),
  }
  const primary = remoteT3('https://fixture.tail000000.ts.net', randomUUID())!
  const project = blankProject('Microkernel')
  const [thread] = project.threads
  const mode = action === 'consult' ? 'ask' : action
  const route = {
    projectId: project.id,
    threadId: thread.id,
    boardId: project.boards[0].id,
    boundThreadId: action === 'consult' ? 'private-child' : nativeId,
    viaEnvironmentId: primary.environmentId,
    target,
  }
  thread.canvasAccess = grant
  thread.messages = [
    { role: 'user', id: 'request', text: prompt, createdAt: 1, mode },
    { role: 'assistant', id: 'reply', text: '', createdAt: 2, runId: 'original' },
  ]
  const inquiry = action === 'consult' ? consultation(project) : undefined
  const db = new Storage(folder, primary.environmentId)
  const revision = db.save(0, inquiry?.workspace ?? { schema: 1, projects: [project] })
  db.binding(project.id, thread.id, { ...target, threadId: route.boundThreadId })
  if (inquiry) {
    const { projectId, threadId, binding } = inquiry.parentAgent
    db.binding(projectId, threadId, binding)
  }
  db.close()

  const native = scriptedT3(t, primary)
  const start = () => new Api(folder, undefined, primary)
  let api = start()
  const server = createServer((req, res) => api.handle(req, res, req.url!))
  t.after(async () => {
    api.close()
    for (const turn of native.turns) turn.gate.release()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    process.env = env
    await rm(folder, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/api/'
  async function post<T>(path: string, body: unknown = {}, rejected = false) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-strata': '1' },
      body: JSON.stringify(body),
      signal: t.signal,
    })
    const result = await response.json()
    if (rejected) {
      assert.ok([400, 409].includes(response.status), 'Unexpectedly accepted ' + JSON.stringify(body))
      assert.ok(result.error)
    } else assert.equal(response.status, 200, JSON.stringify(result).slice(0, 300))
    return result as T
  }
  const state = () => post<State>('state')
  const settled = () =>
    t.waitFor(async () => {
      const latest = await state()
      assert.equal(latest.jobs.length, 0)
      return latest
    })
  const restart = () => {
    api.close()
    api = start()
  }
  await post('run', {
    ...route,
    revision,
    id: 'original',
    mode,
    ...(mode === 'edit' && { canvasAccess: grant }),
    ...(inquiry && { target: undefined, parentAgent: inquiry.parentAgent }),
  })
  await native.waitTurn(1)
  const base = { ...route, runId: 'original', refs: [] }
  const queued = { ...base, action: 'queue', id: 'one', text: 'Check the timing budget.', mode: 'ask' }
  const steering = { ...base, action: 'steer', id: 'hint', text: 'Preserve the driver boundary.' }
  const second = { ...queued, id: 'two', text: 'Review the error path.', mode: 'design' }
  const enqueueBoth = async () => {
    for (const body of [queued, second]) await post('follow-up', body)
  }
  const idle = () => t.waitFor(() => assert.ok(api.canSuspend()))
  const http = { post, state, settled, restart, idle, file: join(folder, 'workspace.sqlite') }
  return { ...native, ...http, queued, steering, second, enqueueBoth }
}

test('a steer and FIFO follow-ups survive duplicate submissions and use the freshly committed canvas', async (t) => {
  const f = await fixture(t, 'edit')
  for (const body of [f.queued, f.steering]) {
    await Promise.all([f.post('follow-up', body), f.post('follow-up', body)])
    await f.post('follow-up', { ...body, text: 'Conflicting replay' }, true)
  }
  await f.post('follow-up', f.second)
  const active = await f.state()
  assert.deepEqual(ids(active.queue), ['one', 'two'])
  const steers = active.jobs[0].steers?.map((m) => m.text)
  assert.deepEqual(steers, [f.steering.text])
  assert.equal(f.sends[1].mode, 'steer')
  assert.equal(f.sends[1].outputSchema, undefined)
  assert.equal(f.turns.length, 1)
  f.finish('completed', edit)
  await f.waitTurn(2)
  assert.match(f.sends[2].message, /"title":"Interrupt broker"/)
  assert.equal(f.sends[2].outputSchema, undefined)
  assert.deepEqual(ids((await f.state()).queue), ['two'])
  f.finish()
  await f.waitTurn(3)
  assert.ok(f.sends[3].outputSchema)
  f.finish()
  const final = await f.settled()
  const project = final.workspace.projects[0]
  assert.deepEqual(final.queue, [])
  assert.equal(project.boards[0].blocks[0].title, 'Interrupt broker')
  const rows = messages(final)
  assert.equal(rows[1].steering, true)
  assert.equal(rows[2].edit?.status, 'applied')
  const prompts = [prompt, f.steering.text, f.queued.text, f.second.text]
  const sent = f.sends.map((s) => strataRequest(s.message))
  assert.deepEqual(sent, prompts)
  const stored = rows.filter((m) => m.role === 'user').map((m) => m.text)
  assert.deepEqual(stored, prompts)
  assert.deepEqual(f.stops, [])
})

test('stale destinations, turns and grants cannot redirect a queued message or steer', async (t) => {
  const f = await fixture(t)
  const before = await f.state()
  for (const request of [f.queued, f.steering]) {
    for (const change of [
      { runId: 'old-turn' },
      { id: 'request' },
      { threadId: 'unrelated' },
      { projectId: 'different' },
      { boardId: 'missing-canvas' },
      { refs: [{ boardId: request.boardId, blockId: 'removed', title: 'Deleted component' }] },
      { citations: [{ threadId: request.threadId, messageId: 'request', quote: prompt }] },
      { comparison: { from: 'v1', to: 'v2' } },
      { viaEnvironmentId: undefined },
      { viaEnvironmentId: randomUUID() },
      { boundThreadId: 'another-discussion' },
      { target: { ...target, environmentId: 'other' } },
      { target: { ...target, runtimeMode: 'full-access' } },
      { text: ' ' },
      { mode: 'decision' },
    ])
      await f.post('follow-up', { ...request, ...change }, true)
  }
  for (const canvasAccess of [undefined, 'expired']) {
    await f.post('follow-up', { ...f.queued, mode: 'edit', canvasAccess }, true)
  }
  assertUnchanged(before, await f.state())
  assert.equal(f.sends.length, 1)
  f.finish()
  await f.settled()
  for (const request of [f.queued, f.steering]) await f.post('follow-up', request, true)
  assert.equal(f.sends.length, 1)
})

test('replies to a citation stay attached during steering and across queue dispatch', async (t) => {
  const f = await fixture(t)
  await f.post('follow-up', f.queued)
  f.finish()
  await f.waitTurn(2)
  const { jobs } = await f.state()
  const { id: runId, threadId } = jobs[0]
  const citation = { threadId, messageId: 'reply', quote: 'Finished turn-1', position: 0 }
  const refs = [{ boardId: f.queued.boardId, title: 'System overview' }]
  const reply = (comment: string) => ({ runId, refs, text: '', citations: [{ ...citation, comment }] })
  const steer = { ...f.steering, ...reply('Verify it.') }
  const queue = { ...f.queued, id: 'next', ...reply('Document it.') }
  await f.post('follow-up', steer)
  await f.post('follow-up', queue)
  assert.deepEqual((await f.state()).queue[0].citations, queue.citations)
  f.finish()
  await f.waitTurn(3)
  f.finish()
  const rows = messages(await f.settled())
  for (const [index, action] of [steer, queue].entries()) {
    const saved = rows.find((m) => m.id === action.id)!
    assert.deepEqual(saved.citations, action.citations)
    assert.deepEqual(saved.refs, refs)
    assert.ok(f.sends[2 + index].message.includes(action.citations[0].comment))
    assert.ok(f.sends[2 + index].message.includes(citation.quote))
  }
})

test('neither side of a private parent consultation can redirect a steer or follow-up', async (t) => {
  const f = await fixture(t, 'consult')
  const before = await f.state()
  assert.equal(before.jobs.length, 2)
  for (const { projectId, threadId, id: runId } of before.jobs) {
    const boundThreadId = before.connections[projectId].bindings[threadId].threadId
    const boardId = before.workspace.projects.find((project) => project.id === projectId)!.boards[0].id
    for (const request of [f.queued, f.steering])
      await f.post('follow-up', { ...request, projectId, threadId, boardId, runId, boundThreadId }, true)
  }
  assertUnchanged(before, await f.state())
  assert.equal(f.sends.length, 1)
  f.finish()
  const { workspace } = await f.settled()
  for (const project of workspace.projects)
    assert.equal(project.threads[0].messages.at(-1)?.text, 'Finished turn-1')
})

for (const action of ['stop', 'failed turn', 'restart'])
  test(action + ' preserves unsent messages without dispatching them', async (t) => {
    const f = await fixture(t)
    await f.enqueueBoth()
    if (action === 'stop') {
      const { id, projectId, threadId } = f.queued
      await f.post('queue/remove', { id, projectId, threadId: 'another' }, true)
      await f.post('queue/remove', { id, projectId, threadId })
      await f.post('cancel', { id: 'original' })
      await f.settled()
      f.restart()
    } else if (action === 'restart') f.restart()
    else f.finish('failed')
    const state = await f.settled()
    const stopped = action === 'stop'
    assertPaused(state, ...(stopped ? ['two'] : ['one', 'two']))
    assert.equal(state.queue.at(-1)?.text, f.second.text)
    const reply = messages(state).at(-1)!
    assert.ok(stopped ? reply.stopped : reply.error)
    assert.deepEqual(f.stops, stopped ? ['turn-1'] : [])
    assert.equal(f.sends.length, 1)
  })

for (const action of ['Remove', 'Stop', 'Delete project'])
  test(action + ' during a T3 connection check prevents the pending launch', async (t) => {
    const f = await fixture(t)
    await f.enqueueBoth()
    await f.during('discover', async () => {
      f.finish()
      const before = await f.settled()
      assert.equal(messages(before).at(-1)?.text, 'Finished turn-1')
      const { id, projectId, threadId } = f.queued
      if (action === 'Remove') await f.post('queue/remove', { id, projectId, threadId })
      else if (action === 'Stop') await f.post('cancel', { id: 'original' })
      else await f.post('project/delete', deletion(before, projectId))
    })
    if (action === 'Remove') {
      await f.waitTurn(2)
      assert.equal(strataRequest(f.sends[1].message), f.second.text)
      f.finish()
    }
    await f.idle()
    const after = await f.state()
    if (action === 'Stop') assertPaused(after, 'one', 'two')
    else assert.deepEqual(after.queue, [])
    assert.deepEqual(f.stops, [])
    assert.equal(f.sends.length, action === 'Remove' ? 2 : 1)
  })

test('changing and re-enabling a canvas grant leaves a queued edit unsent', async (t) => {
  const f = await fixture(t)
  await f.post('follow-up', { ...f.queued, mode: 'edit', canvasAccess: grant })
  const { workspace, revision, queue } = await f.state()
  assert.ok(!JSON.stringify(queue).includes(grant))
  workspace.projects[0].threads[0].canvasAccess = 'new-grant'
  await f.post('save', { workspace, revision, client: 'another-editor' })
  f.finish()
  await f.idle()
  const latest = await f.state()
  assertPaused(latest, 'one')
  assert.equal(f.sends.length, 1)
  assert.equal(messages(latest).length, 2)
})

for (const stop of [false, true]) {
  const outcome = stop ? 'Stop pauses the queue' : 'the confirmed guidance is saved'
  test('when a steer receipt arrives after the native reply, ' + outcome, async (t) => {
    const f = await fixture(t)
    if (stop) await f.post('follow-up', f.queued)
    await Promise.all([
      f.during('steer', async () => {
        await t.waitFor(() => assert.equal(f.sends.length, 2))
        f.finish()
        // The receipt keeps the original job cancellable after its native reply.
        assert.equal((await f.state()).jobs[0]?.text, 'Finished turn-1')
        if (stop) await f.post('cancel', { id: 'original' })
      }),
      f.post('follow-up', f.steering, stop),
    ])
    const state = await f.state()
    assert.equal(f.turns.length, 1)
    if (stop) assertPaused(state, 'one')
    else {
      const rows = messages(state)
      const text = rows.map((m) => m.text)
      assert.deepEqual(text, [prompt, f.steering.text, 'Finished turn-1'])
      assert.equal(rows[1].steering, true)
    }
  })
}

function deletion(state: State, projectId: string) {
  const owns = (item: { projectId: string }) => item.projectId === projectId
  return {
    projectId,
    revision: state.revision,
    client: 'client',
    jobs: ids(state.jobs.filter(owns)),
    queue: ids(state.queue.filter(owns)),
  }
}

test('project deletion refuses stale revisions and changed work without stopping anything', async (t) => {
  const f = await fixture(t)
  await f.enqueueBoth()
  const before = await f.state()
  const request = deletion(before, f.queued.projectId)
  for (const change of [
    { revision: before.revision - 1 },
    { jobs: [] },
    { jobs: ['stale'] },
    { jobs: ['original', 'unrelated'] },
    { queue: [] },
    { queue: ['one'] },
    { queue: ['one', 'stale'] },
    { queue: ['one', 'one'] },
  ])
    await f.post('project/delete', { ...request, ...change }, true)
  assertUnchanged(before, await f.state())
  assert.deepEqual(f.stops, [])
  assert.equal(f.sends.length, 1)
  await f.post('follow-up', f.steering)
})

test('deleting an unrelated project leaves the active agent and its queued follow-up alone', async (t) => {
  const f = await fixture(t)
  await f.post('follow-up', f.queued)
  const { revision, workspace } = await f.state()
  const other = blankProject('Throwaway')
  workspace.projects.push(other)
  await f.post('save', { revision, workspace, client: 'client' })
  const before = await f.state()
  await f.post('project/delete', deletion(before, other.id))
  const after = await f.state()
  assert.deepEqual(after.queue, before.queue)
  assert.deepEqual(after.workspace.projects, [before.workspace.projects[0]])
  assert.deepEqual(after.connections[f.queued.projectId], before.connections[f.queued.projectId])
  assert.deepEqual(f.stops, [])
  f.finish()
  await f.waitTurn(2)
  assert.equal(strataRequest(f.sends[1].message), f.queued.text)
  f.finish()
  assert.deepEqual((await f.settled()).queue, [])
})

test('deleting the last project permits saves during a slow stop and ignores a late native edit', async (t) => {
  const f = await fixture(t, 'edit')
  await f.enqueueBoth()
  const before = await f.state()
  const request = deletion(before, f.queued.projectId)
  request.queue.reverse() // Confirmation compares IDs, independent of display order.
  const saved = await f.during('interrupt', async () => {
    const { revision } = await f.post<{ revision: number }>('project/delete', request)
    assert.equal(revision, before.revision + 1)
    await t.waitFor(() => assert.deepEqual(f.stops, ['turn-1']))
    const fresh = await f.state()
    assert.equal(fresh.revision, revision)
    assert.equal(fresh.workspace.projects.length, 1)
    assert.deepEqual(fresh.jobs, [])
    const [project] = fresh.workspace.projects
    assert.notEqual(project.id, request.projectId)
    assert.equal(project.name, 'Untitled project')
    assert.deepEqual(project.boards[0].blocks, [])
    assert.deepEqual(project.threads[0].messages, [])
    assert.deepEqual(fresh.connections, { [project.id]: { bindings: {} } })
    assert.deepEqual(fresh.queue, [])
    await f.post('follow-up', f.steering, true)
    project.name = 'Network stack'
    const result = await f.post<{ revision: number }>('save', {
      revision,
      client: 'independent-editor',
      workspace: fresh.workspace,
    })
    assert.equal(f.turns[0].status, 'running')
    f.finish('completed', edit)
    return { workspace: fresh.workspace, revision: result.revision }
  })
  await f.idle()
  f.restart()
  const recovered = await f.state()
  assert.deepEqual(recovered.workspace, saved.workspace)
  assert.equal(recovered.revision, saved.revision)
  assert.deepEqual(recovered.jobs, [])
  assert.deepEqual(recovered.queue, [])
  assert.equal(f.sends.length, 1)
  // State omits bindings for projects outside the workspace. Check storage
  // too, so restoring that ID cannot reconnect it to the old T3 thread.
  const db = new DatabaseSync(f.file, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT 1 FROM bindings').get(), undefined)
    assert.equal(db.prepare('SELECT 1 FROM follow_ups').get(), undefined)
  } finally {
    db.close()
  }
})

for (const side of ['parent', 'child'])
  test(`deleting a ${side} project during a consultation settles the surviving discussion`, async (t) => {
    const f = await fixture(t, 'consult')
    const before = await f.state()
    const [child, parent] = before.workspace.projects
    const [removed, kept] = side === 'child' ? [child, parent] : [parent, child]
    const request = deletion(before, removed.id)
    assert.equal(request.jobs.length, 1)
    await f.post('project/delete', request)
    const after = await f.settled()
    assert.deepEqual(f.stops, ['turn-1'])
    assert.equal(f.sends.length, 1)
    assert.equal(after.workspace.projects.length, 1)
    const [remaining] = after.workspace.projects
    assert.equal(remaining.id, kept.id)
    assert.deepEqual(after.connections, { [kept.id]: before.connections[kept.id] })
    const reply = remaining.threads[0].messages.at(-1)!
    assert.ok(reply.finishedAt)
    assert.ok(reply.stopped || reply.error)
    if (side === 'child') {
      const kernel = remaining.boards[0].blocks.find((block) => block.id === 'kernel')!
      assert.equal(kernel.title, 'Microkernel')
      assert.equal(kernel.projectLink, undefined)
    }
  })
