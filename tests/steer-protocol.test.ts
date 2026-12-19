import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Api } from '../server/api.ts'
import { designTools } from '../server/design-tools.ts'
import { t3Runner } from '../server/t3-runner.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import type { Message, Thread } from '../src/lib/model.ts'
import type { T3Target } from '../src/lib/remote.ts'
import type { WorkspaceData } from '../src/lib/startup.ts'
import { linkedMachines } from './fixtures/t3-machines.ts'

const binary = process.env.STRATA_TEST_T3_BINARY
const isolated = () =>
  process.platform === 'linux' &&
  Object.values(networkInterfaces())
    .flat()
    .every((n) => n?.internal)

type Receipt = {
  threadId: string
  runId: string
  messageId: string
  delivery: string
}
type Page = {
  thread: { activeRunId: string | null; status: string; runCount: number }
  items: {
    type: string
    status: string
    itemId: string
    messageId: string
    runId: string
    sourceThreadId: string
  }[]
}
type Steer = (message: Message) => Promise<void>
type Machine = Awaited<ReturnType<typeof linkedMachines>>['host']

// Only use the test harness's private T3 connection and HTTP interface.
async function editor(t: TestContext, host: Machine) {
  const names = ['T3CODE_HOME', 'STRATA_T3_BINARY', 'STRATA_MODEL_DIR']
  const previous = names.map((name) => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.T3CODE_HOME = host.baseDir
  process.env.STRATA_T3_BINARY = binary
  process.env.STRATA_MODEL_DIR = join(host.data, 'no-model')
  const api = new Api(host.data)
  const server = createServer((req, res) => api.handle(req, res, req.url!))
  t.after(async () => {
    api.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port + '/api/'
  return async function post<T>(path: string, data: unknown = {}) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-strata': '1' },
      body: JSON.stringify(data),
      signal: t.signal,
    })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result as T
  }
}

// The installed T3 binary handles the real message lifecycle on both sides
// of the link. Only the Codex stdio provider is scripted, with a fixed probe
// that cannot finish until it has received both instructions.
test(
  'Strata steers running turns and queues follow-ups on primary and linked T3 machines',
  {
    skip: !binary || (!isolated() && 'Requires a loopback-only Linux network namespace'),
    timeout: 90000,
  },
  async (t) => {
    assert(binary && isolated())
    const { host, peer } = await linkedMachines(t, binary, true)
    await host.client.connect('approval-required')
    async function targetFor(machine: Machine): Promise<T3Target> {
      const environmentId = machine === peer ? peer.environmentId : undefined
      const { provider, workspace } = await t.waitFor(
        async () => {
          const catalog = await host.catalog.catalog(environmentId)
          const provider = catalog.models.find(
            (m) => m.model === 'strata-protocol-test' && m.instanceId === 'codex',
          )
          const workspace = catalog.projects.find((p) => p.path === machine.cwd)
          assert(provider && workspace, 'Only the isolated provider can run this test.')
          return { provider, workspace }
        },
        { timeout: 6000, interval: 200 },
      )
      return {
        environmentId,
        environmentLabel: machine === host ? 'Main' : 'Remote',
        projectId: workspace.id,
        instanceId: provider.instanceId,
        model: provider.model,
        runtimeMode: 'approval-required',
      }
    }

    async function exercise(machine: Machine, mode: 'ask' | 'design') {
      const target = await targetFor(machine)
      const { environmentId } = target
      const { name, boards } = exampleProject()
      const thread = newThread('Guidance', 'system')
      const request = 'strata-steer-probe'
      thread.messages = [{ id: 'request', role: 'user', text: request, mode, createdAt: Date.now() }]
      const instructions = ['Preserve the boundary.', 'Use an event channel.']
      const writes: { args: Record<string, unknown>; receipt: Receipt }[] = []
      const live: { threadId?: string; steer?: Steer } = {}
      const runner = t3Runner(
        {
          async call<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
            const result = await host.client.call<T>(name, args, signal)
            if (name === 't3_thread_send') {
              assert.equal(args.environmentId, environmentId)
              assert.equal(args.mode, 'steer')
              assert.equal(args.outputSchema, undefined)
              writes.push({ args, receipt: result as Receipt })
            }
            return result
          },
        },
        {
          projectName: name,
          boards,
          boardId: 'system',
          target,
          requestId: crypto.randomUUID(),
          thread,
          title: thread.title,
          request,
          mode,
          onBind: ({ threadId }) => {
            live.threadId = threadId
          },
        },
      )

      const sendGuidance = async () => {
        const ready = join(machine.cwd, '.steer-ready')
        await t.waitFor(() => assert(existsSync(ready) && live.steer), { timeout: 5000 })
        assert(live.threadId && live.steer && existsSync(ready), 'Expected an active T3 turn')
        const ref = { environmentId, threadId: live.threadId }
        const read = () =>
          host.client.call<Page>(
            't3_thread_read',
            { ...ref, view: 'messages', afterPosition: -1, limit: 10 },
            t.signal,
          )
        const initial = await read()
        const runId = initial.thread.activeRunId
        assert(runId)
        assert.equal(initial.thread.status, 'running')
        for (const [i, text] of instructions.entries()) {
          await live.steer({
            id: crypto.randomUUID(),
            role: 'user',
            steering: true,
            createdAt: Date.now(),
            boardId: 'system',
            text,
          })
          assert.equal(writes.length, i + 1)
          const { args, receipt } = writes[i]
          assert.equal(receipt.threadId, ref.threadId)
          assert.equal(receipt.delivery, 'steered')
          assert.equal(receipt.runId, runId)
          assert(receipt.messageId && args.clientRequestId)
          // Simulate a lost response. Replaying the original request must
          // return the same identity even if the read status has changed.
          const retry = await host.client.call<Receipt>('t3_thread_send', args, t.signal)
          assert.equal(retry.messageId, receipt.messageId)
          assert.equal(retry.runId, runId)
          await t.waitFor(
            async () => {
              const active = await read()
              const item = active.items.find((row) => row.messageId === receipt.messageId)
              assert.equal(active.thread.activeRunId, runId)
              assert.equal(item?.status, 'completed')
              assert.equal(item?.itemId, 'turn-item:message:' + encodeURIComponent(receipt.messageId))
            },
            { timeout: 3000 },
          )
        }
        await writeFile(join(machine.cwd, '.finish-steer'), '')
        return { read, ref, runId, staleSteer: live.steer }
      }

      const turn = {
        signal: t.signal,
        tools: designTools(boards, 'system', () => assert.fail('No diagram edits were requested')),
        onEvent: () => {},
        onSteer(send?: Steer) {
          live.steer = send
        },
      }
      const [answer, { read, ref, runId, staleSteer }] = await Promise.all([runner.run(turn), sendGuidance()])
      assert.equal(live.steer, undefined)
      await assert.rejects(
        staleSteer({
          id: crypto.randomUUID(),
          role: 'user',
          text: 'Too late.',
          steering: true,
          createdAt: Date.now(),
        }),
        /no longer accepting guidance/,
      )
      assert.equal(writes.length, instructions.length)
      assert.equal(answer, 'Guidance received: ' + instructions.join(' / '))
      const done = await read()
      assert.equal(done.thread.activeRunId, null)
      assert.equal(done.thread.runCount, 1)
      assert.deepEqual(
        done.items.map((row) => row.type),
        ['user_message', 'user_message', 'user_message', 'assistant_message'],
      )
      assert(done.items.every((row) => row.runId === runId && row.sourceThreadId === ref.threadId))
      assert.deepEqual(
        done.items.slice(1, 3).map((row) => row.messageId),
        writes.map((w) => w.receipt.messageId),
      )
      // A steering request racing with completion must never silently start
      // another turn. T3 must reject it, even for a linked machine.
      await assert.rejects(
        host.client.call(
          't3_thread_send',
          { ...ref, mode: 'steer', message: 'Too late.', clientRequestId: crypto.randomUUID() },
          t.signal,
        ),
        /no running turn that can be steered/,
      )
      const imported = await host.catalog.transcript(environmentId, ref.threadId)
      assert.deepEqual(
        imported.thread.messages.map((m) => m.text),
        [request, ...instructions, answer],
      )
      assert.deepEqual(
        imported.thread.messages.map((m) => !!m.steering),
        [false, true, true, false],
      )
      for (const file of ['.steer-ready', '.finish-steer']) await rm(join(machine.cwd, file))
    }

    for (const machine of [host, peer]) {
      for (const mode of ['ask', 'design'] as const) {
        await t.test((machine === peer ? 'linked' : 'primary') + ' ' + mode, () => exercise(machine, mode))
      }
    }

    await t.test('the editor dispatches queued messages in order after the steered reply', async (t) => {
      const post = await editor(t, host)
      const state = () => post<WorkspaceData>('state')
      for (const machine of [host, peer]) {
        const target = await targetFor(machine)
        const project = exampleProject()
        const thread = newThread('Kernel review', 'system')
        project.threads = [thread]
        const runId = crypto.randomUUID()
        const createdAt = Date.now()
        const text = 'strata-steer-probe'
        thread.messages = [
          { id: 'question', role: 'user', mode: 'ask', text, createdAt },
          { id: 'reply', role: 'assistant', text: '', runId, createdAt: createdAt + 1 },
        ]
        const { revision } = await post<{ revision: number }>('save', {
          revision: (await state()).revision,
          client: 'editor',
          workspace: { schema: 1, projects: [project] },
        })
        const route = {
          projectId: project.id,
          threadId: thread.id,
          boardId: 'system',
          viaEnvironmentId: host.environmentId,
          target,
        }
        await post('run', { ...route, revision, id: runId, mode: 'ask' })
        // The first Queue and Steer arrive immediately, before the browser
        // has received the new T3 conversation ID. The second Queue uses it.
        const follow = { ...route, runId, boundThreadId: null, refs: [] }
        const first = 'Propose a scheduler change.'
        const second = 'Summarize the trade-offs.'
        const guidance = 'Keep the interfaces stable.'
        await post('follow-up', {
          ...follow,
          action: 'queue',
          mode: 'design',
          text: first,
          id: crypto.randomUUID(),
        })
        await post('follow-up', { ...follow, action: 'steer', text: guidance, id: crypto.randomUUID() })
        let current = await state()
        const binding = () => current.connections[project.id]?.bindings[thread.id]
        const boundThreadId = binding().threadId
        assert(boundThreadId)
        await post('follow-up', {
          ...follow,
          boundThreadId,
          action: 'queue',
          mode: 'ask',
          text: second,
          id: crypto.randomUUID(),
        })
        current = await state()
        assert.deepEqual(
          current.queue?.map((m) => m.text),
          [first, second],
        )
        assert.deepEqual(
          current.jobs.map((j) => j.id),
          [runId],
        )
        assert.deepEqual(
          current.jobs[0].steers?.map((m) => m.text),
          [guidance],
        )
        // T3 acknowledges dispatch before Codex necessarily reads the
        // message. Finish the probe only when its native receipt is complete.
        await t.waitFor(
          async () => {
            const active = await host.client.call<Page>(
              't3_thread_read',
              {
                threadId: boundThreadId,
                environmentId: target.environmentId,
                view: 'messages',
                afterPosition: -1,
                limit: 10,
              },
              t.signal,
            )
            assert.equal(active.thread.runCount, 1)
            assert.equal(active.items[1]?.type, 'user_message')
            assert.equal(active.items[1]?.status, 'completed')
          },
          { timeout: 3000 },
        )
        // The third turn is a plain Ask, which uses the fixture's working-directory probe.
        await writeFile(join(machine.cwd, '.both-running'), '')
        await writeFile(join(machine.cwd, '.finish-steer'), '')
        const history = () => current.workspace.projects[0].threads[0].messages
        current = await t.waitFor(
          async () => {
            const snapshot = await state()
            assert.deepEqual(snapshot.jobs, [])
            assert(!snapshot.queue?.length || snapshot.queue[0].paused)
            return snapshot
          },
          { timeout: 15000 },
        )
        assert.deepEqual(current.queue ?? [], [])
        assert.equal(binding().threadId, boundThreadId)
        assert.equal(binding().environmentId, target.environmentId)
        assert.deepEqual(current.workspace.projects[0].boards, project.boards)
        assert.deepEqual(
          history().map((m) => m.error ?? m.text),
          [
            text,
            guidance,
            'Guidance received: ' + guidance,
            first,
            'A structured reply.',
            second,
            'A plain text reply.',
          ],
        )
        assert.equal(history()[1].steering, true)
        assert.equal(history()[4].proposal?.status, 'pending')
        const refreshed = await post<{ thread: Thread }>('t3/attach', {
          projectId: project.id,
          externalId: boundThreadId,
          environmentId: target.environmentId,
        })
        assert.deepEqual(
          refreshed.thread.messages.map((m) => m.id),
          history().map((m) => m.id),
        )
        assert(refreshed.thread.messages.every((m) => m.remoteId))
        for (const file of ['.steer-ready', '.finish-steer', '.both-running'])
          await rm(join(machine.cwd, file))
      }
    })
    await host.client.disconnect()
  },
)
