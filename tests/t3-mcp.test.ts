import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { T3Mcp } from '../server/t3-mcp.ts'
import { accessSchema } from '../src/lib/remote.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return address.port
}

async function directories(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'strata-t3-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const baseDir = join(root, 'environment')
  const privateDir = join(root, 'private')
  const user = join(baseDir, 'userdata')
  return { root, baseDir, privateDir, user, file: join(privateDir, 't3-session.json') }
}

test('T3 discovery is read-only and refuses nonlocal runtime metadata before pairing', async (t) => {
  const { user, baseDir, privateDir, file } = await directories(t)
  const client = new T3Mcp(privateDir, { baseDir, binary: process.execPath })
  assert.equal((await client.discover()).available, false)
  await mkdir(user, { recursive: true })
  await writeFile(
    join(user, 'server-runtime.json'),
    JSON.stringify({ origin: 'http://192.0.2.4:3773', port: 3773, pid: process.pid }),
  )
  assert.match((await client.discover()).error ?? '', /on this computer/)
  await assert.rejects(client.connect('read-only'), /on this computer/)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await assert.rejects(client.call('t3_project_list', {}), /Connect T3 Code/)
})

// Emulate a *local* T3 HTTP server and its one-use CLI. This fixture never
// reads the owner's runtime, asks a model anything or writes to a T3 project.
test('scoped pairing, session resumption, RPC wrappers, abort and revocation', async (t) => {
  const { user, baseDir, privateDir, file } = await directories(t)
  const binary = join(baseDir, 'test-t3')
  await mkdir(user, { recursive: true })
  await writeFile(
    binary,
    `#!${process.execPath}
  const args=process.argv.slice(2)
  if(args[0]!=='auth'||args[1]!=='pairing'||args[2]!=='create'||args[args.indexOf('--base-dir')+1]!==process.env.T3CODE_HOME) process.exit(1)
  const scopes=args.flatMap((v,i)=>v==='--scope'?[args[i+1]]:[])
  process.stdout.write(JSON.stringify({credential:scopes.join(' '),id:'fake-grant'}))
  `,
    { mode: 0o700 },
  )
  const options = { baseDir, binary }
  const app = new T3Mcp(privateDir, options)
  const environmentId = 'isolated-t3'
  const seen: string[] = []
  let token = '',
    authority = '',
    challenge = '',
    scopes = ''
  const attempts: string[] = []
  let revoked = 0,
    tamper = false,
    extraScope = false,
    remoteId: string | undefined
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const json = (v: unknown) => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(v))
    }
    seen.push(String(request.url))
    if (request.url === '/.well-known/t3/environment') return json({ environmentId })
    if (request.url === '/oauth/mcp/register') {
      const metadata = JSON.parse(body)
      assert.equal(metadata.software_id, undefined)
      assert.equal(metadata.client_name, 'Strata')
      return json({ client_id: 'fake' })
    }
    if (request.url === '/oauth/mcp/decision') {
      const { authorization, decision } = JSON.parse(body)
      challenge = authorization.code_challenge
      scopes = decision.code
      attempts.push(scopes)
      assert.equal(authorization.resource, authority + '/mcp')
      const link = new URL(authorization.redirect_uri)
      link.searchParams.set('state', tamper ? 'not-the-state' : authorization.state)
      link.searchParams.set('iss', authority)
      link.searchParams.set('code', 'consent')
      return json({ redirectTo: link.href })
    }
    if (request.url === '/oauth/mcp/token') {
      const { createHash } = await import('node:crypto')
      const form = new URLSearchParams(body)
      assert.equal(form.get('code'), 'consent')
      assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), challenge)
      token = 'secret-value-for-tests-' + attempts.length
      return json({
        access_token: token,
        expires_in: 3600,
        token_type: 'Bearer',
        scope: extraScope ? scopes + ' settings:write' : scopes,
      })
    }
    if (request.url === '/oauth/mcp/revoke') {
      assert(new URLSearchParams(body).get('token')?.startsWith('secret-value-for-tests-'))
      revoked++
      return response.end()
    }
    assert.equal(request.url, '/mcp')
    assert.equal(request.headers.authorization, 'Bearer ' + token)
    if (request.method === 'DELETE') return response.end()
    const { id, method, params } = JSON.parse(body)
    if (method === 'initialize') {
      response.setHeader('mcp-session-id', 'a-session')
      return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } })
    }
    assert.equal(request.headers['mcp-session-id'], 'a-session')
    if (method === 'notifications/initialized') {
      response.statusCode = 202
      return response.end()
    }
    assert.equal(method, 'tools/call')
    remoteId = params.arguments.environmentId
    const rpc = (result: unknown) => json({ jsonrpc: '2.0', id, result })
    switch (params.name) {
      case 'example_error':
        return rpc({
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ message: 'Tool error ' + token }) }],
        })
      case 'example_text':
        return rpc({ content: [{ type: 'text', text: '{"items":[1]}' }] })
      case 'example_wait':
        return
      case 'example_sse': {
        response.setHeader('content-type', 'text/event-stream')
        return response.end(
          'data: ' + JSON.stringify({ id, result: { structuredContent: { status: 'ready' } } }) + '\r\n\r\n',
        )
      }
      default:
        return rpc({ structuredContent: { projects: [] } })
    }
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const port = await listen(server)
  authority = 'http://127.0.0.1:' + port
  await writeFile(join(user, 'environment-id'), environmentId)
  await writeFile(
    join(user, 'server-runtime.json'),
    JSON.stringify({ origin: authority, port, pid: process.pid }),
  )
  assert.deepEqual(await app.discover(), { available: true, connected: false })
  assert.deepEqual(seen, ['/.well-known/t3/environment'])
  tamper = true
  await assert.rejects(app.connect('read-only'), /did not approve/)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  tamper = false
  await app.connect('read-only')
  assert.equal(attempts.at(-1), 'orchestration:read')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const resumed = new T3Mcp(privateDir, options)
  const status = await resumed.discover()
  assert.equal(status.connected, true)
  assert.equal(status.webOrigin, undefined)
  const publicLink = { proxy: authority, origin: 'https://studio.tail123.ts.net' }
  for (const proxy of [authority, 'http://127.0.0.1:99999']) {
    const tailnet = new T3Mcp(privateDir, { ...options, t3Link: { ...publicLink, proxy } })
    const current = await tailnet.discover()
    assert.equal(current.origin, authority)
    assert.equal(current.webOrigin, proxy === authority ? publicLink.origin : undefined)
  }
  assert.equal(status.access, 'read-only')
  assert(!JSON.stringify(status).includes(token))
  await resumed.connect('approval-required')
  assert.equal(attempts.at(-1), 'orchestration:read orchestration:operate')
  assert.equal(revoked, 1)
  assert.deepEqual(await resumed.call('t3_project_list', { environmentId: 'test-machine' }), { projects: [] })
  assert.equal(remoteId, 'test-machine')
  assert.deepEqual(await resumed.call('example_text', {}), { items: [1] })
  assert.deepEqual(await resumed.call('example_sse', {}), { status: 'ready' })
  await assert.rejects(resumed.call('example_error', {}), /Tool error \[redacted\]/)
  const stop = new AbortController()
  const pending = resumed.call('example_wait', {}, stop.signal)
  setTimeout(() => stop.abort(), 40)
  await assert.rejects(pending, { name: 'AbortError' })
  await chmod(file, 0o644)
  await assert.rejects(resumed.call('t3_project_list', {}), /permissions/)
  await chmod(file, 0o600)
  await writeFile(join(user, 'environment-id'), 'a-different-environment')
  await assert.rejects(resumed.call('t3_project_list', {}), /confirm/)
  await writeFile(join(user, 'environment-id'), environmentId)
  await resumed.disconnect()
  assert.equal(revoked, 2)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  assert.equal((await app.discover()).connected, false)
  extraScope = true
  await assert.rejects(app.connect('read-only'), /different permissions/)
  assert.equal(revoked, 3)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  extraScope = false
  const elevated = app.connect('full-access')
  await assert.rejects(app.connect('read-only'), /already in progress/)
  await elevated
  assert.equal(
    attempts.at(-1),
    'orchestration:read orchestration:operate settings:write source-control:write',
  )
  await app.disconnect()
  assert.equal(revoked, 4)
})

// Optional end-to-end check with an explicit path to the actual t3 executable.
// Start our own temporary server, *never* the user's running instance.
const realBinary = process.env.STRATA_TEST_T3_BINARY
test(
  'installed T3 Code accepts each access level in an isolated temporary environment',
  { skip: !realBinary, timeout: 60000 },
  async (t) => {
    assert(realBinary && isAbsolute(realBinary))
    const { root, baseDir, user, privateDir } = await directories(t)
    const portPicker = createServer()
    const port = await listen(portPicker)
    await new Promise<void>((resolve) => portPicker.close(() => resolve()))
    const server = spawn(
      realBinary,
      ['serve', '--base-dir', baseDir, '--host', '127.0.0.1', '--port', String(port), '--no-browser'],
      {
        cwd: root,
        stdio: 'ignore',
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          T3CODE_HOME: baseDir,
          XDG_CONFIG_HOME: join(root, 'config'),
          XDG_DATA_HOME: join(root, 'share'),
          XDG_CACHE_HOME: join(root, 'cache'),
          CODEX_HOME: join(root, 'codex'),
          T3CODE_TELEMETRY_ENABLED: '0',
          DO_NOT_TRACK: '1',
          OTEL_SDK_DISABLED: 'true',
        },
      },
    )
    const exited = once(server, 'exit')
    try {
      const app = new T3Mcp(privateDir, { baseDir, binary: realBinary })
      for (let i = 0; i < 150; i++) {
        if (server.exitCode !== null) throw new Error('Isolated T3 server exited unexpectedly.')
        if ((await app.discover()).available) break
        await wait(100)
      }
      const meta = JSON.parse(await readFile(join(user, 'server-runtime.json'), 'utf8'))
      assert.equal(meta.pid, server.pid)
      assert.equal(meta.port, port)
      for (const role of accessSchema.options) {
        await app.connect(role)
        assert.equal((await app.discover()).access, role)
        const linked = await app.call<{ links: unknown[] }>('t3_environment_links', {})
        assert.deepEqual(linked.links, [])
        const projects = await app.call<{ projects: unknown[] }>('t3_project_list', {})
        assert(Array.isArray(projects.projects))
      }
      await app.disconnect()
      assert.equal((await app.discover()).connected, false)
    } finally {
      server.kill('SIGTERM')
      const kill = setTimeout(() => server.kill('SIGKILL'), 4000)
      await exited
      clearTimeout(kill)
    }
  },
)
