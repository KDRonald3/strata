import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import type { RunOptions } from '../server/runner.ts'
import { Runs } from '../server/runs.ts'
import { exampleProject } from '../src/lib/example.ts'
import { applyJobProgress, type JobProgress } from '../src/lib/job-progress.ts'
import type { Job } from '../src/lib/model.ts'

async function begin(t: TestContext, pageSize = 4096) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] })
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA page_size=' + pageSize)
  const frames: { job: Job; progress?: JobProgress }[] = []
  const runs = new Runs(db, (job, progress) => frames.push({ job, progress }))
  t.after(() => {
    runs.close()
    db.close()
  })
  const project = exampleProject()
  let answer!: { resolve: (text: string) => void; reject: (error: Error) => void }
  let turn!: RunOptions
  runs.start(project, project.threads[0].id, project.boards[0].id, {
    id: 'test',
    mode: 'ask',
    runner: {
      run(options) {
        turn = options
        return new Promise<string>((resolve, reject) => {
          answer = { resolve, reject }
        })
      },
    },
  })
  await nextTick()
  const checkpoint = () => db.prepare('SELECT payload FROM agent_runs').get()?.payload as string
  return { db, runs, frames, answer, turn, checkpoint }
}

test('sparse T3 bursts flush on the next tick, then throttle and preserve command updates and text', async (t) => {
  const { frames, turn, answer, runs } = await begin(t)
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const command = {
    type: 'activity',
    kind: 'command',
    id: 'check',
    title: 'Check',
    state: 'running',
  } as const
  turn.onEvent({ type: 'text', delta: '🛠'.repeat(14000) })
  turn.onEvent({ ...command, detail: 'output' })
  turn.onEvent({ ...command, id: 'test' })
  assert.equal(frames.length, 1)
  t.mock.timers.tick(1)
  assert.equal(frames.length, 2)
  const start = frames[0].job
  const first = frames[1]
  assert.deepEqual(applyJobProgress(start, first.progress!), first.job)
  assert.equal(start.activities.length, 0)
  now += 20
  turn.onEvent({ type: 'text', delta: ' next' })
  turn.onEvent({ ...command, title: 'Verifying' })
  const reconnect = runs.list()[0]
  turn.onEvent({ type: 'text', delta: ' chunk' })
  turn.onEvent({ ...command, state: 'completed' })
  t.mock.timers.tick(99)
  assert.equal(frames.length, 2)
  t.mock.timers.tick(1)
  assert.equal(frames.length, 3)
  const second = frames[2]
  const update = second.progress!
  assert.equal(update.text, ' next chunk')
  assert.equal(update.changes?.length, 1)
  assert.equal(update.changes![0][1].detail, 'output')
  assert.ok(JSON.stringify(update).length < 256)
  assert.deepEqual(applyJobProgress(first.job, update), second.job)
  assert.deepEqual(applyJobProgress(reconnect, update), second.job)
  assert.equal(first.job.activities[0].state, 'running')
  assert.equal(reconnect.activities[0].title, 'Verifying')
  assert.equal(applyJobProgress(start, update), undefined)
  assert.equal(applyJobProgress(first.job, { ...update, id: 'another-run' }), undefined)
  assert.equal(applyJobProgress(reconnect, { ...update, text: 'different overlap' }), undefined)
  update.changes![0][1].detail = 'tampered'
  assert.equal(runs.get('test')?.activities[0].detail, 'output')
  now += 500
  turn.onEvent({ type: 'text', delta: ' another burst' })
  t.mock.timers.tick(1)
  const third = frames[3]
  assert.equal(third.progress?.text, ' another burst')
  assert.equal(third.progress?.changes, undefined)
  assert.equal(applyJobProgress(second.job, third.progress!)?.activities, second.job.activities)
  answer.resolve('A replacement final answer')
  await nextTick()
  assert.equal(frames[4].progress, undefined)
  assert.equal(frames[4].job.text, 'A replacement final answer')
  assert.equal(frames[4].job.state, 'completed')
})

test('stop includes pending text and activity, and the terminal snapshot removes the stop indicator', async (t) => {
  const { frames, turn, answer, runs } = await begin(t)
  turn.onEvent({ type: 'text', delta: 'Only this part arrived.' })
  turn.onEvent({ type: 'activity', kind: 'agent', state: 'running', id: 'child', title: 'Child' })
  runs.cancel('test')
  assert.deepEqual(applyJobProgress(frames[0].job, frames[1].progress!), frames[1].job)
  assert.equal(frames[1].job.activities.at(-1)!.id, 't3-stop')
  answer.reject(turn.signal.reason)
  await nextTick()
  t.mock.timers.tick(30000)
  assert.equal(frames.length, 3)
  assert.equal(frames[2].progress, undefined)
  assert.equal(frames[2].job.state, 'stopped')
  assert.equal(frames[2].job.text, 'Only this part arrived.')
  assert.deepEqual(
    frames[2].job.activities.map((a) => a.id),
    ['child'],
  )
})

for (const pageSize of [1024, 4096, 65536]) {
  test(
    'active checkpoints retain full recoverable JSON on SQLite pages of ' + pageSize + ' bytes',
    async (t) => {
      const { frames, turn, db, checkpoint } = await begin(t, pageSize)
      const detail = 'command output with quotes " and newlines\n'.repeat(240)
      const prefix = 'unicode 🚀 and braces {}\n'.repeat(450)
      turn.onEvent({ type: 'activity', kind: 'command', id: 'c', title: 'Run', state: 'running', detail })
      turn.onEvent({ type: 'text', delta: prefix })
      t.mock.timers.tick(120)
      const first = checkpoint()
      assert.deepEqual(JSON.parse(first), JSON.parse(JSON.stringify(frames[1].job)))
      assert.ok(Buffer.byteLength(first) - Buffer.byteLength(JSON.stringify(frames[1].job)) < 8192)
      turn.onEvent({ type: 'text', delta: 'ü' })
      t.mock.timers.tick(120)
      const second = checkpoint()
      assert.equal(Buffer.byteLength(second), Buffer.byteLength(first))
      assert.equal(JSON.parse(second).text, prefix + 'ü')
      db.exec('PRAGMA query_only=ON')
      t.mock.method(console, 'warn', () => {})
      turn.onEvent({ type: 'text', delta: ' transient' })
      t.mock.timers.tick(120)
      assert.equal(checkpoint(), second)
      db.exec('PRAGMA query_only=OFF')
      turn.onEvent({ type: 'text', delta: ' restored' })
      t.mock.timers.tick(120)
      // Simulate restart after an abrupt exit with no final publication.
      const restored = new Runs(db, () => {})
      const recovered = restored.get('test')!
      assert.equal(recovered.state, 'failed')
      assert.equal(recovered.text, prefix + 'ü transient restored')
      assert.equal(recovered.activities[0].detail, detail)
      assert.equal(checkpoint(), JSON.stringify(recovered))
      restored.close()
    },
  )
}
