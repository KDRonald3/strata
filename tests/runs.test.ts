import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises'
import type { Runner, RunOptions } from '../server/runner.ts'
import { Runs } from '../server/runs.ts'
import type { Job, Project } from '../src/lib/model.ts'

type MockCall = RunOptions & { finish: (text: string) => void; fail: (error: Error) => void }

function project(): Project {
  return {
    id: 'proj',
    name: 'Acorn OS',
    color: 'mint',
    createdAt: 1,
    versions: [],
    baseVersionId: null,
    boards: [
      {
        id: 'board',
        title: 'Kernel',
        edges: [],
        blocks: [
          {
            id: 'queue',
            kind: 'component',
            title: 'Shared queue',
            body: 'Delay wakeups until dispatch.',
            glyph: 'box',
            color: 'blue',
            x: 0,
            y: 0,
            width: 160,
            height: 80,
          },
        ],
      },
    ],
    threads: ['main', 'test'].map((id) => ({ id, title: id, createdAt: 1, updatedAt: 1, messages: [] })),
  }
}

function harness(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const calls: MockCall[] = []
  const updates: Job[] = []
  const runner: Runner = {
    run: (request) => new Promise<string>((finish, fail) => calls.push({ ...request, finish, fail })),
  }
  const runs = new Runs(db, (job) => updates.push(job))
  t.after(() => {
    runs.close()
    db.close()
  })
  return { db, calls, updates, runs, opts: { id: 'one', mode: 'ask', runner } as const }
}

test('parallel T3 Code turns are isolated and receive only the tools for their mode', async (t) => {
  const { runs, calls, updates, opts } = harness(t)
  const p = project()
  const first = runs.start(p, 'main', 'board', opts)
  assert.equal(first.state, 'running')
  assert.equal(calls.length, 0)
  assert.throws(() => runs.start(p, 'main', 'board', { ...opts, id: 'second' }), /already active/)
  assert.throws(() => runs.start(p, 'test', 'board', opts), /already exists/)
  runs.start(p, 'test', 'board', { ...opts, id: 'two', model: 'provider/custom:model', mode: 'delegate' })
  await nextTick()
  const [ask, delegate] = calls
  assert.deepEqual(
    ask.tools.map((t) => t.name),
    ['read_design'],
  )
  assert.match(await ask.tools[0].call({}), /Kernel/)
  assert.equal(delegate.model, 'provider/custom:model')
  assert.ok(delegate.tools.some((tool) => tool.name === 'propose_changes'))
  delegate.finish('Reviewed the design.')
  ask.onEvent({ type: 'text', delta: 'Draft' })
  ask.finish('Queue verified.')
  await nextTick()
  assert.equal(first.text, '')
  assert.equal(updates[0].state, 'running')
  assert.equal(runs.get('one')?.text, 'Queue verified.')
  assert.equal(runs.get('two')?.text, 'Reviewed the design.')
  assert.equal(runs.list().filter((j) => j.state === 'completed').length, 2)
})

test('stream updates are coalesced and durable until acknowledged', async (t) => {
  const { runs, calls, updates, db, opts } = harness(t)
  runs.start(project(), 'main', 'board', opts)
  await nextTick()
  const turn = calls[0]
  const event = { type: 'activity', kind: 'command', id: 'cmd', title: 'node check.js' } as const
  turn.onEvent({ ...event, state: 'running' })
  for (let i = 0; i < 100; i++) turn.onEvent({ type: 'text', delta: 'x' })
  turn.onEvent({ ...event, state: 'completed', detail: 'pass' })
  runs.acknowledge('one')
  assert.equal(updates.length, 1)
  await delay(160)
  assert.equal(updates.length, 2)
  assert.equal(updates[1].text, 'x'.repeat(100))
  assert.equal(updates[1].activities.length, 1)
  assert.equal(updates[1].activities[0].detail, 'pass')
  updates[1].activities[0].detail = 'tampered'
  assert.equal(runs.get('one')?.activities[0].detail, 'pass')
  turn.finish('All tests passed.')
  await nextTick()
  assert.equal(updates.length, 3)
  assert.equal(updates[2].state, 'completed')
  runs.close()
  const reopened = new Runs(db, () => {})
  assert.equal(reopened.get('one')?.text, 'All tests passed.')
  reopened.acknowledge('one')
  reopened.close()
  const afterAck = new Runs(db, () => {})
  assert.deepEqual(afterAck.list(), [])
  assert.throws(() => afterAck.start(project(), 'main', 'board', opts), /already finished/)
  await nextTick()
  assert.equal(calls.length, 1)
  afterAck.close()
})

test('a proposal is delivered only after a successful turn, never on cancellation or failure', async (t) => {
  const { runs, calls, opts } = harness(t)
  const p = project()
  const proposal = {
    title: 'Clarify queue',
    reason: 'Make the scheduling requirement explicit.',
    operations: [{ op: 'update_block', boardId: 'board', id: 'queue', block: { body: 'Priority queue' } }],
  }
  for (const result of ['stopped', 'failed', 'completed']) {
    runs.start(p, 'main', 'board', { ...opts, id: result, mode: 'design' })
    await nextTick()
    const call = calls.at(-1)!
    await call.tools.find((t) => t.name === 'propose_changes')!.call(proposal)
    assert.equal(runs.get(result)?.proposal, undefined)
    call.onEvent({ type: 'activity', id: 'p', kind: 'agent', title: 'Worker', state: 'running' })
    if (result === 'stopped') {
      runs.cancel(result)
      assert.equal(call.signal.reason?.name, 'AbortError')
      call.onEvent({ type: 'text', delta: 'late response' })
      call.fail(call.signal.reason)
    } else if (result === 'failed') {
      call.fail(new Error('T3 Code unavailable'))
    } else call.finish('Review the queue change.')
    await nextTick()
    const job = runs.get(result)!
    assert.equal(job.state, result)
    assert.notEqual(job.activities[0].state, 'running')
    if (result === 'completed') {
      assert.equal(job.proposal?.status, 'pending')
      assert.equal(job.proposal?.changes.length, 1)
    } else {
      assert.equal(job.text, '')
      assert.equal(job.proposal, undefined)
    }
    assert.equal(p.boards[0].blocks[0].body, 'Delay wakeups until dispatch.')
  }
})

test('Stop stays pending until T3 confirms, reserves the thread and ignores duplicate requests', async (t) => {
  const { runs, calls, opts, updates } = harness(t)
  const p = project()
  runs.start(p, 'main', 'board', opts)
  runs.start(p, 'test', 'board', { ...opts, id: 'two' })
  await nextTick()
  const [one, two] = calls
  one.onEvent({ type: 'text', delta: 'Already received' })
  runs.cancel('one')
  assert.equal(one.signal.aborted, true)
  assert.equal(two.signal.aborted, false)
  assert.equal(updates.at(-1)?.state, 'running')
  assert.deepEqual(updates.at(-1)?.activities.at(-1), {
    id: 't3-stop',
    kind: 'status',
    title: 'Requesting stop in T3 Code',
    state: 'running',
  })
  const count = updates.length
  runs.cancel('one')
  runs.acknowledge('one')
  assert.equal(updates.length, count)
  assert.equal(runs.get('one')?.state, 'running')
  assert.throws(() => runs.start(p, 'main', 'board', { ...opts, id: 'overlap' }), /already active/)
  runs.cancel('two')
  two.fail(new DOMException('Interrupted in T3 Code', 'AbortError'))
  await nextTick()
  assert.equal(runs.get('one')?.state, 'running')
  assert.equal(runs.get('two')?.state, 'stopped')
  one.fail(one.signal.reason)
  await nextTick()
  assert.equal(runs.get('one')?.state, 'stopped')
  assert.equal(runs.get('one')?.text, 'Already received')
  assert.deepEqual(runs.get('one')?.activities, [])
  runs.cancel('one')
  assert.equal(runs.get('one')?.state, 'stopped')
})

test('interrupt failures keep actionable T3 errors and a completed response can win the race', async (t) => {
  const { runs, calls, opts } = harness(t)
  for (const name of ['StopUnconfirmedError', 'Error']) {
    runs.start(project(), 'main', 'board', { ...opts, id: name })
    await nextTick()
    runs.cancel(name)
    const error = new Error('The machine disconnected. Check your T3 Code thread.')
    error.name = name
    calls.at(-1)!.fail(error)
    await nextTick()
    assert.equal(runs.get(name)?.state, 'failed')
    assert.equal(runs.get(name)?.error, error.message)
    assert.deepEqual(runs.get(name)?.activities, [])
  }
  runs.start(project(), 'main', 'board', opts)
  await nextTick()
  runs.cancel(opts.id)
  calls.at(-1)!.finish('The turn had already finished.')
  await nextTick()
  assert.equal(runs.get(opts.id)?.state, 'completed')
  assert.deepEqual(runs.get(opts.id)?.activities, [])
})

test('a lost stop confirmation expires once and late events cannot change the outcome', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { runs, calls, opts, updates } = harness(t)
  runs.start(project(), 'main', 'board', opts)
  await nextTick()
  runs.cancel(opts.id)
  t.mock.timers.tick(29_999)
  runs.cancel(opts.id)
  assert.equal(runs.get(opts.id)?.state, 'running')
  t.mock.timers.tick(1)
  const expired = runs.get(opts.id)
  assert.equal(expired?.state, 'failed')
  assert.match(expired?.error ?? '', /did not confirm the stop.*Check your T3 Code thread/)
  assert.deepEqual(expired?.activities, [])
  const count = updates.length
  calls[0].onEvent({ type: 'text', delta: 'late' })
  calls[0].fail(calls[0].signal.reason)
  await nextTick()
  t.mock.timers.tick(60_000)
  assert.equal(updates.length, count)
  assert.deepEqual(runs.get(opts.id), expired)
})

test('early cancellation, interrupted runs and shutdown never leave a live spinner', async (t) => {
  const { db, runs, calls, opts } = harness(t)
  runs.start(project(), 'main', 'board', opts)
  runs.cancel('one')
  await nextTick()
  assert.equal(calls.length, 0)
  runs.start(project(), 'main', 'board', { ...opts, id: 'two' })
  await nextTick()
  const recovered = new Runs(db, () => {})
  assert.equal(recovered.get('two')?.state, 'failed')
  assert.match(recovered.get('two')?.error ?? '', /Check your T3 Code thread/)
  assert.equal(recovered.get('one')?.state, 'stopped')
  recovered.close()
  runs.close()
  assert.equal(calls[0].signal.reason?.name, 'ShutdownError')
  assert.match(runs.get('two')?.error ?? '', /Work may still be running/)
  calls[0].finish('late')
  await nextTick()
  assert.equal(runs.get('two')?.state, 'failed')
  assert.throws(() => runs.start(project(), 'main', 'board', opts), /closed/)
})

test('shutdown releases a pending stop immediately and clears its deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { runs, calls, db, opts, updates } = harness(t)
  runs.start(project(), 'main', 'board', opts)
  await nextTick()
  runs.cancel(opts.id)
  runs.close()
  const terminal = runs.get(opts.id)
  assert.equal(terminal?.state, 'failed')
  assert.match(terminal?.error ?? '', /Strata disconnected/)
  assert.deepEqual(terminal?.activities, [])
  const count = updates.length
  calls[0].fail(calls[0].signal.reason)
  await nextTick()
  t.mock.timers.tick(60_000)
  assert.equal(updates.length, count)
  const reopened = new Runs(db, () => {})
  assert.equal(reopened.get(opts.id)?.error, terminal?.error)
  reopened.close()
})

test('invalid run requests do not create a job or launch the runner', (t) => {
  const { runs, calls, opts } = harness(t)
  const p = project()
  assert.throws(() => runs.start(p, 'missing', 'board', opts))
  assert.throws(() => runs.start(p, 'main', 'missing', opts))
  assert.throws(() => runs.start(p, 'main', 'board', { ...opts, id: '!' }))
  assert.equal(runs.list().length, 0)
  assert.equal(calls.length, 0)
})

test('storage failures prevent an untracked launch without interrupting an active turn', async (t) => {
  const { runs, calls, updates, db, opts } = harness(t)
  const warning = t.mock.method(console, 'warn', () => {})
  db.exec('PRAGMA query_only = ON')
  assert.throws(() => runs.start(project(), 'main', 'board', opts))
  assert.equal(runs.list().length, 0)
  assert.equal(calls.length, 0)
  db.exec('PRAGMA query_only = OFF')
  runs.start(project(), 'main', 'board', opts)
  await nextTick()
  db.exec('PRAGMA query_only = ON')
  calls[0].finish('Turn completed.')
  await nextTick()
  assert.equal(warning.mock.callCount(), 1)
  assert.equal(updates.at(-1)?.text, 'Turn completed.')
  assert.equal(runs.get('one')?.state, 'completed')
  db.exec('PRAGMA query_only = OFF')
  runs.acknowledge('one')
  assert.deepEqual(runs.list(), [])
})
