import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { Agent, createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { connect } from 'node:tls'
import { test } from 'node:test'
import { remoteT3, T3Mcp } from '../server/t3-mcp.ts'

const hostname = 'studio.tail123.ts.net'
const origin = 'https://' + hostname
const environmentId = randomUUID()

test('a remote T3 primary requires a pinned HTTPS origin and environment on the same tailnet', () => {
  assert.equal(remoteT3(), undefined)
  const host = 'laptop.tail123.ts.net'
  assert.deepEqual(remoteT3(origin, environmentId, host), {
    remoteComputer: 'studio',
    origin,
    environmentId,
  })
  for (const invalid of [
    undefined,
    '',
    'http://' + hostname,
    'https://example.com',
    'https://127.0.0.1',
    'https://studio.other.ts.net',
    'https://user@' + hostname,
    origin + '/mcp',
    origin + '?next=https://outside.invalid',
    origin + '#token',
    origin + '.outside.invalid',
    origin + '/..',
    origin + '/',
    'https://a.b.c.ts.net',
  ])
    assert.throws(() => remoteT3(invalid, environmentId, host), /STRATA_T3_ORIGIN/)
  for (const id of [undefined, '', 'other', '../private']) assert.throws(() => remoteT3(origin, id, host))
})

test(
  'remote pairing, resume and revocation use only the confirmed host and its private session',
  { skip: !existsSync('/usr/bin/openssl'), timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'strata-primary-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const local = join(root, 't3-session.json')
    await writeFile(local, 'separate local session', { mode: 0o600 })
    const remote = remoteT3(origin, environmentId)!
    const publicKey = join(root, 'server.crt')
    const secretKey = join(root, 'server.key')
    execFileSync(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-keyout',
        secretKey,
        '-out',
        publicKey,
        '-subj',
        '/CN=' + hostname,
        '-addext',
        'subjectAltName=DNS:' + hostname,
      ],
      { stdio: 'ignore' },
    )
    const cert = await readFile(publicKey)
    let announced = environmentId,
      redirect = false,
      authorized = 0,
      exchanges = 0,
      revoked = 0
    const token = 'test-access-' + randomUUID()
    const pairingCode = 'test-pairing-' + randomUUID()
    const server = createServer({ key: await readFile(secretKey), cert }, async (req, res) => {
      res.setHeader('content-type', 'application/json')
      const reply = (data: unknown) => res.end(JSON.stringify(data))
      assert.equal(req.headers.host, hostname)
      if (req.url === '/.well-known/t3/environment') {
        assert.equal(req.headers.authorization, undefined)
        if (redirect) {
          res.writeHead(302, { Location: 'https://different.tail123.ts.net/' })
          return res.end()
        }
        return reply({ environmentId: announced })
      }
      if (req.url === '/oauth/mcp/register') return reply({ client_id: 'strata' })
      if (req.url === '/oauth/mcp/decision') {
        const { decision, authorization } = JSON.parse(await text(req))
        assert.equal(decision.code, pairingCode)
        assert.equal(decision.access, 'approval-required')
        assert.equal(authorization.resource, origin + '/mcp')
        const url = new URL(authorization.redirect_uri)
        url.searchParams.set('iss', origin)
        url.searchParams.set('state', authorization.state)
        url.searchParams.set('code', 'sample')
        return reply({ redirectTo: url.href })
      }
      if (req.url === '/oauth/mcp/token') {
        exchanges++
        return reply({
          access_token: token,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'orchestration:read orchestration:operate',
        })
      }
      if (req.url === '/oauth/mcp/revoke') {
        assert.equal(new URLSearchParams(await text(req)).get('token'), token)
        revoked++
        return res.end()
      }
      assert.equal(req.url, '/mcp')
      assert.equal(req.headers.authorization, 'Bearer ' + token)
      authorized++
      const { id, method, params } = JSON.parse(await text(req))
      if (method === 'notifications/initialized') return res.end()
      if (method === 'initialize') return reply({ id, result: { protocolVersion: '2025-06-18' } })
      assert.equal(params.name, 't3_project_list')
      assert.deepEqual(params.arguments, {})
      return reply({ id, result: { structuredContent: { projects: [] } } })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert(address && typeof address === 'object')
    // Route this process's HTTPS socket to the test server, with the test
    // certificate as its sole trust root. No DNS, external host or live CLI.
    t.mock.method(
      Agent.prototype,
      'createConnection',
      (options: { host: string; rejectUnauthorized: boolean }) => {
        assert.equal(options.host, hostname)
        assert.equal(options.rejectUnauthorized, true)
        return connect({ host: '127.0.0.1', port: address.port, servername: options.host, ca: cert })
      },
    )
    const options = { remote, baseDir: join(root, 'missing-t3'), binary: join(root, 'missing-cli') }
    const mcp = new T3Mcp(root, options)
    assert.deepEqual(await mcp.discover(), { ...remote, available: true, connected: false })
    const input = { origin, environmentId, pairingCode }
    await assert.rejects(mcp.connect('approval-required'), /pairing code/)
    for (const stale of [{ origin: 'https://other.tail123.ts.net' }, { environmentId: randomUUID() }])
      await assert.rejects(mcp.connect('approval-required', { ...input, ...stale }), /host/)
    await assert.rejects(
      new T3Mcp(root, { baseDir: root }).connect('approval-required', input),
      /host changed/,
    )
    assert.equal(exchanges, 0)
    await mcp.connect('approval-required', input)
    assert.equal(exchanges, 1)
    const resumed = new T3Mcp(root, options)
    const status = await resumed.discover()
    assert.equal(status.connected, true)
    assert.equal(status.origin, origin)
    assert.equal(status.access, 'approval-required')
    assert(!JSON.stringify(status).includes(token))
    assert(!JSON.stringify(status).includes(pairingCode))
    assert.deepEqual(await resumed.call('t3_project_list', {}), { projects: [] })
    const prior = authorized
    announced = randomUUID()
    await assert.rejects(resumed.call('t3_project_list', {}), /installation/)
    assert.equal((await resumed.discover()).connected, false)
    redirect = true
    await assert.rejects(resumed.call('t3_project_list', {}), /302/)
    assert.equal(authorized, prior)
    redirect = false
    announced = environmentId
    await resumed.disconnect()
    assert.equal(revoked, 1)
    assert.equal((await resumed.discover()).connected, false)
    assert.equal(await readFile(local, 'utf8'), 'separate local session')
  },
)
