import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { constants } from 'node:fs'
import { stat, mkdir, realpath, open } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { Api } from './api.ts'
import { remoteT3 } from './t3-mcp.ts'
import { serveAsset, respond } from './encoding.ts'
import { loadTailnet, tailnetRequest, type Tailnet } from './tailnet.ts'

process.umask(0o077)
const root = fileURLToPath(new URL('../', import.meta.url))
const build = resolve(process.env.STRATA_DIST_DIR || join(root, 'dist'))
const dev = process.argv.includes('--dev')
const configuredPort = process.argv.indexOf('--port')
const port = Number(
  (configuredPort >= 0 ? process.argv[configuredPort + 1] : undefined) ?? process.env.PORT ?? 4317,
)
const activated = process.env.LISTEN_FDS !== undefined || process.env.LISTEN_PID !== undefined
const tailnetPath = process.env.STRATA_TAILSCALE_CONFIG
if (tailnetPath && (!activated || dev))
  throw new Error('Tailscale access requires the installed systemd sockets.')
if (activated) {
  const expected = tailnetPath ? '2' : '1'
  if (dev || process.env.LISTEN_FDS !== expected || process.env.LISTEN_PID !== String(process.pid))
    throw new Error(
      tailnetPath
        ? 'Expected two systemd sockets for this Strata process.'
        : 'Expected a single systemd socket for this Strata process.',
    )
  // Child processes must never attempt to use the activation descriptor.
  delete process.env.LISTEN_PID
  delete process.env.LISTEN_FDS
  delete process.env.LISTEN_FDNAMES
}
const idleMs = activated ? Number(process.env.STRATA_IDLE_MS || 0) : 0
if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 2_147_483_647)
  throw new Error('Invalid STRATA_IDLE_MS timeout.')
const data = resolve(
  process.env.STRATA_DATA_DIR ||
    join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'strata'),
)
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
}
if (!dev && !(await stat(join(build, 'index.html')).catch(() => null)))
  throw new Error('Run npm run build to prepare the interface.')
const dist = dev ? build : await realpath(build)
const configPath = tailnetPath && (await realpath(tailnetPath))
if (configPath && configPath.startsWith(dist + sep))
  throw new Error('Keep Tailscale configuration outside the web root.')
const tailnet = configPath ? await loadTailnet(configPath) : undefined
const remote = remoteT3(process.env.STRATA_T3_ORIGIN, process.env.STRATA_T3_ENVIRONMENT_ID, tailnet?.dns)
if (tailnet?.port === port) throw new Error('Expected a separate loopback socket for Tailscale.')
await mkdir(data, { recursive: true, mode: 0o700 })
const privateRoot = await realpath(data)
const privateInBuild = privateRoot === dist || privateRoot.startsWith(dist + sep)

// Browsers probe the container header and seek to chapters with byte ranges.
// Both the HTTP range and the file stream use inclusive end positions.
function videoRange(value: string, size: number) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value)
  if (!parts) return
  const [, first, last] = parts
  const start = first ? Number(first) : Math.max(0, size - Number(last))
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1
  if (start <= end) return { start, end }
}

async function streamVideo(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  headers: Record<string, string>,
) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = await file.stat()
    if (res.destroyed) return
    if (!meta.isFile()) return respond(res, { error: 'File not found.' }, 404)
    const { size } = meta
    // No cache validator is issued for videos, so If-Range needs a fresh copy.
    const requested = req.headers['if-range'] ? undefined : req.headers.range
    const bytes = requested && /^bytes\b/i.test(requested)
    const range = bytes ? videoRange(requested, size) : undefined
    res.setHeader('Accept-Ranges', 'bytes')
    if (bytes && !range) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 })
      res.end()
      return
    }
    if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    res.setHeader('Content-Length', range ? range.end - range.start + 1 : size)
    res.writeHead(range ? 206 : 200, headers)
    if (req.method === 'HEAD' || !size) res.end()
    else await pipeline(file.createReadStream(range), res)
  } finally {
    await file.close()
  }
}

let api: Api
const server = createServer((req, res) => handleRequest(req, res))
const proxy = tailnet && createServer((req, res) => handleRequest(req, res, tailnet))
async function handleRequest(req: IncomingMessage, res: ServerResponse, via?: Tailnet) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (via) {
    const access = tailnetRequest(req, via)
    if (access === 'deny') return respond(res, { error: 'Access denied.' }, 403)
    if (access === 'shortcut') {
      res.writeHead(302, { Location: via.origin + '/', 'Cache-Control': 'no-store', 'Content-Length': 0 })
      return res.end()
    }
  } else {
    const host = req.headers.host
    const serverPort = req.socket.localPort
    const badOrigin = req.headers.origin !== undefined && req.headers.origin !== 'http://' + host
    if (
      ![`127.0.0.1:${serverPort}`, `localhost:${serverPort}`].includes(host || '') ||
      badOrigin ||
      req.headers['x-forwarded-for'] !== undefined ||
      req.headers['tailscale-user-login'] !== undefined
    )
      return respond(res, { error: 'This server only accepts local requests.' }, 403)
  }
  try {
    const path = new URL(req.url || '/', 'http://localhost').pathname
    if (path.startsWith('/api/')) return await api.handle(req, res, path)
    if (devServer) return devServer.middlewares(req, res)
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; worker-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    )
    if (!['HEAD', 'GET'].includes(req.method || '')) return respond(res, { error: 'Use GET.' }, 405)
    // Chromium uses the path (without the port) as its desktop app identifier.
    const file = resolve(
      dist,
      '.' + (path === '/' || path === '/strata' ? '/index.html' : decodeURIComponent(path)),
    )
    if (!file.startsWith(dist + sep) || !mime[extname(file)])
      return respond(res, { error: 'File not found.' }, 404)
    // A link inside the build must not publish a local file. An explicit
    // private data path inside the build must stay private as well.
    const target = await realpath(file)
    if (!target.startsWith(dist + sep) || (privateInBuild && target.startsWith(privateRoot + sep)))
      return respond(res, { error: 'File not found.' }, 404)
    const headers = {
      'content-type': mime[extname(file)],
      'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    }
    if (extname(file) === '.mp4') return await streamVideo(req, res, target, headers)
    await serveAsset(req, res, target, headers)
  } catch {
    if (res.destroyed) return
    if (!res.headersSent) respond(res, { error: 'Could not load that resource.' }, 404)
    else res.destroy()
  }
}
const devServer = dev
  ? await (
      await import('vite')
    ).createServer({
      root,
      server: {
        middlewareMode: true,
        watch: {
          ignored: ['**/.local/**', '**/.strata/**', '**/test-results/**', '**/playwright-report/**'],
        },
        hmr: { server },
        cors: false,
        fs: {
          strict: true,
          allow: [root],
          deny: [
            '.env',
            '.env.*',
            '*.{crt,pem}',
            '**/.git/**',
            '**/.local/**',
            '**/.strata/**',
            '**/*.sqlite*',
            '**/t3-session.json*',
            data + '/**',
            privateRoot + '/**',
          ],
        },
      },
    })
  : null
const lock = new DatabaseSync(join(data, 'server-lock.sqlite'))
let stopping = false
let connections = 0
let idleTimer: NodeJS.Timeout | undefined
function scheduleIdleCheck() {
  if (!idleMs || stopping || connections) return
  idleTimer = setTimeout(() => {
    if (api.canSuspend()) stop()
    else scheduleIdleCheck()
  }, idleMs)
}
// systemd holds the listening socket across exits. Open HTTP connections,
// including the browser's event stream, cancel the idle countdown entirely.
const listeners = proxy ? [server, proxy] : [server]
if (idleMs)
  for (const listener of listeners) {
    listener.on('connection', (socket) => {
      connections++
      clearTimeout(idleTimer)
      socket.once('close', () => {
        connections--
        scheduleIdleCheck()
      })
    })
  }
function start(listener: typeof server, fd: number, expectedPort: number) {
  return new Promise<number>((done, fail) => {
    listener.once('error', fail)
    listener.listen(activated ? { fd } : { port: expectedPort, host: '127.0.0.1' }, () => {
      listener.off('error', fail)
      const address = listener.address()
      if (
        !address ||
        typeof address === 'string' ||
        address.address !== '127.0.0.1' ||
        (activated && address.port !== expectedPort)
      )
        return fail(new Error('Expected an IPv4 loopback socket on the configured Strata port.'))
      done(address.port)
    })
  })
}
const [localPort] = await Promise.all([
  start(server, 3, port),
  proxy && tailnet && start(proxy, 4, tailnet.port),
])
// A second server on another port must not recover this server's live
// agents as interrupted. SQLite releases the lock even after a crash.
try {
  lock.exec('BEGIN EXCLUSIVE')
} catch {
  throw new Error('Another Strata server is already using this workspace. Open that server instead.')
}
api = new Api(data, tailnet, remote, dist)
scheduleIdleCheck()
console.log('Strata running at http://127.0.0.1:' + localPort)
function stop() {
  if (stopping) return
  stopping = true
  clearTimeout(idleTimer)
  api?.close()
  lock.close()
  void devServer?.close()
  for (const listener of listeners) {
    listener.close()
    listener.closeAllConnections()
  }
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
