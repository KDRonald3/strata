import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { T3Mcp } from '../server/t3-mcp.ts'
import { type ImageAsset } from '../src/lib/model.ts'

const bytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const image: ImageAsset = {
  id: createHash('sha256').update(bytes).digest('hex'),
  name: 'Screenshot 1.png',
  mimeType: 'image/png',
  width: 1,
  height: 1,
  sizeBytes: bytes.length,
}
const upload = { type: 'image', name: image.name, mimeType: image.mimeType, sizeBytes: bytes.length }
const signedPath = '/api/attachments/upload/base64-claims.test_signature'
const attachmentId = 'pending-image-1'
const token = 'fake-local-test-token'
const environmentId = 'local-test-environment'

// Exercise both halves of the protocol against a throwaway, loopback-only
// environment. The signed URL must never receive the session credentials.
async function fixture(t: TestContext, access = 'approval-required') {
  const root = await mkdtemp(join(tmpdir(), 'strata-image-t3-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const user = join(root, 'userdata')
  await mkdir(user)
  const requests: string[] = []
  const calls: { name: string; arguments: unknown }[] = []
  const posts: { path: string; method?: string; headers: IncomingHttpHeaders; body: Buffer }[] = []
  const reply = {
    environmentId,
    prepared: {
      attachmentId,
      relativeUrl: signedPath,
      expiresAt: Date.now() + 600000,
      uploadUrl: '',
    },
    uploadStatus: 204,
    failTool: '',
    abortOnUpload: undefined as AbortController | undefined,
  }
  const server = createServer(async (request, response) => {
    const path = request.url!
    requests.push(path)
    const body = await buffer(request)
    const json = (value: unknown) => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    }
    if (path === '/.well-known/t3/environment') return json({ environmentId: reply.environmentId })
    if (path !== '/mcp') {
      posts.push({ path, headers: request.headers, method: request.method, body })
      if (reply.abortOnUpload) {
        reply.abortOnUpload.abort()
        return
      }
      response.writeHead(reply.uploadStatus, { location: '/wrong-location' })
      return response.end('Do not echo this response ' + signedPath)
    }
    assert.equal(request.headers.authorization, 'Bearer ' + token)
    if (request.method === 'DELETE') return response.end()
    const { id, method, params } = JSON.parse(body.toString())
    if (method === 'initialize') {
      response.setHeader('mcp-session-id', 'test-session')
      return json({ id, result: { protocolVersion: '2025-06-18' } })
    }
    if (method === 'notifications/initialized') return response.end()
    assert.equal(method, 'tools/call')
    calls.push(params)
    if (params.name === reply.failTool)
      return json({ id, result: { isError: true, content: [{ type: 'text', text: token + signedPath }] } })
    const structuredContent =
      params.name === 't3_attachment_prepare_upload' ? reply.prepared : { discarded: true }
    return json({ id, result: { structuredContent } })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert(address && typeof address === 'object')
  const port = address.port
  const origin = 'http://127.0.0.1:' + port
  reply.prepared.uploadUrl = origin + '/wrong-location'
  await writeFile(join(user, 'environment-id'), environmentId)
  await writeFile(join(user, 'server-runtime.json'), JSON.stringify({ origin, port, pid: process.pid }))
  await writeFile(
    join(root, 't3-session.json'),
    JSON.stringify({ environmentId, token, access, expiresAt: Date.now() + 60000 }),
    { mode: 0o600 },
  )
  return { client: new T3Mcp(root, { baseDir: root }), calls, requests, posts, reply }
}

const prepare = { name: 't3_attachment_prepare_upload', arguments: { upload } }
const discard = { name: 't3_attachment_discard', arguments: { attachmentId } }

test('T3 image upload sends exact bytes to the signed path and returns only attachment metadata', async (t) => {
  const { client, calls, posts } = await fixture(t)
  assert.deepEqual(await client.uploadImage(image, bytes), { ...upload, id: attachmentId })
  assert.deepEqual(calls, [prepare])
  assert.equal(posts.length, 1)
  const post = posts[0]
  assert.equal(post.method, 'POST')
  assert.equal(post.path, signedPath)
  assert.equal(post.headers.authorization, undefined)
  assert.equal(post.headers['mcp-session-id'], undefined)
  assert.equal(post.headers['content-type'], image.mimeType)
  assert.equal(post.headers['content-length'], String(bytes.length))
  assert.deepEqual(post.body, bytes)
})

test('invalid metadata, size, hash, and pre-cancelled uploads make no requests', async (t) => {
  const { client, requests } = await fixture(t)
  await assert.rejects(client.uploadImage({ ...image, name: '../image.png' }, bytes), /Paste it again/)
  await assert.rejects(client.uploadImage(image, bytes.subarray(1)), /Paste it again/)
  await assert.rejects(client.uploadImage(image, Buffer.alloc(bytes.length)), /Paste it again/)
  await assert.rejects(client.uploadImage(image, bytes, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(requests, [])
})

test('a read-only connection or a changed environment cannot prepare uploads', async (t) => {
  const { client, calls, reply } = await fixture(t, 'read-only')
  await assert.rejects(client.uploadImage(image, bytes), /read-only/)
  reply.environmentId = 'wrong-environment'
  await assert.rejects(client.uploadImage(image, bytes), /confirm the local environment/)
  assert.deepEqual(calls, [])
})

test('invalid and expired signed URLs never receive bytes and release their pending uploads', async (t) => {
  const { client, calls, posts, reply } = await fixture(t)
  for (const relativeUrl of [
    reply.prepared.uploadUrl,
    '//127.0.0.1/wrong-location',
    '/api/attachments/upload/..',
    '/api/attachments/upload/%2e%2e',
    '/api/attachments/upload/more/segments',
    signedPath + '?query',
    signedPath + 'a'.repeat(4096),
    '',
    signedPath,
  ]) {
    reply.prepared.relativeUrl = relativeUrl
    if (relativeUrl === signedPath) reply.prepared.expiresAt = Date.now() - 1
    await assert.rejects(client.uploadImage(image, bytes), /unexpected response/)
    assert.deepEqual(calls.splice(0), [prepare, discard])
  }
  reply.prepared.attachmentId = ''
  await assert.rejects(client.uploadImage(image, bytes), /unexpected response/)
  assert.deepEqual(calls, [prepare])
  assert.deepEqual(posts, [])
})

test('upload errors never redirect, leak secrets or get replaced by discard errors', async (t) => {
  const { client, calls, posts, reply } = await fixture(t)
  reply.failTool = prepare.name
  await assert.rejects(client.uploadImage(image, bytes), {
    message: /^T3 Code could not prepare the image upload\. Check your connection and access level\.$/,
  })
  assert.deepEqual(calls.splice(0), [prepare])
  reply.failTool = discard.name
  for (const status of [302, 409, 200]) {
    reply.uploadStatus = status
    await assert.rejects(client.uploadImage(image, bytes), (err: Error) => {
      assert.match(err.message, status === 200 ? /unexpected response/ : new RegExp('HTTP ' + status))
      assert(!err.message.includes(token) && !err.message.includes(signedPath))
      return true
    })
    assert.deepEqual(calls.splice(0), [prepare, discard])
    assert.deepEqual(
      posts.splice(0).map((p) => p.path),
      [signedPath],
    )
  }
})

test('aborting a pending image upload discards its attachment with a fresh signal', async (t) => {
  const { client, calls, reply } = await fixture(t)
  const controller = new AbortController()
  reply.abortOnUpload = controller
  await assert.rejects(client.uploadImage(image, bytes, controller.signal), { name: 'AbortError' })
  assert.deepEqual(calls, [prepare, discard])
})
