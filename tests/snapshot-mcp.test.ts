import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import {
  handleSnapshotMcp,
  SnapshotError,
  type ParentRequest,
  type SnapshotRequest,
} from '../server/snapshot-mcp.ts'

const key = '0123456789abcdef'.repeat(2)
const ticket = 'fedcba9876543210'.repeat(2)
const bytes = Buffer.from([0, 1, 2, 255])
const headers = {
  'content-type': 'application/json; charset=utf-8',
  accept: 'application/json, text/event-stream',
}
const call = (args: unknown, id: unknown = 0) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'canvas_snapshot', arguments: args, _meta: { progressToken: 1 } },
})

const ask = (args: unknown, id: unknown = 0) => ({
  ...call(args, id),
  params: { name: 'ask_project_agent', arguments: args },
})

async function fixture(
  t: TestContext,
  capture?: Parameters<typeof handleSnapshotMcp>[2],
  askParent?: Parameters<typeof handleSnapshotMcp>[3],
  listAgents?: Parameters<typeof handleSnapshotMcp>[4],
) {
  const calls: SnapshotRequest[] = []
  const server = createServer((req, res) =>
    handleSnapshotMcp(
      req,
      res,
      async (args, signal) => {
        calls.push(args)
        if (capture) return capture(args, signal)
        return { bytes, mimeType: 'image/png', description: 'Canvas image' }
      },
      askParent,
      listAgents,
    ),
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const url = 'http://127.0.0.1:' + addr.port + '/mcp'
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  return { url, calls, post }
}

function pendingRequest() {
  let started!: (signal: AbortSignal) => void
  const active = new Promise<AbortSignal>((resolve) => (started = resolve))
  async function wait(signal: AbortSignal) {
    started(signal)
    await once(signal, 'abort')
    signal.throwIfAborted()
  }
  async function disconnect(url: string, body: unknown) {
    const controller = new AbortController()
    const request = fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const signal = await active
    const cancelled = once(signal, 'abort')
    controller.abort()
    await assert.rejects(request, { name: 'AbortError' })
    await cancelled
  }
  return { wait, disconnect }
}

test('stateless MCP negotiation and discovery expose one read-only canvas tool', async (t) => {
  const { post, url, calls } = await fixture(t)
  const rpc = { jsonrpc: '2.0', id: 'req-1' }
  for (const version of ['2025-06-18', '2025-11-25', 'unknown']) {
    const res = await post({
      ...rpc,
      method: 'initialize',
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('mcp-session-id'), null)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await res.json(), {
      ...rpc,
      result: {
        protocolVersion: version === 'unknown' ? '2025-11-25' : version,
        capabilities: { tools: {} },
        serverInfo: { name: 'strata', version: '1.0.0' },
      },
    })
  }
  const version = { 'mcp-protocol-version': '2025-06-18' }
  for (const method of ['notifications/initialized', 'notifications/cancelled', 'tools/call']) {
    const res = await post({ ...call({ key }), method, id: undefined }, version)
    assert.equal(res.status, 202)
    assert.equal(await res.text(), '')
  }
  const discovery = await post({ ...rpc, method: 'tools/list' }, version)
  const { result } = (await discovery.json()) as {
    result: {
      tools: { name: string; annotations: { readOnlyHint: boolean }; inputSchema: Record<string, unknown> }[]
    }
  }
  assert.equal(result.tools.length, 1)
  assert.equal(result.tools[0].name, 'canvas_snapshot')
  assert(result.tools[0].annotations.readOnlyHint)
  assert.deepEqual(result.tools[0].inputSchema.required, ['key'])
  assert.equal(result.tools[0].inputSchema.additionalProperties, false)
  assert.match(JSON.stringify(result.tools[0].inputSchema), /"items":\{"type":"object"\}/)
  assert(!JSON.stringify(result).includes(key))
  const disabled = await post(ask({ key, question: 'Are we connected?' }))
  assert.deepEqual(await disabled.json(), {
    jsonrpc: '2.0',
    id: 0,
    error: { code: -32602, message: 'Unknown tool.' },
  })
  assert.deepEqual(await (await post({ ...rpc, method: 'ping' })).json(), { ...rpc, result: {} })
  for (const method of ['GET', 'DELETE']) {
    const response = await fetch(url, { method })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
  }
  assert.equal((await post({ ...rpc, method: 'ping' }, { 'mcp-protocol-version': 'unknown' })).status, 400)
  assert.deepEqual(calls, [])
})

test('Strata advertises a read-only directory and a separate direct messaging tool', async (t) => {
  const { post, calls } = await fixture(
    t,
    undefined,
    async () => assert.fail('unexpected question'),
    (args) => {
      assert.deepEqual(args, { key, query: 'OS', offset: 25 })
      return 'Verified directory'
    },
  )
  const response = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const { tools } = JSON.parse(await response.text()).result
  assert.equal(tools.length, 3)
  assert.equal(tools[0].name, 'canvas_snapshot')
  assert.equal(tools[0].annotations.readOnlyHint, true)
  const directory = tools[1]
  assert.equal(directory.name, 'list_project_agents')
  assert.equal(directory.annotations.readOnlyHint, true)
  assert.deepEqual(directory.inputSchema.required, ['key'])
  assert.deepEqual(Object.keys(directory.inputSchema.properties).sort(), ['key', 'offset', 'query'])
  const list = (args: unknown) => post({ ...call(args), params: { name: directory.name, arguments: args } })
  assert.match(await (await list({ key, query: ' OS ', offset: 25 })).text(), /Verified directory/)
  for (const invalid of [
    {},
    { key, offset: -1 },
    { key, query: 'x'.repeat(301) },
    { key, question: 'Hello' },
  ])
    assert.match(await (await list(invalid)).text(), /-32602/)
  const parent = tools[2]
  assert.equal(parent.name, 'ask_project_agent')
  assert.deepEqual(parent.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: true })
  const schema = parent.inputSchema
  assert.equal(schema.type, 'object')
  assert.deepEqual(Object.keys(schema.properties).sort(), ['agent', 'key', 'question', 'ticket'])
  assert.deepEqual(schema.required, ['key'])
  assert.equal(schema.additionalProperties, false)
  assert.doesNotMatch(JSON.stringify(schema), /"(pattern|oneOf|anyOf)":/)
  assert.match(await (await post(call({ key }))).text(), /image\/png/)
  assert.deepEqual(calls, [{ key }])
})

test('MCP can ask by number, ask the sole parent, and collect a reply without repeating the question', async (t) => {
  const requests: ParentRequest[] = []
  const { post, calls } = await fixture(t, undefined, async (args, signal) => {
    assert(!signal.aborted)
    requests.push(args)
    if (args.ticket) return 'Here is the delayed answer.'
    return args.agent ? 'Here is the answer.' : 'Pending: ' + ticket
  })
  const question = 'a'.repeat(8000)
  for (const [id, input, text] of [
    [0, { key, question: '  Which interface?\n', agent: 2 }, 'Here is the answer.'],
    ['wait', { key, question }, 'Pending: ' + ticket],
    ['poll', { key, ticket }, 'Here is the delayed answer.'],
  ] as const) {
    const response = await post(ask(input, id))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }] },
    })
  }
  assert.deepEqual(requests, [
    { key, agent: 2, question: 'Which interface?' },
    { key, question },
    { key, ticket },
  ])
  assert.deepEqual(calls, [])
})

test('invalid, misrouted, or notification requests cannot dispatch a parent question', async (t) => {
  let dispatches = 0
  const { post, calls } = await fixture(t, undefined, async () => {
    dispatches++
    return 'Unexpected question'
  })
  const question = 'Is this the right interface?'
  for (const args of [
    undefined,
    null,
    [],
    { question },
    { key },
    { key, agent: 1 },
    { key: key.toUpperCase(), question },
    { key: key.slice(1), question },
    { key, question: ' \n ' },
    { key, question: 'a'.repeat(8001) },
    { key, question: 'Pass ' + key },
    { key, question, projectId: 'elsewhere' },
    { key, question, threadId: 'elsewhere' },
    { key, question, ticket },
    { key, ticket, agent: 1 },
    { key, ticket: ticket.toUpperCase() },
    { key, ticket: ticket.slice(1) },
    { key, ticket: 'g'.repeat(32) },
    ...[0, -1, 1.5, '1', true, Number.MAX_SAFE_INTEGER + 1].map((agent) => ({ key, question, agent })),
  ]) {
    const response = await post(ask(args, 'invalid'))
    assert.equal(response.status, 200)
    const text = await response.text()
    const body = JSON.parse(text)
    assert.equal(body.id, 'invalid')
    assert.equal(body.error.code, -32602)
    assert(!text.includes(key) && !text.includes(ticket))
  }
  assert.equal((await post(ask({ key, question }, null))).status, 400)
  const notification = await post({ ...ask({ key, question }), id: undefined })
  assert.equal(notification.status, 202)
  assert.equal(await notification.text(), '')
  assert.equal(dispatches, 0)
  assert.deepEqual(calls, [])
})

test('parent replies redact the active key and failures never expose tickets or internal errors', async (t) => {
  const { post } = await fixture(t, undefined, async (args) => {
    if (args.question) return 'Do not forward ' + key + ' or ' + key
    if (args.ticket === ticket) throw new SnapshotError('Expired ticket ' + ticket + ' on ' + key)
    throw new Error('T3 /private/host ' + key + ' ' + args.ticket)
  })
  const reply = await post(ask({ key, question: 'Hello' }))
  assert.deepEqual(await reply.json(), {
    jsonrpc: '2.0',
    id: 0,
    result: { content: [{ type: 'text', text: 'Do not forward [redacted] or [redacted]' }] },
  })
  for (const value of [ticket, 'a'.repeat(32)]) {
    const text = await (await post(ask({ key, ticket: value }))).text()
    assert(!text.includes(key) && !text.includes(value) && !text.includes('private'))
    const result = JSON.parse(text).result
    assert.equal(result.isError, true)
    assert.equal(result.content.length, 1)
    assert.equal(result.content[0].type, 'text')
    assert.match(result.content[0].text, value === ticket ? /Expired ticket/ : /could not get/)
  }
})

test('disconnecting cancels only the active parent wait', { timeout: 5000 }, async (t) => {
  const pending = pendingRequest()
  const { url, post } = await fixture(t, undefined, async (args, signal) => {
    if (args.ticket) await pending.wait(signal)
    return 'Still available'
  })
  await pending.disconnect(url, ask({ key, ticket }))
  assert.match(await (await post(ask({ key, question: 'Hello' }))).text(), /Still available/)
})

test('MCP returns native image bytes and passes each preview and crop to its own capture', async (t) => {
  const { post, calls } = await fixture(t)
  const args = {
    key,
    boardId: 'kernel',
    region: { x: -250.5, y: 42, width: 1150, height: 430 },
    operations: [{ op: 'update_block', id: 'io', block: { x: 32 } }],
  }
  for (const [id, input] of [
    [0, args],
    ['follow-up', { key }],
  ] as const) {
    const response = await post(call(input, id))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          { type: 'text', text: 'Canvas image' },
          { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
        ],
      },
    })
  }
  assert.deepEqual(calls, [args, { key }])
})

test('bad requests are bounded and invalid arguments never reach a renderer', async (t) => {
  const { post, url, calls } = await fixture(t)
  for (const body of ['{', {}, [], null, ...[null, 1.5, {}, [], true].map((id) => call({ key }, id))])
    assert.equal((await post(body)).status, 400)
  const large = 'a'.repeat(1024 * 1024 + 1)
  assert.equal((await post(large)).status, 413)
  const chunked = await fetch(url, {
    method: 'POST',
    headers,
    body: new Blob([large]).stream(),
    duplex: 'half',
  } as RequestInit)
  assert.equal(chunked.status, 413)
  assert.equal((await post(call({ key }), { accept: 'text/html' })).status, 406)
  assert.equal((await post(call({ key }), { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post(call({ key }), { 'content-encoding': 'gzip' })).status, 415)
  const region = { x: 0, y: 0, width: 1, height: 1 }
  for (const args of [
    {},
    { key: key.toUpperCase() },
    { key: key + 'a' },
    { key, boardId: 'constructor' },
    { key, projectId: 'another-project' },
    { key, region: { ...region, width: 0 } },
    { key, region: { ...region, height: -10 } },
    { key, region: { ...region, x: '1' } },
    { key, region: { ...region, extra: 1 } },
    { key, operations: [] },
    { key, operations: [null] },
    { key, operations: [[]] },
    { key, operations: Array(101).fill({}) },
  ]) {
    const text = await (await post(call(args))).text()
    assert.equal(JSON.parse(text).error.code, -32602)
    assert(!text.includes(key))
  }
  for (const [body, code] of [
    [{ ...call({ key }), method: 'tools/execute' }, -32601],
    [{ ...call({ key }), params: { name: 'save_canvas', arguments: { key } } }, -32602],
  ] as const) {
    const text = await (await post(body)).text()
    assert.equal(JSON.parse(text).error.code, code)
  }
  assert.deepEqual(calls, [])
})

test('expired keys and failed captures produce text-only tool errors without internal details', async (t) => {
  const { post } = await fixture(t, async ({ boardId }) => {
    if (boardId) throw new Error('Chromium /private/path ' + key)
    throw new SnapshotError('Request expired. ' + key)
  })
  for (const boardId of [undefined, 'kernel']) {
    const response = await post(call({ key, boardId }))
    const text = await response.text()
    assert(!text.includes(key) && !text.includes('private'))
    const result = JSON.parse(text).result
    assert.equal(result.isError, true)
    assert.equal(result.content.length, 1)
    assert.equal(result.content[0].type, 'text')
    assert.match(result.content[0].text, boardId ? /could not render/ : /expired/)
  }
})

test('a disconnected client cancels only its own pending snapshot', { timeout: 5000 }, async (t) => {
  const pending = pendingRequest()
  const { url, post } = await fixture(t, async ({ boardId }, signal) => {
    if (boardId) await pending.wait(signal)
    return { bytes, mimeType: 'image/jpeg', description: 'Still available' }
  })
  await pending.disconnect(url, call({ key, boardId: 'pending' }))
  const reply = await (await post(call({ key }))).text()
  assert.match(reply, /image\/jpeg/)
})
