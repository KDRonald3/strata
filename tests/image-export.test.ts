import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { crc32 } from 'node:zlib'
import { ImageStore } from '../server/images.ts'
import { blankProject, newThread } from '../src/lib/example.ts'
import {
  assertArchiveSize,
  canvasFile,
  markdownFile,
  projectFile,
  restoreImages,
} from '../src/lib/image-archive.ts'
import { archiveImages } from '../src/lib/image-references.ts'
import type { Block, ImageAsset, Project } from '../src/lib/model.ts'
import { backup, readCanvasArchive, readProjectArchive, toCanvas } from '../src/lib/portable.ts'

// Use separate in-memory stores so a missing payload can't accidentally
// resolve to an image that already existed in the exporting workspace.
function hosts(t: TestContext) {
  function store() {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    return new ImageStore(db)
  }
  const source = store()
  const target = store()
  const reads: string[] = []
  const writes: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error')
    if (options.method === 'POST') {
      assert.equal(url, '/api/images')
      const file = options.body
      assert.ok(file instanceof File)
      const saved = target.put(Buffer.from(await file.arrayBuffer()), file.type, file.name)
      writes.push(saved.id)
      return Response.json(saved)
    }
    assert.match(url, /^\/api\/images\/[a-f0-9]{64}$/)
    const id = url.split('/').at(-1)!
    reads.push(id)
    const data = source.get(id)
    return data
      ? new Response(new Uint8Array(data.bytes), { headers: { 'content-type': data.mimeType } })
      : new Response(null, { status: 404 })
  })
  function image(name: string, red = 0) {
    // Vary the single palette entry to produce distinct, valid PNGs.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NgAAEAAAYAAWb0yWwAAAAASUVORK5CYII=',
      'base64',
    )
    const palette = png.indexOf('PLTE')
    png[palette + 4] = red
    png.writeUInt32BE(crc32(png.subarray(palette, palette + 7)), palette + 7)
    return source.put(png, 'image/png', name + '.png')
  }
  return { source, target, image, reads, writes }
}

function picture(image: ImageAsset, id = 'picture'): Block {
  return {
    id,
    kind: 'image',
    image,
    title: image.name,
    body: 'Caption',
    color: 'slate',
    glyph: 'display',
    x: 10.5,
    y: 16,
    width: 100,
    height: 150,
  }
}

function snapshot(p: Project) {
  p.versions.push({
    id: 'v1',
    name: 'First',
    note: '',
    createdAt: 1,
    parentId: null,
    boards: structuredClone(p.boards),
  })
  p.baseVersionId = 'v1'
}

test('backups deduplicate images across versions, archived prompts, proposals and historical subprojects', async (t) => {
  const { image, reads, writes, source, target } = hosts(t)
  const os = blankProject('OS')
  const child = blankProject('Kernel')
  const other = blankProject('Unrelated')
  const live = image('Current')
  const alias = image('Duplicate')
  const history = image('History', 10)
  const linked = image('Linked', 20)
  const prompt = image('Prompt', 30)
  const before = image('Old', 40)
  const after = image('New', 50)
  other.boards[0].blocks.push(picture(image('Private', 60)))
  child.boards[0].blocks.push(picture(linked))
  snapshot(child)
  os.boards[0].blocks.push(picture(history), {
    ...picture(live, 'part'),
    title: 'Kernel',
    kind: 'component',
    image: undefined,
    projectLink: {
      projectId: child.id,
      projectName: child.name,
      versionId: 'v1',
      versionName: 'First',
      versionNumber: 1,
    },
  })
  snapshot(os)
  os.boards[0].blocks = [picture(live)]
  const thread = os.threads[0]
  thread.archived = true
  thread.messages.push(
    { id: 'request', role: 'user', text: '', images: [prompt, alias], createdAt: 1 },
    {
      id: 'response',
      role: 'assistant',
      text: 'Try this',
      createdAt: 2,
      proposal: {
        title: 'Swap picture',
        reason: '',
        status: 'pending',
        changes: [
          { kind: 'block', boardId: os.boards[0].id, before: picture(before), after: picture(after) },
        ],
      },
    },
  )
  const file = await projectFile(os, { schema: 1, projects: [os, child, other] })
  const raw = await file.text()
  const expected = [live, history, prompt, before, after, linked].map((img) => img.id).sort()
  assert.deepEqual(reads.sort(), expected)
  const data = JSON.parse(raw)
  assert.equal(data.schema, 6)
  assert.deepEqual(Object.keys(data.images).sort(), expected)
  assert.equal(data.dependencies.length, 1)
  const { projects, images } = readProjectArchive(raw)
  assert.equal(projects[0].versions[0].boards[0].blocks[1].projectLink?.projectId, projects[1].id)
  assert.deepEqual(projects[0].threads[0].messages[0].images, [prompt, alias])
  assert.equal(images.size, expected.length)
  await restoreImages(images)
  assert.deepEqual(writes.sort(), expected)
  for (const asset of archiveImages(projects)) assert.deepEqual(target.read(asset), source.read(asset))
})

test('standalone canvases and Markdown carry only their shared images and preserve readable captions', async (t) => {
  const { image, reads, source, target } = hosts(t)
  const p = blankProject('Kernel')
  const board = p.boards[0]
  board.blocks.push(picture(image('Private history', 1)))
  snapshot(p)
  const current = image('Diagram [A]')
  const privateImage = image('Private prompt', 2)
  p.threads[0].messages.push({ id: 'm', role: 'user', text: '', images: [privateImage], createdAt: 1 })
  board.blocks = [picture(current), picture(image('Second name'), 'copy')]
  const raw = await (await canvasFile(board)).text()
  const data = JSON.parse(raw)
  assert.deepEqual(Object.keys(data.strata.images), [current.id])
  assert.equal(data.nodes[0].type, 'text')
  assert.equal(data.nodes[0].text, '# Diagram [A].png\n\nCaption')
  const copy = readCanvasArchive(raw, 'Imported')
  assert.deepEqual(copy.board.blocks, board.blocks)
  await restoreImages(copy.images)
  assert.deepEqual(target.read(current), source.read(current))
  const markdown = await (await markdownFile(p)).text()
  assert.equal(markdown.split('data:image/png;base64,').length - 1, 1)
  assert.equal(markdown.split('][strata-' + current.id + ']').length - 1, 2)
  assert.ok(markdown.includes(source.read(current).toString('base64')))
  assert.doesNotMatch(markdown, /Private history|Private prompt|\/api\/images\//)
  assert.deepEqual(reads, [current.id, current.id])
})

test('images used only by quoted replies survive a project restore and stay out of design exports', async (t) => {
  const { image, reads, writes, source, target } = hosts(t)
  const p = blankProject('Kernel')
  const original = newThread('Interrupt handling')
  original.archived = true
  original.messages.push({
    id: 'answer',
    role: 'assistant',
    text: 'Mask the interrupt. Notify IPC.',
    createdAt: 1,
  })
  p.threads.push(original)
  const mask = image('Private mask', 5)
  const ipc = image('Private IPC', 15)
  const alias = image('Private second mask', 5)
  const quote = { threadId: original.id, messageId: 'answer', position: 0 }
  const citations = [
    { ...quote, quote: 'Mask the interrupt.', comment: 'Check this line.', images: [mask] },
    { ...quote, quote: 'Notify IPC.', images: [ipc, alias] },
  ]
  p.threads[0].messages.push({ id: 'reply', role: 'user', text: '', citations, createdAt: 2 })
  const raw = await (await projectFile(p)).text()
  assert.equal(JSON.parse(raw).schema, 6)
  const {
    projects: [copy],
    images,
  } = readProjectArchive(raw)
  const [thread, restoredSource] = copy.threads
  assert.notEqual(restoredSource.id, original.id)
  assert.deepEqual(
    thread.messages[0].citations,
    citations.map((c) => ({ ...c, threadId: restoredSource.id })),
  )
  assert.equal(thread.messages[0].images, undefined)
  await restoreImages(images)
  assert.deepEqual(writes.sort(), [mask.id, ipc.id].sort())
  for (const asset of [mask, ipc, alias]) assert.deepEqual(target.read(asset), source.read(asset))
  assert.doesNotMatch(await (await markdownFile(p)).text(), /Private|base64|Check this line/)
  assert.doesNotMatch(await (await canvasFile(p.boards[0])).text(), /Private|base64|Check this line/)
  assert.deepEqual(reads.sort(), [mask.id, ipc.id].sort())
})

test('imports reject missing, unrelated, corrupted and inconsistent bytes without binding to local files', async (t) => {
  const { image, writes } = hosts(t)
  const p = blankProject('OS')
  const a = image('First')
  const b = image('Second', 1)
  p.boards[0].blocks = [picture(a), picture(b, 'second')]
  const raw = await (await projectFile(p)).text()
  const data = JSON.parse(raw)
  assert.deepEqual(data.dependencies, [])
  const read = (images: Record<string, string>) => readProjectArchive(JSON.stringify({ ...data, images }))
  assert.throws(() => read({ [a.id]: data.images[a.id] }), /Missing or incomplete/)
  assert.throws(() => read({ ...data.images, ['0'.repeat(64)]: 'AAAA' }), /unrelated image/)
  assert.throws(() => read({ [a.id]: data.images[a.id], [b.id]: 'https:\/\/invalid' }), /incomplete/)
  assert.throws(() => readProjectArchive(JSON.stringify({ ...data, schema: 5 })), /Missing/)
  const invalid = read({ ...data.images, [b.id]: '!'.repeat(data.images[b.id].length) })
  await assert.rejects(restoreImages(invalid.images), /Invalid image data/)
  const wrongHash = read({ ...data.images, [b.id]: data.images[a.id] })
  await assert.rejects(restoreImages(wrongHash.images), /damaged or incomplete/)
  assert.deepEqual(writes, [])
  const canvas = JSON.parse(await (await canvasFile(p.boards[0])).text())
  delete canvas.strata.images
  assert.throws(() => readCanvasArchive(JSON.stringify(canvas), ''), /Missing/)
  p.boards[0].blocks.push(picture({ ...a, width: 500 }, 'fake'))
  await assert.rejects(projectFile(p), /Conflicting image details/)
  p.boards[0].blocks = [picture({ ...a, height: 500 })]
  const incorrect = readProjectArchive(await (await projectFile(p)).text())
  await assert.rejects(restoreImages(incorrect.images), /Incorrect image details/)
})

test('legacy exports stay byte-identical and a missing image prevents incomplete downloads', async (t) => {
  const { image, reads } = hosts(t)
  const p = blankProject('OS')
  const board = p.boards[0]
  assert.equal(await (await projectFile(p)).text(), backup(p))
  assert.equal(await (await canvasFile(board)).text(), toCanvas(board))
  assert.deepEqual(reads, [])
  board.blocks.push(picture({ ...image('Missing'), id: '0'.repeat(64) }))
  await assert.rejects(projectFile(p), /Could not load/)
  assert.throws(() => backup(p), /Missing or incomplete/)
  assert.throws(() => toCanvas(board), /Missing or incomplete/)
  assert.doesNotThrow(() => assertArchiveSize(80 * 1024 * 1024))
  assert.throws(() => assertArchiveSize(256 * 1024 * 1024 + 1), /256 MiB/)
})
