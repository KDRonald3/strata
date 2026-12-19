import { imageCount, promptImages, type Message, type Thread } from '../src/lib/model.ts'
import { questionBefore } from '../src/lib/context.ts'
import {
  citationRecord,
  imageRecord,
  imageOnlyRequest,
  inquiryRecord,
  requestWithReplies,
  steeringRecord,
} from './t3-runner.ts'
import { referenceLine } from './version-context.ts'

const day = 86_400_000
const at = (m: Message) => m.finishedAt ?? m.createdAt
const key = (m: Message, rows = '') =>
  m.role +
  '\0' +
  rows +
  '\0' +
  ((rows && m.citations ? requestWithReplies(m.text, m.citations) : m.text).trim() ||
    (imageCount(m) ? imageOnlyRequest : ''))

// T3 imports use stable item IDs. A turn sent in Strata starts with local IDs
// so its proposal, decisions and deep links can survive the first refresh.
function matchMessages(local: Message[], remote: Message[], citationRows?: ReadonlyMap<string, string>) {
  const byId = new Map(local.map((m, i) => [m.remoteId ?? m.id, i]))
  const matches = remote.map((m) => byId.get(m.id))
  const positions = new Map<number, number>()
  matches.forEach((index, i) => {
    if (index !== undefined) positions.set(index, i)
  })
  const candidates = new Map<string, { sent: number[]; received: number[] }>()
  local.forEach((m, i) => {
    // Only the parent receives a T3 turn. A copy in the child can have
    // exactly the same question and answer as a separate, native exchange.
    if (
      positions.has(i) ||
      m.local ||
      m.remoteId ||
      m.error ||
      m.stopped ||
      m.consultation?.direction === 'toParent'
    )
      return
    // Imported messages and examples can share words with a fresh turn, but
    // their identities are already known even when absent from a remote page.
    if (m.steering) {
      // A concurrent follow-up can have the same text as a steer. Only the
      // opaque receipt on the original guidance can distinguish them.
      if (!citationRows) return
    } else if (!m.mode && !m.runId && !m.consultation && !(m.role === 'user' && local[i + 1]?.runId)) return
    // Two "Why?" messages can refer to entirely different answers. Match
    // their selected passages before falling back to time and position.
    const images = promptImages(m)
    const rows =
      citationRows &&
      [
        ...(m.citations ?? []).map(citationRecord),
        ...(images.length ? [imageRecord(images, m.citations)] : []),
        ...(m.consultation ? [inquiryRecord(m.consultation)] : []),
        ...(m.steering ? [steeringRecord(m)] : []),
      ]
        .map(referenceLine)
        .join('\n')
    const k = key(m, rows)
    const indices = candidates.get(k)
    if (indices) indices.sent.push(i)
    else candidates.set(k, { sent: [i], received: [] })
  })

  // Reconcile only turns without stable remote IDs. Pair repeated phrases
  // in order. If one side has extra copies (a retry or another T3 turn),
  // prefer the closer timestamp. Each position is consumed at most once.
  let inquiry: string | undefined
  remote.forEach((m, i) => {
    const rows = citationRows?.get(m.id)
    // The opaque inquiry key also distinguishes identical answers, even
    // when the parent emitted progress updates before its final response.
    if (m.role === 'user') inquiry = rows?.split('\n').find((line) => line.startsWith('{"inquiryKey":'))
    if (matches[i] === undefined) candidates.get(key(m, m.role === 'user' ? rows : inquiry))?.received.push(i)
  })
  for (const { sent, received } of candidates.values()) {
    while (sent.length && received.length) {
      const i = sent.at(-1)!,
        j = received.at(-1)!
      const delta = at(local[i]) - remote[j].createdAt
      if (
        delta >= day ||
        (sent.length > received.length &&
          Math.abs(at(local[sent.at(-2)!]) - remote[j].createdAt) < Math.abs(delta))
      ) {
        sent.pop()
      } else if (
        delta <= -day ||
        (received.length > sent.length &&
          Math.abs(at(local[i]) - remote[received.at(-2)!].createdAt) <= Math.abs(delta))
      ) {
        received.pop()
      } else {
        matches[j] = i
        positions.set(i, j)
        sent.pop()
        received.pop()
      }
    }
  }
  return { matches, positions }
}

export function refreshTranscript(
  current: Thread,
  incoming: Thread,
  citationRows?: ReadonlyMap<string, string>,
): Thread {
  const local = current.messages
  const { matches, positions } = matchMessages(local, incoming.messages, citationRows)
  const messages: Message[] = []
  function append(i: number, remote?: Message) {
    let m = local[i]
    if (remote) {
      if ((m.remoteId ?? m.id) !== remote.id) m = { ...m, remoteId: remote.id }
      // A decision may have been kept before the imported reply finished.
      // Allow streaming text to grow without losing the original passage.
      // Keep Strata's own structured answers even if T3 presents a summary.
      if (
        !m.runId &&
        !m.local &&
        !m.steering &&
        !m.consultation &&
        !m.citations?.length &&
        !m.images?.length &&
        remote.text !== m.text &&
        (!m.decisions?.length || remote.text.includes(m.text))
      ) {
        m = { ...m, text: remote.text }
      }
    }
    // A local answer normally inherits references from the question next to
    // it. Imported progress messages can now separate the two.
    const prior = local[i - 1]
    const question = prior?.steering && m.runId ? questionBefore(current, i) : prior
    if (
      m.runId &&
      !m.refs?.length &&
      question?.role === 'user' &&
      !question.local &&
      question.refs?.length &&
      question.id !== messages.at(-1)?.id
    ) {
      m = { ...m, refs: question.refs }
    }
    messages.push(m)
  }

  // Message positions in T3 are authoritative. Local answer timestamps come
  // from placeholders created before any progress messages. Use timestamps
  // only to interleave new items with local notes and unreported turns.
  let next = 0
  for (const [i, m] of incoming.messages.entries()) {
    const index = matches[i]
    while (next < local.length) {
      const position = positions.get(next)
      if (position !== undefined) {
        // Keep local notes after their preceding turn, even when an older
        // refresh put a status update on the wrong side of that turn.
        if (position >= i) break
      } else {
        if (index === undefined && at(local[next]) > m.createdAt) {
          // Keep a local question and its parent reply together even when
          // a native update arrived while the parent was answering.
          const previous = messages.at(-1)
          const reply = local[next]
          if (
            reply.role !== 'assistant' ||
            reply.consultation?.direction !== 'toParent' ||
            previous?.role !== 'user' ||
            previous.consultation?.exchangeId !== reply.consultation.exchangeId
          )
            break
        }
        append(next)
      }
      next++
    }
    if (index !== undefined) append(index, m)
    else messages.push(m)
  }
  for (; next < local.length; next++) if (!positions.has(next)) append(next)
  return {
    ...current,
    messages,
    updatedAt: Math.max(current.updatedAt, incoming.updatedAt),
    ...(current.archived ? { archived: false } : {}),
  }
}
