import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { SearchMetadata, VectorHit } from '../src/lib/documents.ts'
import { accepts, type SearchScope } from '../src/lib/search-engine.ts'

// MIT-licensed BAAI/bge-small-en-v1.5, converted to ONNX by Xenova.
// https://huggingface.co/BAAI/bge-small-en-v1.5/tree/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a
export const modelRevision = 'ea104dacec62c0de699686887e3f920caeb4f3e3'
export const modelFiles = {
  'model_quantized.onnx': '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4',
  'tokenizer.json': 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
  'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
}
export function modelDirectory() {
  return (
    process.env.STRATA_MODEL_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'strata', 'search-v1')
  )
}
export function sha256(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

export const dimensions = 384
export type EmbedRequest = { id: number; texts: string[]; query: boolean }
export type EmbedResponse = { id: number; vectors: Float32Array[] }
type Document = { id: string; text: string; metadata?: SearchMetadata }
type Embedding = { hash: string; vector?: Float32Array; query: number; score: number }
type Passage = Document & { embedding: Embedding; group: number }
type Pending = { text: string; count: number }
type Prompt = { id: number; vector: Promise<Float32Array[]> }

const workerUrl = new URL(
  import.meta.url.endsWith('.mjs') ? './semantic-worker.mjs' : './semantic-worker.ts',
  import.meta.url,
)

function idleDelay() {
  const ms = Number(process.env.STRATA_SEARCH_IDLE_MS)
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : 0
}

function installed(folder: string) {
  try {
    return Object.keys(modelFiles).every((file) => statSync(join(folder, file)).isFile())
  } catch {
    return false
  }
}

function similarity(a: Float32Array, b: Float32Array) {
  let score = 0
  for (let i = 0; i < dimensions; i++) score += a[i] * b[i]
  return Math.min(1, Math.max(-1, score))
}

// Keep only the requested matches, preserving the first encounter on ties.
// Sorting the entire history costs much more than selecting the API's top 100.
function highest(matches: VectorHit[], limit: number) {
  if (limit > 100 || matches.length <= limit) return matches.sort((a, b) => b.score - a.score).slice(0, limit)
  const hits: VectorHit[] = []
  for (const match of matches) {
    if (hits.length === limit && hits[limit - 1].score >= match.score) continue
    let at = hits.length
    while (at && hits[at - 1].score < match.score) at--
    hits.splice(at, 0, match)
    if (hits.length > limit) hits.pop()
  }
  return hits
}

/** Optional, local-only semantic search. An absent model never blocks lexical search. */
export class SemanticIndex {
  private readonly db: DatabaseSync
  private readonly folder = modelDirectory()
  private readonly idleMs = idleDelay()
  private timer?: NodeJS.Timeout
  private worker?: Worker | ChildProcess
  private loading = false
  private closed = false
  private error?: string
  private vectors = new Map<string, Embedding>()
  private docs = new Map<string, Passage>()
  private pending = new Map<string, Pending>()
  private indexed = 0
  private batch?: Promise<void>
  private seq = 0
  private readonly requests = new Map<
    number,
    { request: EmbedRequest; resolve: (result: Float32Array[]) => void }
  >()
  private readonly queries = new Map<string, Prompt>()
  private readonly results = new Map<string, VectorHit[]>()

  constructor(db: DatabaseSync) {
    this.db = db
    if (!installed(this.folder)) {
      this.error = 'Run node scripts/prepare-search.mjs and restart Strata to enable semantic search.'
      return
    }
    db.exec('CREATE TABLE IF NOT EXISTS semantic_vectors (hash TEXT PRIMARY KEY, vector BLOB NOT NULL)')
    for (const row of db.prepare('SELECT hash, vector FROM semantic_vectors').iterate()) {
      const raw = row.vector
      if (raw instanceof Uint8Array && raw.byteLength === dimensions * 4) {
        const hash = String(row.hash)
        // node:sqlite returns an owned Uint8Array. View its bytes directly.
        const bytes = raw.byteOffset % 4 ? raw.slice() : raw
        const vector = new Float32Array(bytes.buffer, bytes.byteOffset, dimensions)
        this.vectors.set(hash, { hash, vector, query: 0, score: 0 })
      }
    }
    if (!this.idleMs) this.wake()
  }

  private wake() {
    clearTimeout(this.timer)
    if (this.worker || !this.enabled) return
    // A worker thread can retain native ONNX allocations in the host's heap
    // after session.release(). A short-lived process lets the OS reclaim them.
    let worker: Worker | ChildProcess
    try {
      worker = this.idleMs
        ? fork(workerUrl, [this.folder], {
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            execArgv: ['--v8-pool-size=1'],
            env: { UV_THREADPOOL_SIZE: '1', OMP_NUM_THREADS: '1' },
          })
        : new Worker(workerUrl, { workerData: this.folder })
    } catch {
      this.fail()
      return
    }
    this.worker = worker
    this.loading = true
    const receive = ({ id, vectors }: EmbedResponse) => {
      if (worker !== this.worker) return
      if (!id) {
        this.loading = false
        for (const { request } of this.requests.values()) this.send(request)
        // An empty dialog may close without issuing a single query. In that
        // case release the speculative process much sooner than a used one.
        if (!this.requests.size) this.restWhenIdle(Math.min(this.idleMs, 6000))
        return
      }
      this.requests.get(id)?.resolve(vectors)
      this.requests.delete(id)
      this.restWhenIdle()
    }
    const failed = () => {
      // A fresh request may already have started another process.
      if (worker === this.worker) this.fail()
    }
    worker.on('message', receive)
    worker.on('error', failed)
    worker.on('exit', failed)
  }

  private send(request: EmbedRequest) {
    if (this.worker instanceof Worker) this.worker.postMessage(request)
    else this.worker?.send(request)
  }

  private restWhenIdle(delay = this.idleMs) {
    if (!delay || !this.worker || this.requests.size || this.pending.size || this.batch) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.release(), delay).unref()
  }

  prepare() {
    if (this.idleMs && this.indexed && !this.worker) this.wake()
  }

  private release() {
    clearTimeout(this.timer)
    const worker = this.worker
    this.worker = undefined
    this.loading = false
    // Abruptly terminating a thread during native inference can abort the
    // host process. Both transports let the active operation finish first.
    if (worker instanceof Worker) worker.postMessage(null)
    else if (worker?.connected) worker.disconnect()
  }

  get enabled() {
    return !this.closed && !this.error
  }

  get resident() {
    return !!this.worker
  }

  status() {
    return {
      available: this.enabled,
      ready: this.enabled && !this.loading && this.indexed === this.docs.size,
      indexed: this.indexed,
      total: this.docs.size,
      ...(this.error && { error: this.error }),
    }
  }

  private refreshMetadata(docs: Document[]) {
    if (docs.length !== this.docs.size || (!docs.length && this.vectors.size)) return false
    // Order matters for tied matches. Moving a canvas item, for example,
    // changes neither passage text nor any of the fields used by accepts().
    const previous = this.docs.values()
    for (const { id, text, metadata } of docs) {
      const old = previous.next().value!
      if (old.id !== id || old.text !== text) return false
      const before = old.metadata
      if (
        before?.projectId !== metadata?.projectId ||
        before?.kind !== metadata?.kind ||
        before?.pinned !== metadata?.pinned ||
        before?.versionId !== metadata?.versionId
      ) {
        old.metadata = metadata && { ...metadata }
        this.results.clear()
      }
    }
    return true
  }

  // Batch vector writes into one disk commit. This also works when Strata's
  // shared SQLite connection already has a transaction open.
  private writeBatch(write: () => void) {
    this.db.exec('SAVEPOINT semantic_batch')
    try {
      write()
      this.db.exec('RELEASE semantic_batch')
    } catch (error) {
      this.db.exec('ROLLBACK TO semantic_batch; RELEASE semantic_batch')
      throw error
    }
  }

  /** Supply the complete set, newest first. Passage hashes survive edits to other messages. */
  update(docs: Document[]) {
    if (!this.enabled || this.refreshMetadata(docs)) return
    const next: typeof this.docs = new Map()
    const groups = new Map<string, number>()
    for (const { id, text, metadata } of docs) {
      if (!text.trim()) continue
      const old = this.docs.get(id)
      // A pin or destination can change without invalidating the vector.
      const hash = old?.text === text ? old.embedding.hash : sha256(modelRevision + ':cls-topics-2:' + text)
      const embedding = this.vectors.get(hash) ?? { hash, vector: undefined, query: 0, score: 0 }
      // All passages in one message share a compact rank slot. Resolve the
      // string prefix once per update instead of rebuilding it on every search.
      const split = id.indexOf('#')
      const key = split === -1 ? id : id.slice(0, split)
      const group = groups.get(key) ?? groups.size
      groups.set(key, group)
      next.set(id, { id, text, embedding, group, metadata: metadata && { ...metadata } })
    }
    const wanted = new Map<string, Embedding>()
    const pending = new Map<string, Pending>()
    let indexed = 0
    for (const part of next.values()) {
      const { hash } = part.embedding
      part.embedding = wanted.get(hash) ?? part.embedding
      wanted.set(hash, part.embedding)
      if (part.embedding.vector) indexed++
      else {
        const job = pending.get(hash)
        if (job) job.count++
        else pending.set(hash, { text: part.text, count: 1 })
      }
    }

    // Remove deleted passages from memory and disk, including on the first
    // update after restarting. Do not persist the original text in this table.
    const obsolete: string[] = []
    for (const { hash, vector } of this.vectors.values()) if (vector && !wanted.has(hash)) obsolete.push(hash)
    if (obsolete.length)
      this.writeBatch(() => {
        const remove = this.db.prepare('DELETE FROM semantic_vectors WHERE hash = ?')
        for (const hash of obsolete) remove.run(hash)
      })
    this.docs = next
    this.vectors = wanted
    this.indexed = indexed
    this.pending = pending
    this.results.clear()
    this.schedule()
  }

  private embed(texts: string[], query = false) {
    return new Promise<Float32Array[]>((resolve) => {
      this.wake()
      if (!this.enabled) return resolve([])
      const id = ++this.seq
      const request = { id, texts, query }
      // A fork must have installed its IPC listener before the first send.
      this.requests.set(id, { request, resolve })
      if (!this.loading) this.send(request)
    })
  }

  private queryVector(query: string) {
    // Deduplicate concurrent requests and keep the last few prompts in RAM.
    // Their vectors depend only on text, so edits cannot invalidate them.
    let result = this.queries.get(query)
    if (!result) {
      result = { id: ++this.seq, vector: this.embed([query], true) }
      if (this.queries.size >= 16) this.queries.delete(this.queries.keys().next().value!)
    } else this.queries.delete(query)
    this.queries.set(query, result)
    return result
  }

  private hasCandidates(scope: SearchScope) {
    for (const { embedding, metadata } of this.docs.values())
      if (embedding.vector && (!metadata || accepts(scope, metadata))) return true
    return false
  }

  // Submit at most one indexing batch at a time. Queries can jump ahead of
  // all remaining batches, even on a cold start with many years of history.
  private schedule() {
    if (!this.enabled || this.batch || !this.pending.size) return
    const tasks: { hash: string; text: string }[] = []
    // All inputs are padded to the longest sequence. Keep an occasional
    // code listing from making a batch of short messages unnecessarily slow.
    let longest = 0
    for (const [hash, { text }] of this.pending) {
      longest = Math.max(longest, text.length)
      if (tasks.length && (tasks.length + 1) * longest > 1400) break
      tasks.push({ hash, text })
      if (tasks.length === 8) break
    }
    this.batch = this.embed(tasks.map((p) => p.text))
      .then((vectors) => {
        if (!this.worker) return
        this.writeBatch(() => {
          const save = this.db.prepare('INSERT OR REPLACE INTO semantic_vectors VALUES (?, ?)')
          vectors.forEach((vector, i) => {
            const hash = tasks[i].hash
            // An edit or deletion during inference invalidates the old work.
            const job = this.pending.get(hash)
            if (!job) return
            this.pending.delete(hash)
            this.vectors.get(hash)!.vector = vector
            this.indexed += job.count
            save.run(hash, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength))
          })
        })
        this.results.clear()
        this.batch = undefined
        this.schedule()
        this.restWhenIdle()
      })
      .catch(() => this.fail())
  }

  async search(query: string, limit = 40, scope?: SearchScope): Promise<VectorHit[]> {
    limit = Math.trunc(limit)
    if (!this.enabled || !query.trim() || !this.docs.size || !(limit > 0)) return []
    // The first cold batch can be entirely superseded by a concurrent edit.
    while (this.enabled && !this.indexed && this.batch) await this.batch
    if (!this.enabled || !this.indexed) return []
    const text = query.trim().slice(0, 1200)
    // Avoid loading the model when, for example, a project has no pins.
    if (!this.worker && scope && !this.queries.has(text) && !this.hasCandidates(scope)) return []
    const prompt = this.queryVector(text)
    const [vector] = await prompt.vector
    if (!vector || !this.enabled) return []
    // Only completed rankings for the current documents are reusable. Every
    // new batch, edit, pin or reorder invalidates all scopes synchronously.
    const cacheKey = JSON.stringify([prompt.id, scope?.projectId, scope?.filter, limit])
    const saved = this.results.get(cacheKey)
    if (saved) return saved.map((hit) => ({ ...hit }))
    // Scope before ranking. One huge conversation or another project's
    // matches must not consume all the available result slots.
    const best: VectorHit[] = []
    const byGroup = new Array<VectorHit | undefined>(this.docs.size)
    for (const { id, embedding, metadata, group } of this.docs.values()) {
      if (scope && metadata && !accepts(scope, metadata)) continue
      if (!embedding.vector) continue
      // Identical passages and a change of filter share one dot product.
      if (embedding.query !== prompt.id) {
        embedding.query = prompt.id
        embedding.score = similarity(vector, embedding.vector)
      }
      const score = embedding.score
      const hit = byGroup[group]
      if (score > (hit?.score ?? -Infinity)) {
        if (hit) {
          hit.id = id
          hit.score = score
        } else {
          const match = { id, score }
          byGroup[group] = match
          best.push(match)
        }
      }
    }
    const hits = highest(best, limit)
    if (limit <= 100) {
      if (this.results.size >= 16) this.results.delete(this.results.keys().next().value!)
      this.results.set(
        cacheKey,
        hits.map((hit) => ({ ...hit })),
      )
    }
    return hits
  }

  private fail() {
    this.error =
      'The local search model could not run. Verify it with node scripts/prepare-search.mjs and restart Strata.'
    this.close()
  }

  close() {
    this.closed = true
    this.release()
    for (const { resolve } of this.requests.values()) resolve([])
    this.requests.clear()
    this.queries.clear()
    this.results.clear()
    this.pending.clear()
    this.indexed = 0
    this.docs.clear()
    this.vectors.clear()
  }
}
