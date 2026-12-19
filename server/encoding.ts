import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip, gunzip } from 'node:zlib'
import { maxRequestBytes, maxRequestMiB } from '../src/lib/limits.ts'

const compress = promisify(gzip)
const decompress = promisify(gunzip)
const limitMessage = `This workspace exceeds the ${maxRequestMiB} MiB local request limit. Export large projects before removing them.`

// Only send representations the client can decode. Explicit exclusions win
// over '*' and equal weights prefer the smaller prebuilt Brotli variant.
export function encodings(header: string | undefined) {
  if (!header) return []
  const q = new Map<string, number>()
  for (const item of header.toLowerCase().split(',')) {
    const [format, ...params] = item.split(';').map((part) => part.trim())
    const weight = params.find((param) => param.startsWith('q='))
    const value = weight ? Number(weight.slice(2)) : 1
    q.set(format, value >= 0 && value <= 1 ? value : 0)
  }
  const weight = (coding: string) => q.get(coding) ?? q.get('*') ?? 0
  const identity = q.get('identity') ?? 0
  return ['br', 'gzip']
    .filter((c) => weight(c) > 0 && weight(c) >= identity)
    .sort((a, b) => weight(b) - weight(a))
}

async function sidecar(target: string) {
  // The original file's real path was validated by the router. A sibling
  // symlink must not allow reading anything outside that directory.
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => null,
  )
  if (!file) return
  try {
    if ((await file.stat()).isFile()) return await file.readFile()
  } finally {
    await file.close()
  }
}

export async function serveAsset(
  req: IncomingMessage,
  res: ServerResponse,
  target: string,
  headers: Record<string, string>,
) {
  let body: Buffer | undefined
  if (/\.(?:js|css|html|svg|vtt|json)$/.test(target)) {
    headers.Vary = 'Accept-Encoding'
    for (const coding of encodings(req.headers['accept-encoding'])) {
      body = await sidecar(target + (coding === 'br' ? '.br' : '.gz'))
      if (body) {
        headers['Content-Encoding'] = coding
        break
      }
    }
  }
  body ??= await readFile(target)
  if (headers['cache-control'] === 'no-cache') {
    // The release archive normalizes mtimes. Only content can identify
    // whether the boot document still names the same hashed scripts.
    const tag = '"' + createHash('sha256').update(body).digest('base64url') + '"'
    headers.ETag = tag
    const matches = req.headers['if-none-match']
      ?.split(',')
      .some((v) => v.trim() === '*' || v.trim().replace(/^W\//, '') === tag)
    if (matches) {
      res.writeHead(304, headers)
      res.end()
      return
    }
  }
  headers['Content-Length'] = String(body.length)
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : body)
}

export async function readJson(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new Error('Expected a JSON request.')
  const coding = req.headers['content-encoding']?.toLowerCase() ?? 'identity'
  if (coding !== 'identity' && coding !== 'gzip') throw new Error('Unsupported request encoding.')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxRequestBytes) throw new Error(limitMessage)
    chunks.push(chunk)
  }
  let body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
  if (coding === 'gzip') {
    try {
      // A compact input can expand far beyond the import ceiling.
      body = await decompress(body, { maxOutputLength: maxRequestBytes })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Error(limitMessage)
      throw new Error('The compressed request data is incomplete. Try again.')
    }
  }
  try {
    return JSON.parse(body.toString('utf8')) as unknown
  } catch {
    throw new Error('The request data is incomplete. Try again.')
  }
}

const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
export function respond(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, jsonHeaders)
  res.end(JSON.stringify(data))
}

// Storage replaces the workspace object at each committed revision. Its
// weak key allows older snapshots to disappear as soon as readers release
// them. Bindings and index progress can change without a workspace write.
const snapshots = new WeakMap<object, { metadata: string; body: Promise<Buffer> }>()

function packSnapshot(data: object & { workspace: object }) {
  const { workspace, ...state } = data
  const metadata = JSON.stringify(state)
  const cached = snapshots.get(workspace)
  if (cached?.metadata === metadata) return cached.body
  const body = compress(JSON.stringify(data), { level: 1 })
  if (metadata.length <= 65536) {
    snapshots.set(workspace, { metadata, body })
    const drop = () => {
      if (snapshots.get(workspace)?.body === body) snapshots.delete(workspace)
    }
    void body.then((bytes) => {
      if (bytes.length > 4 * 1024 * 1024) drop()
    }, drop)
  }
  return body
}

function readySnapshot(data: unknown): data is { workspace: object; jobs: unknown[] } {
  return (
    !!data &&
    typeof data === 'object' &&
    'workspace' in data &&
    !!data.workspace &&
    typeof data.workspace === 'object' &&
    'jobs' in data &&
    Array.isArray(data.jobs) &&
    data.jobs.length === 0
  )
}

// Keep live output, small acknowledgements and errors out of the snapshot
// cache. Compression uses the worker pool, never the UI or request thread.
export async function sendResult(req: IncomingMessage, res: ServerResponse, data: unknown) {
  if (!encodings(req.headers['accept-encoding']).includes('gzip')) return respond(res, data)
  let body: Buffer
  if (readySnapshot(data)) body = await packSnapshot(data)
  else {
    const text = JSON.stringify(data)
    if (!text || text.length < 4096) {
      res.writeHead(200, jsonHeaders)
      res.end(text)
      return
    }
    body = await compress(text, { level: 1 })
  }
  if (res.destroyed) return
  res.writeHead(200, {
    ...jsonHeaders,
    'Content-Encoding': 'gzip',
    'Content-Length': body.length,
    Vary: 'Accept-Encoding',
  })
  res.end(body)
}
