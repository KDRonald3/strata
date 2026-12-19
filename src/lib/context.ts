import { flowEndpoint } from './flow-parts.ts'
import type { Board, Decision, Edge, Job, Message, Project, Reference, Thread } from './model.ts'

export function connectionPath(edge: Edge, from: string, to: string, line = '—') {
  return flowEndpoint(from, edge.fromPart) + connector(edge, line) + flowEndpoint(to, edge.toPart)
}

const connector = (edge: Edge, line = '—') =>
  edge.arrow === 'both' ? ' ↔ ' : edge.arrow === 'none' ? ' ' + line + ' ' : ' → '

// Named flows can have identical labels but lead to different internal parts.
// Resolve their names from the saved path, without reading a live subproject.
export function connectionName(edge: Edge, from?: string, to?: string) {
  const label = edge.label.trim()
  if (!edge.fromPart && !edge.toPart) return label || (from && to ? from + ' → ' + to : 'Connection')
  const path = connectionPath(edge, from ?? 'Component', to ?? 'Component')
  return label ? label + ' · ' + path : path
}

// A saved reference allows 150 characters, a .canvas label 200. Preserve
// both leaf names even when the label or enclosing components are long.
export function edgeTitle(edge: Edge, from?: string, to?: string, limit = 150) {
  const name = connectionName(edge, from, to)
  if (name.length <= limit) return name
  const head = (text: string, size: number) =>
    text
      .slice(0, size)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd()
  if (!edge.fromPart && !edge.toPart) return head(name, limit)
  const a = flowEndpoint(from ?? 'Component', edge.fromPart)
  const b = flowEndpoint(to ?? 'Component', edge.toPart)
  const room = limit - 3
  function tail(text: string, other: string) {
    const size = Math.max(Math.floor(room / 2), room - other.length)
    return text.length <= size ? text : '…' + text.slice(1 - size).replace(/^[\uDC00-\uDFFF]/, '')
  }
  const path = tail(a, b) + connector(edge) + tail(b, a)
  const space = limit - path.length - 4
  return space > 0 && edge.label.trim() ? head(edge.label.trim(), space) + '… · ' + path : path
}

export function reference(board: Board, itemId?: string): Reference | undefined {
  if (!itemId) return { boardId: board.id, title: board.title }
  const n = board.blocks.find((b) => b.id === itemId)
  if (n) return { boardId: board.id, blockId: itemId, title: n.title }
  const edge = board.edges.find((e) => e.id === itemId)
  if (!edge) return
  const name = (id: string) => board.blocks.find((b) => b.id === id)?.title ?? 'Component'
  return {
    boardId: board.id,
    edgeId: edge.id,
    title: edgeTitle(edge, name(edge.from), name(edge.to)),
  }
}

export const itemFor = (r: Reference) => r.blockId ?? r.edgeId
export const refKey = (r: Reference) => r.boardId + '/' + (itemFor(r) ?? '')
export function uniqueRefs(refs: Reference[]) {
  return [...new Map(refs.map((r) => [refKey(r), r])).values()]
}

export type Passage = {
  thread: Thread
  message: Message
  question?: Message
  refs: Reference[]
  decision?: Decision
}
// A T3 turn may contain progress and guidance before the answer. Neither
// steering nor a standalone local decision replaces the original request.
export function questionBefore(t: Thread, at: number) {
  for (let i = at - 1; i >= 0; i--) {
    const m = t.messages[i]
    if (m.role === 'user' && !m.local && !m.steering) return m
  }
}
function passage(t: Thread, at: number, previous: Message | undefined): Passage {
  const message = t.messages[at]
  const question = message.role === 'assistant' ? previous : undefined
  const boardId = message.boardId ?? question?.boardId ?? t.boardId
  const decision = message.decisions?.at(-1)
  const refs = uniqueRefs([
    ...(message.decisions?.flatMap((d) => d.refs) ?? []),
    ...(message.refs ?? []),
    ...(question?.refs ?? []),
    ...(message.proposal?.changes.flatMap((change) => {
      const n = change.after ?? change.before
      if (!n) return []
      const r: Reference =
        'title' in n
          ? { boardId: change.boardId, blockId: n.id, title: n.title }
          : { boardId: change.boardId, edgeId: n.id, title: edgeTitle(n) }
      return [r]
    }) ?? []),
  ])
  if (!refs.length && boardId) refs.push({ boardId, title: 'Canvas' })
  return { thread: t, message, question, refs, decision }
}

export function findPassage(t: Thread | undefined, messageId?: string) {
  if (!t || !t.messages.length) return
  const i = messageId ? t.messages.findIndex((m) => m.id === messageId) : t.messages.length - 1
  return i < 0 ? undefined : passage(t, i, questionBefore(t, i))
}

export type ActivityMark = {
  kind: 'proposal' | 'running' | 'decision' | 'discussion'
  passage: Passage
  count: number
}
export type Evidence = { byItem: Map<string, Passage[]>; marks: Map<string, ActivityMark> }

// Only IDs affect which messages belong on the canvas. Geometry changes
// and new text in an active run must not rescan years of discussion.
function sameIds(a: { id: string }[], b: { id: string }[]) {
  return a === b || (a.length === b.length && a.every((item, i) => item.id === b[i].id))
}
export function createEvidenceSelector() {
  let cache: { board: Board; threads: Thread[]; runs: string[]; evidence: Evidence } | undefined
  return (project: Project, board: Board, jobs: Record<string, Job>) => {
    const runs = Object.keys(jobs)
    if (
      cache &&
      cache.threads === project.threads &&
      cache.board.id === board.id &&
      sameIds(cache.board.blocks, board.blocks) &&
      sameIds(cache.board.edges, board.edges) &&
      runs.length === cache.runs.length &&
      cache.runs.every((id) => Object.hasOwn(jobs, id))
    )
      return cache.evidence
    const evidence = boardEvidence(project, board, jobs)
    cache = { board, threads: project.threads, runs, evidence }
    return evidence
  }
}

// Evidence is a projection of the original messages. Never fabricate links
// by looking for similarly named components. Renaming an item keeps its past.
export function boardEvidence(project: Project, board: Board, jobs: Record<string, Job>): Evidence {
  const byItem = new Map<string, Passage[]>()
  const marks = new Map<string, ActivityMark>()
  const ids = new Set([...board.blocks, ...board.edges].map((n) => n.id))
  const priority = { running: 4, proposal: 3, decision: 2, discussion: 1 }
  const time = (m: Message) => m.finishedAt ?? m.createdAt
  const score = (v: Passage) => v.decision?.createdAt ?? time(v.message)
  for (const thread of project.threads) {
    let previous: Message | undefined
    for (let i = 0; i < thread.messages.length; i++) {
      const p = passage(thread, i, previous),
        m = p.message
      if (m.role === 'user' && !m.local && !m.steering) previous = m
      const refs = p.refs.filter((r) => r.boardId === board.id)
      const job = m.runId ? jobs[m.runId] : undefined
      const primaryChange = m.proposal?.changes.find(
        (c) => c.boardId === board.id && ids.has((c.after ?? c.before)?.id ?? ''),
      )
      const main = (primaryChange?.after ?? primaryChange?.before)?.id
      // One proposal may describe a whole diagram. Preserve every affected
      // object's trace, but only mark the proposal once and any direct subjects.
      const subjects = m.proposal
        ? new Set([...(m.refs ?? []), ...(p.question?.refs ?? [])].map(refKey))
        : undefined
      for (const ref of refs) {
        const item = itemFor(ref) ?? ''
        let rows = byItem.get(item)
        if (!rows) {
          rows = []
          byItem.set(item, rows)
        }
        const decision = m.decisions?.findLast((d) => d.refs.some((r) => refKey(r) === refKey(ref)))
        const entry = { ...p, decision }
        rows.push(entry)
        if ((thread.archived && !decision) || !item || !ids.has(item)) continue
        const kind: ActivityMark['kind'] = job
          ? 'running'
          : m.proposal?.status === 'pending' && main === item
            ? 'proposal'
            : decision
              ? 'decision'
              : 'discussion'
        if (kind === 'discussion' && subjects && main !== item && !subjects.has(refKey(ref))) continue
        const prev = marks.get(item)
        if (
          !prev ||
          priority[kind] > priority[prev.kind] ||
          (priority[kind] === priority[prev.kind] && score(entry) >= score(prev.passage))
        )
          marks.set(item, { kind, passage: entry, count: rows.length })
        else prev.count = rows.length
      }
    }
  }
  for (const rows of byItem.values()) rows.sort((a, b) => time(a.message) - time(b.message))
  return { byItem, marks }
}

export function jobStatus(job: Job) {
  const pending = job.activities.filter((a) => a.state === 'running')
  return (
    ['t3-stop', 't3-request', 't3-network'].map((id) => pending.find((a) => a.id === id)).find(Boolean) ??
    pending.findLast((a) => a.kind !== 'status') ??
    pending.at(-1)
  )
}
