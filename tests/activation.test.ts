import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { get, request } from 'node:http'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { json, text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Workspace } from '../src/lib/model.ts'

const linux = { skip: process.platform !== 'linux', timeout: 15000 }
const idle = 300
const loopback = '127.0.0.1'
const dns = 'design.tail123.ts.net'
const login = 'owner@example.net'
const host = dns + ':4317'
const origin = 'https://' + host
const identity = { 'tailscale-user-login': login, 'x-forwarded-for': '100.100.23.28' }
const serve = { ...identity, host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }

async function bind(t: TestContext, host: string) {
  const listener = createServer()
  function close() {
    if (listener.listening) listener.close()
  }
  t.after(close)
  listener.listen(0, host)
  await once(listener, 'listening')
  const address = listener.address()
  assert(address && typeof address !== 'string')
  const { port } = address
  // Node exposes listening file descriptors in its in-memory diagnostic report.
  const { libuv } = process.report.getReport() as {
    libuv: { type: string; localEndpoint?: { port: number; ip4: string }; fd: number }[]
  }
  const socket = libuv.find(
    ({ type, localEndpoint }) => type === 'tcp' && localEndpoint?.port === port && localEndpoint.ip4 === host,
  )
  assert(socket && socket.fd >= 0)
  return { port, fd: socket.fd, close, url: `http://127.0.0.1:${port}/api/` }
}

// Hold the listening sockets across two independent execs. Waiting for
// stdin lets us queue a connection before either server has started, as a
// socket-activated service would. No installed service or user data is used.
async function fixture(
  t: TestContext,
  { localHost = loopback, proxyHost }: { localHost?: string; proxyHost?: string } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), 'strata-activation-'))
  const cleanup: (() => Promise<void>)[] = []
  t.after(async () => {
    await Promise.all(cleanup.map((stop) => stop()))
    await rm(folder, { recursive: true, force: true })
  })
  const dist = join(folder, 'dist')
  await mkdir(dist)
  await writeFile(join(dist, 'index.html'), '<title>Test</title>')
  const local = await bind(t, localHost)
  const proxy = proxyHost ? await bind(t, proxyHost) : undefined
  const config = join(folder, 'tailscale.json')
  if (proxy) await writeFile(config, JSON.stringify({ dns, login, port: proxy.port }), { mode: 0o600 })
  const descriptors = proxy ? [local.fd, proxy.fd] : [local.fd]
  function stage(overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(
      '/bin/sh',
      [
        '-c',
        'read -r start || exit 1; if [ -n "$LISTEN_FDS" ]; then export LISTEN_PID=${LISTEN_PID-$$}; fi; exec "$@"',
        'fixture',
        process.execPath,
        '--import',
        'tsx',
        'server/index.ts',
      ],
      {
        cwd: new URL('../', import.meta.url),
        stdio: ['pipe', 'pipe', 'pipe', ...descriptors],
        env: {
          PATH: process.env.PATH,
          HOME: folder,
          STRATA_DATA_DIR: join(folder, 'data'),
          STRATA_DIST_DIR: dist,
          STRATA_MODEL_DIR: join(folder, 'no-model'),
          T3CODE_HOME: join(folder, 'no-t3'),
          STRATA_IDLE_MS: String(idle),
          PORT: String(local.port),
          LISTEN_FDS: String(descriptors.length),
          STRATA_TAILSCALE_CONFIG: proxy ? config : undefined,
          ...overrides,
        },
      },
    )
    let log = ''
    child.stdout!.on('data', (chunk) => (log += chunk))
    child.stderr!.on('data', (chunk) => (log += chunk))
    const closed = once(child, 'close').then(([code]) => ({ code, log }))
    cleanup.push(async () => {
      child.kill('SIGKILL')
      await closed
    })
    return {
      child,
      closed,
      start() {
        local.close()
        proxy?.close()
        child.stdin!.end('\n')
      },
    }
  }
  return { stage, port: local.port, url: local.url, proxy, config, dist }
}

for (const remote of [false, true]) {
  const browser = remote ? 'Tailscale' : 'local'
  test(
    `a ${browser} browser prevents suspension and reopens the saved workspace on a queued request`,
    linux,
    async (t) => {
      const { stage, url, proxy } = await fixture(t, { proxyHost: remote ? loopback : undefined })
      const endpoint = proxy?.url ?? url
      const forwarded = proxy ? { ...serve, origin } : {}
      const first = stage()
      const second = stage()
      first.start()
      const events = get(endpoint + 'events', {
        agent: false,
        headers: { ...forwarded, accept: 'text/event-stream', 'sec-fetch-site': 'same-origin' },
        signal: t.signal,
      })
      const [stream] = await once(events, 'response')
      assert.equal(stream.statusCode, 200)
      const headers = { connection: 'close', 'content-type': 'application/json', 'x-strata': '1' }
      const post = async (path: string, body: unknown = {}) => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: t.signal,
        })
        assert.equal(response.status, 200)
        return response.json()
      }
      type State = { workspace: Workspace; revision: number; tailnetUrl?: string }
      const { workspace, revision, tailnetUrl }: State = await post('state')
      assert.equal(tailnetUrl, remote ? origin + '/' : undefined)
      workspace.projects[0].name = 'Persist across activations'
      await post('save', { workspace, revision, client: 'editor' })
      await delay(idle * 2)
      assert.equal(first.child.exitCode, null)
      assert.equal(stream.destroyed, false)
      stream.destroy()
      const stopped = await first.closed
      assert.equal(stopped.code, 0, stopped.log)
      // Complete the TCP handshake while only the supervisor holds the socket.
      // After the new server acknowledges the headers, pause mid-request.
      const queued = request(endpoint + 'state', {
        method: 'POST',
        agent: false,
        headers: { ...headers, ...forwarded, expect: '100-continue' },
        signal: t.signal,
      })
      const accepted = once(queued, 'continue')
      const [socket] = await once(queued, 'socket')
      if (socket.connecting) await once(socket, 'connect')
      second.start()
      await accepted
      queued.write('{')
      await delay(idle * 2)
      const reply = once(queued, 'response')
      queued.end('}')
      const [response] = await reply
      assert.equal(response.statusCode, 200)
      const restored = (await json(response)) as State
      assert.equal(restored.tailnetUrl, tailnetUrl)
      assert.equal(restored.revision, revision + 1)
      assert.equal(restored.workspace.projects[0].name, 'Persist across activations')
      const again = await second.closed
      assert.equal(again.code, 0, again.log)
    },
  )
}

test(
  'the Serve socket requires the owner and an exact HTTPS origin, with only a fixed HTTP shortcut',
  linux,
  async (t) => {
    const { stage, url, proxy } = await fixture(t, { proxyHost: loopback })
    assert(proxy)
    const endpoint = proxy.url
    const app = stage()
    app.start()
    // The TCP destination is always local. node:http lets the test vary the
    // Host and identity headers independently, just as Serve would send them.
    async function probe(headers: Record<string, string>, path = '/', method = 'GET', base = endpoint) {
      const req = request(new URL(path, base), { agent: false, method, headers, signal: t.signal })
      const reply = once(req, 'response')
      req.end()
      const [res] = await reply
      return { status: res.statusCode, headers: res.headers, body: await text(res) }
    }
    const page = await probe(serve)
    assert.equal(page.status, 200)
    assert.match(page.body, /<title>Test/)
    assert.equal((await probe({ ...serve, origin }, '/api/health')).status, 200)
    assert.equal((await probe({ ...serve, 'x-forwarded-for': 'fd7a:115c:a1e0::8' })).status, 200)
    assert.equal((await probe(serve, '/', 'GET', url)).status, 403)
    assert.equal((await probe(identity, '/', 'GET', url)).status, 403)
    for (const headers of [
      {},
      { ...serve, 'tailscale-user-login': '' },
      { ...serve, 'tailscale-user-login': 'someone@example.net' },
      { ...serve, 'x-forwarded-for': '' },
      { ...serve, 'x-forwarded-for': '10.1.0.3' },
      { ...serve, 'x-forwarded-for': '100.128.0.1' },
      { ...serve, 'x-forwarded-for': 'fd7a:115c:a1e1::8' },
      { ...serve, 'x-forwarded-for': '100.100.23.28, 100.100.23.29' },
      { ...serve, 'x-forwarded-proto': 'http' },
      { ...serve, 'x-forwarded-host': 'untrusted.example' },
      { ...serve, host: 'localhost:' + proxy.port },
      { ...serve, host: dns, 'x-forwarded-host': dns },
      { ...serve, host: 'foreign.tail123.ts.net:4317', 'x-forwarded-host': 'foreign.tail123.ts.net:4317' },
      { ...serve, origin: 'null' },
      { ...serve, origin: 'https://' + dns },
      { ...serve, origin: 'http://' + host },
    ]) {
      const denied = await probe(headers)
      assert.equal(denied.status, 403, JSON.stringify(headers))
      assert.doesNotMatch(denied.body, /<title>Test/)
      assert.equal(denied.headers.location, undefined)
    }
    for (const host of ['design', dns]) {
      const shortcut = { ...identity, host, 'x-forwarded-host': host }
      for (const method of ['GET', 'HEAD']) {
        const redirect = await probe(shortcut, '/', method)
        assert.equal(redirect.status, 302)
        assert.equal(redirect.headers.location, origin + '/')
        assert.equal(redirect.headers['cache-control'], 'no-store')
        assert.equal(redirect.body, '')
      }
      assert.equal((await probe(shortcut, '/api/health')).status, 403)
      assert.equal((await probe(shortcut, '/?next=https://foreign.example')).status, 403)
      assert.equal((await probe(shortcut, '/', 'POST')).status, 403)
      assert.equal((await probe({ ...shortcut, 'tailscale-user-login': 'foreign' })).status, 403)
    }
    const stopped = await app.closed
    assert.equal(stopped.code, 0, stopped.log)
  },
)

test('activation rejects unexpected descriptors, owners, addresses and ports', linux, async (t) => {
  const { stage, port } = await fixture(t)
  const isolated = Object.values(networkInterfaces())
    .flat()
    .every((entry) => entry?.internal)
  const wrongHost = isolated ? '0.0.0.0' : '127.0.0.2'
  const wrong = await fixture(t, { localHost: wrongHost })
  const remote = await fixture(t, { proxyHost: loopback })
  const other = await fixture(t, { proxyHost: loopback })
  const wrongProxy = await fixture(t, { proxyHost: wrongHost })
  const cases = [
    [stage({ LISTEN_FDS: '2' }), /single systemd socket/],
    [stage({ LISTEN_PID: '0' }), /single systemd socket/],
    [stage({ PORT: String(port - 1) }), /loopback socket/],
    [wrong.stage(), /loopback socket/],
    [remote.stage({ LISTEN_FDS: '1' }), /socket/i],
    [remote.stage({ STRATA_TAILSCALE_CONFIG: undefined }), /socket/i],
    [remote.stage({ STRATA_TAILSCALE_CONFIG: other.config }), /loopback socket/i],
    [wrongProxy.stage(), /loopback socket/i],
  ] as const
  for (const [app, reason] of cases) {
    app.start()
    const { code, log } = await app.closed
    assert.equal(code, 1, log)
    assert.match(log, reason)
    assert.doesNotMatch(log, /Strata running/)
  }
})

test(
  'Tailscale access cannot start outside activation, from the web root or with malformed settings',
  linux,
  async (t) => {
    const { stage, proxy, config, dist } = await fixture(t, { proxyHost: loopback })
    assert(proxy)
    const publicConfig = join(dist, 'public.json')
    const valid = { dns, login, port: proxy.port }
    await writeFile(publicConfig, JSON.stringify(valid))
    const invalid = /Invalid Tailscale configuration/
    const cases = [
      [stage({ LISTEN_FDS: undefined }), /systemd sockets/],
      [stage({ STRATA_TAILSCALE_CONFIG: publicConfig }), /outside the web root/],
      [stage(), invalid, { ...valid, dns: 'design.tail123.ts.net@external.example' }],
      [stage(), invalid, { ...valid, login: '' }],
      [stage(), invalid, { ...valid, port: 65536 }],
    ] as const
    for (const [app, reason, settings] of cases) {
      if (settings) await writeFile(config, JSON.stringify(settings))
      app.start()
      const { code, log } = await app.closed
      assert.equal(code, 1, log)
      assert.match(log, reason)
      assert.doesNotMatch(log, /Strata running/)
    }
  },
)

test('an ordinary server ignores the service idle timer', linux, async (t) => {
  const { stage } = await fixture(t)
  const app = stage({ LISTEN_FDS: undefined, PORT: '0' })
  app.start()
  const [output] = await once(app.child.stdout!, 'data')
  const url = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert(url)
  await delay(idle * 2)
  const response = await fetch(url + '/api/health', { signal: t.signal })
  assert.deepEqual(await response.json(), { ok: true, app: 'strata' })
  app.child.kill()
  assert.equal((await app.closed).code, 0)
})
