import assert from 'node:assert/strict'
import test from 'node:test'
import { designTools } from '../server/design-tools.ts'
import {
  citationRecord,
  requestWithReplies,
  steeringRecord,
  strataRequest,
  t3Runner,
  type T3RunOptions,
} from '../server/t3-runner.ts'
import { referenceLine } from '../server/version-context.ts'
import { newThread } from '../src/lib/example.ts'
import type { ImageAsset, Message } from '../src/lib/model.ts'

const native = {
  threadId: 'native',
  environmentId: 'peer',
  projectId: 'checkout',
  providerInstanceId: 'codex',
  model: 'fixture',
  runtimeMode: 'auto',
  worktreePath: '/dev/test',
  pendingRequestCount: 0,
  status: 'running',
}
const guidance: Message = {
  id: 'private-message',
  boardId: 'interrupts',
  text: 'Keep the driver separate.',
  role: 'user',
  steering: true,
  createdAt: 7,
  refs: [{ boardId: 'interrupts', blockId: 'driver', title: 'IRQ </details>' }],
  citations: [
    {
      threadId: 'private-thread',
      messageId: 'private-answer',
      position: 0,
      quote: 'A driver <bridge> with `events`',
      comment: 'Replace this with a channel.',
    },
  ],
}
const image: ImageAsset = {
  name: 'test.png',
  mimeType: 'image/png',
  id: 'a'.repeat(64),
  sizeBytes: 10,
  height: 10,
  width: 10,
}
type Args = Record<string, unknown>
type Steer = (message: Message) => Promise<void>

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  return { release, wait }
}

// One scripted T3 thread. Hold its answer until the test finishes steering.
// A relay gets a second run on that thread with its own handler.
async function start({
  launch = false,
  scratch = false,
  relay = false,
  imagePrompt = false,
  advisory = false,
} = {}) {
  const controller = new AbortController()
  const ready = gate()
  const finish = gate()
  const resume = gate()
  const resumed = gate()
  const calls: { name: string; args: Args }[] = []
  const writes: Args[] = []
  const hooks = {
    inspect: async (): Promise<Args> => ({}),
    reply: async (): Promise<Args> => ({}),
  }
  const { threadId, projectId, runtimeMode } = native
  const question = 'Who owns the interrupt policy?'
  const thread = newThread('Kernel', 'overview')
  const request = 'Review the interrupt boundary.'
  thread.messages = [{ id: 'request', text: request, role: 'user', createdAt: 1 }]
  if (imagePrompt) thread.messages[0].images = [image]
  let active: Steer | undefined
  let runId = ''
  let stopped = false
  let answer = ''
  const options: T3RunOptions = {
    thread,
    title: thread.title,
    threadId: launch ? undefined : threadId,
    projectName: 'Kernel',
    boards: [{ id: 'overview', title: 'Overview', blocks: [], edges: [] }],
    boardId: 'overview',
    target: {
      environmentId: imagePrompt ? undefined : native.environmentId,
      environmentLabel: 'Remote',
      projectId: scratch ? undefined : projectId,
      instanceId: native.providerInstanceId,
      model: native.model,
      worktree: !scratch,
      runtimeMode: relay ? 'auto' : 'full-access',
    },
    mode: launch || relay ? 'ask' : 'edit',
    request,
    requestId: 'start',
    readImage: () => Buffer.alloc(image.sizeBytes),
    inquiryFrom: advisory ? { projectName: 'Child', threadTitle: 'Device' } : undefined,
    onBind: (b) => assert.equal(b.threadId, threadId),
    onRoute: (r) => assert.equal(r.runtimeMode, runtimeMode),
  }
  if (relay) {
    options.parentKey = 'f'.repeat(32)
    options.parentAgents = [{ agent: 1, projectName: 'OS', title: 'OS architect', components: [] }]
    options.relay = async (agent, text) => {
      assert.equal(active, undefined)
      assert.equal(text, question)
      return {
        data: { agent, project: 'OS', discussion: 'OS architect', question, answer: 'The driver.' },
        check() {},
      }
    }
  }

  async function respond(name: string, args: Args) {
    calls.push({ name, args })
    assert.equal(args.environmentId, options.target.environmentId)
    if (name !== 't3_thread_launch') assert.equal(args.threadId, threadId)
    if (name === 't3_thread_send_attachments') {
      runId = 'handoff'
      answer = String(args.message).split('\n').at(-1)!
      return { threadId, runId }
    }
    if (name === 't3_thread_send' || name === 't3_thread_launch') {
      if (args.mode === 'steer') {
        writes.push(args)
        return { threadId, runId, delivery: 'steered', read: false, ...(await hooks.reply()) }
      }
      const continuing = relay && runId === 'run'
      assert.ok(!runId || runId === 'handoff' || continuing, 'Guidance launched another turn')
      runId = continuing ? 'resumed' : 'run'
      answer = relay && !continuing ? 'Consulting the parent.' : 'Done.'
      return name === 't3_thread_launch' ? { threadId, runId, projectId, runtimeMode } : { threadId, runId }
    }
    if (name === 't3_thread_interrupt') {
      stopped = true
      return { threadId, runId, status: 'interrupted' }
    }
    if (name === 't3_thread_wait') {
      assert.equal(args.runId, runId)
      if (stopped) return { threadId, runId, status: 'interrupted', timedOut: false }
      const asking = relay && runId === 'run'
      if (runId !== 'handoff') {
        if (runId === 'resumed') resumed.release()
        else ready.release()
        await (asking ? resume : finish).wait
      }
      const output = { answer, ...(asking && { askAgent: { agent: 1, question } }) }
      return { threadId, runId, status: 'completed', timedOut: false, output }
    }
    assert.equal(name, 't3_thread_read')
    const steering = active && args.view === 'activity' && args.limit === 1
    const state = steering
      ? { activeRunId: runId, ...(await hooks.inspect()) }
      : { status: 'idle', activeRunId: null }
    const item = {
      type: 'assistant_message',
      text: answer,
      position: 1,
      itemId: runId,
      runId,
      sourceThreadId: threadId,
      status: 'completed',
      visibility: 'local',
    }
    return { thread: { ...native, ...state }, items: answer ? [item] : [], hasMore: false, nextPosition: 1 }
  }
  const client = {
    async call<T>(name: string, args: Args) {
      return (await respond(name, args)) as T
    },
    async uploadImage() {
      return { ...image, type: 'image' as const, id: 'upload' }
    },
  }
  const result = t3Runner(client, options).run({
    signal: controller.signal,
    onEvent() {},
    onSteer(send) {
      assert.ok(!advisory && runId !== 'handoff', 'Internal turn exposed for steering')
      active = send
    },
    tools: designTools(options.boards, options.boardId, () => assert.fail('Unexpected proposal')),
  })
  await Promise.race([result, ready.wait])
  return {
    calls,
    writes,
    hooks,
    options,
    get send() {
      assert.ok(active)
      return active
    },
    async resume() {
      resume.release()
      await Promise.race([result, resumed.wait])
    },
    async complete(stop = false) {
      if (stop) {
        controller.abort()
        await assert.rejects(result, { name: 'AbortError' })
      }
      finish.release()
      if (!stop) assert.equal(await result, 'Done.')
      assert.equal(active, undefined)
    },
  }
}

test('steering a bound edit preserves its schema, citation order and active destination', async () => {
  const { send, complete, calls, writes } = await start()
  await send(guidance)
  const [{ message, ...address }] = writes
  assert.deepEqual(address, {
    clientRequestId: 'steer-' + guidance.id,
    environmentId: native.environmentId,
    mode: 'steer',
    threadId: native.threadId,
  })
  assert.equal(calls.filter((c) => c.args.outputSchema).length, 1)
  const body = String(message)
  assert.match(body, /same mode/)
  assert.ok(body.includes('Replace this with a channel.'))
  assert.doesNotMatch(body, /private-|Review the interrupt boundary|<bridge>|IRQ <|canvas_snapshot/)
  let rows = ''
  assert.equal(
    strataRequest(body, (r) => (rows = r)),
    requestWithReplies(guidance.text, guidance.citations),
  )
  assert.equal(
    rows,
    [...guidance.citations!.map(citationRecord), steeringRecord(guidance)].map(referenceLine).join('\n'),
  )
  const selection = { activeCanvas: 'overview', selectedCanvas: 'interrupts', references: guidance.refs }
  assert.ok(body.includes(referenceLine(selection)))
  await complete()
  await assert.rejects(send(guidance), /no longer/)
  assert.equal(writes.length, 1)
})

test('a launch waits through startup and pins the narrower effective permission', async () => {
  const { send, complete, hooks, writes, calls } = await start({ launch: true })
  let reads = 0
  hooks.inspect = async () => (++reads === 1 ? { status: 'starting', activeRunId: null } : {})
  await send(guidance)
  assert.equal(reads, 2)
  hooks.inspect = async () => ({ runtimeMode: 'full-access' })
  await assert.rejects(send(guidance), /permissions changed/)
  assert.equal(writes.length, 1)
  assert.equal(calls.filter((c) => c.name === 't3_thread_launch').length, 1)
  await complete()
})

test('scratch guidance stays in the project from the launch receipt or bound preflight', async () => {
  for (const launch of [false, true]) {
    const { send, complete, hooks, writes, options } = await start({ launch, scratch: true })
    await send(guidance)
    hooks.inspect = async () => ({ projectId: 'another' })
    await assert.rejects(send(guidance), /project or model/)
    assert.equal(writes.length, 1)
    assert.equal(options.target.projectId, undefined)
    await complete()
  }
})

test('idle, busy peer, delegated, redirected, read-only and permission changes do not receive a steer', async () => {
  const { send, complete, hooks, writes } = await start()
  for (const mismatch of [
    { activeRunId: null },
    { status: 'completed' },
    { status: 'waiting' },
    { activeRunId: 'another' },
    { activeRunId: 'other', status: 'starting' },
    { threadId: 'other' },
    { environmentId: 'other' },
    { providerInstanceId: 'other' },
    { model: 'other' },
    { projectId: 'other' },
    { worktreePath: '/elsewhere' },
    { worktreePath: null },
    { readOnly: true },
    { archived: true },
    { runtimeMode: 'full-access' },
    { runtimeMode: 'approval-required' },
    { pendingRequestCount: 1 },
    { pendingQuestionRequestIds: ['question'] },
  ]) {
    hooks.inspect = async () => mismatch
    await assert.rejects(send(guidance), /guidance|writable|project or model|worktree|permissions|pending/)
  }
  assert.deepEqual(writes, [])
  await complete()
})

test('attachments, comparisons, local decisions and oversize guidance are never silently dropped or queued', async () => {
  const { send, complete, calls } = await start()
  const before = calls.length
  for (const patch of [
    { local: true },
    { mode: 'decision' as const },
    { role: 'assistant' as const },
    { steering: false },
    { images: [image] },
    { citations: [{ ...guidance.citations![0], images: [image] }] },
    { comparison: { from: 'v1', to: 'v2' } },
    { text: '', citations: [] },
    { text: 'x'.repeat(120000) },
  ])
    await assert.rejects(send({ ...guidance, ...patch }), /guidance|Queue/)
  assert.equal(calls.length, before)
  await complete()
})

test('only a matching steered receipt can confirm the instruction', async () => {
  const { send, complete, hooks, writes } = await start()
  for (const mismatch of [
    { threadId: 'other' },
    { runId: 'other' },
    { delivery: 'started' },
    { delivery: 'queued' },
    { delivery: 'restarted' },
  ]) {
    hooks.reply = async () => mismatch
    await assert.rejects(send({ ...guidance, id: crypto.randomUUID() }), /did not confirm/)
  }
  assert.equal(writes.length, 5)
  await complete()
})

test('a lost receipt retries the same request only if the turn is still active', async () => {
  for (const changed of [false, true]) {
    const { send, complete, hooks, writes } = await start()
    hooks.reply = async () => {
      if (writes.length > 1) return {}
      if (changed) hooks.inspect = async () => ({ activeRunId: 'another' })
      throw new Error('Connection reset')
    }
    if (changed) await assert.rejects(send(guidance), /no longer/)
    else {
      await send(guidance)
      assert.deepEqual(writes[0], writes[1])
    }
    assert.equal(writes.length, changed ? 1 : 2)
    await complete()
  }
})

for (const [stage, hook, stop] of [
  ['completion during preflight', 'inspect', false],
  ['stop during preflight', 'inspect', true],
  ['completion after dispatch', 'reply', false],
] as const) {
  test(stage + ' preserves only dispatched guidance', async () => {
    const { send, hooks, writes, complete } = await start()
    const blocked = gate()
    const entered = gate()
    hooks[hook] = async () => {
      entered.release()
      await blocked.wait
      return {}
    }
    const pending = hook === 'inspect' ? assert.rejects(send(guidance)) : send(guidance)
    await entered.wait
    await complete(stop)
    if (hook === 'inspect') await pending
    blocked.release()
    if (hook === 'reply') await pending
    assert.equal(writes.length, hook === 'reply' ? 1 : 0)
  })
}

test('only the authored turn after an image handoff can be steered, never a parent advisory', async () => {
  const edit = await start({ imagePrompt: true })
  await edit.send(guidance)
  await edit.complete()
  const parent = await start({ advisory: true })
  await parent.complete()
})

test('a parent relay revokes the old handler and exposes only the resumed child', async () => {
  const child = await start({ relay: true })
  const first = child.send
  await first(guidance)
  await child.resume()
  await assert.rejects(first(guidance), /no longer/)
  await child.send({ ...guidance, id: 'second-guide' })
  await child.complete()
  assert.equal(child.writes.length, 2)
})
