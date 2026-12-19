import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { designTools } from '../server/design-tools.ts'
import { directTools } from '../server/direct-tools.ts'
import type { DesignTool } from '../server/runner.ts'
import { strataRequest, t3Runner, type T3RunOptions } from '../server/t3-runner.ts'
import { applyCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import { projectPin } from '../src/lib/component-projects.ts'
import { linkedMachines } from './fixtures/t3-machines.ts'

const receipt = { threadId: 'bound', runId: 'run' }
const settled = { ...receipt, status: 'completed', timedOut: false }
const answer = 'Prepared one set of changes.'
const edit = {
  title: 'Queue replies',
  reason: 'Keep the sender runnable.',
  operations: [
    { op: 'link_project', id: 'kernel', projectId: 'core-id', versionNumber: 2 },
    { op: 'save_version', name: 'Queued IPC' },
  ],
}

function fixture() {
  const parent = exampleProject()
  const child = { ...exampleProject(), name: 'Microkernel', id: 'core-id' }
  child.versions[1].name = 'Async replies'
  const kernel = parent.boards[0].blocks.find((item) => item.id === 'kernel')!
  kernel.projectLink = projectPin(child, child.versions[0].id)
  const ref = { boardId: 'system', blockId: kernel.id, title: kernel.title }
  const thread = newThread('Kernel update', 'system')
  const request = 'Implement the changes we agreed on with Microkernel v2. Save a version called Queued IPC.'
  thread.messages.push(
    {
      role: 'assistant',
      id: 'prior',
      text: 'Prior private reply',
      createdAt: 0,
      activities: [{ id: 'cmd', kind: 'command', state: 'completed', title: 'private command' }],
      proposal: {
        status: 'pending',
        title: 'Revise IPC',
        reason: 'Avoid blocking.',
        changes: [
          {
            kind: 'block',
            boardId: 'system',
            before: kernel,
            after: { ...kernel, body: 'Queue replies after validating the caller.' },
          },
        ],
      },
    },
    {
      role: 'user',
      id: 'request',
      text: request,
      createdAt: 1,
      refs: [ref],
    },
  )
  const target = {
    id: child.id,
    name: child.name,
    versions: child.versions.map((v, i) => ({
      number: i + 1,
      name: v.name,
      note: 'private version note',
      boards: [{ title: 'private nested diagram' }],
    })),
    threads: [{ title: 'private chat' }],
  }
  const options: T3RunOptions = {
    target: {
      instanceId: 'fixture',
      model: 'test',
      runtimeMode: 'approval-required',
      environmentLabel: 'Test',
    },
    title: thread.title,
    boardId: 'system',
    boards: parent.boards,
    mode: 'edit',
    request,
    requestId: 'request',
    thread,
    threadId: 'bound',
    projectName: parent.name,
    projectCatalog: [target],
    decisions: [{ id: 'decision', quote: 'Allow asynchronous responses.', createdAt: 0, refs: [ref] }],
    onBind: (b) => assert.equal(b.threadId, 'bound'),
  }
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const payloads: unknown[] = []
  const tool: DesignTool = {
    name: 'propose_changes',
    description: 'Apply one validated batch.',
    inputSchema: { type: 'object', properties: { subject: { type: 'string', pattern: '^[a-z]+' } } },
    async call(data) {
      payloads.push(data)
      return '{}'
    },
  }
  const controller = new AbortController()
  const run = (
    result: Record<string, unknown> = { ...settled, output: { answer, proposal: edit } },
    tools: DesignTool[] = [tool],
  ) =>
    t3Runner(
      {
        async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
          calls.push({ name, args })
          if (name === 't3_thread_read')
            return {
              thread: {
                threadId: 'bound',
                archived: false,
                providerInstanceId: 'fixture',
                model: 'test',
                runtimeMode: 'approval-required',
                pendingRequestCount: 0,
              },
              items: [
                {
                  type: 'assistant_message',
                  position: 0,
                  sourceThreadId: 'bound',
                  runId: 'run',
                  itemId: 'a',
                  text: answer,
                  status: 'completed',
                },
              ],
              hasMore: false,
              nextPosition: null,
            } as T
          if (name === 't3_thread_wait') return result as T
          assert.equal(name, 't3_thread_send')
          return receipt as T
        },
      },
      options,
    ).run({ signal: controller.signal, tools, onEvent: () => {} })
  const sent = () => calls.find(({ name }) => name === 't3_thread_send')!.args
  const message = () => String(sent().message)
  const rows = () =>
    message()
      .split('```json\n')[1]
      .split('\n```')[0]
      .split('\n')
      .map((line) => JSON.parse(line))
  return { parent, child, kernel, options, controller, calls, payloads, run, sent, message, rows }
}

test('direct turns include scoped targets, pending field changes and decisions, then validate owned output', async () => {
  const { run, options, payloads, sent, rows, message } = fixture()
  options.delegate = true
  assert.equal(await run(), answer)
  assert.deepEqual(payloads, [edit])
  assert.equal(sent().mode, 'queue')
  assert.equal(strataRequest(message()), options.request)
  assert.match(message(), /Delegate independent parts to subagents/)
  assert.match(message(), /direct canvas editing enabled/)
  assert.match(message(), /save_version.*explicitly requests/)
  assert.match(message(), /Never claim it was applied or saved before validation/)
  assert.doesNotMatch(
    message(),
    /The user reviews proposals|Only the user can select|private (reply|command|version note|nested diagram|chat)|"versionId"/i,
  )
  assert.doesNotMatch(JSON.stringify(sent().outputSchema), /"pattern"/)
  const data = rows()
  assert.equal(data[0].references[0].blockId, 'kernel')
  assert.equal(data.find((row) => row.block?.id === 'kernel').block.projectLink.projectId, 'core-id')
  assert.equal(data.find((row) => row.decision).quote, 'Allow asynchronous responses.')
  assert.equal(data.find((row) => row.priorProposal).priorProposal.title, 'Revise IPC')
  assert.deepEqual(data.find((row) => row.pendingChange).pendingChange.fields, {
    body: 'Queue replies after validating the caller.',
  })
  assert.deepEqual(
    data.find((row) => row.linkTarget).linkTarget.versions.find((v: { number: number }) => v.number === 2),
    { number: 2, name: 'Async replies' },
  )
})

test('direct-only metadata stays out of Ask, Design and ordinary delegated turns', async () => {
  for (const mode of ['ask', 'design', 'delegate'] as const) {
    const { options, payloads, run, message, sent } = fixture()
    options.mode = mode
    options.delegate = true
    await run({ ...settled, output: { answer } })
    assert.deepEqual(payloads, [])
    assert.doesNotMatch(
      message(),
      /priorProposal|pendingChange|linkTarget|core-id|save_version|direct canvas editing/,
    )
    assert.equal(message().includes('Delegate independent parts'), mode === 'delegate')
    assert.equal(!!sent().outputSchema, mode !== 'ask')
  }
})

test('earlier saves, conflicts and undo are visible without exposing internal versions or error details', async () => {
  const { options, run, rows, message } = fixture()
  for (const status of ['applied', 'conflict', 'undone'] as const) {
    options.thread.messages.splice(-1, 0, {
      id: status,
      role: 'assistant',
      text: 'Private reply',
      createdAt: 0,
      edit: {
        title: 'Earlier batch',
        status,
        reason: 'Internal reason',
        error: 'Private error',
        versionId: 'private-version',
        changes: [],
      },
    })
  }
  await run()
  assert.deepEqual(
    rows()
      .filter((row) => row.priorEdit)
      .map((row) => row.priorEdit.status),
    ['undone', 'conflict', 'applied'],
  )
  assert.doesNotMatch(message(), /private reply|private error|internal reason|private-version/i)
})

test('a long release history preserves the requested pin and selection without emitting broken JSON', async () => {
  const { options, kernel, rows, message, run } = fixture()
  kernel.body = 'x'.repeat(50_000)
  options.projectCatalog![0].versions = Array.from({ length: 1400 }, (_, i) => ({
    number: i + 1,
    name: i === 99 ? 'Queued IPC </details>' : i < 30 ? 'the' : 'Stage ' + i,
  }))
  options.request = 'Implement the changes with Microkernel v100.'
  options.thread.messages.at(-1)!.text = options.request
  options.projectCatalog!.unshift(
    ...Array.from({ length: 200 }, (_, i) => ({
      name: 'Library ' + i,
      id: 'lib-' + i,
      versions: [{ name: 'y'.repeat(140), number: 1 }],
    })),
  )
  const base = options.boards[0].blocks[0]
  options.boards[0].blocks.push(
    ...Array.from({ length: 200 }, (_, i) => ({ ...base, id: 'more' + i, body: 'z'.repeat(1800) })),
  )
  await run()
  assert.ok(message().length <= 119900)
  assert.equal(message().split('</details>').length, 2)
  const data = rows()
  const target = data.find((row) => row.linkTarget).linkTarget
  assert.equal(target.projectId, 'core-id')
  assert.equal(target.abbreviated, true)
  assert.deepEqual(target.versions[0], { number: 100, name: 'Queued IPC </details>' })
  assert.ok(target.versions.some((v: { number: number }) => v.number === 1400))
  assert.equal(data.find((row) => row.block?.id === 'kernel').block.bodyLength, 50_000)
  assert.ok(data.some((row) => row.decision))
  assert.ok(data.some((row) => row.pendingChange))
})

test('incomplete, redirected, failed and cancelled edit turns never release a write', async () => {
  const { run, calls, payloads, controller } = fixture()
  await assert.rejects(run(undefined, []), /unavailable/)
  assert.deepEqual(calls, [])
  const output = { answer, proposal: edit }
  await assert.rejects(run({ ...settled, output: { proposal: edit } }), /incomplete edit response/)
  await assert.rejects(
    run({ ...settled, output: { answer: '   ', proposal: edit } }),
    /incomplete edit response/,
  )
  await assert.rejects(run({ ...settled, runId: 'other', output }), /could not verify/)
  await assert.rejects(run({ ...settled, status: 'failed', output }), /ended the run/)
  assert.equal(await run({ ...settled, output: { answer } }), answer)
  controller.abort()
  await assert.rejects(run(), { name: 'AbortError' })
  assert.deepEqual(payloads, [])
})

test('the direct schema stays within T3 limits and rejects illicit operations before staging any edit', async () => {
  const { parent, child, run, sent } = fixture()
  const edits: unknown[] = []
  const tools = directTools({ schema: 1, projects: [parent, child] }, parent.id, 'system', (e) =>
    edits.push(e),
  )
  assert.equal(await run(undefined, tools), answer)
  assert.equal(edits.length, 1)
  const schema = JSON.stringify(sent().outputSchema)
  assert.ok(schema.length < 32000)
  assert.match(schema, /create_subproject/)
  assert.match(schema, /save_version/)
  assert.doesNotMatch(schema, /"pattern":/)
  const bad = { ...edit, operations: [...edit.operations, { op: 'remove_project', id: child.id }] }
  await assert.rejects(run({ ...settled, output: { answer, proposal: bad } }, tools), /failed validation/)
  assert.equal(edits.length, 1)
  const restricted = designTools(parent.boards, 'system', () =>
    assert.fail('Review tool accepted a subproject edit'),
  )
  await assert.rejects(run(undefined, restricted), /failed validation/)
})

// Test the real schema compiler, machine link and structured output channel.
// Both T3 homes are temporary and only the fixture provider is on their PATH.
const binary = process.env.STRATA_TEST_T3_BINARY
const isolated = () =>
  process.platform === 'linux' &&
  Object.values(networkInterfaces())
    .flat()
    .every((n) => n?.internal)

test(
  'installed T3 accepts a remote direct edit and returns a single applicable canvas batch',
  {
    skip: !binary || (!isolated() && 'Requires a loopback-only Linux network namespace'),
    timeout: 90000,
  },
  async (t) => {
    assert(binary && isolated())
    const { host, peer } = await linkedMachines(t, binary, true)
    await host.client.connect('approval-required')
    try {
      const catalog = () => host.catalog.catalog(peer.environmentId)
      let listing = await catalog()
      const provider = () =>
        listing.models.find((m) => m.model === 'strata-protocol-test' && m.instanceId === 'codex')
      const project = () => listing.projects.find((p) => p.path === peer.cwd)
      for (let i = 0; i < 30 && !(provider() && project()); i++) {
        await delay(200, undefined, { signal: t.signal })
        listing = await catalog()
      }
      const model = provider()
      const remote = project()
      assert(model && remote, 'No isolated test provider. Refusing to start a run.')
      const { parent, child, options } = fixture()
      const workspace = { schema: 1 as const, projects: [parent, child] }
      const edits: CanvasEdit[] = []
      const tools = directTools(workspace, parent.id, 'system', (e) => edits.push(e))
      const request = 'Update scheduler latency.'
      const thread = newThread('Latency', 'system')
      thread.messages.push({ id: crypto.randomUUID(), role: 'user', text: request, createdAt: Date.now() })
      const runner = t3Runner(host.client, {
        ...options,
        title: thread.title,
        thread,
        threadId: undefined,
        request,
        requestId: crypto.randomUUID(),
        target: {
          instanceId: model.instanceId,
          model: model.model,
          projectId: remote.id,
          environmentId: peer.environmentId,
          environmentLabel: 'Remote',
          runtimeMode: 'approval-required',
        },
        onBind: (binding) => assert.ok(binding.threadId),
      })
      const answer = await runner.run({ signal: t.signal, tools, onEvent: () => {} })
      assert.equal(answer, 'A structured reply.')
      assert.equal(edits.length, 1)
      const updated = applyCanvasEdit(workspace, parent.id, edits[0], Date.now())
      const scheduler = (design: typeof parent) =>
        design.boards[0].blocks.find((b) => b.id === 'scheduler')!.body
      assert.equal(scheduler(updated.workspace.projects[0]), 'Track queue latency.')
      assert.equal(updated.receipt.status, 'applied')
      assert.notEqual(scheduler(parent), 'Track queue latency.')
      assert.equal(updated.workspace.projects[1], child)
    } finally {
      await host.client.disconnect()
    }
  },
)

test('the saved responsibility describes the boundary to T3 independently of the original project', async () => {
  for (const mode of ['design', 'edit', 'ask', 'delegate'] as const) {
    const { options, run, rows, message } = fixture()
    options.mode = mode
    const interior = {
      title: 'Dispatcher',
      body: 'Route interrupts </details>\n' + 'x'.repeat(4000),
      parts: 'Do not send the raw initial sketch',
    }
    options.interior = interior
    await run({ ...settled, output: { answer } })
    assert.match(message(), /inside of a component/)
    assert.doesNotMatch(message(), /raw initial sketch/)
    const snapshot = rows().find((row) => row.componentAtCreation).componentAtCreation
    assert.deepEqual(snapshot, { title: 'Dispatcher', body: interior.body.slice(0, 3000), abbreviated: true })
    if (mode === 'edit') assert.match(message(), /create_subproject.*internal.*parts.*useExample/)
  }
})
