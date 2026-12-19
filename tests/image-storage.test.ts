import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Api } from '../server/api.ts'
import { ImageStore } from '../server/images.ts'
import { Storage } from '../server/storage.ts'
import { blankProject } from '../src/lib/example.ts'
import { maxImageBytes, type Block, type ImageAsset, type Workspace } from '../src/lib/model.ts'

// Blue, 2 × 3 pixels. Keep upload tests independent of installed image codecs.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NgAAEAAAYAAWb0yWwAAAAASUVORK5CYII=',
  'base64',
)
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAADAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==',
  'base64',
)
const webp = Buffer.from(
  'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAMAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==',
  'base64',
)
const lossless = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAYAAAAcQ0f/+ByKi/wEA', 'base64')
const formats = [
  ['image/png', png],
  ['image/jpeg', jpeg],
  ['image/webp', webp],
  ['image/webp', lossless],
] as const

function memory(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM images').get()?.n
  return { db, images: new ImageStore(db), count }
}

test('raster bytes are immutable and shared across names, boards and drafts', (t) => {
  const { db, images, count } = memory(t)
  for (const [mimeType, bytes] of formats) {
    const image = images.put(bytes, mimeType, 'Diagram')
    assert.deepEqual(image, {
      id: createHash('sha256').update(bytes).digest('hex'),
      name: 'Diagram',
      mimeType,
      sizeBytes: bytes.length,
      width: 2,
      height: 3,
    })
    assert.deepEqual(images.get(image.id), { bytes, mimeType })
    assert.deepEqual(images.put(bytes, mimeType, 'Copy'), { ...image, name: 'Copy' })
    const output = images.read(image)
    output.fill(0)
    assert.deepEqual(images.read(image), bytes)
  }
  assert.equal(count(), formats.length)
  const image = images.put(png, 'image/png', '')
  assert.equal(image.name, 'Pasted image.png')
  assert.equal(images.get('not-an-id'), undefined)
  assert.throws(() => images.read({ ...image, id: '0'.repeat(64) }), /missing/)
  assert.throws(() => images.read({ ...image, mimeType: 'image/jpeg' }), /do not match/)
  db.prepare('UPDATE images SET data=zeroblob(length(data)) WHERE id=?').run(image.id)
  assert.throws(() => images.read(image), /do not match/)
})

test('rotated phone images use the displayed aspect ratio and ignore invalid EXIF offsets', (t) => {
  const { images } = memory(t)
  for (const [directory, rotated] of [
    ['49492a0008000000010012010300010000000600000000000000', true],
    ['4d4d002a00000008000101120003000000010008000000000000', true],
    ['49492a0008000000010012010300010000000300000000000000', false],
    ['49492a00ffffffff010012010300010000000600000000000000', false],
  ] as const) {
    const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from(directory, 'hex')])
    const bytes = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.of(0xff, 0xe1, 0, exif.length + 2),
      exif,
      jpeg.subarray(2),
    ])
    const image = images.put(bytes, 'image/jpeg', 'photo.jpg')
    assert.deepEqual([image.width, image.height], rotated ? [3, 2] : [2, 3])
    assert.deepEqual(images.read(image), bytes)
  }
})

test('invalid, animated, oversized and mislabeled images never reach storage', (t) => {
  const { images, count } = memory(t)
  for (const [type, bytes] of formats) {
    for (const bad of [
      Buffer.alloc(0),
      bytes.subarray(0, -1),
      Buffer.concat([bytes, Buffer.of(0)]),
      Buffer.from('<svg/>'),
    ])
      assert.throws(() => images.put(bad, type, 'bad'), /damaged or unsupported/)
  }
  assert.throws(() => images.put(png, 'image/jpeg', 'bad.jpg'), /damaged or unsupported/)
  assert.throws(() => images.put(png, 'image/svg+xml', 'bad.svg'), /damaged or unsupported/)
  assert.throws(() => images.put(Buffer.alloc(maxImageBytes + 1), 'image/png', ''), /10 MiB/)
  const badCRC = Buffer.from(png)
  badCRC[45] ^= 1
  assert.throws(() => images.put(badCRC, 'image/png', ''), /damaged or unsupported/)
  const animated = Buffer.from(webp)
  animated.write('ANMF', 12)
  assert.throws(() => images.put(animated, 'image/webp', ''), /damaged or unsupported/)
  const oversized = Buffer.from(webp)
  oversized.writeUInt16LE(8193, 26)
  assert.throws(() => images.put(oversized, 'image/webp', ''), /too large/)
  oversized.writeUInt16LE(6000, 26)
  oversized.writeUInt16LE(6000, 28)
  assert.throws(() => images.put(oversized, 'image/webp', ''), /too large/)
  for (const name of ['../path', 'dir\\name', 'bad\u0000name', 'a'.repeat(151)])
    assert.throws(() => images.put(png, 'image/png', name), /filename/)
  assert.equal(count(), 0)
})

function directory(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'strata-images-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  return folder
}

function imageBlock(image: ImageAsset): Block {
  return {
    id: 'diagram',
    kind: 'image',
    image,
    x: 0,
    y: 0,
    width: 200,
    height: 300,
    title: image.name,
    body: '',
    color: 'slate',
    glyph: 'display',
  }
}

test('autosaved images survive a crash and validate every later version, prompt and proposal', (t) => {
  const folder = directory(t)
  const store = new Storage(folder)
  const project = blankProject('Kernel')
  store.save(0, { schema: 1, projects: [project] })
  const image = store.images.put(png, 'image/png', 'Kernel.png')
  assert.equal(store.revision, 1)
  const board = { ...project.boards[0], blocks: [imageBlock(image)] }
  const bad = imageBlock({ ...image, height: 5 })
  assert.throws(() => store.saveBoard(1, project.id, { ...board, blocks: [bad] }), /do not match/)
  assert.equal(store.revision, 1)
  store.saveBoard(1, project.id, board)
  assert(
    !String(store.db.prepare('SELECT data FROM board_edits').get()?.data).includes(png.toString('base64')),
  )
  store.db.close()
  const recovered = new Storage(folder)
  try {
    assert.equal(recovered.revision, 2)
    const saved = recovered.project(project.id).boards[0].blocks[0]
    assert.deepEqual(saved, board.blocks[0])
    assert.deepEqual(recovered.images.read(saved.image!), png)
    const workspace = structuredClone(recovered.workspace)
    const p = workspace.projects[0]
    p.versions.push({ id: 'first', name: 'First', note: '', parentId: null, createdAt: 1, boards: [board] })
    p.threads[0].messages.push(
      { id: 'prompt', role: 'user', text: '', createdAt: 2, images: [image] },
      {
        id: 'reply',
        role: 'assistant',
        text: 'Move it',
        createdAt: 3,
        proposal: {
          title: 'Align',
          reason: '',
          status: 'pending',
          changes: [
            {
              kind: 'block',
              boardId: board.id,
              before: imageBlock(image),
              after: { ...imageBlock(image), x: 15 },
            },
          ],
        },
      },
    )
    const mismatch: ((w: Workspace) => void)[] = [
      (w) => {
        w.projects[0].versions[0].boards[0].blocks = [bad]
      },
      (w) => {
        w.projects[0].threads[0].messages[0].images = [{ ...image, id: '1'.repeat(64) }]
      },
      ...(['before', 'after'] as const).map((side) => (w: Workspace) => {
        const change = w.projects[0].threads[0].messages[1].proposal!.changes[0]
        assert(change.kind === 'block')
        change[side] = bad
      }),
    ]
    for (const damage of mismatch) {
      const changed = structuredClone(workspace)
      damage(changed)
      assert.throws(() => recovered.save(2, changed), /missing|conflicting image details|do not match/i)
      assert.equal(recovered.revision, 2)
    }
    p.boards[0].blocks = []
    recovered.save(2, workspace)
    assert(
      !String(recovered.db.prepare('SELECT data FROM workspace').get()?.data).includes(
        png.toString('base64'),
      ),
    )
  } finally {
    recovered.close()
  }
  const reopened = new Storage(folder)
  try {
    const p = reopened.project(project.id)
    assert.deepEqual(reopened.images.read(p.versions[0].boards[0].blocks[0].image!), png)
    assert.deepEqual(reopened.images.read(p.threads[0].messages[0].images![0]), png)
  } finally {
    reopened.close()
  }
})

test(
  'private image endpoints accept raw clipboard bytes and serve cacheable files only to this origin',
  { timeout: 10000 },
  async (t) => {
    const folder = directory(t)
    const keys = ['STRATA_MODEL_DIR', 'T3CODE_HOME', 'STRATA_T3_BINARY']
    const original = new Map(keys.map((key) => [key, process.env[key]]))
    for (const key of keys) process.env[key] = join(folder, key)
    const api = new Api(folder)
    const server = createServer((req, res) => api.handle(req, res, req.url!))
    t.after(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      api.close()
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    const url = 'http://127.0.0.1:' + address.port + '/api/images'
    const headers = {
      'x-strata': '1',
      'content-type': 'image/png',
      'x-strata-image-name': encodeURIComponent('IPC → RAM.png'),
    }
    const upload = (extra?: Record<string, string>) =>
      fetch(url, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: new Uint8Array(png),
      })
    for (const [header, value, status] of [
      ['x-strata', '', 403],
      ['sec-fetch-site', 'cross-site', 403],
      ['content-type', 'image/webp', 400],
      ['content-encoding', 'gzip', 400],
      ['x-strata-image-name', '%gg', 400],
      ['x-strata-image-name', '..%2Fprivate.png', 400],
    ] as const) {
      const res = await upload({ [header]: value })
      assert.equal(res.status, status, header)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      await res.text()
    }

    // Exercise both content length and streaming limits. No large fixture on disk.
    for (const chunked of [false, true]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          url,
          {
            method: 'POST',
            headers: {
              ...headers,
              ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': maxImageBytes + 1 }),
            },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode)
          },
        )
        req.on('error', reject)
        if (chunked) req.write(Buffer.alloc(maxImageBytes))
        req.end(Buffer.of(0))
      })
      assert.equal(status, 413)
    }

    const res = await upload()
    assert.equal(res.status, 200)
    const image = (await res.json()) as ImageAsset
    assert.equal(image.name, 'IPC → RAM.png')
    assert.equal(image.sizeBytes, png.length)
    const file = url + '/' + image.id
    const response = await fetch(file)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.match(response.headers.get('cache-control') ?? '', /private.*immutable/)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
    const tag = response.headers.get('etag')
    assert.equal(tag, '"' + image.id + '"')
    const head = await fetch(file, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(png.length))
    assert.equal(await head.text(), '')
    const cached = await fetch(file, { headers: { 'if-none-match': '"old", W/' + tag } })
    assert.equal(cached.status, 304)
    assert.equal(await cached.text(), '')
    assert.equal((await fetch(file, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
    assert.equal((await fetch(url + '/invalid')).status, 404)
    assert.equal((await fetch(url + '/' + '0'.repeat(64))).status, 404)
  },
)
