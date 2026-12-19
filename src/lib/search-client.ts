import type { Workspace } from './model.ts'
import type { Hit } from './documents.ts'
import { boardEdit, sameBoardSearchContent } from './board-save.ts'
import {
  changes,
  SearchEngine,
  searchKey,
  type SearchRequest,
  type SearchQuery,
  type SearchResponse,
  type SearchWork,
} from './search-engine.ts'

function createWorker() {
  return new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module', name: 'Strata search' })
}

// One search dialog exists at a time. Its latest request wins, even while
// older requests or results for an earlier workspace are already in transit.
export class SearchClient {
  private workspace?: Workspace
  private worker?: Worker
  private fallback?: SearchEngine
  private seq = 0
  // Keep completed hybrid rankings separate so typing a long query doesn't
  // evict them with a succession of short-lived text previews.
  private previews = new Map<string, Hit[]>()
  private ranked = new Map<string, Hit[]>()
  private pending?: { request: SearchRequest; reply: (hits: Hit[]) => void }
  private spawn: () => Worker

  constructor(spawn = createWorker) {
    this.spawn = spawn
  }

  private deliver = ({ id, hits }: SearchResponse) => {
    const pending = this.pending
    if (!pending || pending.request.id !== id) return
    this.pending = undefined
    const key = searchKey(pending.request)
    const cache = pending.request.vectors && !pending.request.partial ? this.ranked : this.previews
    this.previews.delete(key)
    this.ranked.delete(key)
    cache.set(key, hits)
    if (cache.size > 12) cache.delete(cache.keys().next().value!)
    pending.reply(hits)
  }

  private recover = () => {
    if (this.fallback || !this.workspace) return
    this.worker?.terminate()
    this.worker = undefined
    this.fallback = new SearchEngine(this.deliver)
    this.send({ projects: changes(undefined, this.workspace) })
    if (this.pending) this.send(this.pending.request)
  }

  private send(message: SearchWork) {
    if (this.fallback) {
      const engine = this.fallback
      setTimeout(() => {
        if (this.fallback === engine) void engine.receive(message)
      }, 0)
      return
    }
    try {
      if (!this.worker) {
        this.worker = this.spawn()
        this.worker.onmessage = ({ data }) => (data.failed ? this.recover() : this.deliver(data))
        this.worker.onmessageerror = this.worker.onerror = this.recover
      }
      this.worker.postMessage(message)
    } catch {
      this.recover()
    }
  }

  warm(workspace: Workspace) {
    if (this.workspace === workspace) return
    // Navigation resolves by ID, so moving or recoloring one board can keep
    // both the text worker's index and the cached result snippets.
    const edit = boardEdit(this.workspace, workspace)
    if (edit) {
      const previous = this.workspace?.projects
        .find((project) => project.id === edit.projectId)
        ?.boards.find((board) => board.id === edit.board.id)
      if (previous && sameBoardSearchContent(previous, edit.board)) {
        this.workspace = workspace
        return
      }
    }
    const projects = changes(this.workspace, workspace)
    this.workspace = workspace
    this.previews.clear()
    this.ranked.clear()
    this.pending = undefined
    this.send({ projects })
  }

  peek(workspace: Workspace, query: SearchQuery) {
    if (workspace !== this.workspace) return
    const key = searchKey(query)
    return this.ranked.get(key) ?? this.previews.get(key)
  }

  peekRanked(workspace: Workspace, query: SearchQuery) {
    if (workspace === this.workspace) return this.ranked.get(searchKey(query))
  }

  query(workspace: Workspace, query: SearchQuery, reply: (hits: Hit[]) => void) {
    this.warm(workspace)
    const request = { ...query, id: ++this.seq }
    const known = this.peek(workspace, query)
    this.pending = undefined
    if (known && !query.vectors) reply(known)
    else {
      this.pending = { request, reply }
      this.send(request)
    }
    return () => {
      if (this.pending?.request.id === request.id) this.pending = undefined
    }
  }

  dispose() {
    this.worker?.terminate()
    this.worker = this.fallback = this.pending = this.workspace = undefined
    this.previews.clear()
    this.ranked.clear()
  }
}
