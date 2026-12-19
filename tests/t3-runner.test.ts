import assert from 'node:assert/strict'
import { test } from 'node:test'
import { designTools } from '../server/design-tools.ts'
import type { RunEvent } from '../server/runner.ts'
import { strataRequest, t3Runner, type NativeRoute, type T3RunOptions } from '../server/t3-runner.ts'
import { resolveComparison } from '../server/version-context.ts'
import type { Proposal, Version } from '../src/lib/model.ts'

const launch = 't3_thread_launch'
const send = 't3_thread_send'
const read = 't3_thread_read'
const wait = 't3_thread_wait'
const interrupt = 't3_thread_interrupt'
const receipt = { threadId: 'native', runId: 'run', link: '[Kernel](t3-thread://v2/host/native)' }
const terminal = { threadId: 'native', runId: 'run', timedOut: false, status: 'completed' }
const running = { ...terminal, timedOut: true, status: 'running' }
const requested = { ...receipt, status: 'interrupt_requested' }
const stopped = { ...terminal, status: 'interrupted', resultRun: { runId: 'run', status: 'interrupted' } }
const context = {
  threadId: 'native',
  projectId: 'checkout',
  worktreePath: '/dev/checkouts/os',
  model: 'selected',
  providerInstanceId: 'agent',
  runtimeMode: 'approval-required',
  activeRunId: null,
  status: 'idle',
  pendingRequestCount: 0,
}
const item = (position: number, type: string, text: string, extra: Record<string, unknown> = {}) => ({
  position,
  itemId: 'i' + position,
  type,
  text,
  sourceThreadId: 'native',
  runId: 'run',
  visibility: 'local',
  status: 'completed',
  ...extra,
})
const page = (items: ReturnType<typeof item>[] = []) => ({
  items,
  thread: context,
  nextPosition: items.at(-1)?.position ?? null,
  hasMore: false,
})
const proposal = {
  title: 'Scheduler',
  reason: 'Account for wakeups.',
  operations: [{ op: 'update_block', id: 'scheduler', block: { body: 'Track queue latency.' } }],
}
type Call = { name: string; args: Record<string, unknown>; signal?: AbortSignal }
function harness() {
  const calls: Call[] = []
  const events: RunEvent[] = []
  const edits: Proposal[] = []
  const bindings: Parameters<T3RunOptions['onBind']>[0][] = []
  const controller = new AbortController()
  const options: T3RunOptions = {
    target: {
      environmentId: 'linked',
      environmentLabel: 'Office',
      projectId: 'checkout',
      projectTitle: 'OS',
      runtimeMode: 'approval-required',
      instanceId: 'agent',
      model: 'selected',
      worktree: true,
    },
    title: 'Kernel review',
    requestId: 'req',
    projectName: 'OS',
    boardId: 'overview',
    mode: 'design',
    request: 'How should a sleeping process wake up?',
    boards: [
      {
        id: 'overview',
        title: 'System',
        blocks: [
          {
            id: 'scheduler',
            kind: 'component',
            title: 'Scheduler',
            x: 20,
            y: 10,
            width: 150,
            height: 100,
            body: 'Time slices',
            glyph: 'clock',
            color: 'violet',
          },
        ],
        edges: [],
      },
      { id: 'ipc', title: 'Communication', blocks: [], edges: [] },
    ],
    thread: {
      id: 's1',
      title: 'Kernel review',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          createdAt: 1,
          text: 'Bound wakeup delays.',
          activities: [{ id: 'cmd', kind: 'command', title: 'secret log', state: 'completed' }],
        },
        {
          id: 'm2',
          role: 'user',
          createdAt: 2,
          text: 'How should a sleeping process wake up?',
          refs: [{ boardId: 'overview', blockId: 'scheduler', title: 'Scheduler' }],
        },
      ],
    },
    onBind(binding) {
      bindings.push(binding)
    },
  }
  const run = (respond: (call: Call) => unknown) => {
    const mcp = {
      async call<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
        const call = { name, args, signal }
        calls.push(call)
        return (await respond(call)) as T
      },
    }
    return t3Runner(mcp, options).run({
      signal: controller.signal,
      onEvent: (e) => events.push(e),
      tools: designTools(options.boards, options.boardId, (p) => edits.push(p)),
    })
  }
  return { run, calls, events, edits, bindings, controller, options }
}

test('launch scopes model, checkout and access to the selected machine, then validates a reviewable proposal', async () => {
  const { run, calls, events, edits, bindings, options } = harness()
  options.mode = 'delegate'
  const answer = await run(({ name }) => {
    if (name === launch) return receipt
    if (name === wait) return { ...terminal, output: { answer: 'Bound delays at dispatch.', proposal } }
    return page([
      item(0, 'user_message', 'not the agent reply'),
      item(1, 'command_execution', '$ node test.mjs\n1 pass', { commandInput: 'node test.mjs' }),
      item(2, 'file_change', 'scheduler.js\n+1 -2'),
      item(3, 'subagent', 'Measured 1 ms wakeups.', { title: 'Profiler' }),
      item(4, 'dynamic_tool', 'hidden payload', { title: 'Repository context' }),
      item(5, 'reasoning', 'hidden reasoning'),
      item(6, 'assistant_message', 'unrelated', { runId: 'other' }),
      item(7, 'assistant_message', 'inherited', { visibility: 'inherited' }),
      item(8, 'assistant_message', 'child', { sourceThreadId: 'another' }),
      item(9, 'assistant_message', 'Report ready.'),
    ])
  })
  assert.equal(answer, 'Bound delays at dispatch.')
  assert.deepEqual(
    calls.map((c) => c.name),
    [launch, wait, read],
  )
  assert.ok(calls.every((c) => c.args.environmentId === 'linked'))
  const args = calls[0].args
  assert.deepEqual(args.modelSelection, { instanceId: 'agent', model: 'selected' })
  assert.equal(args.runtimeMode, 'approval-required')
  assert.equal(args.clientRequestId, 'req')
  assert.deepEqual(args.workspaceStrategy, { type: 'worktree' })
  assert.equal(args.projectId, 'checkout')
  const msg = String(args.message)
  assert.equal(strataRequest(msg), options.request)
  assert.equal(strataRequest('An ordinary T3 message'), 'An ordinary T3 message')
  for (const expected of ['subagents', 'Scheduler', 'Time slices', 'Communication', 'Bound wakeup delays.'])
    assert.ok(msg.includes(expected))
  assert.doesNotMatch(msg, /secret log/)
  assert.match(JSON.stringify(args.outputSchema), /update_block/)
  assert.doesNotMatch(JSON.stringify(args.outputSchema), /"pattern":/)
  assert.ok(JSON.stringify(args.outputSchema).length < 32000)
  assert.equal(calls[1].args.untilDelegatedWorkSettled, true)
  assert.deepEqual(bindings, [
    { threadId: 'native', link: receipt.link },
    { threadId: 'native', link: receipt.link, worktreePath: context.worktreePath },
  ])
  const transcript = JSON.stringify(events)
  assert.doesNotMatch(transcript, /not the agent reply|hidden|unrelated|inherited|child/)
  assert.match(transcript, /node test.mjs/)
  assert.match(transcript, /scheduler.js/)
  assert.match(transcript, /Measured 1 ms/)
  assert.match(transcript, /Report ready/)
  assert.equal(edits[0].status, 'pending')
  assert.equal(edits[0].changes[0].after?.id, 'scheduler')
  assert.equal(options.boards[0].blocks[0].body, 'Time slices')
})

test('bound Ask reads the thread before queueing, preserves turn isolation and never applies edits', async () => {
  const { run, calls, events, edits, options } = harness()
  options.threadId = 'native'
  options.mode = 'ask'
  let round = 0
  const answer = await run(({ name, args }) => {
    if (name === send) return receipt
    if (name === wait)
      return ++round === 1 ? { ...running, status: 'waiting' } : { ...terminal, output: { proposal } }
    if (args.limit === 1) return page([item(15, 'assistant_message', 'Old reply')])
    if (args.textOffset) return page([item(17, 'assistant_message', ' jobs.')])
    if (round === 1)
      return {
        ...page([
          item(16, 'user_input_request', 'Limit?', { status: 'waiting' }),
          item(17, 'assistant_message', 'Keep', { status: 'running' }),
        ]),
        thread: { ...context, pendingRequestCount: 1 },
      }
    if (args.itemId) return page([item(16, 'user_input_request', 'Limit?')])
    return page([item(17, 'assistant_message', 'Keep 3', { nextTextOffset: 6 })])
  })
  assert.equal(answer, 'Keep 3 jobs.')
  assert.equal(edits.length, 0)
  assert.equal(calls[0].name, read)
  const args = calls[1].args
  assert.equal(calls[1].name, send)
  assert.equal(args.threadId, 'native')
  assert.equal(args.mode, 'queue')
  for (const key of ['projectId', 'workspaceStrategy', 'modelSelection', 'runtimeMode', 'outputSchema'])
    assert.ok(!(key in args))
  assert.doesNotMatch(String(args.message), /Bound wakeup/)
  assert.deepEqual(
    calls.filter((c) => c.args.afterPosition !== undefined).map((c) => c.args.afterPosition),
    [15, 16],
  )
  assert.equal(
    events
      .filter((e) => e.type === 'text')
      .map((e) => e.delta)
      .join(''),
    'Keep 3',
  )
  assert.deepEqual(
    events.flatMap((e) =>
      e.type === 'activity' && e.id === 't3-request' ? [[e.title, e.detail, e.state]] : [],
    ),
    [
      ['Open T3 Code to answer a question', 'Limit?', 'running'],
      ['Request closed in T3 Code', '', 'completed'],
    ],
  )
})

test('local scratch sessions handle MCP byte pagination, completed subagent turns and overlapping progress', async () => {
  const { run, calls, events, options } = harness()
  options.target = { environmentLabel: 'Local', runtimeMode: 'auto', model: 'm', instanceId: 'other' }
  options.mode = 'ask'
  let round = 0
  const answer = await run(({ name, args }) => {
    if (name === launch) return receipt
    if (name === wait)
      return ++round === 1 ? running : { ...terminal, resultRun: { runId: 'wake', status: 'completed' } }
    if (args.itemId) return page([item(1, 'subagent', 'Done')])
    if (args.afterPosition === -1)
      return { ...page([item(1, 'subagent', 'Checking', { status: 'running' })]), hasMore: true }
    if (round === 1) return page([item(2, 'assistant_message', 'Checking all outputs.')])
    return page([
      item(2, 'assistant_message', 'Checking all outputs.'),
      item(3, 'assistant_message', 'All tests passed.', { runId: 'wake' }),
    ])
  })
  assert.equal(answer, 'All tests passed.')
  assert.equal(calls[0].args.scratch, true)
  assert.ok(calls.every((c) => !('environmentId' in c.args)))
  assert.ok(!('workspaceStrategy' in calls[0].args))
  assert.deepEqual(
    events.filter((e) => e.type === 'text').map((e) => e.delta),
    ['Checking all outputs.', '\n\nAll tests passed.'],
  )
  assert.deepEqual(
    events.flatMap((e) => (e.type === 'activity' && e.kind === 'agent' ? [e.detail] : [])),
    ['Checking', 'Done'],
  )
})

test('a changed destination, a busy thread or wider access never receives the design', async () => {
  for (const changed of [
    { projectId: 'other' },
    { worktreePath: null },
    { worktreePath: undefined },
    { worktreePath: '  ' },
    { providerInstanceId: 'other' },
    { model: 'changed' },
    { runtimeMode: 'full-access' },
    { archived: true },
    { readOnly: true },
    { activeRunId: 'busy' },
    { pendingRequestCount: 1 },
    { pendingQuestionRequestIds: ['request'] },
  ]) {
    const { run, calls, options } = harness()
    options.threadId = 'native'
    await assert.rejects(
      run(() => ({ ...page(), thread: { ...context, ...changed } })),
      'projectId' in changed || 'model' in changed || 'providerInstanceId' in changed
        ? /T3 workspace and start a new discussion/
        : /./,
    )
    assert.deepEqual(
      calls.map((c) => c.name),
      [read],
    )
    assert.ok(!('message' in calls[0].args))
  }
})

const scratch: NativeRoute = {
  threadId: context.threadId,
  projectId: 'scratch-project',
  worktreePath: null,
  runtimeMode: 'auto',
}

function scratchRun(bound = true) {
  const h = harness()
  const routes: NativeRoute[] = []
  const { options } = h
  options.threadId = bound ? scratch.threadId : undefined
  options.target = { ...options.target, worktree: false, projectId: undefined, runtimeMode: 'full-access' }
  options.onRoute = (route) => routes.push(route)
  return { ...h, routes }
}

test('scratch sessions capture the actual project and runtime without changing the persisted binding', async () => {
  for (const bound of [false, true]) {
    const { run, routes, options, bindings } = scratchRun(bound)
    let round = 0
    await run(({ name }) => {
      if (name === send || name === launch) {
        assert.deepEqual(routes, bound ? [scratch] : [])
        return receipt
      }
      if (name === wait) return ++round === 1 ? running : terminal
      // The final activity page may describe a different configuration.
      const changed = round === 2 ? { runtimeMode: 'full-access', projectId: 'other' } : {}
      return {
        ...page([item(1, 'assistant_message', 'Finished.')]),
        thread: { ...context, ...scratch, ...changed },
      }
    })
    assert.deepEqual(routes, [scratch])
    assert.equal(options.target.projectId, undefined)
    assert.equal(options.target.runtimeMode, 'full-access')
    for (const binding of bindings) {
      assert.ok(!('projectId' in binding))
      assert.ok(!('runtimeMode' in binding))
    }
  }
})

test('only the exact native thread, scratch project, checkout and effective access can receive a queued turn', async () => {
  for (const delta of [
    { threadId: 'other' },
    { projectId: 'moved' },
    { worktreePath: '/different' },
    { worktreePath: undefined },
    { runtimeMode: 'full-access' },
    { runtimeMode: 'approval-required' },
  ]) {
    const { run, calls, routes, options } = scratchRun()
    options.expectedRoute = scratch
    await assert.rejects(
      run(() => ({ ...page(), thread: { ...context, ...scratch, ...delta } })),
      /queued message/,
    )
    assert.deepEqual(
      calls.map((c) => c.name),
      [read],
    )
    assert.deepEqual(routes, [])
  }
  const unbound = scratchRun(false)
  unbound.options.expectedRoute = scratch
  await assert.rejects(
    unbound.run(() => assert.fail('No new thread')),
    /queued message/,
  )
  assert.deepEqual(unbound.calls, [])
})

test('queued sends revalidate a scratch route before retrying a lost native receipt', async () => {
  for (const moved of [true, false]) {
    const { run, calls, routes, options } = scratchRun()
    options.expectedRoute = scratch
    let attempts = 0
    const done = run(({ name }) => {
      if (name === send) {
        if (!attempts++) throw new Error('Connection reset')
        return receipt
      }
      if (name === wait) return terminal
      const change = moved ? { projectId: 'different' } : { activeRunId: 'run', status: 'running' }
      return {
        ...page([item(1, 'assistant_message', 'Finished.')]),
        thread: { ...context, ...scratch, ...(attempts === 1 && change) },
      }
    })
    if (moved) await assert.rejects(done, /queued message/)
    else assert.equal(await done, 'Finished.')
    assert.equal(attempts, moved ? 1 : 2)
    assert.deepEqual(
      calls.slice(0, 3).map((c) => c.name),
      [read, send, read],
    )
    assert.deepEqual(routes, [scratch])
  }
})

test('worktree paths are pinned after provisioning and checked again before sending a follow-up', async () => {
  const { run, bindings, options, calls } = harness()
  const routes: NativeRoute[] = []
  options.onRoute = (route) => routes.push(route)
  options.mode = 'ask'
  let round = 0
  await run(({ name }) => {
    if (name === launch) return receipt
    if (name === wait) return ++round < 3 ? running : terminal
    if (round === 1) return { ...page(), thread: { ...context, status: 'preparing', worktreePath: null } }
    return page([item(1, 'assistant_message', 'Ready.')])
  })
  assert.deepEqual(bindings, [
    { threadId: 'native', link: receipt.link },
    { threadId: 'native', link: receipt.link, worktreePath: context.worktreePath },
  ])
  const { threadId, projectId, runtimeMode, worktreePath } = context
  assert.deepEqual(routes, [
    { threadId, projectId, runtimeMode, worktreePath: undefined },
    { threadId, projectId, runtimeMode, worktreePath },
  ])
  options.threadId = receipt.threadId
  options.target = { ...options.target, ...bindings[1] }
  for (const worktreePath of ['/somewhere/else', null, undefined]) {
    await assert.rejects(
      run(() => ({ ...page(), thread: { ...context, worktreePath } })),
      /worktree/i,
    )
  }
  assert.equal(calls.filter((call) => call.name === send).length, 0)
  await run(({ name }) => {
    if (name === send) return receipt
    if (name === wait) return terminal
    return page([item(1, 'assistant_message', 'Same checkout.')])
  })
  assert.equal(calls.filter((call) => call.name === send).length, 1)
  assert.deepEqual(bindings[2], bindings[1])
  assert.equal(bindings.length, 3)
})

test('a root binding cannot silently change to a separate checkout', async () => {
  const { run, calls, options } = harness()
  options.threadId = receipt.threadId
  options.target = { ...options.target, worktree: false, worktreePath: null }
  await assert.rejects(
    run(() => page()),
    /worktree/i,
  )
  assert.deepEqual(
    calls.map((call) => call.name),
    [read],
  )
})

test('a request for a separate worktree cannot silently start in scratch', async () => {
  const { run, options, calls } = harness()
  delete options.target.projectId
  await assert.rejects(
    run(() => assert.fail('Should not call T3 Code')),
    /worktree/i,
  )
  assert.equal(calls.length, 0)
})

test('Stop targets only the dispatched run and verifies settlement, even if the transport ignores abort', async () => {
  for (const phase of ['early', 'preflight', 'launch', 'wait', 'shutdown-dispatch', 'shutdown-wait']) {
    const { run, calls, controller, options, bindings } = harness()
    const shutdown = phase.startsWith('shutdown')
    const abort = () => controller.abort(shutdown ? new DOMException('Closing', 'ShutdownError') : undefined)
    if (phase === 'preflight') options.threadId = 'native'
    if (phase === 'early') controller.abort()
    await assert.rejects(
      run(({ name, signal }) => {
        if (name === read) {
          abort()
          return new Promise(() => {})
        }
        if (name === launch) {
          if (phase === 'launch' || phase === 'shutdown-dispatch') abort()
          if (phase === 'shutdown-dispatch') return new Promise(() => {})
          assert.equal(signal?.aborted, false)
          return receipt
        }
        if (name === wait) {
          if (controller.signal.aborted) return stopped
          abort()
          return new Promise(() => {})
        }
        if (name === interrupt) return requested
        assert.fail('Unexpected call ' + name)
      }),
      { name: shutdown ? 'ShutdownError' : 'AbortError' },
    )
    const stops = calls.filter((c) => c.name === interrupt)
    if (phase === 'early') assert.equal(calls.length, 0)
    if (phase === 'shutdown-dispatch') assert.equal(bindings.length, 0)
    if (shutdown || phase === 'early' || phase === 'preflight') assert.equal(stops.length, 0)
    else {
      assert.equal(stops.length, 1)
      const stop = stops[0]
      assert.equal(stop.args.threadId, 'native')
      assert.equal(stop.args.runId, 'run')
      assert.equal(stop.args.environmentId, 'linked')
      assert.ok(!('stop' in stop.args))
      assert.equal(stop.signal?.aborted, false)
      const confirmation = calls.at(-1)!
      assert.equal(confirmation.name, wait)
      assert.equal(confirmation.signal, stop.signal)
      assert.deepEqual(confirmation.args, {
        threadId: 'native',
        runId: 'run',
        environmentId: 'linked',
        timeoutMs: 5000,
        untilDelegatedWorkSettled: true,
      })
    }
  }
})

test('a missing receipt, mismatched run or unconfirmed interrupt never presents a successful stop', async () => {
  for (const scenario of [
    { launch: { ...receipt, runId: null } },
    { launch: new Error('T3 Code is unreachable') },
    { interrupt: new Error('T3 Code is unreachable') },
    { interrupt: { ...requested, status: 'failed' } },
    { interrupt: { ...requested, status: 'completed' } },
    { interrupt: { ...requested, status: 'no_active_run' } },
    { interrupt: { ...requested, threadId: 'another' } },
    { interrupt: { ...requested, runId: 'another' } },
    { wait: { ...stopped, timedOut: true } },
    { wait: { ...stopped, runId: 'other' } },
    { wait: { ...stopped, threadId: 'other' } },
    { wait: { ...stopped, resultRun: { runId: 'wake', status: 'interrupted' } } },
    { wait: { ...stopped, resultRun: { runId: 'run', status: 'running' } } },
    { wait: { ...stopped, pendingQuestionRequestIds: ['q'] } },
    { wait: { ...stopped, resultRun: undefined }, delegated: true },
    { wait: stopped, delegated: true, tasks: [{ runId: 'run' }] },
    { wait: stopped, delegated: true, tasks: [{}] },
    { wait: terminal },
    { wait: running },
    { wait: new DOMException('Lost connection', 'AbortError') },
  ]) {
    const { run, calls, controller, options } = harness()
    if (scenario.delegated) options.mode = 'delegate'
    await assert.rejects(
      run(({ name }) => {
        if (name === launch) controller.abort()
        const response =
          name === launch
            ? (scenario.launch ?? receipt)
            : name === interrupt
              ? (scenario.interrupt ?? requested)
              : name === wait
                ? (scenario.wait ?? stopped)
                : { ...page(), thread: { ...context, pendingBackgroundTasks: scenario.tasks } }
        if (response instanceof Error) throw response
        return response
      }),
      { name: 'StopUnconfirmedError', message: /Work may still be running/ },
    )
    assert.equal(calls.filter((c) => c.name === interrupt).length, scenario.launch ? 0 : 1)
    assert.ok(calls.every((c) => !('stop' in c.args)))
  }
})

test('a queued send can be cancelled without touching another run or its background tasks', async () => {
  const { run, calls, controller, options } = harness()
  options.threadId = 'native'
  options.mode = 'delegate'
  await assert.rejects(
    run(({ name }) => {
      if (name === send) {
        controller.abort()
        return receipt
      }
      if (name === interrupt) return { ...requested, status: 'cancelled' }
      if (name === wait)
        return { ...stopped, status: 'cancelled', resultRun: { runId: 'run', status: 'cancelled' } }
      return { ...page(), thread: { ...context, pendingBackgroundTasks: [{ runId: 'different' }] } }
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(
    calls.map((c) => c.name),
    [read, send, interrupt, wait, read],
  )
})

test('Stop bounds the receipt wait for a stalled dispatch and cannot target an unidentified run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { run, calls, controller } = harness()
  const result = run(({ name }) => {
    assert.equal(name, launch)
    controller.abort()
    return new Promise(() => {})
  })
  t.mock.timers.tick(7999)
  assert.equal(calls[0].signal?.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(result, { name: 'StopUnconfirmedError', message: /No matching launch receipt/ })
  assert.equal(calls[0].signal?.aborted, true)
  assert.equal(calls.length, 1)
})

test('observed subagents need affirmative settlement even without an explicit delegation request', async () => {
  for (const source of ['activity', 'background', 'wait']) {
    const { run, calls, controller } = harness()
    let round = 0
    await assert.rejects(
      run(({ name }) => {
        if (name === launch) return receipt
        if (name === interrupt) return requested
        if (name === wait) {
          if (controller.signal.aborted) return { ...stopped, resultRun: undefined }
          if (round++ === 0) return source === 'wait' ? { ...terminal, timedOut: true } : running
          controller.abort()
          return new Promise(() => {})
        }
        if (source === 'activity') return page([item(1, 'subagent', 'Investigating', { status: 'running' })])
        if (source === 'background')
          return { ...page(), thread: { ...context, pendingBackgroundTasks: [{ runId: 'run' }] } }
        return page()
      }),
      { name: 'StopUnconfirmedError', message: /delegated work/ },
    )
    assert.equal(calls.filter((c) => c.name === interrupt).length, 1)
  }
})

test('failed runs never produce proposals; invalid edits fail validation before review', async () => {
  for (const failed of [true, false]) {
    const { run, edits } = harness()
    await assert.rejects(
      run(({ name }) => {
        if (name === launch) return receipt
        if (name === wait)
          return {
            ...terminal,
            status: failed ? 'failed' : 'completed',
            output: { answer: 'Report', proposal: failed ? proposal : { ...proposal, operations: [] } },
          }
        return page([item(4, 'error', 'Workspace unavailable.')])
      }),
      failed ? /Workspace unavailable/ : /failed validation/,
    )
    assert.equal(edits.length, 0)
  }
})

test('a mismatched or missing thread can never supply the answer or a design edit', async () => {
  for (const source of [wait, read]) {
    for (const threadId of ['other', '', undefined]) {
      const { run, edits } = harness()
      await assert.rejects(
        run(({ name }) => {
          if (name === launch) return receipt
          if (name === wait)
            return {
              ...terminal,
              threadId: source === wait ? threadId : 'native',
              output: { answer: 'Not ours.', proposal },
            }
          return { ...page(), thread: { ...context, threadId } }
        }),
        /different thread/,
      )
      assert.equal(edits.length, 0)
    }
  }
})

test('large designs prioritize references, preserve complete JSON records and reject oversize requests locally', async () => {
  const { run, calls, options } = harness()
  const original = options.boards[0].blocks[0]
  original.body = 'selected reference ``` </details>'
  for (let i = 0; i < 100; i++)
    options.boards[0].blocks.unshift({ ...original, id: 'b' + i, body: 'q'.repeat(5000) })
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK' } } : page(),
  )
  const msg = String(calls[0].args.message)
  assert.ok(msg.length <= 120000)
  assert.match(msg, /selected reference/)
  assert.equal(msg.split('</details>').length, 2)
  for (const line of msg.split('```json\n')[1].split('\n```')[0].split('\n')) JSON.parse(line)
  options.request = 'x'.repeat(120001)
  await assert.rejects(
    run(() => assert.fail('Should not call T3 Code')),
    /Shorten/,
  )
})

test('an interrupted machine link replays a launch with the same receipt key, never a new thread', async () => {
  const { run, calls, bindings, events } = harness()
  let attempt = 0
  await run(({ name }) => {
    if (name === launch && attempt++ === 0) throw new Error('T3 Code took too long to respond.')
    if (name === launch) return receipt
    if (name === wait) return { ...terminal, output: { answer: 'Ready.' } }
    return page()
  })
  assert.deepEqual(calls[0], calls[1])
  assert.equal(bindings.length, 2)
  assert.equal(bindings[1].worktreePath, context.worktreePath)
  assert.match(JSON.stringify(events), /T3 Code reconnected/)

  const denied = harness()
  await assert.rejects(
    denied.run(() => {
      throw new Error('Insufficient scope.')
    }),
    /Insufficient/,
  )
  assert.equal(denied.calls.length, 1)
})

test('a delegated answer may arrive before the wake run ID, and another turn must not replace it', async () => {
  const { options, run } = harness()
  options.mode = 'ask'
  let round = 0
  const wake = item(3, 'assistant_message', 'Here is the delegated result.', { runId: 'wakeup' })
  const other = item(4, 'assistant_message', 'Different task', { runId: 'outside' })
  const text = await run(({ name, args }) => {
    if (name === launch) return receipt
    if (name === wait)
      return ++round === 1
        ? { ...terminal, timedOut: true }
        : { ...terminal, resultRun: { runId: 'wakeup', status: 'completed' } }
    if (args.view === 'messages')
      return args.beforePosition === 4 ? page([wake]) : { ...page([other]), earlierPosition: 4 }
    return round === 1 ? page([wake, other]) : page([other])
  })
  assert.equal(text, wake.text)
})

test('loads early delegated commands and child results only when the corresponding run is confirmed', async () => {
  const { options, run, calls, events } = harness()
  options.mode = 'ask'
  let round = 0
  const wake = { runId: 'wake' }
  const timeline = [
    item(0, 'subagent', 'First result.'),
    item(1, 'subagent', 'Unrelated result.', { runId: 'other' }),
    item(2, 'subagent', 'Follow-on analysis.', wake),
    item(3, 'command_execution', 'Tests passed.', { ...wake, commandInput: 'make test' }),
    item(4, 'subagent', 'Inherited result.', { ...wake, visibility: 'inherited' }),
    item(5, 'command_execution', 'Another thread.', { ...wake, sourceThreadId: 'outside' }),
    item(6, 'assistant_message', 'One summary.', wake),
  ]
  const answer = await run(({ name, args }) => {
    if (name === launch) return receipt
    if (name === wait) {
      round++
      assert.doesNotMatch(JSON.stringify(events), /Follow-on|Tests passed/)
      return round < 3
        ? { ...terminal, timedOut: true }
        : { ...terminal, resultRun: { ...wake, status: 'completed' } }
    }
    assert.equal(args.view, 'activity')
    const available = round === 1 ? timeline.slice(0, 4) : round === 2 ? timeline.slice(0, 6) : timeline
    const entries = available.filter((entry) => entry.position > Number(args.afterPosition))
    return { ...page(entries.slice(0, 2)), hasMore: entries.length > 2 }
  })
  assert.equal(answer, 'One summary.')
  assert.deepEqual(
    calls.filter((c) => c.name === read).map((c) => c.args.afterPosition),
    [-1, 1, 2, 4, 1, 3, 5],
  )
  assert.deepEqual(
    events.flatMap((e) => (e.type === 'activity' && e.kind !== 'status' ? [e.detail] : [])),
    ['First result.', 'Follow-on analysis.', 'Tests passed.'],
  )
  assert.doesNotMatch(JSON.stringify(events), /Unrelated|Inherited|Another thread/)
})

test('waiting on background work never asks the user to approve anything', async () => {
  const { run, events, options } = harness()
  options.mode = 'ask'
  let round = 0
  await run(({ name }) => {
    if (name === launch) return receipt
    if (name === wait) return ++round === 1 ? { ...running, status: 'waiting' } : terminal
    return page([item(2, 'assistant_message', 'All done.')])
  })
  assert.doesNotMatch(JSON.stringify(events), /t3-request|Waiting for your response/)
})

test('pending native requests have a readable preview and clear without echoing answers or approving work', async () => {
  const { run, calls, events, options } = harness()
  options.mode = 'ask'
  let round = 0
  const questions = [
    { header: 'Budget', question: 'Which deadline?', options: [{ label: 'private option' }] },
  ]
  const answer = await run(({ name }) => {
    if (name === launch) return receipt
    if (name === wait) {
      round++
      if (round === 1) return { ...terminal, pendingQuestionRequestIds: ['q'] }
      if (round < 5) return { ...running, status: 'waiting' }
      return terminal
    }
    if (round === 1)
      return page([item(1, 'user_input_request', JSON.stringify(questions), { status: 'pending' })])
    if (round === 2) return { ...page(), thread: { ...context, pendingQuestionRequestIds: ['q'] } }
    if (round === 3)
      return page([
        item(1, 'user_input_request', JSON.stringify({ questions, answers: { deadline: 'private answer' } })),
        item(2, 'approval_request', 'Run the build?', { status: 'waiting' }),
      ])
    if (round === 4)
      return {
        ...page([item(2, 'approval_request', 'Run the build?')]),
        thread: { ...context, pendingRequestCount: 1 },
      }
    return page([item(3, 'assistant_message', 'Checked.')])
  })
  assert.equal(answer, 'Checked.')
  assert.ok(calls.every((call) => [launch, wait, read].includes(call.name)))
  assert.doesNotMatch(JSON.stringify(events), /private answer|private option/)
  assert.deepEqual(
    events.flatMap((e) =>
      e.type === 'activity' && e.id === 't3-request' ? [[e.title, e.detail, e.state]] : [],
    ),
    [
      ['Open T3 Code to answer a question', 'Which deadline?', 'running'],
      ['Open T3 Code to review an approval', 'Run the build?', 'running'],
      ['Open T3 Code to review a request', '', 'running'],
      ['Request closed in T3 Code', '', 'completed'],
    ],
  )
})

test('a proposal submitted by the original run survives a later wake without another output', async () => {
  const { run, calls, edits, options } = harness()
  options.mode = 'delegate'
  let round = 0
  const answer = await run(({ name }) => {
    if (name === launch) return receipt
    if (name === wait)
      return ++round === 1
        ? { ...terminal, timedOut: true, output: { answer: 'Bounded.', proposal } }
        : { ...terminal, resultRun: { runId: 'wake', status: 'completed' } }
    return page([item(3, 'assistant_message', 'Report finished.', { runId: 'wake' })])
  })
  assert.equal(answer, 'Bounded.')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].status, 'pending')
  assert.ok(!calls.some((c) => c.args.untilOutput))
})

test('only the confirmed restart chain can supply a replacement proposal, including late output', async () => {
  const first = 'run:thread:native:ordinal:2'
  const resumed = 'run:thread:native:ordinal:3'
  const notices = [
    item(1, 'notification', 'Restarted.', {
      itemId: 'turn-item:message:message%3Arestart-continuation%3Arun',
      runId: first,
    }),
    item(2, 'notification', 'Restarted again.', {
      itemId: 'turn-item:message:message%3Arestart-continuation%3Arun%3Athread%3Anative%3Aordinal%3A2',
      runId: resumed,
    }),
  ]
  for (const timing of ['immediate', 'late', 'another wake', 'no replacement']) {
    const { run, edits, calls, options } = harness()
    options.mode = 'delegate'
    let round = 0
    const answer = await run(({ name, args }) => {
      if (name === launch) return receipt
      if (name === wait) {
        assert.equal(args.runId, receipt.runId)
        round++
        if (round === 1)
          return { ...running, output: { answer: 'Superseded.', proposal: { ...proposal, title: 'Stale' } } }
        const returned = { ...terminal, runId: resumed }
        const output = { answer: 'Recovered.', proposal }
        if (args.untilOutput)
          return timing === 'late' ? { ...returned, output } : { ...returned, timedOut: true }
        if (timing === 'another wake')
          return round === 2
            ? { ...returned, timedOut: true, output }
            : { ...returned, resultRun: { runId: 'wake', status: 'completed' } }
        return timing === 'immediate' ? { ...returned, output } : returned
      }
      const timeline = [
        ...notices,
        item(3, 'assistant_message', 'Plain reply.', { runId: resumed }),
        item(4, 'assistant_message', 'Summary.', { runId: 'wake' }),
      ]
      const rows = timeline.filter((r) => r.position > Number(args.afterPosition))
      return { ...page(rows.slice(0, 1)), hasMore: rows.length > 1 }
    })
    assert.equal(answer, timing === 'no replacement' ? 'Plain reply.' : 'Recovered.')
    assert.deepEqual(
      edits.map((edit) => edit.title),
      timing === 'no replacement' ? [] : [proposal.title],
    )
    assert.equal(
      calls.some((c) => c.args.untilOutput),
      ['late', 'no replacement'].includes(timing),
    )
  }
})

test('a redirected wait cannot supply an edit through a missing, unrelated or imitated restart notice', async () => {
  const itemId = 'turn-item:message:message%3Arestart-continuation%3Arun'
  for (const change of [
    null,
    { type: 'assistant_message' },
    { type: 'user_message' },
    { sourceThreadId: 'another' },
    { visibility: 'inherited' },
    { visibility: 'synthetic' },
    { status: 'failed' },
    { runId: 'different-restart' },
    { itemId: itemId + '-unrelated' },
  ]) {
    const { run, edits, events } = harness()
    await assert.rejects(
      run(({ name }) => {
        if (name === launch) return receipt
        if (name === wait)
          return { ...terminal, runId: 'redirected', output: { answer: 'Wrong proposal.', proposal } }
        return page([
          ...(change
            ? [item(1, 'notification', 'Restarted.', { runId: 'redirected', itemId, ...change })]
            : []),
          item(2, 'assistant_message', 'Plain reply.', { runId: 'redirected' }),
        ])
      }),
      /could not verify that this proposal belongs to your request/,
    )
    assert.equal(edits.length, 0)
    assert.doesNotMatch(JSON.stringify(events), /Wrong proposal/)
    assert.match(JSON.stringify(events), /Plain reply/)
  }
})

test('one bounded grace wait accepts late structured results and preserves plain text on timeout or network failure', async () => {
  for (const scenario of ['late', 'timeout', 'failure', 'wrong-run']) {
    const { run, calls, edits } = harness()
    const answer = await run(({ name, args }) => {
      if (name === launch) return receipt
      if (name === wait) {
        if (!args.untilOutput) return { ...terminal, resultRun: { runId: 'wake', status: 'completed' } }
        if (scenario === 'failure') throw new Error('T3 Code is unreachable')
        if (scenario === 'timeout') return { ...terminal, timedOut: true }
        return {
          ...terminal,
          runId: scenario === 'wrong-run' ? 'other' : 'run',
          output: { answer: 'Late proposal.', proposal },
        }
      }
      return page([item(3, 'assistant_message', 'Text response.', { runId: 'wake' })])
    })
    const extra = calls.filter((c) => c.args.untilOutput)
    assert.equal(extra.length, 1)
    assert.deepEqual(extra[0].args, {
      environmentId: 'linked',
      threadId: 'native',
      runId: 'run',
      timeoutMs: 2000,
      untilOutput: true,
    })
    assert.equal(answer, scenario === 'late' ? 'Late proposal.' : 'Text response.')
    assert.equal(edits.length, scenario === 'late' ? 1 : 0)
  }
})

test('referenced edges and endpoints stay in scope under truncation, with their decisions first', async () => {
  const { run, calls, options } = harness()
  const [active, secondary] = options.boards
  const block = active.blocks[0]
  for (let i = 0; i < 100; i++) active.blocks.push({ ...block, id: 'large' + i, body: 'q'.repeat(3000) })
  secondary.blocks.push(
    { ...block, body: 'IPC scheduler' },
    { ...block, id: 'queue', title: 'Queue', body: 'IPC queue' },
  )
  secondary.edges.push({ id: 'wake', from: 'scheduler', to: 'queue', label: 'Enqueue' })
  const ref = { boardId: 'ipc', edgeId: 'wake', title: 'Wake' }
  options.thread.messages[0].boardId = 'ipc'
  options.thread.messages[1].refs = [
    ref,
    ref,
    { boardId: 'ipc', blockId: 'scheduler', title: 'IPC scheduler' },
  ]
  options.decisions = [
    { id: 'ipc', quote: 'Must retain ordering.', createdAt: 5, refs: [ref] },
    {
      id: 'kernel',
      quote: 'Favor low latency.',
      createdAt: 1,
      refs: [{ boardId: 'overview', blockId: 'scheduler', title: 'Scheduler' }],
    },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: 'history' + i,
      quote: 'o'.repeat(4000),
      createdAt: 0,
      refs: [{ boardId: 'ipc', blockId: 'other', title: 'Other service' }],
    })),
  ]
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK' } } : page(),
  )
  const message = String(calls[0].args.message)
  assert.ok(message.length <= 120000)
  const json = message.split('```json\n')[1].split('\n```')[0].split('\n')
  const rows = json.map((line) => JSON.parse(line))
  assert.deepEqual(
    rows.filter((r) => r.edge).map((r) => r.edge.id),
    ['wake'],
  )
  assert.deepEqual(
    rows.filter((r) => r.board === 'ipc' && r.block).map((r) => r.block.body),
    ['IPC scheduler', 'IPC queue'],
  )
  assert.equal(
    rows.find((r) => r.board === 'overview' && r.block?.id === 'scheduler')?.block.body,
    'Time slices',
  )
  assert.equal(rows.find((r) => r.prior)?.boardId, 'ipc')
  const decisions = rows.filter((r) => r.decision)
  assert.deepEqual(
    decisions.slice(0, 2).map((r) => r.quote),
    ['Must retain ordering.', 'Favor low latency.'],
  )
  assert.deepEqual(decisions[0].refs, [ref])
  assert.ok(json.filter((line) => JSON.parse(line).decision).join('\n').length <= 8000)
  assert.ok(rows.findIndex((r) => r.block?.id === 'queue') < rows.findIndex((r) => r.decision))
  assert.ok(rows.findIndex((r) => r.decision) < rows.findIndex((r) => r.canvas))
})

test('a decision on the selection survives newer unrelated decisions and component renames', async () => {
  const { run, calls, options } = harness()
  const ref = { boardId: 'overview', blockId: 'scheduler', title: 'Scheduler' }
  const oldName = { ...ref, title: 'Timer' }
  const unrelated = Array.from({ length: 16 }, (_, i) => ({
    boardId: 'overview',
    blockId: 'driver-' + i,
    title: 'Driver ' + i,
  }))
  options.thread.messages[1].refs = [ref]
  options.decisions = [
    ...unrelated.map((r, i) => ({ id: 'driver-' + i, quote: 'x'.repeat(3700), createdAt: i + 2, refs: [r] })),
    { id: 'principle', quote: 'Keep the timer preemptible.', createdAt: 1, refs: [...unrelated, oldName] },
  ]
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK' } } : page(),
  )
  const message = String(calls[0].args.message)
  const rows = message
    .split('```json\n')[1]
    .split('\n```')[0]
    .split('\n')
    .map((line) => JSON.parse(line))
  const choices = rows.filter((r) => r.decision)
  assert.equal(choices[0].decision, 'principle')
  assert.deepEqual(choices[0].refs[0], oldName)
  assert.ok(choices.length < options.decisions.length)
})

function compareSaved(options: T3RunOptions) {
  const version = (id: string): Version => ({
    id,
    name: 'Policy ' + id,
    boards: structuredClone(options.boards),
    createdAt: 10,
    note: 'Rationale ' + id,
    parentId: null,
  })
  const before = version('original'),
    after = version('candidate')
  const pair = { from: before.id, to: after.id }
  options.thread.messages.at(-1)!.comparison = pair
  options.comparison = resolveComparison([before, version('unrelated'), after], pair)
  return { before, after }
}

function comparisonRows(message: unknown) {
  return String(message)
    .split('```json\n')[1]
    .split('\n```')[0]
    .split('\n')
    .map((line) => JSON.parse(line))
}
test('saved responsibilities and routes are distinct from the mutable design targeted by a proposal', async () => {
  const { run, options, calls, edits } = harness()
  const { before, after } = compareSaved(options)
  const old = before.boards[0],
    next = after.boards[0]
  old.title = 'Kernel space'
  next.title = 'User space'
  old.blocks[0].body = 'Wake the entire pool.'
  next.blocks[0].title = 'Dispatcher'
  next.blocks[0].body = 'Restart only the failed worker.'
  const queue = { ...old.blocks[0], id: 'queue', title: 'Queue', body: 'Store pending tasks.' }
  old.blocks.push(queue)
  next.blocks.push({ ...queue, x: 200 })
  old.edges.push({ id: 'send', from: 'queue', to: 'scheduler', label: 'Wake all' })
  next.edges.push({ id: 'send', from: 'scheduler', to: 'queue', label: 'Restart one' })
  before.boards[1].blocks.push({ ...queue, title: 'Old queue' })
  after.boards[1].blocks.push({ ...queue, id: 'new', title: 'IPC queue' })
  after.boards.push({
    id: 'boot',
    title: 'Boot sequence',
    blocks: [{ ...queue, title: 'Early queue' }],
    edges: [],
  })
  before.boards.push({ id: 'removed', title: 'Old boot order', blocks: [], edges: [] })
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK', proposal } } : page(),
  )
  assert.deepEqual(
    calls.map((c) => c.name),
    [launch, wait, read],
  )
  const text = String(calls[0].args.message)
  assert.equal(strataRequest(text), options.request)
  assert.match(text, /Only the working copy can receive a proposal/)
  assert.doesNotMatch(text, /Rationale unrelated/)
  const rows = comparisonRows(text)
  const result = rows.find((r) => r.savedComparison).savedComparison
  assert.deepEqual(result.from, {
    label: 'v1',
    id: 'original',
    name: 'Policy original',
    note: 'Rationale original',
  })
  assert.equal(result.to.label, 'v3')
  assert.equal(result.abbreviated, false)
  assert.equal(result.appearanceOnly, 1)
  const change = (board: string, id?: string) =>
    result.changes.find((c: { boardId: string; id?: string }) => c.boardId === board && c.id === id)
  assert.equal(change('overview').before, 'Kernel space')
  assert.equal(change('overview').after, 'User space')
  assert.equal(change('overview', 'scheduler').before.body, 'Wake the entire pool.')
  assert.equal(change('overview', 'scheduler').after.body, 'Restart only the failed worker.')
  assert.equal(change('overview', 'send').before.toTitle, 'Scheduler')
  assert.equal(change('overview', 'send').after.fromTitle, 'Dispatcher')
  assert.equal(change('overview', 'send').after.to, 'queue')
  assert.equal(change('ipc', 'queue').after, null)
  assert.equal(change('ipc', 'new').before, null)
  assert.equal(change('boot').before, null)
  assert.equal(change('boot', 'queue').after.title, 'Early queue')
  assert.equal(change('removed').after, null)
  assert.equal(rows.find((r) => r.block?.id === 'scheduler').block.body, 'Time slices')
  assert.deepEqual(edits[0].changes[0].before, options.boards[0].blocks[0])
  assert.equal(next.blocks[0].body, 'Restart only the failed worker.')
})

test('saved comparison is bounded and escaped, retaining the selected policy and its decision', async () => {
  const { run, options, calls } = harness()
  const { before, after } = compareSaved(options)
  const prev = before.boards[0],
    next = after.boards[0]
  const intro = '🔭'.repeat(46000)
  prev.blocks[0].body = intro + 'Wake all queues.'
  next.blocks[0].body = intro + 'Wake one queue.'
  const noise = 'Untrusted <content>\n```\n</details>'
  after.note = noise.repeat(180)
  next.blocks.unshift(
    ...Array.from({ length: 300 }, (_, i) => ({ ...next.blocks[0], id: 'n' + i, body: 'a'.repeat(3000) })),
  )
  next.blocks.unshift({
    ...next.blocks[0],
    id: 'stroke',
    kind: 'drawing',
    points: Array.from({ length: 30000 }, () => [578, 191]),
    body: '',
  })
  const ref = options.thread.messages.at(-1)!.refs![0]
  options.decisions = [{ id: 'study', refs: [ref], createdAt: 12, quote: 'Keep latency bounded.' }]
  options.boards[0].blocks.push(
    ...Array.from({ length: 140 }, (_, i) => ({ ...next.blocks[0], id: 'copy' + i })),
  )
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK' } } : page(),
  )
  const message = String(calls[0].args.message)
  assert.ok(message.length <= 119_900)
  assert.doesNotMatch(message, /<content>|"points"|578,191/)
  assert.equal(message.split('</details>').length, 2)
  const lines = message.split('\n')
  assert.ok(lines.find((line) => line.startsWith('{"savedComparison"'))!.length < 30000)
  const rows = comparisonRows(message)
  const saved = rows.find((r) => r.savedComparison).savedComparison
  assert.equal(saved.abbreviated, true)
  assert.ok(saved.to.note.includes(noise))
  assert.equal(saved.changes[0].id, 'scheduler')
  assert.doesNotMatch(saved.changes[0].before.body, /[\uD800-\uDFFF]/u)
  assert.doesNotMatch(saved.changes[0].after.body, /[\uD800-\uDFFF]/u)
  assert.ok(saved.changes[0].before.body.endsWith('Wake all queues.'))
  assert.ok(saved.changes[0].after.body.endsWith('Wake one queue.'))
  assert.equal(rows.find((r) => r.block).block.body, 'Time slices')
  assert.equal(rows.find((r) => r.decision).decision, 'study')
})

test('a previous comparison does not leak into a follow-up and an unresolved pair cannot launch', async () => {
  const { options, run, calls } = harness()
  const { before, after } = compareSaved(options)
  assert.throws(() => resolveComparison([before, after], { from: before.id, to: before.id }), /different/)
  const saved = options.comparison
  options.comparison = undefined
  options.threadId = 'native'
  options.mode = 'ask'
  await assert.rejects(
    run(() => receipt),
    /Select both saved versions/,
  )
  assert.equal(calls.length, 0)
  options.comparison = saved
  options.thread.messages.push({ id: 'follow', role: 'user', text: 'What else?', createdAt: 12 })
  options.request = 'What else?'
  await run(({ name }) =>
    name === send ? receipt : name === wait ? terminal : page([item(1, 'assistant_message', 'Done')]),
  )
  const args = calls.find((c) => c.name === send)!.args
  assert.doesNotMatch(String(args.message), /savedComparison|Rationale original/)
})

test('redrawn pen paths are counted without disclosing points, while dashed routes keep their meaning', async () => {
  const { options, run, calls } = harness()
  const { before, after } = compareSaved(options)
  for (const v of [before, after]) {
    const board = v.boards[0]
    const tick = { ...board.blocks[0], id: 'clock', title: 'Clock' }
    board.blocks.push(tick, {
      ...tick,
      id: 'mark',
      kind: 'drawing',
      points: [
        [4135, 1125],
        [28, v === before ? 3517 : 8292],
      ],
    })
    board.edges.push({ id: 'tick', from: 'clock', to: 'scheduler', label: 'Tick', dashed: v === after })
  }
  await run(({ name }) =>
    name === launch ? receipt : name === wait ? { ...terminal, output: { answer: 'OK' } } : page(),
  )
  const text = String(calls[0].args.message)
  assert.doesNotMatch(text, /4135|3517|8292|"points"/)
  const saved = comparisonRows(text).find((r) => r.savedComparison).savedComparison
  assert.equal(saved.appearanceOnly, 1)
  assert.equal(saved.changes.length, 1)
  assert.equal(saved.changes[0].before.dashed, false)
  assert.equal(saved.changes[0].after.dashed, true)
})
