import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { SnapshotRenderer } from '../server/snapshot-renderer.ts'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { Api } from '../server/api.ts'
import { Storage } from '../server/storage.ts'
import { Catalog } from '../server/catalog.ts'
import { T3Mcp } from '../server/t3-mcp.ts'
import { blankProject, newThread } from '../src/lib/example.ts'
import type { Job, Thread, Workspace } from '../src/lib/model.ts'
import type { ProjectConnection, T3Target } from '../src/lib/remote.ts'

const headers = { 'content-type': 'application/json', 'x-strata': '1' }
const target: T3Target = {
  environmentId: 'remote',
  environmentLabel: 'Laptop',
  projectId: 'checkout',
  runtimeMode: 'approval-required',
  instanceId: 'provider',
  model: 'selected',
}
type State = {
  workspace: Workspace
  revision: number
  connections: Record<string, ProjectConnection>
  jobs: Job[]
  queue: { id: string }[]
}

function gate() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}

function pendingThread(id: string, boardId: string): Thread {
  return {
    ...newThread(id, boardId),
    messages: [
      { id: 'q-' + id, role: 'user', text: 'Design a ' + id + ' service.', createdAt: 1 },
      { id: 'a-' + id, role: 'assistant', text: '', runId: id, createdAt: 2 },
    ],
  }
}

// No production database, model cache, T3 session, or T3 runtime participates in these checks.
async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'strata-api-'))
  const isolate = ['STRATA_MODEL_DIR', 'T3CODE_HOME', 'STRATA_T3_BINARY']
  const original = new Map(isolate.map((key) => [key, process.env[key]]))
  for (const key of isolate) process.env[key] = join(folder, key)
  let api = new Api(folder)
  const server = createServer((req, res) => api.handle(req, res, req.url!))
  t.after(async () => {
    api.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(folder, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/api/'
  function restart(crashRecords: Job[] = []) {
    api.close()
    if (crashRecords.length) {
      // Recreate a process dying after flushing a run to SQLite, before
      // delivering the final message or marking an in-flight run interrupted.
      const db = new DatabaseSync(join(folder, 'workspace.sqlite'))
      try {
        const record = db.prepare('INSERT INTO agent_runs (id, payload) VALUES (?, ?)')
        for (const job of crashRecords) record.run(job.id, JSON.stringify(job))
      } finally {
        db.close()
      }
    }
    api = new Api(folder)
  }
  const send = (path: string, body: unknown = {}) =>
    fetch(url + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  async function post<T>(path: string, body: unknown = {}, status = 200): Promise<T> {
    const res = await send(path, body)
    const data = await res.json()
    assert.equal(res.status, status, '/' + path + ': ' + JSON.stringify(data).slice(0, 250))
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return data as T
  }
  const state = () => post<State>('state')
  const save = (workspace: Workspace, revision: number, status = 200) =>
    post<{ revision: number }>('save', { workspace, revision, client: 'editor' }, status)
  return { folder, url, restart, state, save, send, post, canSuspend: () => api.canSuspend() }
}

async function listeningServer(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'strata-http-'))
  const dist = join(folder, 'dist')
  const data = join(dist, 'private')
  await mkdir(data, { recursive: true })
  await writeFile(join(dist, 'index.html'), '<!doctype html><title>Fixture</title>')
  await writeFile(join(data, 't3-session.json'), '{}')
  await writeFile(join(folder, 'external.js'), 'private fixture')
  if (process.platform !== 'win32') await symlink(join(folder, 'external.js'), join(dist, 'alias.js'))
  const app = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', '--port', '0'], {
    cwd: new URL('../', import.meta.url),
    env: {
      PATH: process.env.PATH,
      HOME: folder,
      STRATA_DATA_DIR: data,
      STRATA_DIST_DIR: dist,
      STRATA_MODEL_DIR: join(folder, 'missing-model'),
      T3CODE_HOME: join(folder, 'missing-t3'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(app, 'exit')
  t.after(async () => {
    app.kill('SIGTERM')
    const kill = setTimeout(() => app.kill('SIGKILL'), 2500)
    await exited
    clearTimeout(kill)
    await rm(folder, { recursive: true, force: true })
  })
  let log = ''
  app.stderr.on('data', (chunk) => {
    log += chunk
  })
  const url = await new Promise<string>((resolve, reject) => {
    app.stdout.on('data', (chunk) => {
      log += chunk
      const address = log.match(/http:\/\/127\.0\.0\.1:\d+/)
      if (address) resolve(address[0])
    })
    app.once('error', reject)
    app.once('exit', () => reject(new Error('Server failed to start. ' + log)))
  })
  return { url, dist, data, folder }
}

test(
  'the listening server rejects foreign hosts and cross-origin actions before serving data',
  { timeout: 15000 },
  async (t) => {
    const { url } = await listeningServer(t)
    const health = await fetch(url + '/api/health')
    assert.equal(health.status, 200)
    assert.equal(health.headers.get('x-frame-options'), 'DENY')
    assert.equal(health.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(health.headers.get('access-control-allow-origin'), null)
    const page = await fetch(url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Fixture/)
    assert.match(await (await fetch(url + '/strata')).text(), /Fixture/)
    assert.match(page.headers.get('content-security-policy') ?? '', /worker-src 'self'/)
    assert.equal((await fetch(url + '/private/t3-session.json')).status, 404)
    if (process.platform !== 'win32') assert.equal((await fetch(url + '/alias.js')).status, 404)
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url + '/api/health', { headers: { host: 'untrusted.example' } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(wrongHost, 403)
    for (const origin of ['null', 'https://untrusted.example', url]) {
      const result = await fetch(url + '/api/state', {
        method: 'POST',
        headers: { ...headers, origin },
        body: '{}',
      })
      assert.equal(result.status, origin === url ? 200 : 403)
      await result.text()
    }
    for (const site of ['cross-site', 'same-site']) {
      const response = await fetch(url + '/api/state', {
        method: 'POST',
        headers: { ...headers, 'sec-fetch-site': site },
        body: '{}',
      })
      assert.equal(response.status, 403)
      await response.text()
    }
  },
)

test('encoded assets respect browser preferences, cache revalidation, HEAD and private paths', async (t) => {
  const { url, dist, folder } = await listeningServer(t)
  const doc = Buffer.from('<!doctype html><title>Fixture</title>')
  const gzip = gzipSync(doc)
  const br = brotliCompressSync(doc)
  const path = join(dist, 'index.html')
  await writeFile(path + '.br', br)
  await writeFile(path + '.gz', gzip)
  const probe = (accept: string, method = 'GET', extra: Record<string, string> = {}) =>
    fetch(url, { method, headers: { ...extra, 'accept-encoding': accept } })
  for (const [accept, expected, bytes] of [
    ['gzip, br', 'br', br],
    ['BR;q=0.5,gzip;q=0.8', 'gzip', gzip],
    ['gzip;q=0, *;q=1', 'br', br],
    ['identity;q=1, gzip;q=0.4', null, doc],
    ['gzip;q=0, br;q=0, *;q=1', null, doc],
    ['deflate', null, doc],
  ] as const) {
    const response = await probe(accept)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), expected)
    assert.equal(response.headers.get('vary'), 'Accept-Encoding')
    assert.equal(response.headers.get('content-length'), String(bytes.length))
    assert.equal(await response.text(), doc.toString())
    const tag = response.headers.get('etag')
    assert(tag)
    const head = await probe(accept, 'HEAD')
    assert.equal(head.headers.get('content-length'), String(bytes.length))
    assert.equal(head.headers.get('etag'), tag)
    assert.equal(await head.text(), '')
    const cached = await probe(accept, 'GET', { 'if-none-match': '"old", W/' + tag })
    assert.equal(cached.status, 304)
    assert.equal(await cached.text(), '')
  }
  for (const suffix of ['.br', '.gz']) assert.equal((await fetch(url + '/index.html' + suffix)).status, 404)
  const tag = (await probe('br', 'HEAD')).headers.get('etag')!
  assert.equal((await probe('identity', 'HEAD', { 'if-none-match': tag })).status, 200)
  if (process.platform !== 'win32') {
    await rm(path + '.br')
    await symlink(join(folder, 'external.js'), path + '.br')
    const unsafe = await probe('br')
    assert.equal(unsafe.headers.get('content-encoding'), null)
    assert.equal(await unsafe.text(), doc.toString())
  }
})

test('compressed saves round trip, reject corrupt or excessive data and retain revision checks', async (t) => {
  const { url, state } = await fixture(t)
  const postBytes = (path: string, body: Buffer, encoding = 'gzip', accept = 'gzip') =>
    fetch(url + path, {
      method: 'POST',
      headers: { ...headers, 'content-encoding': encoding, 'accept-encoding': accept },
      body: new Uint8Array(body),
      signal: t.signal,
    })
  const source = await state()
  const project = source.workspace.projects[0]
  project.boards[0].blocks[0].body = 'Architectures ✓ '.repeat(5200)
  const save = gzipSync(
    JSON.stringify({ client: 'editor', workspace: source.workspace, revision: source.revision }),
  )
  const saved = await postBytes('save', save)
  assert.equal(saved.status, 200)
  assert.equal(saved.headers.get('content-encoding'), null)
  assert.equal((await saved.json()).revision, source.revision + 1)
  assert.equal((await postBytes('save', save)).status, 409)
  const restored = await postBytes('state', gzipSync('{}'))
  assert.equal(restored.headers.get('content-encoding'), 'gzip')
  assert.equal(restored.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await restored.json()).workspace, source.workspace)
  const identity = await postBytes('state', Buffer.from('{}'), 'identity', 'gzip;q=0, *;q=1')
  assert.equal(identity.headers.get('content-encoding'), null)
  assert.deepEqual((await identity.json()).workspace, source.workspace)
  assert.equal((await postBytes('save', Buffer.from('{}'))).status, 400)
  assert.equal((await postBytes('save', save, 'deflate')).status, 400)
  assert.equal((await postBytes('save', save.subarray(0, -3))).status, 400)
  // Whitespace after a valid value is accepted by JSON.parse. The limit must
  // apply to the expanded body, including concatenated gzip members.
  const part = gzipSync(Buffer.alloc(1024 * 1024, 32), { level: 1 })
  const tooLarge = await postBytes('state', Buffer.concat([gzipSync('{}'), ...Array<Buffer>(64).fill(part)]))
  assert.equal(tooLarge.status, 400)
  assert.match((await tooLarge.json()).error, /64 MiB/)
  assert.equal((await state()).revision, source.revision + 1)
})

test('compressed snapshots track canvas edits, grants and targets independently of the revision', async (t) => {
  const { state, post } = await fixture(t)
  const original = await state()
  const project = original.workspace.projects[0]
  assert.equal(original.connections[project.id].target, undefined)
  const readers = await Promise.all([state(), state(), state()])
  for (const reader of readers) assert.deepEqual(reader, original)
  await post('t3/target', { projectId: project.id, target })
  const connected = await state()
  assert.equal(connected.revision, original.revision)
  assert.deepEqual(connected.connections[project.id].target, target)
  const board = project.boards[0]
  board.blocks[0].x += 12
  await post('save', { projectId: project.id, board, revision: original.revision, client: 'one' })
  assert.deepEqual((await state()).workspace, original.workspace)
  await post('t3/target', { projectId: project.id, target: null })
  const disconnected = await state()
  assert.equal(disconnected.connections[project.id].target, undefined)
  assert.equal(disconnected.revision, original.revision + 1)
  assert.deepEqual(disconnected.workspace, original.workspace)
})

test(
  'local walkthroughs serve captions, posters and seekable video without opening private paths',
  { timeout: 15000 },
  async (t) => {
    const { url, dist, data, folder } = await listeningServer(t)
    const media = join(dist, 'walkthroughs')
    await mkdir(media)
    const movie = url + '/walkthroughs/canvas.mp4'
    const bytes = Buffer.from([0, 255, 87, 14, 177, 0, 193, 128, 15, 52])
    await writeFile(join(media, 'canvas.mp4'), bytes)
    for (const [name, type] of [
      ['canvas.vtt', 'text/vtt; charset=utf-8'],
      ['canvas.webp', 'image/webp'],
    ]) {
      await writeFile(join(media, name), bytes)
      const response = await fetch(url + '/walkthroughs/' + name)
      assert.equal(response.headers.get('content-type'), type)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
    }
    for (const method of ['GET', 'HEAD']) {
      const full = await fetch(movie, { method })
      assert.equal(full.status, 200)
      assert.equal(full.headers.get('accept-ranges'), 'bytes')
      assert.equal(full.headers.get('content-length'), '10')
      assert.equal(full.headers.get('content-type'), 'video/mp4')
      assert.equal(full.headers.get('content-range'), null)
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), method === 'GET' ? bytes : Buffer.alloc(0))
      for (const [range, start, end] of [
        ['0-1', 0, 1],
        ['2-2', 2, 2],
        ['5-', 5, 9],
        ['8-999', 8, 9],
        ['-3', 7, 9],
        ['-50', 0, 9],
      ] as const) {
        const part = await fetch(movie, { method, headers: { range: 'bytes=' + range } })
        assert.equal(part.status, 206)
        assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/10`)
        assert.equal(part.headers.get('content-length'), String(end - start + 1))
        assert.equal(part.headers.get('content-type'), 'video/mp4')
        assert.equal(part.headers.get('cross-origin-resource-policy'), 'same-origin')
        assert.deepEqual(
          Buffer.from(await part.arrayBuffer()),
          method === 'GET' ? bytes.subarray(start, end + 1) : Buffer.alloc(0),
        )
      }
      for (const range of ['10-', '5-3', '-0', '-', 'xyz', '0-1,3-4', '9'.repeat(90) + '-']) {
        const invalid = await fetch(movie, { method, headers: { range: 'bytes=' + range } })
        assert.equal(invalid.status, 416)
        assert.equal(invalid.headers.get('content-range'), 'bytes */10')
        assert.equal(await invalid.text(), '')
      }
    }
    const renew = await fetch(movie, { headers: { range: 'bytes=0-1', 'if-range': '"old-video"' } })
    assert.equal(renew.status, 200)
    assert.deepEqual(Buffer.from(await renew.arrayBuffer()), bytes)
    await writeFile(join(data, 'private.mp4'), bytes)
    await mkdir(join(media, 'folder.mp4'))
    const missing = ['/private/private.mp4', '/walkthroughs/missing.mp4', '/walkthroughs/folder.mp4']
    if (process.platform !== 'win32') {
      await symlink(join(folder, 'external.js'), join(media, 'alias.mp4'))
      missing.push('/walkthroughs/alias.mp4')
    }
    for (const path of missing) {
      const result = await fetch(url + path, { headers: { range: 'bytes=0-1' } })
      assert.equal(result.status, 404)
      assert.equal(result.headers.get('content-range'), null)
      await result.text()
    }
    const rejected = await fetch(movie, {
      headers: { range: 'bytes=0-1', origin: 'https://untrusted.example' },
    })
    assert.equal(rejected.status, 403)
    await rejected.text()
  },
)

test(
  'closing a walkthrough mid-stream leaves the server ready for another chapter',
  { timeout: 15000 },
  async (t) => {
    const { url, dist } = await listeningServer(t)
    const file = join(dist, 'tour.mp4')
    await writeFile(file, '')
    const empty = await fetch(url + '/tour.mp4', { headers: { range: 'bytes=0-' } })
    assert.equal(empty.status, 416)
    assert.equal(empty.headers.get('content-range'), 'bytes */0')
    await empty.text()
    await truncate(file, 32 * 1024 * 1024)
    const stream = await fetch(url + '/tour.mp4')
    const reader = stream.body!.getReader()
    const first = await reader.read()
    assert(!first.done && first.value.length > 0)
    await reader.cancel()
    const end = await fetch(url + '/tour.mp4', { headers: { range: 'bytes=-4' } })
    assert.equal(end.status, 206)
    assert.deepEqual(Buffer.from(await end.arrayBuffer()), Buffer.alloc(4))
  },
)

test('private actions reject form requests, missing headers, foreign event streams and malformed JSON', async (t) => {
  const { url, post, state } = await fixture(t)
  assert.equal((await fetch(url + 'state')).status, 403)
  assert.equal((await fetch(url + 'state', { method: 'POST', body: '{}' })).status, 403)
  assert.equal(
    (await fetch(url + 'state', { method: 'POST', headers: { 'x-strata': '1' }, body: '{}' })).status,
    400,
  )
  assert.equal(
    (
      await fetch(url + 'events', {
        headers: { accept: 'text/event-stream', 'sec-fetch-site': 'cross-site' },
      })
    ).status,
    403,
  )
  assert.equal((await fetch(url + 'save', { method: 'POST', headers, body: '{"revision":' })).status, 400)
  await post('missing', {}, 400)
  await post('save', { revision: 0, workspace: { schema: 1, projects: [] }, client: 'editor' }, 400)
  await post('t3/connect', { access: 'invalid' }, 400)
  assert.equal((await state()).revision, 0)
})

test('two editors racing on one revision commit exactly one change and notify all same-origin clients', async (t) => {
  const { url, state, send, save, restart } = await fixture(t)
  const { workspace, revision } = await state()
  const events = await fetch(url + 'events', {
    headers: { accept: 'text/event-stream', 'sec-fetch-site': 'same-origin' },
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(events.status, 200)
  const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function event() {
    while (!pending.includes('\n\n')) {
      const part = await reader.read()
      assert(!part.done)
      pending += part.value
    }
    const end = pending.indexOf('\n\n')
    const body = pending.slice(0, end)
    pending = pending.slice(end + 2)
    assert(body.startsWith('data: '))
    return JSON.parse(body.slice(6))
  }
  assert.deepEqual(await event(), {
    type: 'sync',
    jobs: [],
    queue: [],
    revision,
    connections: (await state()).connections,
  })
  const editors = ['first', 'second']
  const writes = await Promise.all(
    editors.map((client) => {
      const copy = structuredClone(workspace)
      copy.projects[0].boards[0].title = client
      return send('save', { workspace: copy, revision, client })
    }),
  )
  assert.deepEqual(writes.map((res) => res.status).sort(), [200, 409])
  const winner = editors[writes.findIndex((res) => res.ok)]
  const notice = await event()
  assert.deepEqual(notice, { type: 'saved', revision: revision + 1, client: winner })
  await reader.cancel()
  const current = await state()
  assert.equal(current.workspace.projects[0].boards[0].title, winner)
  assert.equal(current.revision, revision + 1)
  restart()
  assert.deepEqual(await state(), current)
  const next = await save(current.workspace, current.revision)
  assert.equal(next.revision, revision + 2)
})

test('invalid diagrams and broken version ancestry cannot change the stored project', async (t) => {
  const { state, save } = await fixture(t)
  const original = await state()
  const badEdits: ((w: Workspace) => void)[] = [
    (w) => w.projects.push(w.projects[0]),
    (w) => {
      w.projects[0].id = '__proto__'
    },
    (w) => {
      w.projects[0].boards[0].edges[0].from = 'missing'
    },
    (w) => {
      w.projects[0].boards[0].blocks[0].linkedBoardId = 'missing'
    },
    (w) => {
      w.projects[0].versions[0].parentId = w.projects[0].versions[0].id
    },
    (w) => {
      w.projects[0].versions[0].boards[0].edges[0].to = 'missing'
    },
    (w) => {
      w.projects[0].baseVersionId = 'missing'
    },
    (w) => {
      const thread = w.projects[0].threads[0]
      thread.messages.push(thread.messages[0])
    },
  ]
  for (const edit of badEdits) {
    const copy = structuredClone(original.workspace)
    edit(copy)
    await save(copy, original.revision, 400)
  }
  assert.deepEqual(await state(), original)
})

test('workspace content cannot import T3 grants, sessions or target settings', async (t) => {
  const { state, save, post, restart } = await fixture(t)
  const { workspace } = await state()
  const projectId = workspace.projects[0].id
  await post('t3/target', { projectId, target })
  const added = blankProject('Imported project')
  const threadId = added.threads[0].id
  const fake = { target, bindings: { [threadId]: { ...target, threadId: 'remote-thread' } } }
  Object.assign(added, fake)
  Object.assign(added.threads[0], { binding: fake.bindings[threadId] })
  Object.assign(workspace, { connections: { [added.id]: fake } })
  workspace.projects.push(added)
  await save(workspace, 0)
  restart()
  const saved = await state()
  assert.deepEqual(saved.connections[projectId], { target, bindings: {} })
  assert.deepEqual(saved.connections[added.id], { bindings: {} })
  assert(!('connections' in saved.workspace))
  assert(!('target' in saved.workspace.projects[1]))
  assert(!('bindings' in saved.workspace.projects[1]))
  assert(!('binding' in saved.workspace.projects[1].threads[0]))
  await post('t3/target', { projectId, target: null })
  assert.deepEqual((await state()).connections[projectId], { bindings: {} })
})

test('reconnecting the same T3 installation preserves targets while changing hosts clears them', async (t) => {
  const { state, post, restart } = await fixture(t)
  let environmentId = 'home'
  t.mock.method(T3Mcp.prototype, 'connect', async () => {})
  t.mock.method(T3Mcp.prototype, 'discover', async () => ({
    connected: true,
    available: true,
    environmentId,
    access: 'approval-required',
  }))
  t.mock.method(Catalog.prototype, 'transcript', async () => ({
    thread: newThread('Remember this'),
    binding: { ...target, threadId: 'native' },
    readOnly: false,
  }))
  const connect = () => post('t3/connect', { access: 'approval-required' })
  const projectId = (await state()).workspace.projects[0].id
  await connect()
  await post('t3/target', { projectId, target })
  await post('t3/attach', { projectId, environmentId: 'remote', externalId: 'native' })
  const original = await state()
  assert.equal(Object.keys(original.connections[projectId].bindings).length, 1)
  restart()
  await connect()
  assert.deepEqual(await state(), original)
  environmentId = 'different'
  await connect()
  const changed = await state()
  assert.deepEqual(changed.workspace, original.workspace)
  assert.deepEqual(changed.connections[projectId], { bindings: {} })
})

test('thread imports save transcript and binding together and keep machine access separate', async (t) => {
  const { state, save, post, restart } = await fixture(t)
  const transcript = newThread('Memory design')
  transcript.messages.push({ id: 'question', role: 'user', text: 'Explain the design.', createdAt: 1 })
  t.mock.method(Catalog.prototype, 'transcript', async (environmentId: string, threadId: string) => ({
    thread: { ...structuredClone(transcript), id: crypto.randomUUID() },
    binding: { ...target, environmentId, threadId },
    readOnly: true,
  }))
  const projectId = (await state()).workspace.projects[0].id
  const attach = (environmentId = 'remote') =>
    post<{ thread: Thread; revision: number }>('t3/attach', {
      projectId,
      environmentId,
      externalId: 'native',
    })
  await post('t3/target', { projectId, target })
  const first = await attach()
  const id = first.thread.id
  restart()
  const imported = await state()
  assert.equal(imported.revision, first.revision)
  assert.deepEqual(
    imported.workspace.projects[0].threads.find((t) => t.id === id),
    first.thread,
  )
  const saved = imported.connections[projectId]
  assert.deepEqual(saved.target, target)
  assert.deepEqual(saved.bindings[id], { ...target, threadId: 'native', readOnly: true })
  const repeated = await attach()
  assert.equal(repeated.thread.id, id)
  assert.equal(repeated.revision, first.revision)
  const other = await attach('separate')
  assert.notEqual(other.thread.id, id)
  const latest = await state()
  assert.equal(latest.connections[projectId].bindings[other.thread.id].environmentId, 'separate')
  const project = latest.workspace.projects[0]
  const local = project.threads.find((t) => t.id === id)!
  local.messages[0].pinned = true
  await save(latest.workspace, latest.revision)
  transcript.messages.push({ id: 'text', role: 'assistant', text: 'Use isolated processes.', createdAt: 2 })
  await attach()
  const current = await state()
  const p = current.workspace.projects[0]
  const refreshed = p.threads.find((t) => t.id === id)!
  assert.equal(refreshed.messages.length, 2)
  assert.equal(refreshed.messages[0].pinned, true)
  assert.equal(refreshed.messages[1].text, 'Use isolated processes.')
  assert.equal(p.threads.find((t) => t.id === other.thread.id)!.messages.length, 1)
  refreshed.messages.push(
    { id: 'next', role: 'user', text: 'Then what?', createdAt: 3 },
    { id: 'reply', role: 'assistant', text: '', runId: 'run', createdAt: 4 },
  )
  const { revision } = await save(current.workspace, current.revision)
  const denied = await post<{ error: string }>(
    'run',
    {
      id: 'run',
      projectId,
      threadId: id,
      boardId: p.boards[0].id,
      mode: 'ask',
      target,
      revision,
    },
    400,
  )
  assert.match(denied.error, /read-only/)
  p.threads = p.threads.filter((t) => t.id !== id && t.id !== other.thread.id)
  await save(current.workspace, current.revision, 409)
  assert.deepEqual((await state()).connections[projectId], current.connections[projectId])
  const removed = await save(current.workspace, revision)
  assert.deepEqual((await state()).connections[projectId], { target, bindings: {} })
  const clean = await save({ schema: 1, projects: [blankProject('Fresh')] }, removed.revision)
  await save(current.workspace, clean.revision)
  assert.deepEqual((await state()).connections[projectId], { bindings: {} })
})

test('an import that outlives its destination cannot leave a stale binding', { timeout: 5000 }, async (t) => {
  const { state, save, post, canSuspend } = await fixture(t)
  assert.ok(canSuspend())
  const { workspace, revision } = await state()
  const projectId = workspace.projects[0].id
  const reading = gate(),
    fetched = gate()
  t.mock.method(Catalog.prototype, 'transcript', async () => {
    reading.release()
    await fetched.pending
    return { thread: newThread('Late result'), binding: { ...target, threadId: 'native' }, readOnly: false }
  })
  const attaching = post('t3/attach', { projectId, environmentId: 'remote', externalId: 'native' }, 400)
  await reading.pending
  assert.equal(canSuspend(), false)
  const replaced = await save({ schema: 1, projects: [blankProject('Replacement')] }, revision)
  fetched.release()
  await attaching
  assert.ok(canSuspend())
  await save(workspace, replaced.revision)
  assert.deepEqual((await state()).connections[projectId], { bindings: {} })
})

test(
  'a delayed transcript cannot be attached to a replacement T3 connection',
  { timeout: 5000 },
  async (t) => {
    const { state, post } = await fixture(t)
    const before = await state()
    const projectId = before.workspace.projects[0].id
    const reading = gate(),
      fetched = gate()
    t.mock.method(Catalog.prototype, 'transcript', async () => {
      reading.release()
      await fetched.pending
      return { thread: newThread('Old host'), binding: { ...target, threadId: 'native' }, readOnly: false }
    })
    t.mock.method(T3Mcp.prototype, 'connect', async () => {})
    t.mock.method(T3Mcp.prototype, 'discover', async () => ({
      connected: true,
      available: true,
      environmentId: 'replacement',
      access: 'approval-required',
    }))
    const attaching = post('t3/attach', { projectId, externalId: 'native' }, 409)
    await reading.pending
    await post('t3/connect', { access: 'approval-required' })
    fetched.release()
    await attaching
    assert.deepEqual(await state(), before)
  },
)

test(
  'launches and target edits wait until the new T3 environment has been verified',
  { timeout: 5000 },
  async (t) => {
    const { post, save, state } = await fixture(t)
    const project = blankProject('Connection change')
    const boardId = project.boards[0].id
    const thread = pendingThread('turn', boardId)
    project.threads = [thread]
    const { revision } = await save({ schema: 1, projects: [project] }, 0)
    const checking = gate(),
      verified = gate()
    t.mock.method(T3Mcp.prototype, 'connect', async () => {})
    t.mock.method(T3Mcp.prototype, 'discover', async () => {
      checking.release()
      await verified.pending
      return { connected: true, available: true, environmentId: 'new-host', access: 'approval-required' }
    })
    const call = t.mock.method(T3Mcp.prototype, 'call', async () => {
      throw new Error('Unexpected launch')
    })
    const changing = post('t3/connect', { access: 'approval-required' })
    await checking.pending
    await post(
      'run',
      { id: 'turn', projectId: project.id, threadId: thread.id, boardId, mode: 'ask', target, revision },
      400,
    )
    await post('t3/target', { projectId: project.id, target }, 400)
    verified.release()
    await changing
    assert.equal(call.mock.callCount(), 0)
    assert.deepEqual((await state()).connections[project.id], { bindings: {} })
  },
)

test('a stale draft never starts on a different T3 installation, thread, checkout or access level', async (t) => {
  const { post, state } = await fixture(t)
  const project = (await state()).workspace.projects[0]
  const boardId = project.boards[0].id
  const thread = pendingThread('draft', boardId)
  const projectId = project.id
  t.mock.method(T3Mcp.prototype, 'discover', async () => ({
    available: true,
    connected: true,
    environmentId: 'current',
    access: 'approval-required',
  }))
  t.mock.method(Catalog.prototype, 'transcript', async () => ({
    thread,
    binding: { ...target, threadId: 'native' },
    readOnly: false,
  }))
  const call = t.mock.method(T3Mcp.prototype, 'call', async () => {
    throw new Error('Unexpected launch')
  })
  const { revision } = await post<{ revision: number }>('t3/attach', {
    projectId,
    environmentId: 'remote',
    externalId: 'native',
  })
  const request = {
    id: 'draft',
    projectId,
    threadId: thread.id,
    boardId,
    revision,
    mode: 'ask',
    target,
    viaEnvironmentId: 'current',
    boundThreadId: 'native',
  }
  const refused = async (patch: object, reason: RegExp) => {
    const result = await post<{ error: string }>('run', { ...request, ...patch }, 400)
    assert.match(result.error, reason)
  }
  await refused({ viaEnvironmentId: 'previous' }, /connection changed/)
  await refused({ boundThreadId: null }, /thread changed/)
  await refused({ boundThreadId: 'previous' }, /thread changed/)
  await refused({ target: { ...target, runtimeMode: 'auto' } }, /access level changed/)
  for (const patch of [
    { environmentId: undefined },
    { projectId: 'different' },
    { instanceId: 'other' },
    { model: 'other' },
    { worktree: true },
  ])
    await refused({ target: { ...target, ...patch } }, /thread changed/)
  assert.equal(call.mock.callCount(), 0)
  assert.deepEqual((await state()).jobs, [])
})

test(
  'a reconnect during destination verification prevents a launch even on the same T3 installation',
  { timeout: 5000 },
  async (t) => {
    const { post, save, state } = await fixture(t)
    const project = blankProject('New permissions')
    const boardId = project.boards[0].id
    const thread = pendingThread('draft', boardId)
    project.threads = [thread]
    const { revision } = await save({ schema: 1, projects: [project] }, 0)
    const entering = gate(),
      release = gate()
    let checking = true
    t.mock.method(T3Mcp.prototype, 'connect', async () => {})
    t.mock.method(T3Mcp.prototype, 'discover', async () => {
      if (checking) {
        checking = false
        entering.release()
        await release.pending
      }
      return { available: true, connected: true, environmentId: 'current', access: 'approval-required' }
    })
    const call = t.mock.method(T3Mcp.prototype, 'call', async () => {
      throw new Error('Unexpected launch')
    })
    const launch = post<{ error: string }>(
      'run',
      {
        id: 'draft',
        projectId: project.id,
        threadId: thread.id,
        boardId,
        revision,
        mode: 'ask',
        target,
        viaEnvironmentId: 'current',
        boundThreadId: null,
      },
      400,
    )
    await entering.pending
    await post('t3/connect', { access: 'approval-required' })
    release.release()
    assert.match((await launch).error, /connection changed/)
    assert.equal(call.mock.callCount(), 0)
    assert.deepEqual((await state()).jobs, [])
  },
)

test('only saved turns launch, duplicate submissions are idempotent, and running threads cannot be deleted', async (t) => {
  const { state, save, post, canSuspend } = await fixture(t)
  const calls: string[] = []
  const receipt = { threadId: 'native', runId: 'native-run' }
  const confirmation = gate()
  t.mock.method(
    T3Mcp.prototype,
    'call',
    async (name: string, args: Record<string, string>, signal?: AbortSignal) => {
      calls.push(name)
      if (name === 't3_thread_launch') return receipt
      assert.equal(args.threadId, receipt.threadId)
      assert.equal(args.runId, receipt.runId)
      if (name === 't3_thread_interrupt') return { ...receipt, status: 'interrupt_requested' }
      if (name === 't3_thread_wait') {
        signal?.throwIfAborted()
        if (calls.includes('t3_thread_interrupt')) {
          await confirmation.pending
          return {
            ...receipt,
            status: 'interrupted',
            timedOut: false,
            resultRun: { runId: receipt.runId, status: 'interrupted' },
          }
        }
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      throw new Error('Unexpected T3 call: ' + name)
    },
  )
  const { workspace } = await state()
  const project = workspace.projects[0]
  const thread = project.threads[0]
  const request = {
    projectId: project.id,
    threadId: thread.id,
    boardId: project.boards[0].id,
    id: 'turn',
    mode: 'ask',
    target,
    revision: 0,
  }
  await post('run', request, 400)
  thread.messages.push(
    { role: 'user', text: 'Inspect kernel.', id: 'question', createdAt: 1 },
    { role: 'assistant', text: '', id: 'reply', runId: 'turn', createdAt: 2 },
  )
  await save(workspace, 0)
  await post('run', request, 409)
  assert.deepEqual(calls, [])
  request.revision = 1
  const started = await post<Job>('run', request)
  assert.equal(started.state, 'running')
  assert.equal((await post<Job>('run', request)).id, started.id)
  assert.equal(calls.filter((name) => name === 't3_thread_launch').length, 1)
  assert.equal((await state()).connections[project.id].bindings[thread.id].threadId, 'native')
  for (const mutate of [
    (thread: Thread) => thread.messages.push({ ...thread.messages.at(-1)!, id: 'duplicate' }),
    (thread: Thread) => {
      thread.messages.at(-1)!.id = 'replacement'
    },
    (thread: Thread) => {
      thread.messages.at(-2)!.text = 'A different request'
    },
    (thread: Thread) => {
      thread.messages.at(-2)!.comparison = { from: 'v1', to: 'v2' }
    },
    (thread: Thread) => {
      thread.messages.at(-1)!.error = 'Stale interruption'
    },
    (thread: Thread) => {
      thread.archived = true
    },
  ]) {
    const draft = structuredClone(workspace)
    mutate(draft.projects[0].threads[0])
    await save(draft, 1, 400)
  }
  const initial = structuredClone(workspace)
  thread.messages.pop()
  await save(workspace, 0, 409)
  await save(workspace, 1, 400)
  project.threads.shift()
  await save(workspace, 1, 400)
  await post('t3/disconnect', {}, 400)
  assert.equal((await state()).jobs[0].state, 'running')
  await post('cancel', { id: started.id })
  await post('cancel', { id: started.id })
  const stopping = await state()
  assert.equal(canSuspend(), false)
  assert.equal(stopping.jobs[0].state, 'running')
  assert(!stopping.workspace.projects[0].threads[0].messages.at(-1)?.stopped)
  confirmation.release()
  const finished = await state()
  assert.deepEqual(finished.jobs, [])
  assert.ok(canSuspend())
  const reply = finished.workspace.projects[0].threads[0].messages.at(-1)
  assert.equal(reply?.stopped, true)
  assert.equal(reply?.error, undefined)
  assert.equal(calls.filter((name) => name === 't3_thread_interrupt').length, 1)
  await save(initial, finished.revision, 409)
  await post('run', { ...request, revision: finished.revision }, 400)
  assert.equal(calls.filter((name) => name === 't3_thread_launch').length, 1)
  await save(workspace, finished.revision)
})

test('deleting during launch interrupts only the old turn and cannot bind a replacement discussion', async (t) => {
  const { state, save, post, restart, canSuspend } = await fixture(t)
  const project = blankProject('Old design')
  const other = blankProject('Other design')
  const boardId = project.boards[0].id
  const thread = pendingThread('launching', boardId)
  project.threads = [thread]
  const { revision } = await save({ schema: 1, projects: [project, other] }, 0)
  const route = { projectId: project.id, threadId: thread.id, boardId, target, boundThreadId: null }
  const receipt = { threadId: 'native', runId: 'native-run' }
  const launching = gate()
  const stopping = gate()
  const calls: string[] = []
  t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Record<string, string>) => {
    calls.push(name)
    if (name === 't3_thread_launch') {
      await launching.pending
      return receipt
    }
    assert.equal(args.environmentId, target.environmentId)
    assert.equal(args.threadId, receipt.threadId)
    assert.equal(args.runId, receipt.runId)
    if (name === 't3_thread_interrupt') return { ...receipt, status: 'interrupt_requested' }
    assert.equal(name, 't3_thread_wait')
    await stopping.pending
    return { ...receipt, status: 'interrupted', timedOut: false }
  })
  const request = { ...route, revision, mode: 'ask', id: 'launching' }
  await post('run', request)
  await post('follow-up', {
    ...route,
    runId: request.id,
    action: 'queue',
    mode: 'ask',
    id: 'later',
    text: 'Review the design.',
    refs: [],
  })
  const deletion = { projectId: project.id, client: 'editor', revision, jobs: [request.id], queue: ['later'] }
  // The dialog can become stale without the workspace revision changing.
  await post('project/delete', { ...deletion, jobs: [] }, 409)
  await post('project/delete', { ...deletion, queue: [] }, 409)
  const stale = await state()
  assert.deepEqual(
    stale.queue.map((q) => q.id),
    ['later'],
  )
  assert.deepEqual(
    stale.jobs.map((j) => j.id),
    [request.id],
  )
  assert.deepEqual(calls, ['t3_thread_launch'])

  const deleted = await post<{ revision: number }>('project/delete', deletion)
  const current = await state()
  assert.deepEqual(current.workspace.projects, [other])
  assert.deepEqual(current.jobs, [])
  assert.deepEqual(current.queue, [])
  assert.equal(current.revision, deleted.revision)
  assert.equal(canSuspend(), false)
  // A new project and discussion may reuse IDs while the native receipt
  // is still in flight. Neither should acquire the old run or its binding.
  const replacement = blankProject('Replacement')
  replacement.id = project.id
  replacement.threads[0].id = thread.id
  current.workspace.projects.push(replacement)
  const restored = await save(current.workspace, deleted.revision)
  launching.release()
  await t.waitFor(() => assert.ok(calls.includes('t3_thread_wait')))
  const waiting = await state()
  assert.deepEqual(waiting.connections[project.id], { bindings: {} })
  assert.deepEqual(waiting.jobs, [])
  current.workspace.projects[0].name = 'Still editable'
  const edited = await save(current.workspace, restored.revision)
  stopping.release()
  await t.waitFor(() => assert.ok(canSuspend()))
  restart()
  const finished = await state()
  assert.equal(finished.revision, edited.revision)
  assert.deepEqual(finished.workspace, current.workspace)
  assert.deepEqual(finished.connections[project.id], { bindings: {} })
  assert.deepEqual(finished.jobs, [])
  assert.deepEqual(finished.queue, [])
  assert.deepEqual(calls, ['t3_thread_launch', 't3_thread_interrupt', 't3_thread_wait'])
})

// Two replies can arrive after every browser tab has closed. The server must
// finish both turns and keep edits made between launch and completion.
test('parallel replies persist once, with separate reviewable proposals, while the draft keeps changing', async (t) => {
  const { state, save, post, restart, canSuspend } = await fixture(t)
  const project = blankProject('Minimal OS')
  const board = project.boards[0]
  const agents = ['clock', 'disk']
  project.threads = agents.map((id) => pendingThread(id, board.id))
  const working = gate()
  t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Record<string, string>) => {
    if (name === 't3_thread_launch')
      return { threadId: 'native-' + args.clientRequestId, runId: args.clientRequestId }
    if (name === 't3_thread_wait') {
      await working.pending
      const id = args.runId
      return {
        threadId: 'native-' + id,
        runId: id,
        timedOut: false,
        status: 'completed',
        output: {
          answer: 'Review ' + id + '.',
          proposal: {
            title: 'Add ' + id,
            reason: 'Isolate this service.',
            operations: [{ op: 'add_block', id, block: { title: id } }],
          },
        },
      }
    }
    if (name === 't3_thread_read')
      return {
        items: [],
        thread: { threadId: args.threadId, pendingRequestCount: 0 },
        hasMore: false,
        nextPosition: null,
      }
    throw new Error('Unexpected T3 call: ' + name)
  })
  const workspace: Workspace = { schema: 1, projects: [project] }
  await save(workspace, 0)
  await Promise.all(
    project.threads.map((thread, i) =>
      post('run', {
        id: agents[i],
        projectId: project.id,
        threadId: thread.id,
        boardId: board.id,
        mode: 'design',
        target,
        revision: 1,
      }),
    ),
  )
  assert.equal((await state()).jobs.length, 2)
  assert.equal(canSuspend(), false)
  board.title = 'Manual revision'
  await post('save', { projectId: project.id, board, client: 'editor', revision: 1 })
  working.release()
  const completed = await state()
  assert.deepEqual(completed.jobs, [])
  assert.ok(canSuspend())
  const saved = completed.workspace.projects[0]
  assert.deepEqual(saved.boards, project.boards)
  for (const [i, thread] of saved.threads.entries()) {
    const id = agents[i]
    assert.equal(thread.messages.length, 2)
    const reply = thread.messages[1]
    assert.equal(reply.text, 'Review ' + id + '.')
    assert.equal(reply.proposal?.status, 'pending')
    assert.equal(reply.proposal?.changes[0]?.after?.id, id)
    assert.equal(completed.connections[project.id].bindings[thread.id].threadId, 'native-' + id)
  }
  restart()
  assert.deepEqual(await state(), completed)
})

test('restart recovers completed results once and records an interrupted turn without retrying T3', async (t) => {
  const { state, save, restart } = await fixture(t)
  const project = blankProject('Crash recovery')
  project.threads = ['finished', 'interrupted'].map((id) => pendingThread(id, project.boards[0].id))
  await save({ schema: 1, projects: [project] }, 0)
  const call = t.mock.method(T3Mcp.prototype, 'call', async () => {
    throw new Error('Unexpected T3 call')
  })
  restart(
    project.threads.map((thread, i) => ({
      projectId: project.id,
      threadId: thread.id,
      id: thread.messages[1].runId!,
      createdAt: 3,
      state: i === 0 ? 'completed' : 'running',
      text: i === 0 ? 'Recovered answer.' : 'Partial result.',
      activities: [],
    })),
  )
  const recovered = await state()
  assert.deepEqual(recovered.jobs, [])
  const [completed, interrupted] = recovered.workspace.projects[0].threads
  assert.equal(completed.messages[1].text, 'Recovered answer.')
  assert.equal(interrupted.messages[1].text, 'Partial result.')
  assert.match(interrupted.messages[1].error ?? '', /T3 Code/)
  restart([
    {
      id: 'finished',
      projectId: project.id,
      threadId: completed.id,
      createdAt: 3,
      state: 'completed',
      text: 'Stale duplicate',
      activities: [],
    },
  ])
  assert.deepEqual(await state(), recovered)
  assert.equal(call.mock.callCount(), 0)
})

test('a failed result write is retried before the next read, without another launch', async (t) => {
  const { state, save, post, restart, canSuspend } = await fixture(t)
  const project = blankProject('Retry result')
  const boardId = project.boards[0].id
  const thread = pendingThread('disk', boardId)
  project.threads = [thread]
  const { revision } = await save({ schema: 1, projects: [project] }, 0)
  const finish = gate()
  let launches = 0
  t.mock.method(T3Mcp.prototype, 'call', async (name: string) => {
    if (name === 't3_thread_launch') {
      launches++
      return { threadId: 'native', runId: 'disk' }
    }
    if (name === 't3_thread_wait') {
      await finish.pending
      return {
        threadId: 'native',
        runId: 'disk',
        timedOut: false,
        status: 'completed',
        output: { answer: 'Use a separate driver.' },
      }
    }
    if (name === 't3_thread_read')
      return {
        items: [],
        thread: { threadId: 'native', pendingRequestCount: 0 },
        hasMore: false,
        nextPosition: null,
      }
    throw new Error('Unexpected T3 call: ' + name)
  })
  const request = {
    id: 'disk',
    projectId: project.id,
    threadId: thread.id,
    boardId,
    mode: 'design',
    target,
    revision,
  }
  await post('run', request)
  const write = t.mock.method(
    Storage.prototype,
    'save',
    () => {
      throw new Error('Temporary local write error')
    },
    { times: 1 },
  )
  finish.release()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(write.mock.callCount(), 1)
  assert.equal(canSuspend(), false)
  const recovered = await state()
  assert.ok(canSuspend())
  assert.deepEqual(recovered.jobs, [])
  assert.equal(recovered.workspace.projects[0].threads[0].messages.at(-1)?.text, 'Use a separate driver.')
  assert.equal(recovered.revision, revision + 1)
  restart()
  assert.deepEqual(await state(), recovered)
  assert.equal(launches, 1)
})

test('only a pair of saved designs in this project can accompany the pending question', async (t) => {
  const { state, save, post } = await fixture(t)
  const { workspace } = await state()
  const p = workspace.projects[0]
  const other = blankProject('Neighbour')
  other.versions.push({ ...p.versions[0], id: 'external', note: 'Private unrelated design' })
  workspace.projects.push(other)
  const thread = pendingThread('compare', p.boards[0].id)
  p.threads.unshift(thread)
  const question = thread.messages[0]
  const request = {
    id: 'compare',
    mode: 'ask',
    projectId: p.id,
    threadId: thread.id,
    boardId: p.boards[0].id,
    target,
  }
  const sent: string[] = []
  t.mock.method(T3Mcp.prototype, 'call', async (name: string, args: Record<string, string>) => {
    assert.equal(name, 't3_thread_launch')
    sent.push(args.message)
    throw new Error('Test stopped at the launch boundary')
  })
  question.comparison = { from: 'v2', to: 'v2' }
  await save(workspace, 0, 400)
  question.comparison = { from: 'v2', to: 'external' }
  const missing = await save(workspace, 0)
  const result = await post<{ error: string }>('run', { ...request, ...missing }, 400)
  assert.match(result.error, /saved version is missing/)
  assert.deepEqual((await state()).jobs, [])
  assert.deepEqual(sent, [])
  question.comparison = { from: 'v2', to: 'v3' }
  const correct = await save(workspace, missing.revision)
  await post('run', { ...request, ...correct })
  assert.equal(sent.length, 1)
  assert.match(sent[0], /"savedComparison"/)
  assert.match(sent[0], /Microkernel architecture/)
  assert.match(sent[0], /Memory isolation/)
  assert.doesNotMatch(sent[0], /Private unrelated design/)
})

test(
  'a signed T3 thread gains only its own live reads and loses even pending images on revoke',
  { timeout: 12000 },
  async (t) => {
    const { folder, url, state, post, restart } = await fixture(t)
    const dir = join(folder, 'canvas-readers')
    await mkdir(dir)
    const script = 'scripts/strata-reader.mjs'
    const file = join(folder, 'private.pem')
    await writeFile(join(dir, 'main.pem'), execFileSync(process.execPath, [script, '--init', file]))
    let connected = true
    t.mock.method(T3Mcp.prototype, 'discover', async () => ({ connected, environmentId: 'main' }))
    const externalId = 'mcp:launch:reader'
    const imported = newThread('Builder')
    t.mock.method(Catalog.prototype, 'transcript', async () => ({
      thread: imported,
      binding: { ...target, environmentId: undefined, threadId: externalId },
      readOnly: false,
    }))
    const { id: projectId, boards } = (await state()).workspace.projects[0]
    const { thread } = await post<{ thread: Thread }>('t3/attach', { projectId, externalId })
    const threadId = thread.id
    const before = (await state()).workspace
    const grant = { projectId, threadId, externalId, expected: null, scope: 'project' }
    const route = 't3/canvas-key'
    await post(route, grant, 400) // no trusted connector until the next start
    restart()
    let id = 0
    const message = (args = {}) => ({
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: 'read_canvas', arguments: args },
    })
    function connector(native: string) {
      const child = spawn(process.execPath, [script, new URL(url).origin, 'main', file], {
        env: { T3CODE_THREAD_ID: native, T3CODE_MCP_SERVER: '1' },
      })
      t.after(() => {
        child.kill()
      })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      return async (body: object) => {
        child.stdin.write(JSON.stringify(body) + '\n')
        const reply = JSON.parse((await lines.next()).value!)
        assert.equal(reply.id, (body as { id: number }).id)
        return reply
      }
    }
    const agent = connector(externalId)
    const tools = (await agent({ jsonrpc: '2.0', id: ++id, method: 'tools/list' })).result.tools
    assert.deepEqual(
      tools.map((tool: { name: string }) => tool.name),
      ['read_canvas'],
    )
    assert.doesNotMatch(JSON.stringify(tools), /pattern|threadId|private.pem/)
    assert((await agent(message())).result.isError)
    await post(route, { ...grant, externalId: 'different' }, 409)
    const key = (await post<ProjectConnection>(route, grant)).canvasKeys![threadId]
    await post(route, grant, 409)
    await post('t3/attach', { projectId, externalId })
    restart()
    const current = await state()
    assert.deepEqual(current.workspace, before)
    assert.deepEqual(current.connections[projectId].canvasKeys, { [threadId]: key })
    assert(!JSON.stringify(current).includes('PRIVATE KEY'))
    const board = { projectId, boardId: boards[0].id }
    assert.equal(JSON.parse((await agent(message(board))).result.content[0].text).title, boards[0].title)
    assert((await connector('other')(message())).result.isError)
    assert((await post<{ result: { isError: boolean } }>('agent/reader', message(board))).result.isError)
    assert((await agent(message({ ...board, threadId: externalId }))).error)
    assert((await agent(message({ ...board, operations: [] }))).error)
    const started = gate(),
      pending = gate()
    t.mock.method(SnapshotRenderer.prototype, 'render', async () => {
      started.release()
      await pending.pending
      return { mimeType: 'image/png', bytes: Buffer.from('pixels') }
    })
    const shot = agent(message({ ...board, image: true }))
    await started.pending
    connected = false
    await post(route, { ...grant, expected: key.id, scope: null })
    pending.release()
    assert((await shot).result.isError)
    connected = true
    assert((await agent(message())).result.isError)
    assert.equal((await state()).connections[projectId].canvasKeys, undefined)
  },
)
