import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Api } from '../server/api.ts'
import type { RunEvent } from '../server/runner.ts'
import { SnapshotError } from '../server/snapshot-mcp.ts'
import type { SnapshotScope } from '../server/snapshot-preview.ts'
import { SnapshotRenderer, type Snapshot } from '../server/snapshot-renderer.ts'
import { CanvasSnapshots } from '../server/snapshots.ts'
import { T3Mcp } from '../server/t3-mcp.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Board, Workspace } from '../src/lib/model.ts'

function gate() {
  let release!: () => void
  const wait = new Promise<void>((done) => (release = done))
  return { wait, release }
}

function scope(title = 'Scheduler'): SnapshotScope {
  const project = blankProject(title)
  project.boards[0] = { title, id: 'system', blocks: [], edges: [] }
  return {
    projectId: project.id,
    boardId: 'system',
    workspace: { schema: 1, projects: [project] },
    mode: 'design',
  }
}

function frame(label: string): Snapshot {
  return {
    bytes: Buffer.from(label),
    mimeType: 'image/png',
    region: { x: -1, y: 2, width: 100, height: 50 },
    width: 200,
    height: 100,
  }
}

function start(snapshots: CanvasSnapshots, source: SnapshotScope) {
  const events: RunEvent[] = []
  const controller = new AbortController()
  const end = gate()
  let key = ''
  const runner = snapshots.wrap(source, (value) => {
    key = value
    return {
      run: async () => {
        await end.wait
        return 'Done'
      },
    }
  })
  const finished = runner.run({
    signal: controller.signal,
    tools: [],
    onEvent: (event) => events.push(event),
  })
  assert.match(key, /^[0-9a-f]{32}$/)
  return { key, events, controller, end: end.release, finished }
}

const request = (snapshots: CanvasSnapshots, key: string) =>
  snapshots.capture({ key }, new AbortController().signal)

test('parallel snapshot keys grant access only to the original turn and expire independently', async () => {
  const snapshots = new CanvasSnapshots({
    render: async (board) => frame(board.title),
    close() {},
  })
  const first = start(snapshots, scope('First'))
  const second = start(snapshots, scope('Second'))
  assert.notEqual(first.key, second.key)
  await assert.rejects(request(snapshots, '0'.repeat(32)), SnapshotError)
  assert.equal((await request(snapshots, first.key)).bytes.toString(), 'First')
  assert.equal(second.events.length, 0)
  first.end()
  assert.equal(await first.finished, 'Done')
  await assert.rejects(request(snapshots, first.key), SnapshotError)
  assert.equal((await request(snapshots, second.key)).bytes.toString(), 'Second')
  second.controller.abort()
  // The T3 stop receipt may still be pending. Do not wait for it to revoke the key.
  await assert.rejects(request(snapshots, second.key), SnapshotError)
  second.end()
  await second.finished
  for (const { key, events } of [first, second]) {
    assert.equal(events.length, 2)
    assert(!JSON.stringify(events).includes(key))
  }
  snapshots.close()
})

test('a failed launch and a rejected run both revoke the key without needing a renderer', async () => {
  const snapshots = new CanvasSnapshots({ render: async () => assert.fail('unexpected render'), close() {} })
  const turn = { signal: new AbortController().signal, tools: [], onEvent: () => assert.fail() }
  const keys = new Set<string>()
  for (const rejectAtLaunch of [true, false]) {
    let key = ''
    const runner = snapshots.wrap(scope(), (issued) => {
      key = issued
      if (rejectAtLaunch) throw new Error('Launch failed')
      return {
        run: async () => {
          throw new Error('Run failed')
        },
      }
    })
    await assert.rejects(runner.run(turn), /failed/)
    keys.add(key)
    await assert.rejects(request(snapshots, key), SnapshotError)
  }
  assert.equal(keys.size, 2)
  await assert.rejects(
    snapshots.wrap(scope(), () => assert.fail()).run({ ...turn, signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  )
  snapshots.close()
})

test('preview activity identifies each unsaved crop while the original drawing stays intact', async () => {
  const source = scope()
  const before = structuredClone(source.workspace)
  const region = { x: -1, y: 2, width: 100, height: 50 }
  const snapshots = new CanvasSnapshots({
    async render(board, options) {
      assert.deepEqual(options.region, region)
      const label = board.blocks[0]?.title ?? board.title
      board.blocks.splice(0)
      assert.notStrictEqual(board, source.workspace.projects[0].boards[0])
      return frame(label)
    },
    close() {},
  })
  const turn = start(snapshots, source)
  const { key, events } = turn
  const capture = (operations?: unknown[]) =>
    snapshots.capture({ key, region, operations }, new AbortController().signal)
  const preview = await capture([{ op: 'add_block', id: 'irq', block: { title: 'New IRQ' } }])
  assert.equal(preview.bytes.toString(), 'New IRQ')
  assert.match(preview.description, /Unsaved preview/)
  assert(preview.description.includes(JSON.stringify(region)))
  assert.equal((await capture()).bytes.toString(), 'Scheduler')
  await assert.rejects(capture([{ op: 'erase_whole_workspace' }]), SnapshotError)
  assert.deepEqual(source.workspace, before)
  const actions = events.filter((event) => event.type === 'activity')
  assert.deepEqual(
    actions.map((action) => action.state),
    ['running', 'completed', 'running', 'completed'],
  )
  assert.equal(actions[0].id, actions[1].id)
  assert.equal(actions[2].id, actions[3].id)
  assert.notEqual(actions[0].id, actions[2].id)
  assert.match(actions[1].title, /Preview.*Scheduler/)
  assert.match(actions[1].detail!, /Cropped area.*200 × 100.*Unsaved preview/)
  assert.match(actions[3].title, /Inspect.*Scheduler/)
  assert(!JSON.stringify(events).includes(key))
  turn.end()
  await turn.finished
  snapshots.close()
})

test('no late pixels escape when a client disconnects, a turn stops or finishes, or the service closes', async () => {
  for (const reason of ['client', 'stop', 'finish', 'close']) {
    const entered = gate(),
      delayed = gate()
    let renderSignal!: AbortSignal
    const snapshots = new CanvasSnapshots({
      async render(_board, { signal }) {
        renderSignal = signal
        entered.release()
        // Exercise the last-moment check even if a renderer ignores cancellation.
        await delayed.wait
        return frame('private pixels')
      },
      close() {},
    })
    const turn = start(snapshots, scope())
    const client = new AbortController()
    const pending = snapshots.capture({ key: turn.key }, client.signal)
    await entered.wait
    if (reason === 'client') client.abort()
    if (reason === 'stop') turn.controller.abort()
    if (reason === 'close') snapshots.close()
    if (reason === 'finish') {
      turn.end()
      await turn.finished
    }
    assert(renderSignal.aborted)
    delayed.release()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(
      turn.events.map((event) => event.type === 'activity' && event.state),
      ['running', 'failed'],
    )
    if (reason === 'client') assert.equal((await request(snapshots, turn.key)).mimeType, 'image/png')
    else await assert.rejects(request(snapshots, turn.key), SnapshotError)
    turn.end()
    await turn.finished
    if (reason !== 'close') snapshots.close()
  }
})

test(
  'an API turn exposes only its starting design via MCP and never persists the key or renderer failures',
  { timeout: 5000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'strata-snapshot-'))
    const env = ['STRATA_MODEL_DIR', 'STRATA_T3_BINARY', 'T3CODE_HOME'].map(
      (name) => [name, process.env[name]] as const,
    )
    for (const [name] of env) process.env[name] = join(folder, name)
    const api = new Api(folder)
    const server = createServer((req, res) => api.handle(req, res, req.url!))
    const finish = gate()
    t.after(async () => {
      finish.release()
      api.close()
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      for (const [name, old] of env) {
        if (old === undefined) delete process.env[name]
        else process.env[name] = old
      }
      await rm(folder, { recursive: true, force: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    const base = 'http://127.0.0.1:' + address.port + '/api/'
    async function post(path: string, body: unknown, crossSite = false) {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(path !== 'agent/mcp' && { 'x-strata': '1' }),
          ...(crossSite && { 'sec-fetch-site': 'cross-site' }),
        },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, crossSite ? 403 : 200)
      return response.text()
    }
    const { workspace, projectId, boardId } = scope()
    const project = workspace.projects[0]
    const thread = project.threads[0]
    thread.boardId = boardId
    thread.messages = [
      { id: 'user', role: 'user', text: 'Check the layout', createdAt: 1 },
      { id: 'agent', role: 'assistant', text: '', createdAt: 2, runId: 'inspect' },
    ]
    const running = gate()
    let key = ''
    const receipt = { threadId: 't3', runId: 'run' }
    t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Record<string, string>) => {
      if (name === 't3_thread_launch') {
        key = /key="([0-9a-f]{32})"/.exec(args.message)?.[1] ?? ''
        return receipt
      }
      if (name === 't3_thread_wait') {
        running.release()
        await finish.wait
        return { ...receipt, status: 'completed', timedOut: false, output: { answer: 'Finished' } }
      }
      if (name === 't3_thread_read')
        return {
          items: [],
          thread: { threadId: receipt.threadId, pendingRequestCount: 0 },
          hasMore: false,
          nextPosition: null,
        }
      throw new Error('Unexpected T3 call')
    })
    const renders = t.mock.method(SnapshotRenderer.prototype, 'render', async (board: Board) => {
      if (board.blocks.length) throw new Error('private/path/' + key)
      return frame(board.title)
    })
    await post('save', { workspace, revision: 0, client: 'editor' })
    await post('run', {
      id: 'inspect',
      projectId,
      boardId,
      threadId: thread.id,
      mode: 'design',
      revision: 1,
      target: {
        environmentLabel: 'Main',
        runtimeMode: 'approval-required',
        instanceId: 'mock',
        model: 'fixture',
      },
    })
    await running.wait
    assert.match(key, /^[0-9a-f]{32}$/)
    const tool = (operations?: unknown[], crossSite = false) =>
      post(
        'agent/mcp',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'canvas_snapshot', arguments: { key, operations } },
        },
        crossSite,
      )
    await tool(undefined, true)
    assert.equal(renders.mock.callCount(), 0)
    const updated = { ...project.boards[0], title: 'Concurrent edit' }
    await post('save', { board: updated, projectId, revision: 1, client: 'editor' })
    const result = JSON.parse(await tool()).result
    assert.equal(result.content[1].type, 'image')
    assert.equal(Buffer.from(result.content[1].data, 'base64').toString(), 'Scheduler')
    const failed = await tool([{ op: 'add_block', id: 'task', block: { title: 'Task' } }])
    assert.equal(JSON.parse(failed).result.isError, true)
    assert.doesNotMatch(failed, /private|image\/png/)
    assert(!failed.includes(key))
    finish.release()
    const raw = await post('state', {})
    assert(!raw.includes(key))
    assert(!raw.includes('private/path'))
    const saved = JSON.parse(raw) as { workspace: Workspace; jobs: unknown[] }
    assert.deepEqual(saved.jobs, [])
    assert.deepEqual(saved.workspace.projects[0].boards, [updated])
    const reply = saved.workspace.projects[0].threads[0].messages.at(-1)!
    assert.equal(reply.text, 'Finished')
    assert.deepEqual(
      reply.activities?.filter((item) => item.kind === 'tool').map((item) => item.state),
      ['completed', 'failed'],
    )
    const expired = JSON.parse(await tool()).result
    assert.equal(expired.isError, true)
    assert.match(expired.content[0].text, /unavailable/)
    assert.equal(renders.mock.callCount(), 2)
  },
)
