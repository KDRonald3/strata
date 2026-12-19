import { promptImages } from './image-references.ts'
import { connectionName, connectionPath } from './context.ts'
import type { Board, Message, Project, ProjectLink, Thread, Workspace } from './model.ts'
import { same } from './project-integrity.ts'
import type { SearchDocument, SearchResult } from './search.ts'

export type Destination = {
  projectId: string
  projectName: string
  boardId?: string
  itemId?: string
  versionId?: string
  threadId?: string
  messageId?: string
  pinned?: boolean
  decisionLabel?: string
}
export type SearchEntry = SearchDocument &
  Destination & {
    kind: 'message' | 'thread' | 'component' | 'canvas' | 'version'
    source: string
    renamed?: { workingId: string; version: string }
  }
export type Hit = SearchResult<SearchEntry> & { semantic?: boolean; matchedVersion?: string }
export type VectorHit = { id: string; score: number }
export type SearchMetadata = Pick<SearchEntry, 'projectId' | 'kind' | 'versionId' | 'pinned'>

type Target = { boardId: string; blockId?: string; edgeId?: string; title?: string }

function targets(m: Message): Target[] {
  const changes =
    m.proposal?.changes.map((change) => {
      const id = (change.after ?? change.before)?.id
      if (change.kind === 'edge') {
        const edge = change.after ?? change.before
        const title =
          edge?.fromPart || edge?.toPart ? connectionName(edge) : change.after?.label || change.before?.label
        return { boardId: change.boardId, edgeId: id, title }
      }
      return { boardId: change.boardId, blockId: id, title: change.after?.title ?? change.before?.title }
    }) ?? []
  return [...(m.decisions?.flatMap((d) => d.refs) ?? []), ...(m.refs ?? []), ...changes]
}

// A T3 turn may contain progress updates before the final answer. Pair that
// answer with the question in a single pass, even for very long imports.
// A local note contributes only its own references.
function turnPairs(messages: Message[]) {
  const pairs = new Map<Message, Message>()
  const parentQuestions = new Map<string, Message>()
  let question: Message | undefined
  for (const [index, m] of messages.entries()) {
    // A local consultation can sit between progress and a final T3 answer.
    // Neither conversation should inherit the other one's canvas links.
    if (m.consultation?.direction === 'toParent') {
      const { exchangeId } = m.consultation
      if (m.role === 'user') parentQuestions.set(exchangeId, m)
      else {
        const request = parentQuestions.get(exchangeId)
        if (request) {
          pairs.set(m, request)
          pairs.set(request, m)
          parentQuestions.delete(exchangeId)
        }
      }
      continue
    }
    if (m.local) continue
    if (m.steering) {
      // A steer has its own search hit and optional selection. Fall back
      // to the initial request without displacing it for the final answer.
      if (question) pairs.set(m, question)
      continue
    }
    if (m.role === 'user') {
      question = m
      continue
    }
    if (!question) continue
    // A freestanding board entry after a note can be unrelated to the last
    // question. Prefer its explicit board over an inferred component link.
    if (
      messages[index - 1] !== question &&
      !messages[index - 1]?.steering &&
      m.boardId &&
      !m.runId &&
      !m.versionId
    )
      continue
    pairs.set(m, question)
    pairs.set(question, m)
  }
  return pairs
}

// Resolve only actual IDs, never a name shared by two boards or components.
// Older threads can have version and reference data on only one side of a turn.
function messageLinks(project: Project) {
  const snapshot = (boards: Board[], versionId?: string) => ({
    versionId,
    boards: new Map(boards.map((b) => [b.id, b])),
  })
  const draft = snapshot(project.boards)
  const history = project.versions.toReversed().map((v) => snapshot(v.boards, v.id))
  const versions = new Map(history.map((v) => [v.versionId, v]))
  const versionNames = new Map(project.versions.map((v, i) => [v.id, 'v' + (i + 1) + ' ' + v.name]))
  // One lookup table per referenced canvas, shared across the whole history.
  // A label may change while its ID stays put. Keep block and edge IDs separate.
  const labels = new WeakMap<Board, Map<string, string>>()
  function label(board: Board, { blockId, edgeId }: Target) {
    if (!blockId && !edgeId) return board.title
    let names = labels.get(board)
    if (!names) {
      names = new Map()
      for (const block of board.blocks) names.set('b/' + block.id, block.title)
      for (const edge of board.edges) {
        const from = names.get('b/' + edge.from)
        const to = names.get('b/' + edge.to)
        names.set('e/' + edge.id, connectionName(edge, from, to))
      }
      labels.set(board, names)
    }
    return names.get(blockId ? 'b/' + blockId : 'e/' + edgeId)
  }

  function resolve(source: typeof draft, target: Target) {
    const { boardId, blockId, edgeId } = target
    const board = source.boards.get(boardId)
    if (!board || label(board, target) === undefined) return
    return { boardId, itemId: blockId ?? edgeId, versionId: source.versionId }
  }

  return (thread: Thread, m: Message, pair?: Message) => {
    const turn = pair ? [m, pair] : [m]
    const recorded = versions.get(m.versionId) ?? versions.get(pair?.versionId)
    const working = m.fromDraft ?? pair?.fromDraft
    const sources = !recorded ? [draft] : working ? [draft, recorded] : [recorded, draft]
    const links = turn.flatMap(targets)
    const items = links.filter((r) => r.blockId || r.edgeId)
    const boards = new Set([...links.map((r) => r.boardId), m.boardId, pair?.boardId, thread.boardId])
    const keywords = new Set([thread.title])
    if (m.consultation) keywords.add(m.consultation.projectName).add(m.consultation.threadTitle)
    for (const { consultation } of m.activities ?? [])
      if (consultation) keywords.add(consultation.projectName).add(consultation.threadTitle)
    const address = (r: Target) => r.boardId + '/' + (r.blockId ?? r.edgeId ?? '')
    const saved = m.decisions?.length
      ? new Map(m.decisions.flatMap((d) => d.refs.map((ref) => [address(ref), new Set<string>()] as const)))
      : undefined
    for (const { comparison } of turn)
      if (comparison) {
        for (const versionId of [comparison.from, comparison.to]) {
          const name = versionNames.get(versionId)
          if (name) keywords.add(name)
        }
      }
    // Find the original discussion using either the recorded name or today's
    // name. Keep its original wording, version and destination intact.
    for (const ref of links) {
      if (ref.title) keywords.add(ref.title)
      const board = draft.boards.get(ref.boardId)
      const current = board && label(board, ref)
      if (current) keywords.add(current)
      const subjects = saved?.get(address(ref))
      if (subjects) {
        // Keep the current label first for the result shown to the reader.
        if (current) subjects.add(current)
        if (ref.title) subjects.add(ref.title)
      }
    }

    function destination() {
      for (const item of items) {
        for (const source of sources) {
          const entry = resolve(source, item)
          if (entry) return entry
        }
      }
      // Removed items can survive in a snapshot even if a message predates
      // version tracking. Prefer the newest exact ID over a guessed focus.
      for (const item of items) {
        for (const version of history) {
          const entry = resolve(version, item)
          if (entry) return entry
        }
      }
      for (const boardId of boards) {
        if (!boardId) continue
        const source =
          sources.find((s) => s.boards.has(boardId)) ?? history.find((s) => s.boards.has(boardId))
        if (source) return { boardId, versionId: source.versionId }
      }
      return { versionId: sources[0].versionId }
    }
    const decisionSubjects =
      saved &&
      m.decisions?.flatMap(({ id, quote, refs }) =>
        refs.map((ref, refIndex) => ({ id, quote, refIndex, labels: [...saved.get(address(ref))!] })),
      )
    const name = decisionSubjects?.[0]?.labels[0]
    const decisionLabel =
      m.decisions && m.decisions.length > 1 ? m.decisions.length + ' decisions' : name && 'Decision · ' + name
    return {
      ...destination(),
      keywords: [...keywords],
      ...(decisionSubjects && { decisionSubjects, decisionLabel }),
    }
  }
}

type ThreadEntries = WeakMap<Thread, SearchEntry[]>
type CachedProject = { project: Project; threads: ThreadEntries; entries: SearchEntry[] }

// A reply can refer to an item by either its saved name or today's label.
// Body text and geometry never change that resolution. Endpoint IDs matter
// because unnamed connections get a label from the names of both endpoints.
function sameLabels(a: Board, b: Board) {
  return (
    a === b ||
    (a.id === b.id &&
      a.title === b.title &&
      a.blocks.length === b.blocks.length &&
      a.edges.length === b.edges.length &&
      a.blocks.every(({ id, title }, i) => id === b.blocks[i].id && title === b.blocks[i].title) &&
      a.edges.every(({ id, from, to, label, arrow, fromPart, toPart }, i) => {
        const next = b.edges[i]
        return (
          id === next.id &&
          from === next.from &&
          to === next.to &&
          label === next.label &&
          same(fromPart, next.fromPart) &&
          same(toPart, next.toPart) &&
          ((!fromPart && !toPart) || arrow === next.arrow)
        )
      }))
  )
}

// The browser worker receives immutable deltas. Reuse message destinations
// only while the referenced names, versions and thread contents still agree.
export function cachedProjectEntries(project: Project, previous?: CachedProject): CachedProject {
  const old = previous?.project
  if (
    previous &&
    old &&
    old.id === project.id &&
    old.name === project.name &&
    old.versions === project.versions
  ) {
    if (old.boards === project.boards && old.threads === project.threads) return previous
    if (
      old.boards.length === project.boards.length &&
      old.boards.every((board, i) => sameLabels(board, project.boards[i]))
    ) {
      return { project, threads: previous.threads, entries: collectEntries(project, previous.threads) }
    }
  }
  const threads = new WeakMap<Thread, SearchEntry[]>()
  return { project, threads, entries: collectEntries(project, threads) }
}

export function projectEntries(project: Project) {
  return collectEntries(project)
}

function collectEntries(project: Project, cache?: ThreadEntries) {
  const docs: SearchEntry[] = []
  function add(entry: Omit<SearchEntry, 'projectId' | 'projectName'>) {
    const doc: SearchEntry = {
      ...entry,
      id: project.id + '/' + entry.id,
      projectId: project.id,
      projectName: project.name,
    }
    docs.push(doc)
    return doc
  }
  const links = messageLinks(project)
  for (const t of project.threads) {
    const known = cache?.get(t)
    if (known) {
      for (const entry of known) docs.push(entry)
      continue
    }
    const start = docs.length
    const latest = t.messages.at(-1)
    add({
      kind: 'thread',
      threadId: t.id,
      id: 't/' + t.id,
      title: t.title,
      body: (
        latest?.text ||
        latest?.citations?.find((c) => c.comment)?.comment ||
        (latest && promptImages(latest)[0]?.name) ||
        ''
      ).slice(0, 180),
      source: t.archived ? 'Archived thread' : 'Thread',
      updatedAt: t.updatedAt,
    })
    const pairs = turnPairs(t.messages)
    for (const m of t.messages) {
      const body = [
        m.text,
        // Keep the original prompt offsets. Group each comment with its own
        // passage so a reply without a general prompt still has a preview.
        m.citations
          ?.map(({ quote, comment }) => (comment ? comment + '\n' : '') + '“' + quote + '”')
          .join('\n'),
        promptImages(m)
          .map((image) => image.name)
          .join('\n'),
        m.proposal?.title,
        m.proposal?.reason,
        m.edit?.title,
        m.edit?.reason,
        m.edit?.error,
        // A consultation's detail is part of the conversation. Keep other
        // tool output and command logs out of search and the embedding index.
        m.activities
          ?.map((a) => (a.consultation && a.detail ? a.title + '\n' + a.detail : a.title))
          .join(' '),
      ]
        .filter(Boolean)
        .join('\n')
      if (!body) continue
      const incoming = m.consultation?.direction === (m.role === 'user' ? 'fromChild' : 'toParent')
      add({
        kind: 'message',
        threadId: t.id,
        messageId: m.id,
        id: 'm/' + t.id + '/' + m.id,
        title: incoming ? m.consultation!.projectName : m.role === 'user' ? 'You' : 'Assistant',
        body,
        source: t.title,
        ...links(t, m, pairs.get(m)),
        updatedAt: m.finishedAt ?? m.createdAt,
        pinned: !!m.decisions?.length || m.pinned,
      })
    }
    cache?.set(t, docs.slice(start))
  }
  // A move or a style edit doesn't warrant another search hit. Keep separate
  // objects distinct, even when two items happen to have identical text.
  const seen = new Set<string>()
  const workingTitles = new Map<string, string>()
  function design(boards: Board[], versionId?: string, version?: string) {
    let pins: Map<string, string> | undefined
    let routes: Set<string> | undefined
    for (const b of boards) {
      if (!versionId)
        add({
          kind: 'canvas',
          boardId: b.id,
          id: 'c/' + b.id,
          title: b.title,
          body: b.blocks
            .filter((n) => n.kind !== 'drawing')
            .map((n) => n.title)
            .join(', '),
          source: 'Canvas',
        })
      function item(
        itemId: string,
        kind: string,
        title: string,
        body: string,
        endpoints?: string[],
        link?: ProjectLink,
      ) {
        // Use only the text recorded on the pin. Editing or renaming the
        // child must never rewrite the parent's historical search results.
        const label = link && link.projectName + ' v' + link.versionNumber
        if (link && label) {
          const pin = label + ' · ' + link.versionName
          if (versionId) (pins ??= new Map()).set(pin, label)
          body = body ? pin + '\n' + body : pin
        }
        const key = JSON.stringify([
          b.id,
          itemId,
          kind,
          title,
          body,
          link ? [link.projectId, link.versionId] : endpoints,
        ])
        if (seen.has(key)) return
        seen.add(key)
        const id = (endpoints ? 'e/' : 'b/') + b.id + '/' + itemId
        if (!versionId) workingTitles.set(id, title)
        const current = workingTitles.get(id)
        const renamed = version && current && current !== title && (!endpoints || title !== 'Connection')
        add({
          kind: 'component',
          id: versionId ? 'v/' + versionId + '/' + id : id,
          ...(renamed && { renamed: { workingId: project.id + '/' + id, version } }),
          boardId: b.id,
          itemId,
          versionId,
          title,
          body,
          ...(label && { componentVersions: [label] }),
          source: version ? version + ' · ' + b.title : b.title,
          keywords: version ? [b.title, kind, version] : [b.title, kind],
        })
      }
      const names = new Map(b.blocks.map((n) => [n.id, n.title]))
      for (const n of b.blocks)
        if (n.kind !== 'drawing') item(n.id, n.kind, n.title, n.body, undefined, n.projectLink)
      for (const e of b.edges) {
        const from = names.get(e.from) ?? 'Component'
        const to = names.get(e.to) ?? 'Component'
        const body = connectionPath(e, from, to)
        const ids = [e.from, e.to]
        if (e.fromPart || e.toPart) {
          if (versionId) (routes ??= new Set()).add(connectionName(e, from, to))
          for (const path of [e.fromPart, e.toPart])
            ids.push(path?.map((step) => step.boardId + '/' + step.blockId).join('/') ?? '')
        }
        item(e.id, 'Connection', e.label.trim() || 'Connection', body, ids)
      }
    }
    return { pins, routes }
  }
  design(project.boards)
  for (let i = project.versions.length - 1; i >= 0; i--) {
    const v = project.versions[i]
    const label = 'v' + (i + 1)
    const snapshot = add({
      kind: 'version',
      versionId: v.id,
      id: 'v/' + v.id,
      title: label + ' ' + v.name,
      body: v.note,
      source: 'Version history',
      updatedAt: v.createdAt,
    })
    const { pins, routes } = design(v.boards, v.id, label)
    // Several saved designs can reuse the same component unchanged. Keep
    // each parent version discoverable even when the item hit is deduplicated.
    if (pins || routes)
      snapshot.body = [v.note, ...(pins?.keys() ?? []), ...(routes ?? [])].filter(Boolean).join('\n')
    if (pins) snapshot.componentVersions = [...pins.values()]
  }
  return docs
}

// JavaScript string offsets also identify the passage in the search result.
// Avoid separating a surrogate pair even in a long unbroken code listing.
function cut(text: string, end: number) {
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end
}

function* passageOffsets(body: string) {
  let start = 0
  do {
    const piece = body.slice(start, cut(body, start + 900))
    const paragraph = piece.lastIndexOf('\n\n')
    const boundary = paragraph >= 240 ? paragraph : piece.lastIndexOf('. ')
    const natural = piece.length > 450 && boundary >= 240
    const end = start + (natural ? boundary + 1 : piece.length)
    yield { start, end }
    if (end === body.length) return
    if (natural) start = end
    else {
      // Overlap by about 120 characters and prefer starting at a whole word.
      const overlap = cut(body, end - 120)
      const gap = body.slice(overlap, end).search(/\s/)
      start = gap < 0 ? overlap : overlap + gap
    }
    while (start < body.length && /\s/.test(body[start])) start++
  } while (start < body.length)
}

export function embeddingDocuments(workspace: Workspace) {
  // Long discussions are indexed by passage. Both the passages and the lexical
  // hit lead back to the same message, so the list never repeats an answer.
  return workspace.projects
    .flatMap(projectEntries)
    .filter((d) => d.kind !== 'thread' && d.kind !== 'canvas')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .flatMap((doc) => {
      const prefix =
        doc.kind === 'message' ? [doc.source, ...(doc.keywords?.slice(1) ?? [])].join(' ') : doc.title
      // Keep passage offsets aligned with the original text, and leave room
      // for that text when the turn refers to many design elements.
      const body = doc.body.trimEnd()
      const passages = []
      const { projectId, kind, pinned, versionId } = doc
      const metadata: SearchMetadata = { projectId, kind, pinned, versionId }
      const heading = prefix.slice(0, cut(prefix, 512)) + '\n'
      for (const { start, end } of passageOffsets(body)) {
        passages.push({
          id: doc.id + '#' + start,
          metadata,
          text: heading + body.slice(start, end).trimEnd(),
        })
      }
      return passages
    })
}

// Weighted rank fusion keeps exact matches predictable while adding messages
// without a single shared word. Never dilute a user's quoted search.
export function combineResults(
  lexical: Hit[],
  vectors: VectorHit[],
  byId: Map<string, SearchEntry>,
  filter: (doc: SearchEntry) => boolean,
  query: string,
  partial = false,
): Hit[] {
  if (!vectors.length || !query.trim() || /["“”]/.test(query)) return lexical
  const hits = new Map<string, Hit>()
  const top = lexical[0]?.score || 1
  lexical.forEach((h, i) => {
    const exact = h.doc.title.toLowerCase() === query.toLowerCase().trim()
    // A saved link still counts when none of the words in its quote match
    // the item's name closely enough to earn a high embedding score.
    const direct = exact || h.directVersion ? 1 : h.directDecision ? 0.5 : 0
    hits.set(h.doc.id, { ...h, score: direct + (h.score / top) * 0.69 + 0.18 / (1 + i * 0.25) })
  })
  let rank = 0,
    best = 0
  const seen = new Set<string>()
  for (const { id, score } of vectors) {
    const [key, off] = id.split('#')
    const doc = byId.get(key)
    if (!doc || seen.has(key) || !filter(doc) || score < 0.44) continue
    seen.add(key)
    best = Math.max(best, score)
    const bonus = Math.min(0.56, (score - 0.4) * 1.55) + 0.25 / (1 + rank++ * 0.25)
    const found = hits.get(key)
    // The model indexes recent messages first. Let a partial index introduce
    // related passages, but do not boost newer lexical matches over older
    // ones just because those older passages are still in the queue.
    if (found && !partial) found.score += bonus
    if (score < Math.max(0.59, best - 0.16) || rank > 15) continue
    const start = Number(off) || 0
    // An incidental match on a thread title or a component name should not
    // hide the relevant paragraph deep in the reply.
    if (found && (found.decision || !start || found.snippetRanges.length)) continue
    const end = cut(doc.body, start + 180)
    const s = doc.body.slice(start, end).replace(/\s+/g, ' ')
    const snippet = (start ? '…' : '') + s + (end < doc.body.length ? '…' : '')
    if (found) {
      found.snippet = snippet
      found.semantic = true
      continue
    }
    hits.set(key, {
      doc,
      score: bonus,
      snippet,
      titleRanges: [],
      snippetRanges: [],
      semantic: true,
    })
  }
  return [...hits.values()].sort((a, b) => b.score - a.score)
}
