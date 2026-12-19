import { createHash } from 'node:crypto'
import { z } from 'zod'
import { hasPrompt, promptText } from '../src/lib/citation-text.ts'
import type { QueuedMessage } from '../src/lib/follow-ups.ts'
import { sameDesign } from '../src/lib/merge.ts'
import {
  citationsSchema,
  comparisonSchema,
  id,
  imageAssetsSchema,
  linkedImageError,
  maxPromptImages,
  promptImages,
  referenceSchema,
  uid,
  type Job,
  type Message,
  type Project,
} from '../src/lib/model.ts'
import { allowedModes, targetSchema, type T3Status, type T3Target } from '../src/lib/remote.ts'
import { sameTarget } from '../src/lib/target.ts'
import type { Runs } from './runs.ts'
import type { Storage } from './storage.ts'
import type { NativeRoute } from './t3-runner.ts'

const key = z.string().min(1).max(500)
const address = z.strictObject({ id, projectId: id, threadId: id })
const fields = {
  ...address.shape,
  runId: id,
  boardId: id,
  viaEnvironmentId: key.optional(),
  target: targetSchema,
  boundThreadId: key.nullable(),
  text: z.string().max(100000),
  refs: z.array(referenceSchema).max(32),
  citations: citationsSchema.optional(),
  images: imageAssetsSchema.optional(),
  comparison: comparisonSchema.optional(),
}
const submission = z.discriminatedUnion('action', [
  z.strictObject({ ...fields, action: z.literal('steer') }),
  z.strictObject({
    ...fields,
    action: z.literal('queue'),
    mode: z.enum(['ask', 'design', 'delegate', 'edit']),
    canvasAccess: id.optional(),
    delegate: z.boolean().optional(),
  }),
])
type Input = z.infer<typeof submission>
type QueueInput = Extract<Input, { action: 'queue' }>
type Receipt = { digest: string; result: Promise<void> }
type Route = {
  projectId: string
  threadId: string
  via?: string
  target: T3Target
  bound?: string
  native?: NativeRoute
  receipts: Map<string, Receipt>
}
type Pending = { visible: QueuedMessage; after?: string; input?: QueueInput }
const unavailable = 'The original turn is no longer active. Check the discussion before sending.'
const changed = 'The T3 destination changed. Check the discussion and computer before sending.'
const interrupted = 'Strata restarted. Check the previous turn before sending.'

function validateContext(project: Project, input: Input) {
  if (!project.boards.some((board) => board.id === input.boardId))
    throw new Error('The selected canvas is no longer available.')
  for (const ref of input.refs) {
    const board = project.boards.find((b) => b.id === ref.boardId)
    if (
      !board ||
      (ref.blockId && !board.blocks.some((n) => n.id === ref.blockId)) ||
      (ref.edgeId && !board.edges.some((e) => e.id === ref.edgeId))
    )
      throw new Error('A referenced item was removed. Check the message before sending.')
  }
  if (
    input.comparison &&
    ![input.comparison.from, input.comparison.to].every((version) =>
      project.versions.some((v) => v.id === version),
    )
  )
    throw new Error('The selected comparison is no longer available.')
  for (const c of input.citations ?? []) {
    if (
      !project.threads
        .find((t) => t.id === c.threadId)
        ?.messages.some((m) => m.id === c.messageId && m.role === 'assistant')
    )
      throw new Error('A cited reply is no longer available.')
  }
}

function source(project: Project, boardId: string) {
  const base = project.versions.find((v) => v.id === project.baseVersionId)
  return { boardId, versionId: base?.id, fromDraft: !base || !sameDesign(project.boards, base.boards) }
}

export type QueuedTurn = {
  input: QueueInput
  runId: string
  messages: Message[]
  expectedRoute: NativeRoute
}

// Follow-ups are independent of the workspace revision. Their text survives a
// reload, but permission to run automatically never survives a host restart.
// A terminal result must be committed before building the next design prompt.
export class FollowUps {
  private readonly routes = new Map<string, Route>()
  private readonly pending = new Map<string, Pending>()
  private dispatching = 0
  private closed = false

  constructor(
    private readonly store: Storage,
    private readonly runs: Runs,
    private readonly discover: () => Promise<T3Status>,
    private readonly launch: (turn: QueuedTurn) => void,
    private readonly publish: (queue: QueuedMessage[]) => void,
  ) {
    const db = store.db
    db.exec('CREATE TABLE IF NOT EXISTS follow_ups (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    for (const row of db.prepare('SELECT payload FROM follow_ups ORDER BY rowid').all()) {
      const visible = JSON.parse(String(row.payload)) as QueuedMessage
      const thread = store.workspace.projects
        .find((p) => p.id === visible.projectId)
        ?.threads.find((t) => t.id === visible.threadId)
      // A crash can happen between appending a request and clearing its row.
      if (!thread || thread.messages.some((m) => m.id === visible.id)) {
        db.prepare('DELETE FROM follow_ups WHERE id=?').run(visible.id)
        continue
      }
      visible.paused ??= interrupted
      this.pending.set(visible.id, { visible })
    }
  }

  get busy() {
    return this.dispatching > 0
  }
  list() {
    return Array.from(this.pending.values(), (p) => p.visible)
  }

  // Consultation, image handoff and imported history must never turn into
  // an alternate address for sending instructions to a different agent.
  track(job: Job, target: T3Target, via?: string, bound?: string) {
    const { projectId, threadId } = job
    this.routes.set(job.id, { projectId, threadId, target, via, bound, receipts: new Map() })
    return job
  }

  confirm(id: string, native: NativeRoute) {
    const route = this.routes.get(id)
    if (route) route.native = native
  }

  private check(input: Input, route: Route) {
    const { projectId, threadId, viaEnvironmentId, target, boundThreadId } = input
    if (
      route.projectId !== projectId ||
      route.threadId !== threadId ||
      route.via !== viaEnvironmentId ||
      !sameTarget(route.target, target)
    )
      throw new Error(changed)
    const project = this.store.project(projectId)
    const thread = project.threads.find((t) => t.id === threadId)
    const binding = this.store.config(projectId).bindings[threadId]
    if (
      !thread ||
      thread.archived ||
      binding?.readOnly ||
      (route.bound && route.bound !== binding?.threadId) ||
      (route.native && binding && route.native.threadId !== binding.threadId) ||
      (boundThreadId !== null && boundThreadId !== binding?.threadId) ||
      (binding && !sameTarget(binding, route.target))
    )
      throw new Error(changed)
    if (thread.messages.some((m) => m.id === input.id)) throw new Error('This message was already sent.')
    if (input.action === 'queue') {
      if (input.mode === 'edit') {
        if (!input.canvasAccess || input.canvasAccess !== thread.canvasAccess)
          throw new Error('Full canvas access changed. Review the queued edit before sending.')
      } else if (input.canvasAccess || input.delegate) throw new Error('Check the agent mode.')
    }
    validateContext(project, input)
    return { project, thread, binding }
  }

  async submit(data: unknown) {
    const input = submission.parse(data)
    const { id, runId, boardId, text, refs, citations } = input
    const route = this.routes.get(runId)
    if (!route || !this.runs.accepting(runId)) throw new Error(unavailable)
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const receipt = route.receipts.get(id)
    if (receipt) {
      if (receipt.digest !== digest) throw new Error('This message ID was already used.')
      return receipt.result
    }
    if (this.pending.has(id)) throw new Error('That message is already queued.')
    // A null binding is legitimate only during a new discussion's launch.
    if (route.bound && input.boundThreadId === null) throw new Error(changed)
    const { project, thread } = this.check(input, route)
    const tail = thread.messages.at(-1)
    if (tail?.runId !== runId || tail.consultation) throw new Error(unavailable)
    const images = promptImages(input)
    if (images.length > maxPromptImages || !hasPrompt(input) || promptText(input, false).length > 100000)
      throw new Error('Check the message length and attachments before sending.')
    if (images.length && route.target.environmentId) throw new Error(linkedImageError)
    this.store.images.validate(images)
    const createdAt = Date.now()
    let result: Promise<void>
    if (input.action === 'steer') {
      if (images.length || input.comparison) throw new Error('Queue images or comparisons as a follow-up.')
      result = this.runs.steer(runId, {
        id,
        role: 'user',
        steering: true,
        createdAt,
        text,
        refs,
        citations,
        ...source(project, boardId),
      })
    } else {
      const { projectId, threadId, mode, delegate, images, comparison } = input
      const visible: QueuedMessage = {
        id,
        projectId,
        threadId,
        boardId,
        text,
        refs,
        citations,
        createdAt,
        images,
        comparison,
        mode,
        delegate,
      }
      this.store.db.prepare('INSERT INTO follow_ups VALUES (?, ?)').run(id, JSON.stringify(visible))
      this.pending.set(id, { visible, after: runId, input })
      this.publish(this.list())
      result = Promise.resolve()
    }
    route.receipts.set(id, { digest, result })
    return result
  }

  private discard(id: string) {
    this.store.db.prepare('DELETE FROM follow_ups WHERE id=?').run(id)
    this.pending.delete(id)
  }

  remove(data: unknown) {
    const { id, projectId, threadId } = address.parse(data)
    const item = this.pending.get(id)?.visible
    if (!item || item.projectId !== projectId || item.threadId !== threadId)
      throw new Error('This message has left the queue. Check the discussion.')
    this.discard(id)
    this.publish(this.list())
  }

  prune() {
    let removed = false
    for (const { visible } of this.pending.values()) {
      const p = this.store.workspace.projects.find((p) => p.id === visible.projectId)
      if (p?.threads.some((t) => t.id === visible.threadId)) continue
      this.discard(visible.id)
      removed = true
    }
    if (removed) this.publish(this.list())
  }

  private pause(runId: string, reason: string) {
    if (this.closed) return
    let paused = false
    for (const [id, item] of this.pending)
      if (item.after === runId) {
        paused = true
        const visible = { ...item.visible, paused: reason }
        this.pending.set(id, { visible })
        this.store.db.prepare('UPDATE follow_ups SET payload=? WHERE id=?').run(JSON.stringify(visible), id)
      }
    if (paused) this.publish(this.list())
  }

  // Stop is also meaningful after the native result arrives, while the last
  // steer receipt or the next T3 connection check is still outstanding.
  stop(runId: string) {
    this.pause(runId, 'Agent stopped.')
  }

  finished(job: Job) {
    const route = this.routes.get(job.id)
    this.routes.delete(job.id)
    if (!route || this.closed || ![...this.pending.values()].some((item) => item.after === job.id)) return
    if (job.state !== 'completed' || job.edit?.status === 'conflict')
      return this.pause(job.id, job.state === 'stopped' ? 'Agent stopped.' : 'Check the previous turn.')
    this.dispatching++
    void this.next(job.id, route)
      .catch((error) =>
        this.pause(job.id, error instanceof Error ? error.message : 'Check the previous turn.'),
      )
      .finally(() => {
        this.dispatching--
      })
  }

  private async next(previousId: string, route: Route) {
    const status = await this.discover()
    if (this.closed) return
    const waiting = [...this.pending.values()].filter((item) => item.after === previousId)
    const input = waiting[0]?.input
    if (!input) return // Removed during the connection check.
    if (
      !status.connected ||
      (route.via && status.environmentId !== route.via) ||
      !allowedModes(undefined, undefined, status.access).includes(route.target.runtimeMode)
    )
      throw new Error(changed)
    const { project, thread, binding } = this.check(input, route)
    const native = route.native
    if (
      !native ||
      native.threadId !== binding?.threadId ||
      native.worktreePath !== binding.worktreePath ||
      (route.target.worktree && !native.worktreePath?.trim())
    )
      throw new Error(changed)
    const last = thread.messages.at(-1)
    if (
      !binding ||
      last?.runId !== previousId ||
      last.finishedAt === undefined ||
      last.error ||
      last.stopped ||
      this.runs
        .activeThreads()
        .some((job) => job.projectId === route.projectId && job.threadId === route.threadId)
    )
      throw new Error('The discussion changed. Check the previous turn.')
    const { id, boardId, text, refs, mode, images, citations, comparison } = input
    const runId = uid()
    const now = Date.now()
    const context = source(project, boardId)
    const messages: Message[] = [
      { id, role: 'user', text, refs, mode, images, citations, comparison, createdAt: now, ...context },
      { id: uid(), role: 'assistant', text: '', runId, model: binding.model, createdAt: now + 1, ...context },
    ]
    // No await between the final checks, append and launch. Another window
    // can withdraw this item up to the point its request becomes a real turn.
    try {
      this.launch({ input, runId, messages, expectedRoute: native })
    } catch (error) {
      // A synchronous failure after the request was appended already left
      // a retryable transcript entry. Never offer a second, queued copy.
      if (
        this.store
          .project(route.projectId)
          .threads.find((t) => t.id === route.threadId)
          ?.messages.some((m) => m.id === id)
      ) {
        this.discard(id)
        this.publish(this.list())
      }
      throw error
    }
    this.discard(id)
    for (const item of waiting.slice(1)) item.after = runId
    this.publish(this.list())
  }

  close() {
    this.closed = true
  }
}
