import { original, produce } from 'immer'
import { z } from 'zod'
import {
  activitySchema,
  citationsSchema,
  decisionSchema,
  id,
  imageCount,
  messageSchema,
  proposalSchema,
  referenceSchema,
  threadSchema,
  title,
  type Job,
  type Message,
  type Project,
  type Reference,
  type Thread,
  type Workspace,
} from './model.ts'
import { sameExcept } from './board-save.ts'
import { hasWords } from './citation-text.ts'
import { uniqueRefs } from './context.ts'

// A local decision is one user message. A request also adds an empty reply.
// Edits to existing messages can only set a pin or add/remove a decision.
function submission([user, reply]: Message[]) {
  if (!user || user.role !== 'user' || user.runId || user.steering) return false
  if (!reply) return user.local === true && user.mode === 'decision'
  return (
    reply.role === 'assistant' &&
    !reply.steering &&
    !!reply.runId &&
    !reply.text &&
    !reply.stopped &&
    !reply.error &&
    !reply.proposal &&
    !reply.edit &&
    !reply.citations?.length &&
    !reply.images?.length &&
    reply.finishedAt === undefined &&
    reply.id !== user.id
  )
}
const messages = z.array(messageSchema.strict()).max(2)
export const threadUpdateSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('create'),
    thread: threadSchema
      .extend({ messages: messages.refine((items) => !items.length || submission(items)) })
      .strict(),
  }),
  z.strictObject({
    kind: z.literal('append'),
    id,
    after: id.nullable(),
    title,
    updatedAt: z.number(),
    messages: messages.refine(submission),
  }),
  z.strictObject({ kind: z.literal('pin'), id, messageId: id, pinned: z.boolean() }),
  z.strictObject({ kind: z.literal('keep'), id, messageId: id, decision: decisionSchema.strict() }),
  z.strictObject({ kind: z.literal('remove'), id, messageId: id, decisionId: id }),
])
type Update = z.infer<typeof threadUpdateSchema>

// A second changed record, insertion, deletion or reorder disqualifies a
// single-record update. Compare references without reading message text.
function changedIndex<T>(before: T[], next: T[]) {
  if (before.length !== next.length) return -1
  let index = -1
  for (let i = 0; i < before.length; i++) {
    if (before[i] === next[i]) continue
    if (index >= 0) return -1
    index = i
  }
  return index
}

function annotation(id: string, before: Message, next: Message): Update | undefined {
  const messageId = before.id
  if (typeof next.pinned === 'boolean' && sameExcept(before, next, 'pinned'))
    return { kind: 'pin', id, messageId, pinned: next.pinned }
  if (!next.decisions || !sameExcept(before, next, 'decisions')) return
  const old = before.decisions ?? []
  const items = next.decisions
  if (items.length === old.length + 1 && old.every((d, i) => d === items[i]))
    return { kind: 'keep', id, messageId, decision: items.at(-1)! }
  if (items.length === old.length - 1) {
    const removed = old.findIndex((d, i) => d !== items[i])
    if (items.every((d, i) => d === old[i < removed ? i : i + 1]))
      return { kind: 'remove', id, messageId, decisionId: old[removed].id }
  }
}

function messageEdit(before: Thread, next: Thread): Update | undefined {
  const old = before.messages
  const items = next.messages
  if (old.length === items.length) {
    if (!sameExcept(before, next, 'messages')) return
    const i = changedIndex(old, items)
    return i < 0 ? undefined : annotation(before.id, old[i], items[i])
  }
  if (
    items.length < old.length ||
    items.length > old.length + 2 ||
    !sameExcept(before, next, 'messages', 'title', 'updatedAt') ||
    (old.length && before.title !== next.title) ||
    old.some((m, i) => m !== items[i])
  )
    return
  const messages = items.slice(old.length)
  if (!submission(messages)) return
  return {
    kind: 'append',
    id: before.id,
    after: old.at(-1)?.id ?? null,
    title: next.title,
    updatedAt: next.updatedAt,
    messages,
  }
}

function threadEdit(before: Project, next: Project): Update | undefined {
  const old = before.threads
  const items = next.threads
  if (items.length === old.length + 1) {
    const thread = items[0]
    if (
      thread.messages.length <= 2 &&
      (!thread.messages.length || submission(thread.messages)) &&
      old.every((t, i) => t === items[i + 1])
    )
      return { kind: 'create', thread }
  }
  const i = changedIndex(old, items)
  return i < 0 ? undefined : messageEdit(old[i], items[i])
}

// Immer keeps the identity of untouched records. Reordered or mixed edits
// always use the existing full save and its usual revision checks.
export function threadSave(saved: Workspace | undefined, next: Workspace) {
  if (!saved || !sameExcept(saved, next, 'projects')) return
  const i = changedIndex(saved.projects, next.projects)
  if (i < 0) return
  const before = saved.projects[i]
  const project = next.projects[i]
  if (!sameExcept(before, project, 'threads')) return
  const thread = threadEdit(before, project)
  if (thread) return { projectId: project.id, thread }
}

export function applyThreadUpdate(workspace: Workspace, projectId: string, update: Update) {
  return produce(workspace, (draft) => {
    const project = draft.projects.find((p) => p.id === projectId)
    if (!project) throw new Error('Project not found.')
    if (update.kind === 'create') {
      if (project.threads.some((t) => t.id === update.thread.id)) throw new Error('Duplicate thread.')
      project.threads.unshift(update.thread)
      return
    }
    const thread = project.threads.find((t) => t.id === update.id)
    if (!thread) throw new Error('Thread not found.')
    // Scanning a draft would allocate a proxy per message in a long thread.
    const prior = original(thread)!.messages
    if (update.kind === 'append') {
      if ((prior.at(-1)?.id ?? null) !== update.after || (prior.length && thread.title !== update.title))
        throw new Error('The discussion changed.')
      if (update.messages.some((m) => prior.some((old) => old.id === m.id)))
        throw new Error('Duplicate message.')
      thread.title = update.title
      thread.updatedAt = update.updatedAt
      thread.messages.push(...update.messages)
      return
    }
    const m = thread.messages[prior.findIndex((m) => m.id === update.messageId)]
    if (!m) throw new Error('Message not found.')
    if (update.kind === 'pin') m.pinned = update.pinned
    if (update.kind === 'keep') {
      if (m.decisions?.some((d) => d.id === update.decision.id)) throw new Error('Duplicate decision.')
      ;(m.decisions ??= []).push(update.decision)
    }
    if (update.kind === 'remove') {
      const index = m.decisions?.findIndex((d) => d.id === update.decisionId)
      if (index === undefined || index < 0) throw new Error('Decision not found.')
      m.decisions!.splice(index, 1)
    }
  })
}

// Only guidance acknowledged by T3 can arrive with a terminal run. It
// cannot supply a new run ID, access level, consultation or canvas edit.
const steer = z
  .strictObject({
    id,
    role: z.literal('user'),
    steering: z.literal(true),
    text: z.string().max(100000),
    refs: z.array(referenceSchema).max(32),
    citations: citationsSchema.optional(),
    createdAt: z.number(),
    boardId: id,
    versionId: id.optional(),
    fromDraft: z.boolean(),
  })
  .refine((m) => hasWords(m) && !imageCount(m))

// The terminal event already contains the entire job. An explicit commit
// timestamp lets another viewer apply exactly the same result without
// sending the text, command output or proposal a second time.
export const completedJobSchema = z.object({
  id,
  projectId: id,
  threadId: id,
  createdAt: z.number(),
  state: z.enum(['completed', 'failed', 'stopped']),
  text: messageSchema.shape.text,
  model: z.string().optional(),
  activities: z.array(activitySchema),
  steers: z
    .array(steer)
    .refine((items) => new Set(items.map((m) => m.id)).size === items.length)
    .optional(),
  proposal: proposalSchema.optional(),
  edit: messageSchema.shape.edit,
  error: z.string().optional(),
})
export function applyJobResult(workspace: Workspace, job: Job, finishedAt: number, editedRefs?: Reference[]) {
  if (job.state === 'running') return workspace
  return produce(workspace, (draft) => {
    const thread = draft.projects
      .find((p) => p.id === job.projectId)
      ?.threads.find((t) => t.id === job.threadId)
    if (!thread) return
    const prior = original(thread)!.messages
    const index = prior.findLastIndex((m) => m.role === 'assistant' && m.runId === job.id)
    if (index < 0 || prior[index].finishedAt !== undefined) return
    const m = thread.messages[index]
    m.text = job.text
    if (job.model) m.model = job.model
    if (job.proposal) m.proposal = job.proposal
    if (job.edit) {
      m.edit = job.edit
      if (job.edit.status === 'applied') {
        if (editedRefs?.length) m.refs = editedRefs
        if (job.edit.versionId) {
          m.versionId = job.edit.versionId
          m.fromDraft = false
        } else m.fromDraft = true
        if (job.edit.appliedProposals?.length) {
          const ids = new Set(job.edit.appliedProposals)
          original(thread)!.messages.forEach(({ id, proposal }, i) => {
            if (ids.has(id) && proposal?.status === 'pending') thread.messages[i].proposal!.status = 'applied'
          })
        }
      }
    }
    m.activities = job.activities
    if (job.error) m.error = job.error
    if (job.state === 'stopped') m.stopped = true
    m.finishedAt = finishedAt
    thread.updatedAt = Math.max(thread.updatedAt, m.finishedAt)
    if (job.steers?.length) {
      // Keep the original request and its placeholder adjacent through
      // validation. Insert delivered guidance only after applying receipts.
      const ids = new Set(prior.map((m) => m.id))
      const messages = job.steers.filter((row) => {
        if (ids.has(row.id)) return false
        ids.add(row.id)
        return true
      })
      const refs = messages.flatMap((row) => row.refs ?? [])
      if (refs.length) m.refs = uniqueRefs([...(m.refs ?? []), ...(prior[index - 1]?.refs ?? []), ...refs])
      thread.messages.splice(index, 0, ...messages)
    }
  })
}
