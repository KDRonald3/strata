import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Catalog } from '../../server/catalog.ts'
import { T3Mcp } from '../../server/t3-mcp.ts'

async function loopbackPort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  assert(address && typeof address === 'object')
  return address.port
}

async function machine(
  executable: string,
  home: string,
  name: string,
  signal: AbortSignal,
  cleanup: Array<() => Promise<void>>,
  fake: boolean,
) {
  const port = await loopbackPort()
  const baseDir = join(home, 't3')
  const cwd = join(home, name)
  await mkdir(cwd, { recursive: true })
  // The protocol test only permits its fixture and basic system utilities on PATH.
  const bin = join(home, 'bin')
  if (fake) {
    await mkdir(bin)
    for (const name of ['sh', 'bash', 'git', 'env', 'uname', 'which', 'readlink', 'cat', 'ls', 'find'])
      await symlink('/usr/bin/' + name, join(bin, name))
    const fixture = await readFile(new URL('./test-provider.cjs', import.meta.url), 'utf8')
    await writeFile(join(bin, 'codex'), '#!' + process.execPath + '\n' + fixture, { mode: 0o700 })
  }
  const env = {
    PATH: fake ? bin : '/usr/bin:/bin',
    TMPDIR: home,
    HOME: home,
    T3CODE_HOME: baseDir,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'share'),
    XDG_CACHE_HOME: join(home, 'cache'),
    CODEX_HOME: join(home, 'codex'),
    T3CODE_TELEMETRY_ENABLED: '0',
    DO_NOT_TRACK: '1',
    OTEL_SDK_DISABLED: 'true',
  }
  const data = join(home, 'strata')
  const client = new T3Mcp(data, { baseDir, binary: executable })
  signal.throwIfAborted()
  const server = spawn(
    executable,
    ['serve', '--base-dir', baseDir, '--host', '127.0.0.1', '--port', String(port), '--no-browser'],
    { cwd, env, signal, stdio: 'ignore' },
  )
  let failed = false
  server.on('error', () => {
    failed = true
  })
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()))
  cleanup.push(async () => {
    if (server.pid && server.exitCode == null && server.signalCode == null) server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 4000)
    await closed
    clearTimeout(timer)
  })

  for (let attempt = 0; attempt < 150; attempt++) {
    signal.throwIfAborted()
    if (failed || server.exitCode != null || server.signalCode != null)
      throw new Error('Isolated T3 server exited unexpectedly.')
    if ((await client.discover()).available) break
    await delay(100, undefined, { signal })
  }
  const user = join(baseDir, 'userdata')
  const meta = JSON.parse(await readFile(join(user, 'server-runtime.json'), 'utf8'))
  assert.equal(meta.pid, server.pid)
  assert.equal(meta.origin, 'http://127.0.0.1:' + port)
  const environmentId = (await readFile(join(user, 'environment-id'), 'utf8')).trim()

  // Capture both streams. Neither CLI diagnostics nor pairing replies belong in test logs.
  function cli(args: string[], input = '') {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        executable,
        [...args, '--base-dir', baseDir],
        { cwd, env, timeout: 20000, signal },
        (error, stdout) => {
          if (error) reject(new Error('Isolated T3 command failed during ' + args[0] + ' setup.'))
          else resolve(stdout)
        },
      )
      child.stdin?.on('error', () => reject(new Error('Isolated T3 input closed early.')))
      child.stdin?.end(input)
    })
  }
  await cli(['project', 'add', cwd, '--title', name])
  return { client, catalog: new Catalog(client), cli, cwd, baseDir, data, environmentId, origin: meta.origin }
}

export async function linkedMachines(t: TestContext, binary: string, fake = false) {
  assert(binary && isAbsolute(binary))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-peers-')))
  const cleanup: Array<() => Promise<void>> = []
  t.after(async () => {
    try {
      await Promise.all(cleanup.map((stop) => stop()))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const host = await machine(binary, join(root, 'host'), 'Main', t.signal, cleanup, fake)
  const peer = await machine(binary, join(root, 'peer'), 'Remote', t.signal, cleanup, fake)
  const reply = await peer.cli([
    'auth',
    'pairing',
    'create',
    '--ttl',
    '1m',
    '--scope',
    'orchestration:read',
    '--scope',
    'orchestration:operate',
    '--json',
  ])
  let code: unknown
  try {
    code = JSON.parse(reply).credential
  } catch {
    throw new Error('Invalid T3 pairing response.')
  }
  assert(typeof code === 'string' && code.length > 0)
  await host.cli(['environment', 'link', '--from', '-', '--access', 'auto'], peer.origin + ' ' + code + '\n')

  return { host, peer }
}
