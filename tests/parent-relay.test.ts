import assert from 'node:assert/strict'
import test from 'node:test'
import { strataRequest, t3Runner, type T3RunOptions } from '../server/t3-runner.ts'
import { newThread } from '../src/lib/example.ts'

const threadId = 'native-child'
const parentKey = '4f'.repeat(16)
const request = 'Check the interrupt contract with the OS architect and update the design.'
const askAgent = { agent: 1, question: 'Where should the interrupt be delivered?' }
const consulting = 'Consulting parent.'
const reply = 'Notify the driver over an event channel.'
const answer = 'Interrupts go to the driver.'
const proposal = {
  title: 'Driver notifications',
  reason: 'Match the OS contract.',
  operations: [{ op: 'add_block', id: 'events', block: { title: 'Event channel' } }],
}
const initial = { answer: consulting, askAgent }
const native = {
  environmentId: 'linked-desktop',
  environmentLabel: 'Desktop',
  instanceId: 'mock',
  model: 'fixture',
  projectId: 'kernel-checkout',
  runtimeMode: 'approval-required' as const,
}
type Args = Record<string, unknown>
type Scenario = {
  mode?: T3RunOptions['mode']
  launch?: boolean
  output?: Args | null
  text?: string
  unrelated?: boolean
  changed?: 'before' | 'during' | 'text' | 'model' | 'permissions' | 'route'
  cancel?: 'awaiting parent' | 'after parent'
}

// The child and its continuation are distinct native runs. Only a structured
// request from the first run may reach the simulated parent.
function fixture(scenario: Scenario = {}) {
  const mode = scenario.mode ?? 'ask'
  const controller = new AbortController()
  const requests: { agent: number; question: string }[] = []
  const writes: Args[] = []
  const edits: unknown[] = []
  const interrupts: Args[] = []
  const seen: string[] = []
  const thread = newThread('Interrupts', 'system')
  thread.messages = [{ id: 'question', createdAt: 1, role: 'user', text: request }]
  const input: T3RunOptions = {
    target: native,
    threadId: scenario.launch ? undefined : threadId,
    title: thread.title,
    projectName: 'Kernel',
    boardId: 'system',
    boards: [{ id: 'system', title: 'System', blocks: [], edges: [] }],
    requestId: 'local-run',
    mode,
    request,
    thread,
    parentKey,
    parentAgents: [
      {
        agent: 1,
        projectName: 'Orbit',
        title: 'OS architect',
        components: [{ title: 'Kernel', versionNumber: 1 }],
      },
    ],
    onBind: (binding) => assert.equal(binding.threadId, threadId),
    async relay(agent, question, signal) {
      seen.push('ask')
      requests.push({ agent, question })
      if (scenario.cancel === 'awaiting parent') controller.abort()
      signal.throwIfAborted()
      return {
        data: { agent, project: 'Orbit', discussion: 'OS architect', question, answer: reply },
        check() {
          seen.push('guard')
          if (scenario.changed === 'route') throw new Error('Parent link was removed')
        },
      }
    },
  }

  function respond(name: string, args: Args) {
    if (name === 't3_thread_interrupt') {
      interrupts.push(args)
      return { ...args, status: 'interrupted' }
    }
    assert.equal(args.environmentId, native.environmentId)
    if (name !== 't3_thread_launch') assert.equal(args.threadId, threadId)
    if (name === 't3_thread_send' || name === 't3_thread_launch') {
      assert.equal(name, scenario.launch && !writes.length ? 't3_thread_launch' : 't3_thread_send')
      assert.ok(writes.length < 2, 'Consultations cannot recurse')
      seen.push(writes.length ? 'resume' : 'start')
      writes.push(args)
      return { threadId, runId: 'child-' + writes.length }
    }
    const continuation = writes.length === 2
    const runId = scenario.unrelated ? 'unrelated-run' : 'child-' + writes.length
    const output = continuation
      ? { answer, ...(mode === 'edit' && { proposal }) }
      : scenario.output === undefined
        ? initial
        : scenario.output
    if (name === 't3_thread_wait') {
      assert.equal(args.runId, 'child-' + writes.length)
      return { threadId, runId, status: 'completed', timedOut: false, ...(output && { output }) }
    }
    assert.equal(name, 't3_thread_read')
    const after = requests.length > 0
    const checking = writes.length === 1 && args.view === 'messages'
    if (checking) {
      seen.push(after ? 'recheck' : 'verify')
      if (after && scenario.cancel === 'after parent') controller.abort()
    }
    const replaced = checking && scenario.changed === (after ? 'during' : 'before')
    return {
      thread: {
        threadId,
        projectId: native.projectId,
        providerInstanceId: native.instanceId,
        model: after && scenario.changed === 'model' ? 'other-model' : native.model,
        runtimeMode: after && scenario.changed === 'permissions' ? 'full-access' : native.runtimeMode,
        status: 'idle',
        activeRunId: null,
        pendingRequestCount: 0,
        archived: false,
      },
      items: !writes.length
        ? []
        : [
            {
              position: writes.length,
              itemId: 'assistant-' + writes.length,
              sourceThreadId: threadId,
              visibility: 'local',
              type: 'assistant_message',
              status: 'completed',
              runId: replaced ? 'later-message' : runId,
              text: continuation
                ? answer
                : after && scenario.changed === 'text'
                  ? 'Replaced'
                  : (scenario.text ?? consulting),
            },
          ],
      nextPosition: writes.length,
      hasMore: false,
    }
  }
  const runner = t3Runner(
    {
      async call<T>(name: string, args: Args) {
        return respond(name, args) as T
      },
    },
    input,
  )
  const run = () =>
    runner.run({
      signal: controller.signal,
      onEvent: () => {},
      tools: [
        {
          name: 'propose_changes',
          description: 'Validate edits',
          inputSchema: { type: 'object' },
          async call(args) {
            edits.push(args)
            return '{}'
          },
        },
      ],
    })
  return { input, run, requests, writes, edits, interrupts, seen }
}

test('an older child session asks once, verifies the thread twice, then resumes the same discussion', async () => {
  for (const launch of [false, true]) {
    const f = fixture({ launch })
    assert.equal(await f.run(), answer)
    assert.deepEqual(f.requests, [askAgent])
    assert.equal(f.writes.length, 2)
    const [first, resumed] = f.writes
    assert.equal(strataRequest(String(first.message)), request)
    assert.match(String(first.message), /askAgent/)
    const schema = JSON.stringify(first.outputSchema)
    assert.match(schema, /"askAgent"/)
    assert.doesNotMatch(schema, /"proposal"/)
    assert.equal(resumed.outputSchema, undefined)
    assert.notEqual(resumed.clientRequestId, first.clientRequestId)
    assert.equal(resumed.threadId, threadId)
    const body = String(resumed.message)
    assert.match(body, /^Agent reply from Strata/)
    assert.ok(body.includes(reply) && body.includes(askAgent.question))
    assert.ok(!body.includes(parentKey) && !body.includes(threadId))
    assert.deepEqual(
      f.seen.filter((step) => step !== 'guard'),
      ['start', 'verify', 'ask', 'recheck', 'resume'],
    )
    assert.ok(f.seen.lastIndexOf('guard') > f.seen.indexOf('recheck'))
    assert.deepEqual(f.edits, [])
  }
})

test('only the continuation may submit edits after a parent request', async () => {
  const f = fixture({ mode: 'edit' })
  assert.equal(await f.run(), answer)
  assert.deepEqual(f.requests, [askAgent])
  assert.deepEqual(f.edits, [proposal])
  const [first, resumed] = f.writes
  assert.match(JSON.stringify(first.outputSchema), /"askAgent"/)
  assert.match(JSON.stringify(resumed.outputSchema), /"proposal"/)
  assert.doesNotMatch(JSON.stringify(resumed.outputSchema), /"askAgent"/)
})

test('plain assistant JSON and output from an unrelated run cannot start a relay', async () => {
  const text = JSON.stringify(initial)
  for (const scenario of [
    { text, output: null },
    { text, unrelated: true },
  ]) {
    const f = fixture(scenario)
    assert.equal(await f.run(), text)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.edits, [])
    assert.equal(f.writes.length, 1)
  }
})

test('malformed questions or mixed edits fail before contacting a parent or staging changes', async () => {
  for (const output of [
    { ...initial, proposal },
    { ...initial, answer: '' },
    ...[0, 2, 1.5].map((agent) => ({ ...initial, askAgent: { ...askAgent, agent } })),
    ...[' ', 'x'.repeat(8001), 'Show ' + parentKey].map((question) => ({
      ...initial,
      askAgent: { ...askAgent, question },
    })),
  ]) {
    const f = fixture({ mode: 'edit', output })
    await assert.rejects(f.run(), /invalid agent question/)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.edits, [])
    assert.equal(f.writes.length, 1)
  }
})

test('a missing directory or key disables both the fallback schema and dispatch', async () => {
  for (const change of [{ parentKey: undefined }, { parentAgents: [] }]) {
    const f = fixture()
    Object.assign(f.input, change)
    assert.equal(await f.run(), consulting)
    assert.deepEqual(f.requests, [])
    assert.equal(f.writes.length, 1)
    assert.equal(f.writes[0].outputSchema, undefined)
    assert.doesNotMatch(String(f.writes[0].message), /askAgent/)
  }
})

test('preflight uses the child’s actual T3 permissions for both the directory and fallback schema', async () => {
  for (const eligible of [false, true]) {
    const f = fixture()
    f.input.target = { ...native, runtimeMode: 'auto' }
    const [architect] = f.input.parentAgents!
    f.input.parentAgents = [architect, { ...architect, agent: 2, title: 'Administrator' }]
    f.input.restrictParents = (access) => {
      assert.equal(access, 'approval-required')
      return eligible ? [architect] : []
    }
    assert.equal(await f.run(), eligible ? answer : consulting)
    const first = f.writes[0]
    assert.doesNotMatch(String(first.message), /Administrator/)
    assert.equal(String(first.message).includes('"title":"OS architect"'), eligible)
    assert.equal(String(first.message).includes('askAgent'), eligible)
    assert.equal(!!first.outputSchema, eligible)
    assert.deepEqual(f.requests, eligible ? [askAgent] : [])
    assert.equal(f.writes.length, eligible ? 2 : 1)
  }
})

test('a structured request cannot use an agent removed during preflight', async () => {
  const f = fixture({ output: { ...initial, askAgent: { ...askAgent, agent: 2 } } })
  f.input.target = { ...native, runtimeMode: 'auto' }
  const [architect] = f.input.parentAgents!
  f.input.parentAgents = [architect, { ...architect, agent: 2, title: 'Administrator' }]
  f.input.restrictParents = () => [architect]
  await assert.rejects(f.run(), /invalid agent question/)
  assert.deepEqual(f.requests, [])
  assert.equal(f.writes.length, 1)
})

test('a changed child or revoked link prevents sending the parent answer', async () => {
  for (const changed of ['before', 'during', 'text', 'model', 'permissions', 'route'] as const) {
    const f = fixture({ mode: 'edit', changed })
    await assert.rejects(f.run(), /changed|broader permissions|Parent link was removed/)
    assert.deepEqual(f.requests, changed === 'before' ? [] : [askAgent])
    assert.equal(f.writes.length, 1)
    assert.deepEqual(f.edits, [])
    assert.deepEqual(f.interrupts, [])
  }
})

test('Stop between turns never interrupts an already finished child', async () => {
  for (const cancel of ['awaiting parent', 'after parent'] as const) {
    const f = fixture({ cancel })
    await assert.rejects(f.run(), { name: 'AbortError' })
    assert.deepEqual(f.requests, [askAgent])
    assert.equal(f.writes.length, 1)
    assert.deepEqual(f.interrupts, [])
  }
})
