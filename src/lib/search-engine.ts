import {
  cachedProjectEntries,
  combineResults,
  type Hit,
  type SearchEntry,
  type SearchMetadata,
  type VectorHit,
} from './documents.ts'
import type { Project, Workspace } from './model.ts'
import { sameSearchText, SearchIndex } from './search.ts'

export const searchFilters = ['All', 'Messages', 'Canvas', 'Versions', 'Pinned'] as const
export type SearchFilter = (typeof searchFilters)[number]
export type SearchQuery = {
  text: string
  projectId?: string
  filter: SearchFilter
  vectors?: VectorHit[]
  partial?: boolean
}
export type SearchRequest = SearchQuery & { id: number }
export type SearchResponse = { id: number; hits: Hit[] }
export const searchKey = (q: SearchQuery) => [q.projectId, q.filter, q.text].join('/')

// Immer preserves unchanged arrays. Avoid copying a whole conversation history
// into the worker on every pan, move or edit to an unrelated project.
export function changes(previous: Workspace | undefined, next: Workspace) {
  const old = new Map(previous?.projects.map((p) => [p.id, p]))
  return next.projects.map(({ boards, threads, versions, ...rest }) => {
    const before = old.get(rest.id)
    const oldThreads = before && before.threads !== threads && new Map(before.threads.map((t) => [t.id, t]))
    const changed = oldThreads ? threads.filter((t) => t !== oldThreads.get(t.id)) : threads
    return {
      ...rest,
      ...(before?.boards === boards ? {} : { boards }),
      ...(before?.versions === versions ? {} : { versions }),
      ...(before?.threads === threads ? {} : { threads: changed }),
      ...(changed.length < threads.length ? { threadOrder: threads.map((t) => t.id) } : {}),
    }
  })
}
export type SearchWork = { projects: ReturnType<typeof changes> } | SearchRequest

export type SearchScope = Pick<SearchQuery, 'projectId' | 'filter'>

function preview(doc: SearchEntry): Hit {
  const body = doc.body.slice(0, 512).replace(/\s+/g, ' ').trim()
  return {
    doc,
    snippet: body.length > 156 ? body.slice(0, 156).replace(/[\uD800-\uDBFF]$/, '') + '…' : body,
    score: 0,
    titleRanges: [],
    snippetRanges: [],
  }
}

// In a mixed search, leave room on the first screen for a discussion or a
// second component. Keep other snapshots in rank order immediately below.
function distinctDestinations(hits: Hit[], query: string, byId: Map<string, SearchEntry>) {
  const seen = new Set<string>()
  const first = new Set<Hit>()
  for (const hit of hits) {
    const d = hit.doc
    if (d.kind === 'component') {
      const key = [d.projectId, d.boardId, d.itemId, d.title].join('/')
      if (d.versionId && seen.has(key)) continue
      seen.add(key)
    }
    first.add(hit)
    if (first.size === 6) break
  }
  const list = [...first, ...hits.filter((h) => !first.has(h))]
  // An exact old name may only appear in a snapshot. Offer a second path
  // straight to the same item in the working copy, even after a full rename.
  const name = query.trim().toLowerCase()
  const old = list.slice(0, 3).find(({ doc: d }) => d.renamed && d.title.toLowerCase() === name)?.doc
  const current = old?.renamed && byId.get(old.renamed.workingId)
  if (old?.renamed && current && current.title.toLowerCase() !== name) {
    const index = list.findIndex((h) => h.doc.id === current.id)
    const at = index < 0 ? 2 : Math.min(index, 2)
    const result = index < 0 ? preview(current) : list.splice(index, 1)[0]
    list.splice(at, 0, { ...result, matchedVersion: old.title + ' in ' + old.renamed.version })
  }
  return list
}

export function accepts(q: SearchScope, doc: SearchMetadata) {
  if (q.projectId && doc.projectId !== q.projectId) return false
  switch (q.filter) {
    case 'All':
      return true
    case 'Messages':
      return doc.kind === 'message'
    case 'Canvas':
      return doc.kind === 'canvas' || doc.kind === 'component'
    case 'Versions':
      return doc.kind === 'version' || (doc.kind === 'component' && !!doc.versionId)
    case 'Pinned':
      return !!doc.pinned
  }
}

// The worker and browsers without Worker support use exactly the same engine.
export class SearchEngine {
  private projects = new Map<string, ReturnType<typeof cachedProjectEntries>>()
  private docs: SearchEntry[] = []
  private byId = new Map<string, SearchEntry>()
  private recent?: SearchEntry[]
  private index?: SearchIndex<SearchEntry>
  private generation = 0
  private indexing = false
  private pending?: SearchRequest
  private last?: { key: string; hits: Hit[] }
  private reply: (result: SearchResponse) => void
  private budget: number

  constructor(reply: (result: SearchResponse) => void, budget = 7) {
    this.reply = reply
    this.budget = budget
  }

  async receive(work: SearchWork) {
    if (!('projects' in work)) return this.query(work)
    const projects = work.projects.map(({ threadOrder, ...p }) => {
      const previous = this.projects.get(p.id)
      const project = { ...previous?.project, ...p } as Project
      if (threadOrder && previous) {
        const threads = new Map(previous.project.threads.map((t) => [t.id, t]))
        for (const t of project.threads) threads.set(t.id, t)
        project.threads = threadOrder.map((id) => threads.get(id)!)
      }
      return cachedProjectEntries(project, previous)
    })
    this.projects = new Map(projects.map((p) => [p.project.id, p]))
    const docs = projects.flatMap((p) => p.entries)
    this.pending = this.last = this.recent = undefined
    this.byId = new Map(docs.map((d) => [d.id, d]))
    // Visual edits and pinning only require refreshing destination metadata.
    if (
      this.generation &&
      docs.length === this.docs.length &&
      docs.every((d, i) => sameSearchText(d, this.docs[i]) && d.updatedAt === this.docs[i].updatedAt)
    )
      return
    this.docs = docs
    this.indexing = true
    const build = ++this.generation
    const index = await SearchIndex.prepare(docs, () => this.generation !== build, this.budget, this.index)
    if (!index || this.generation !== build) return
    this.index = index
    this.indexing = false
    if (this.pending) this.query(this.pending)
  }

  private query(request: SearchRequest) {
    this.pending = undefined
    const filter = (doc: SearchEntry) => accepts(request, this.byId.get(doc.id)!)
    const { id, text, vectors } = request
    const key = searchKey(request)
    let hits: Hit[]
    if (!text) {
      // Recents and pins are usable even while the full-text index warms up.
      this.recent ??= [...this.byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      hits = []
      for (const doc of this.recent) {
        if (!filter(doc)) continue
        hits.push(preview(doc))
        if (hits.length >= 75) break
      }
    } else {
      if (this.indexing || !this.index) {
        this.pending = request
        return
      }
      if (this.last?.key !== key) {
        this.last = { key, hits: this.index.search(text, { limit: 100, filter }) }
      }
      const ranked = combineResults(this.last.hits, vectors ?? [], this.byId, filter, text, request.partial)
      hits = (
        request.filter === 'All' && !/["“”]/.test(text)
          ? distinctDestinations(ranked, text, this.byId)
          : ranked
      ).slice(0, 75)
    }
    // Keep full transcripts in the index. Navigation reopens the original by ID.
    this.reply({
      id,
      hits: hits.map((hit) => ({
        ...hit,
        doc: {
          ...this.byId.get(hit.doc.id)!,
          ...(hit.decision && { decisionLabel: 'Decision · ' + hit.decision.label }),
          body: hit.snippet,
          ...(hit.doc.componentVersions && { componentVersions: undefined }),
          keywords: undefined,
          decisionSubjects: undefined,
        },
      })),
    })
  }
}
