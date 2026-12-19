import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Api } from '../server/api.ts'
import { SnapshotRenderer } from '../server/snapshot-renderer.ts'
import { remoteT3, T3Mcp } from '../server/t3-mcp.ts'
import { blankProject } from '../src/lib/example.ts'
import type { Board, ImageAsset, Workspace } from '../src/lib/model.ts'

// A real 2 × 3 PNG. Only T3 and the last step of rendering are simulated.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NgAAEAAAYAAWb0yWwAAAAASUVORK5CYII=',
  'base64',
)

test(
  'a primary T3 agent can preview two layouts and save only the corrected image placement',
  { timeout: 5000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'strata-inspect-edit-'))
    const original = process.env.STRATA_MODEL_DIR
    process.env.STRATA_MODEL_DIR = join(folder, 'no-model')
    const primary = remoteT3('https://fixture.tail000000.ts.net', randomUUID())!
    t.mock.method(T3Mcp.prototype, 'discover', async () => ({
      ...primary,
      connected: true,
      available: true,
      access: 'auto',
    }))
    const attachment = {
      type: 'image',
      id: 'native',
      name: 'irq.png',
      mimeType: 'image/png',
      sizeBytes: png.length,
    }
    const uploads = t.mock.method(T3Mcp.prototype, 'uploadImage', async () => attachment)
    const receipt = { threadId: 'review', runId: 'place' }
    type Launch = { message: string; attachments: unknown[] }
    let start!: (request: Launch) => void
    const started = new Promise<Launch>((resolve) => (start = resolve))
    let submit!: () => void
    const submitted = new Promise<void>((resolve) => (submit = resolve))
    const add = {
      op: 'add_block',
      id: 'diagram',
      block: { kind: 'image', attachment: 1, width: 120, x: 0, y: 15 },
    }
    const save = { op: 'save_version', name: 'IRQ path' }
    const operations = [add, { op: 'move', ids: ['diagram'], dx: 240 }, save]
    const proposal = { title: 'Add reference', reason: 'Keep the diagram clear of the label.', operations }
    t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Launch) => {
      if (name === 't3_thread_launch') {
        start(args)
        return receipt
      }
      if (name === 't3_thread_wait') {
        await submitted
        return {
          ...receipt,
          status: 'completed',
          timedOut: false,
          output: { answer: 'Checked placement.', proposal },
        }
      }
      if (name === 't3_thread_read')
        return {
          items: [],
          thread: { threadId: receipt.threadId, pendingRequestCount: 0 },
          hasMore: false,
          nextPosition: null,
        }
      throw new Error('Unexpected T3 call ' + name)
    })
    const drawings: Board[] = []
    t.mock.method(SnapshotRenderer.prototype, 'render', async (board: Board) => {
      drawings.push(board)
      return {
        bytes: png,
        mimeType: 'image/png',
        width: 2,
        height: 3,
        region: { x: 0, y: 0, width: 400, height: 300 },
      }
    })
    const api = new Api(folder, undefined, primary)
    const server = createServer((req, res) => api.handle(req, res, req.url!))
    t.after(async () => {
      api.close()
      submit()
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      if (original === undefined) delete process.env.STRATA_MODEL_DIR
      else process.env.STRATA_MODEL_DIR = original
      await rm(folder, { recursive: true, force: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    const url = 'http://127.0.0.1:' + address.port + '/api/'
    async function post(path: string, body: unknown = {}) {
      const response = await fetch(url + path, {
        method: 'POST',
        headers: {
          ...(path !== 'agent/mcp' && { 'x-strata': '1' }),
          'content-type': path === 'images' ? 'image/png' : 'application/json',
          ...(path === 'images' && { 'x-strata-image-name': attachment.name }),
        },
        body: path === 'images' ? new Uint8Array(png) : JSON.stringify(body),
      })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result).slice(0, 200))
      return result
    }
    const image: ImageAsset = await post('images')
    const project = blankProject('Interrupts')
    const [board] = project.boards
    board.blocks.push({
      id: 'label',
      title: 'Interrupts',
      body: '',
      kind: 'text',
      color: 'slate',
      glyph: 'box',
      x: 0,
      y: 15,
      width: 200,
      height: 50,
    })
    const [thread] = project.threads
    thread.canvasAccess = 'grant'
    thread.messages = [
      {
        id: 'user',
        role: 'user',
        mode: 'edit',
        images: [image],
        text: 'Place this to the right of the label and save IRQ path.',
        createdAt: 1,
      },
      { id: 'agent', role: 'assistant', text: '', runId: 'inspect', createdAt: 2 },
    ]
    const workspace: Workspace = { schema: 1, projects: [project] }
    const { revision } = await post('save', { workspace, revision: 0, client: 'editor' })
    await post('run', {
      id: 'inspect',
      revision,
      mode: 'edit',
      canvasAccess: thread.canvasAccess,
      viaEnvironmentId: primary.environmentId,
      projectId: project.id,
      boardId: board.id,
      threadId: thread.id,
      target: {
        environmentLabel: 'Primary',
        runtimeMode: 'approval-required',
        instanceId: 'mock',
        model: 'fixture',
      },
    })
    const launch = await started
    assert.deepEqual(uploads.mock.calls[0].arguments.slice(0, 2), [image, png])
    assert.deepEqual(launch.attachments, [attachment])
    assert.match(launch.message, /canvas_snapshot/)
    const key = /key="([0-9a-f]{32})"/.exec(launch.message)?.[1]
    assert.ok(key)
    async function inspect(operations?: unknown[]) {
      const { result } = await post('agent/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'canvas_snapshot', arguments: { key, operations } },
      })
      return result
    }
    for (const batch of [undefined, [add, save], operations]) {
      const result = await inspect(batch)
      assert.match(result.content[0].text, batch ? /Unsaved preview/ : /start of this request/)
      assert.deepEqual(result.content[1], {
        type: 'image',
        mimeType: 'image/png',
        data: png.toString('base64'),
      })
    }
    assert.deepEqual(drawings[0], board)
    assert.equal(drawings[1].blocks[1].x, 0)
    const { x, y, width, height, image: placed } = drawings[2].blocks[1]
    assert.deepEqual([x, y, width, height, placed], [240, 15, 120, 180, image])
    const before = await post('state')
    assert.equal(before.revision, revision)
    assert.deepEqual(before.workspace, workspace)
    submit()
    const after = await post('state')
    const saved = after.workspace.projects[0]
    assert.deepEqual(after.jobs, [])
    assert.equal(saved.threads[0].messages.at(-1).edit.status, 'applied')
    assert.deepEqual(saved.boards, [drawings[2]])
    assert.equal(saved.versions.length, 1)
    assert.deepEqual(saved.versions[0].boards, saved.boards)
    assert.equal((await inspect()).isError, true)
    assert.equal(drawings.length, 3)
  },
)
