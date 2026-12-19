import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { Agent, request as requestTLS } from 'node:https'
import { homedir, networkInterfaces } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { imageAssetSchema, type ImageAsset } from '../src/lib/model.ts'
import { accessSchema as modes, type Access as T3Access, type T3Status } from '../src/lib/remote.ts'

const execute = promisify(execFile)
const credentials = z.object({
  environmentId: z.string().min(1),
  token: z.string().min(1),
  access: modes,
  expiresAt: z.number(),
})
type Credentials = z.infer<typeof credentials>
type Runtime = { origin: string; environmentId: string; version?: string }
export type T3Link = { proxy: string; origin: string }
export type T3Image = {
  type: 'image'
  id: string
  name: string
  mimeType: string
  sizeBytes: number
}
export type RemoteT3 = { origin: string; environmentId: string; remoteComputer: string }
export type RemotePairing = Pick<RemoteT3, 'origin' | 'environmentId'> & { pairingCode: string }
type Options = { binary?: string; baseDir?: string; t3Link?: T3Link; remote?: RemoteT3 }
const redirectUri = 'http://127.0.0.1/strata-t3'
const reconnect = 'Connect T3 Code again to continue.'
const protocolVersion = '2025-06-18'
const invalidReply = 'T3 Code returned an unexpected response. Check the server version.'

class T3Error extends Error {}

// Only the Strata service can select the primary T3 installation. Browser
// requests may confirm that selection but can never supply a destination.
export function remoteT3(
  origin?: string,
  environmentId?: string,
  workspaceDNS?: string,
): RemoteT3 | undefined {
  if (origin === undefined && environmentId === undefined) return
  const url = origin && URL.parse(origin)
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    !new RegExp('^' + label + '[.]' + label + '[.]ts[.]net$').test(url.hostname) ||
    (workspaceDNS &&
      url.hostname.split('.').slice(1).join('.') !== workspaceDNS.split('.').slice(1).join('.')) ||
    !environmentId ||
    !z.uuid().safeParse(environmentId).success
  )
    throw new Error(
      'Set both STRATA_T3_ORIGIN and STRATA_T3_ENVIRONMENT_ID to a verified Tailscale HTTPS origin and T3 environment UUID.',
    )
  return { origin, environmentId, remoteComputer: url.hostname.split('.')[0] }
}
const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT'
const asObject = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
function parse(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    throw new T3Error(invalidReply)
  }
}

async function read(file: string, secret = false) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await fd.stat()
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & (secret ? 0o077 : 0o022)) !== 0))
    ) {
      throw new T3Error('Check the ownership and permissions of the T3 Code connection files.')
    }
    return (await fd.readFile('utf8')).trim()
  } finally {
    await fd.close()
  }
}

// T3 may listen on an interface such as Tailscale instead of 127.0.0.1.
// Only a local numeric address is accepted. Use a direct socket, never a
// proxy, DNS lookup, redirect or a client-supplied endpoint for credentials.
function localOrigin(origin: string, port: number) {
  const url = new URL(origin)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    url.protocol !== 'http:' ||
    url.origin !== origin ||
    Number(url.port || 80) !== port ||
    !Object.values(networkInterfaces())
      .flat()
      .some((entry) => entry?.address === host)
  ) {
    throw new T3Error('Strata can only connect to a T3 Code server running on this computer.')
  }
  return url.origin
}

type HttpOptions = {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  signal?: AbortSignal
  timeout?: number
}
// Separate from the global agent so proxy environment variables cannot route
// credentials. A single MCP operation makes several requests to the same host.
const directTLS = new Agent({ keepAlive: true, maxFreeSockets: 4, timeout: 10000, rejectUnauthorized: true })
async function http(origin: string, path: string, opts: HttpOptions = {}) {
  const secure = origin.startsWith('https://')
  const timeout = AbortSignal.timeout(opts.timeout ?? 10000)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  signal.throwIfAborted()
  const body = Buffer.isBuffer(opts.body)
    ? opts.body
    : opts.body instanceof URLSearchParams
      ? opts.body.toString()
      : JSON.stringify(opts.body)
  const headers = { ...opts.headers }
  if (body) {
    headers['content-type'] ??=
      opts.body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json'
    headers['content-length'] = String(Buffer.byteLength(body))
  }
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const send = secure ? requestTLS : request
      const req = send(
        origin + path,
        {
          method: opts.method ?? (body ? 'POST' : 'GET'),
          headers,
          signal,
          agent: secure ? directTLS : false,
        },
        resolve,
      )
      req.once('error', reject)
      req.end(body)
    })
    const status = response.statusCode ?? 0
    if (status < 200 || status >= 300) {
      response.destroy()
      if (status === 401) throw new T3Error(reconnect)
      throw new T3Error(
        `T3 Code refused the request (HTTP ${status}). Check the connection and access level.`,
      )
    }
    let text = ''
    response.setEncoding('utf8')
    for await (const chunk of response) {
      text += chunk
      if (text.length > 20_000_000)
        throw new T3Error('The T3 Code response is too large. Request fewer messages.')
    }
    return { status, text, headers: response.headers }
  } catch (err) {
    opts.signal?.throwIfAborted()
    if (err instanceof T3Error) throw err
    throw new T3Error(
      timeout.aborted
        ? 'T3 Code took too long to respond.'
        : secure
          ? 'T3 Code is unreachable. Check Tailscale and the server on ' +
            new URL(origin).hostname.split('.')[0] +
            '.'
          : 'T3 Code is unreachable. Check the local server.',
    )
  }
}
async function oauth(origin: string, action: string, body: unknown) {
  const result = await http(origin, '/oauth/mcp/' + action, { body })
  return result.text ? asObject(parse(result.text)) : {}
}

async function revoke(runtime: Runtime, session: Credentials) {
  if (session.environmentId !== runtime.environmentId) throw new T3Error('The T3 Code environment changed.')
  await oauth(runtime.origin, 'revoke', new URLSearchParams({ token: session.token }))
}

function resultOf<T>(raw: unknown, token: string): T {
  const result = asObject(raw)
  const text = Array.isArray(result.content)
    ? result.content
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n')
    : ''
  if (result.isError) {
    let error = text
    try {
      error = JSON.parse(text)?.message ?? text
    } catch {
      /* plain-text failure */
    }
    throw new T3Error(
      String(error || 'T3 Code could not run the requested tool.')
        .replaceAll(token, '[redacted]')
        .slice(0, 1000),
    )
  }
  if (result.structuredContent !== undefined) return result.structuredContent as T
  if (!text) throw new T3Error(invalidReply)
  try {
    return JSON.parse(text) as T
  } catch {
    return text as T
  }
}

async function pairing(cli: string, base: string, args: string[]): Promise<string> {
  // The CLI needs an OS environment and the explicit T3 data directory.
  // Do not forward provider secrets or credentials from a launching thread.
  const env: NodeJS.ProcessEnv = {
    T3CODE_HOME: base,
    T3CODE_TELEMETRY_ENABLED: '0',
    DO_NOT_TRACK: '1',
    OTEL_SDK_DISABLED: 'true',
  }
  const keys = ['PATH', 'HOME', 'USER', 'LANG', 'SystemRoot', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR']
  for (const key of keys) env[key] = process.env[key]
  try {
    const result = await execute(cli, ['auth', 'pairing', ...args, '--base-dir', base], {
      env,
      cwd: base,
      timeout: 15000,
      windowsHide: true,
    })
    return result.stdout
  } catch {
    throw new T3Error('The local t3 CLI could not pair Strata. Check that it matches the server version.')
  }
}

// Use one short-lived MCP transport session per operation, like 't3 thread'.
// The revocable OAuth client identity is stable across these sessions.
async function session<T>(
  origin: string,
  token: string,
  tool?: { name: string; args: Record<string, unknown> },
  signal?: AbortSignal,
) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  }
  async function send(method: string, params?: unknown) {
    const id = method === 'notifications/initialized' ? undefined : randomUUID()
    const response = await http(origin, '/mcp', {
      body: { jsonrpc: '2.0', id, method, params },
      headers,
      signal,
      timeout: method === 'tools/call' ? 70000 : 10000,
    })
    const sid = response.headers['mcp-session-id']
    if (typeof sid === 'string') headers['mcp-session-id'] = sid
    if (!id) return
    const data = response.headers['content-type']?.includes('text/event-stream')
      ? response.text
          .split(/\r?\n\r?\n/)
          .map((event) =>
            event
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5))
              .join('\n'),
          )
          .filter(Boolean)
      : [response.text]
    const envelope = data.map((item) => asObject(parse(item))).find((item) => item.id === id)
    if (envelope?.error) {
      const message = asObject(envelope.error).message
      throw new T3Error(
        typeof message === 'string' ? message.replaceAll(token, '[redacted]').slice(0, 1000) : invalidReply,
      )
    }
    if (envelope?.result === undefined) throw new T3Error(invalidReply)
    return envelope.result
  }
  try {
    const ready = asObject(
      await send('initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'Strata', version: '0.1.0' },
      }),
    )
    if (typeof ready.protocolVersion !== 'string') throw new T3Error(invalidReply)
    headers['mcp-protocol-version'] = ready.protocolVersion
    await send('notifications/initialized')
    if (tool) return resultOf<T>(await send('tools/call', { name: tool.name, arguments: tool.args }), token)
  } finally {
    if (headers['mcp-session-id']) {
      await http(origin, '/mcp', { method: 'DELETE', headers, timeout: 1500 }).catch(() => {})
    }
  }
}

export class T3Mcp {
  private readonly base: string
  private readonly file: string
  private readonly override?: string
  private readonly t3Link?: T3Link
  private readonly remote?: RemoteT3
  private changing = false

  constructor(privateDir: string, options: Options = {}) {
    this.base = resolve(options.baseDir ?? process.env.T3CODE_HOME ?? join(homedir(), '.t3'))
    this.remote = options.remote && remoteT3(options.remote.origin, options.remote.environmentId)
    // An HTTPS endpoint must never receive a local grant or one issued at a
    // different origin, even if both installations advertise the same ID.
    const folder = this.remote
      ? join(
          resolve(privateDir),
          't3',
          createHash('sha256')
            .update(this.remote.origin + '/' + this.remote.environmentId)
            .digest('hex'),
        )
      : resolve(privateDir)
    this.file = join(folder, 't3-session.json')
    this.override = options.binary ?? process.env.STRATA_T3_BINARY
    this.t3Link = options.t3Link
  }

  private async runtime(signal?: AbortSignal): Promise<Runtime> {
    if (this.remote) {
      const { origin, environmentId, remoteComputer } = this.remote
      const descriptor = asObject(
        parse((await http(origin, '/.well-known/t3/environment', { signal, timeout: 5000 })).text),
      )
      if (descriptor.environmentId !== environmentId)
        throw new T3Error(
          'The T3 Code installation on ' +
            remoteComputer +
            ' changed. Check the configured environment before connecting.',
        )
      return { origin, environmentId }
    }
    const dir = join(this.base, 'userdata')
    try {
      const meta = asObject(parse(await read(join(dir, 'server-runtime.json'))))
      if (
        typeof meta.origin !== 'string' ||
        typeof meta.port !== 'number' ||
        typeof meta.pid !== 'number' ||
        !Number.isSafeInteger(meta.pid) ||
        meta.pid <= 0
      )
        throw new Error()
      process.kill(meta.pid, 0)
      const origin = localOrigin(meta.origin, meta.port)
      const environmentId = await read(join(dir, 'environment-id'))
      const descriptor = asObject(
        parse((await http(origin, '/.well-known/t3/environment', { signal, timeout: 3000 })).text),
      )
      if (!environmentId || descriptor.environmentId !== environmentId)
        throw new T3Error('T3 Code could not confirm the local environment.')
      return {
        origin,
        environmentId,
        version: typeof meta.serverVersion === 'string' ? meta.serverVersion : undefined,
      }
    } catch (err) {
      signal?.throwIfAborted()
      if (err instanceof T3Error) throw err
      throw new T3Error('Start T3 Code on this computer, then reconnect.')
    }
  }

  private async cli(version?: string) {
    const name = process.platform === 'win32' ? 't3.exe' : 't3'
    // The versioned runtime works even when T3 was started through npx
    // and the npm launcher is absent from the desktop application's PATH.
    const paths = this.override
      ? [this.override]
      : [
          ...(version && /^[0-9][a-zA-Z0-9.+-]*$/.test(version)
            ? [join(this.base, 'runtime', 'versions', version, name)]
            : []),
          ...(process.env.PATH ?? '')
            .split(delimiter)
            .filter(isAbsolute)
            .map((dir) => join(dir, name)),
        ]
    for (const path of paths) {
      try {
        await access(path, constants.X_OK)
        return path
      } catch {
        /* try the next installed location */
      }
    }
    throw new T3Error('Install the t3 CLI or set STRATA_T3_BINARY to its location.')
  }

  private async stored() {
    try {
      const parsed = credentials.safeParse(parse(await read(this.file, true)))
      if (!parsed.success) throw new T3Error(reconnect)
      return parsed.data
    } catch (err) {
      if (isMissing(err)) return undefined
      if (err instanceof T3Error) throw err
      throw new T3Error('Cannot read the private T3 Code session.')
    }
  }

  async discover(): Promise<T3Status> {
    let available = false
    const savedSession = await access(this.file).then(
      () => true,
      () => false,
    )
    try {
      const server = await this.runtime()
      const saved = await this.stored()
      if (!saved) {
        if (!this.remote) await this.cli(server.version)
        return { ...this.remote, available: true, connected: false }
      }
      available = true
      if (saved.environmentId !== server.environmentId)
        throw new T3Error('Disconnect the previous T3 Code environment before connecting this one.')
      if (saved.expiresAt <= Date.now()) throw new T3Error(reconnect)
      await session(server.origin, saved.token)
      return {
        ...this.remote,
        available,
        connected: true,
        access: saved.access,
        expiresAt: saved.expiresAt,
        origin: server.origin,
        ...(!this.remote && this.t3Link?.proxy === server.origin && { webOrigin: this.t3Link.origin }),
        environmentId: server.environmentId,
      }
    } catch (err) {
      return {
        ...this.remote,
        available,
        connected: false,
        ...(savedSession ? { savedSession } : {}),
        error: err instanceof T3Error ? err.message : reconnect,
      }
    }
  }

  // A one-time CLI pairing grant is not a bearer token. Sign in as
  // an outside client using the same PKCE flow as T3's PeerLinks.signIn.
  private async authorize(server: Runtime, access: T3Access, pairingCode?: string): Promise<Credentials> {
    const { origin, environmentId } = server
    const registered = await oauth(origin, 'register', {
      client_name: 'Strata',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    })
    if (typeof registered.client_id !== 'string') throw new T3Error(invalidReply)
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(24).toString('base64url')
    const authorization = {
      response_type: 'code',
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource: origin + '/mcp',
    }
    const scopes = ['orchestration:read']
    if (access !== 'read-only') scopes.push('orchestration:operate')
    if (access === 'full-access') scopes.push('settings:write', 'source-control:write')
    let code = pairingCode
    let revokeUnused: (() => Promise<string>) | undefined
    if (!this.remote) {
      const cli = await this.cli(server.version)
      const flags = scopes.flatMap((scope) => ['--scope', scope])
      const grant = asObject(
        parse(
          await pairing(cli, this.base, ['create', '--ttl', '1m', '--label', 'Strata', ...flags, '--json']),
        ),
      )
      const { credential, id } = grant
      if (typeof credential !== 'string' || typeof id !== 'string') throw new T3Error(invalidReply)
      code = credential
      revokeUnused = () => pairing(cli, this.base, ['revoke', id])
    }
    let decision: Record<string, unknown>
    try {
      decision = await oauth(origin, 'decision', {
        authorization,
        decision: { _tag: 'pairing-code', access, code },
      })
    } catch (err) {
      await revokeUnused?.().catch(() => {})
      throw err
    }
    const redirect = typeof decision.redirectTo === 'string' && URL.parse(decision.redirectTo)
    if (
      !redirect ||
      redirect.origin + redirect.pathname !== redirectUri ||
      redirect.searchParams.get('state') !== state ||
      redirect.searchParams.get('iss') !== origin ||
      !redirect.searchParams.get('code')
    ) {
      throw new T3Error('T3 Code did not approve this connection.')
    }
    const exchange = await oauth(
      origin,
      'token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code: redirect.searchParams.get('code')!,
        code_verifier: verifier,
        resource: authorization.resource,
      }),
    )
    if (
      typeof exchange.access_token !== 'string' ||
      typeof exchange.expires_in !== 'number' ||
      exchange.token_type !== 'Bearer'
    )
      throw new T3Error(invalidReply)
    const saved: Credentials = {
      environmentId,
      access,
      token: exchange.access_token,
      expiresAt: Date.now() + exchange.expires_in * 1000,
    }
    const granted = typeof exchange.scope === 'string' ? exchange.scope.split(' ') : []
    if (granted.length !== scopes.length || !scopes.every((scope) => granted.includes(scope))) {
      await revoke(server, saved).catch(() => {})
      throw new T3Error('T3 Code returned different permissions. Check your access settings.')
    }
    return saved
  }

  async connect(access: T3Access, supplied?: RemotePairing): Promise<void> {
    if (!modes.safeParse(access).success) throw new T3Error('Choose a supported T3 Code permission level.')
    if (this.remote) {
      if (
        !supplied ||
        supplied.origin !== this.remote.origin ||
        supplied.environmentId !== this.remote.environmentId
      )
        throw new T3Error(
          'Check the T3 Code host and enter a new pairing code from ' + this.remote.remoteComputer + '.',
        )
      if (!supplied.pairingCode.trim() || supplied.pairingCode.length > 4096)
        throw new T3Error('Enter a valid T3 Code pairing code.')
    } else if (supplied) throw new T3Error('The T3 Code host changed. Reload Strata before pairing.')
    if (this.changing) throw new T3Error('A connection change is already in progress.')
    this.changing = true
    try {
      const server = await this.runtime()
      const previous = await this.stored()
      if (previous && previous.environmentId !== server.environmentId)
        throw new T3Error('Disconnect the previous T3 Code environment first.')
      const saved = await this.authorize(server, access, supplied?.pairingCode.trim())
      const temp = this.file + '.' + randomUUID()
      try {
        await session(server.origin, saved.token)
        await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        await writeFile(temp, JSON.stringify(saved), { flag: 'wx', mode: 0o600 })
        if (previous && previous.expiresAt > Date.now()) await revoke(server, previous)
        await rename(temp, this.file)
      } catch (err) {
        await rm(temp, { force: true }).catch(() => {})
        await revoke(server, saved).catch(() => {})
        if (err instanceof T3Error) throw err
        throw new T3Error('Cannot save the private T3 Code session.')
      }
    } finally {
      this.changing = false
    }
  }

  async disconnect(): Promise<void> {
    if (this.changing) throw new T3Error('A connection change is already in progress.')
    this.changing = true
    try {
      const saved = await this.stored().catch(async () => {
        await rm(this.file, { force: true })
        throw new T3Error(
          'Strata cleared its unreadable session locally. Revoke its session in T3 Code under Sharing & access.',
        )
      })
      if (!saved) return
      if (saved.expiresAt > Date.now()) {
        try {
          await revoke(await this.runtime(), saved)
        } catch {
          await rm(this.file, { force: true })
          throw new T3Error(
            'Strata disconnected locally. Revoke its session in T3 Code under Sharing & access.',
          )
        }
      }
      await rm(this.file, { force: true })
    } finally {
      this.changing = false
    }
  }

  private async authenticated(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.changing) throw new T3Error('A connection change is in progress.')
    const saved = await this.stored()
    if (!saved || saved.expiresAt <= Date.now()) throw new T3Error(reconnect)
    const runtime = await this.runtime(signal)
    if (runtime.environmentId !== saved.environmentId) throw new T3Error(reconnect)
    return { origin: runtime.origin, token: saved.token, access: saved.access }
  }

  async call<T = unknown>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const { origin, token } = await this.authenticated(signal)
    return (await session<T>(origin, token, { name, args }, signal)) as T
  }

  async uploadImage(image: ImageAsset, bytes: Buffer, signal?: AbortSignal): Promise<T3Image> {
    signal?.throwIfAborted()
    const asset = imageAssetSchema.safeParse(image)
    if (
      !asset.success ||
      !Buffer.isBuffer(bytes) ||
      bytes.length !== asset.data.sizeBytes ||
      createHash('sha256').update(bytes).digest('hex') !== asset.data.id
    )
      throw new T3Error('The image is missing or has changed. Paste it again.')
    const { name, mimeType, sizeBytes } = asset.data
    const upload = { type: 'image' as const, name, mimeType, sizeBytes }
    const { origin, token, access } = await this.authenticated(signal)
    if (access === 'read-only')
      throw new T3Error('T3 Code is read-only. Reconnect with permission to send images.')
    const prepared = await session(
      origin,
      token,
      {
        name: 't3_attachment_prepare_upload',
        args: { upload },
      },
      signal,
    ).catch(() => {
      signal?.throwIfAborted()
      throw new T3Error('T3 Code could not prepare the image upload. Check your connection and access level.')
    })
    const { attachmentId, relativeUrl, expiresAt } = asObject(prepared)
    if (typeof attachmentId !== 'string' || !attachmentId.trim() || attachmentId.length > 256)
      throw new T3Error(invalidReply)
    try {
      signal?.throwIfAborted()
      // T3 can advertise an absolute URL for a different interface. Keep the
      // signed request on the verified host, with no OAuth or MCP headers.
      if (
        typeof relativeUrl !== 'string' ||
        relativeUrl.length > 4096 ||
        !/^\/api\/attachments\/upload\/(?!\.{1,2}$)[\w.-]+$/u.test(relativeUrl) ||
        typeof expiresAt !== 'number' ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now()
      )
        throw new T3Error(invalidReply)
      const response = await http(origin, relativeUrl, {
        body: bytes,
        headers: { 'content-type': mimeType },
        signal,
        timeout: 70000,
      })
      if (response.status !== 204) throw new T3Error(invalidReply)
      signal?.throwIfAborted()
      return { ...upload, id: attachmentId }
    } catch (error) {
      // A cancellation should still release the pending upload on this host.
      await session(
        origin,
        token,
        {
          name: 't3_attachment_discard',
          args: { attachmentId },
        },
        AbortSignal.timeout(3000),
      ).catch(() => {})
      throw error
    }
  }
}
