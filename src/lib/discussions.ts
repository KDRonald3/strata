import type { Decision, Message, Project, Thread } from './model'
import { itemFor, reference } from './context'
import { SearchIndex, type SearchResult } from './search'

export type DiscussionFilter = 'All' | 'Decisions' | 'Proposals'
type Entry = {
  t: Thread
  source?: Message
  decision?: Decision
  at: number
}

// Keep each saved passage and proposal independently addressable, even if
// several were recorded on the same answer or in a single long discussion.
export function discussionEntries(p: Project, filter: DiscussionFilter) {
  const entries: Entry[] = []
  for (const t of p.threads) {
    if (t.archived && filter !== 'Decisions') continue
    if (filter === 'All') {
      entries.push({ t, source: t.messages.at(-1), at: t.updatedAt })
      continue
    }
    for (const source of t.messages) {
      if (filter === 'Decisions') {
        for (const decision of source.decisions ?? [])
          entries.push({ t, source, decision, at: decision.createdAt })
      } else if (source.proposal) {
        entries.push({ t, source, at: source.finishedAt ?? source.createdAt })
      }
    }
  }
  return entries.sort((a, b) => b.at - a.at)
}

export function decisionTarget(decision: Decision) {
  const r = decision.refs[0]
  return { boardId: r.boardId, itemId: itemFor(r), decisionId: decision.id, inline: true }
}

// The global index returns a single row per message. Only on opening that row
// do we need to distinguish excerpts saved against different components.
export function matchingDecision(
  project: Project,
  message: Message,
  query: string,
  match?: SearchResult['decision'],
) {
  const decisions = message.decisions
  if (match) {
    const kept = decisions?.find((d) => d.id === match.id)
    const ref = kept?.refs[match.refIndex]
    if (ref) return { boardId: ref.boardId, itemId: itemFor(ref), decisionId: match.id }
  }
  if (!query.trim() || !decisions || decisions.length < 2) return
  const boards = new Map(project.boards.map((b) => [b.id, b]))
  const choices = decisions.map((decision) => {
    const names = new Set<string>()
    for (const r of decision.refs) {
      names.add(r.title)
      const board = boards.get(r.boardId)
      const current = board && reference(board, itemFor(r))
      if (current) names.add(current.title)
    }
    return { id: decision.id, title: '', body: decision.quote, keywords: [...names], decision }
  })
  const [hit, other] = new SearchIndex(choices).search(query, { limit: 2 })
  // If more than one quote fits, show the matching text in the full reply.
  if (!hit || other) return
  const { boardId, itemId, decisionId } = decisionTarget(hit.doc.decision)
  return { boardId, itemId, decisionId }
}
