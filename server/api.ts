import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { semanticQuery } from '../src/lib/search.ts'
import { searchFilters } from '../src/lib/search-engine.ts'
import { produce } from 'immer'
import { refreshTranscript } from './transcript.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  id,
  linkedImageError,
  promptImages,
  threadSchema,
  workspaceSchema,
  type Job,
  type Message,
} from '../src/lib/model.ts'
import { hasPrompt, hasWords, promptText } from '../src/lib/citation-text.ts'
import { boardUpdateSchema, sameBoardSearchContent } from '../src/lib/board-save.ts'
import { applyThreadUpdate, threadUpdateSchema } from '../src/lib/thread-save.ts'
import { embeddingDocuments } from '../src/lib/documents.ts'
import { accessSchema, allowedModes, canvasScope, targetSchema, type Access } from '../src/lib/remote.ts'
import { sameTarget } from '../src/lib/target.ts'
import { same } from '../src/lib/project-integrity.ts'
import { maxRequestBytes } from '../src/lib/limits.ts'
import { readJson, respond, sendResult } from './encoding.ts'
import { Conflict, Storage } from './storage.ts'
import { T3Mcp, type RemotePairing, type RemoteT3 } from './t3-mcp.ts'
import type { Tailnet } from './tailnet.ts'
import { Catalog } from './catalog.ts'
import { Runs, publicJob, type RunRecord } from './runs.ts'
import { finishTurn, linkCatalog } from './canvas-results.ts'
import { flowDirectory } from './design-tools.ts'
import type { JobProgress } from '../src/lib/job-progress.ts'
import { t3Runner, type NativeRoute } from './t3-runner.ts'
import { resolveComparison } from './version-context.ts'
import { SemanticIndex } from './semantic.ts'
import { handleSnapshotMcp, SnapshotError } from './snapshot-mcp.ts'
import { SnapshotRenderer } from './snapshot-renderer.ts'
import { CanvasSnapshots } from './snapshots.ts'
import { CanvasReaders } from './canvas-reader.ts'
import { readCanvas, type canvasRead } from './canvas-read.ts'
import { parentDirectory, ParentQuestions, type ParentSource, type Question } from './parent-questions.ts'
import { activeContacts, contacts, manualContact, prepareInquiry, resolveContact } from './parent-routing.ts'
import { FollowUps, type QueuedTurn } from './follow-ups.ts'

const projectInput = z.object({ projectId: id })
const threadInput = projectInput.extend({ threadId: id })
const serverKey = z.string().min(1).max(500)
const keyInput = threadInput
  .extend({
    viaEnvironmentId: serverKey.optional(),
    environmentId: serverKey.optional(),
    externalId: serverKey,
    expected: id.nullable(),
    scope: canvasScope.nullable(),
  })
  .strict()
const connectInput = z.union([
  z.strictObject({ access: accessSchema }),
  z.strictObject({
    access: accessSchema,
    origin: serverKey,
    environmentId: serverKey,
    pairingCode: z.string().trim().min(1).max(4096),
  }),
])
const environment = z.object({ environmentId: serverKey.optional(), query: z.string().max(300).optional() })
const runInput = threadInput.extend({
  boardId: id,
  id,
  mode: z.enum(['ask', 'design', 'delegate', 'edit']),
  canvasAccess: id.optional(),
  delegate: z.boolean().optional(),
  target: targetSchema.optional(),
  parentAgent: threadInput
    .extend({
      binding: targetSchema.extend({ threadId: serverKey, worktreePath: z.string().nullable().optional() }),
    })
    .optional(),
  viaEnvironmentId: serverKey.optional(),
  boundThreadId: serverKey.nullable().optional(),
  revision: z.number().int().nonnegative(),
})
const revision = z.object({ revision: z.int().nonnegative(), workspace: workspaceSchema, client: id })
const editRevision = z.strictObject({
  revision: revision.shape.revision,
  projectId: id,
  client: id,
})
const boardRevision = editRevision.extend({ board: boardUpdateSchema })
const threadRevision = editRevision.extend({ thread: threadUpdateSchema })
const deleteRevision = editRevision.extend({ jobs: z.array(id), queue: z.array(id) })

function pendingReply(m: Message | undefined, runId: string) {
  return (
    m?.runId === runId &&
    m.role === 'assistant' &&
    !m.text &&
    !m.stopped &&
    !m.error &&
    !m.proposal &&
    !m.edit &&
    !m.citations?.length &&
    !m.images?.length &&
    m.finishedAt === undefined
  )
}

export class Api {
  private store: Storage
  private t3: T3Mcp
  private catalog: Catalog
  private runs: Runs
  private followUps: FollowUps
  private semantic: SemanticIndex
  private snapshots: CanvasSnapshots
  private readers: CanvasReaders
  private renderer: SnapshotRenderer
  private parentQuestions = new ParentQuestions(
    (request, signal) => this.deliverParent(request, signal),
    (source, agent) => resolveContact(this.store, this.runs, source, agent),
  )
  private parentReplies = new Map<
    string,
    { finish: (job: Job) => void; onPending: Question['onPending']; waiting: boolean }
  >()
  private clients = new Map<ServerResponse, { id: string | null; progress: boolean }>()
  private reindex?: ReturnType<typeof setTimeout>
  private heartbeat: ReturnType<typeof setInterval>
  private changingConnection = false
  private connectionEpoch = 0
  private retired = new Set<string>()
  private pendingResults = new Set<string>()
  private requests = 0
  private readonly tailnetUrl?: string
  constructor(
    data: string,
    tailnet?: Tailnet,
    private readonly remote?: RemoteT3,
    dist = process.env.STRATA_DIST_DIR || fileURLToPath(new URL('../dist', import.meta.url)),
  ) {
    if (tailnet) this.tailnetUrl = tailnet.origin + '/'
    this.store = new Storage(data, remote?.environmentId)
    this.renderer = new SnapshotRenderer(dist, (image) => this.store.images.read(image))
    this.snapshots = new CanvasSnapshots(this.renderer)
    this.readers = new CanvasReaders(data, this.store)
    this.semantic = new SemanticIndex(this.store.db)
    if (this.semantic.enabled) this.semantic.update(embeddingDocuments(this.store.workspace))
    this.t3 = new T3Mcp(data, { t3Link: tailnet?.t3Link, remote })
    this.catalog = new Catalog(this.t3)
    this.runs = new Runs(this.store.db, (job, progress) => {
      if (job.state === 'running') {
        if (this.retired.has(job.id)) return
        this.broadcast({ type: 'job', job }, undefined, progress)
        const inquiry = this.parentReplies.get(job.id)
        if (inquiry) {
          const waiting = job.activities.some((a) => a.id === 't3-request' && a.state === 'running')
          if (waiting !== inquiry.waiting) {
            inquiry.waiting = waiting
            inquiry.onPending(waiting)
          }
        }
      } else if (this.runs) this.commitResult(job)
    })
    this.followUps = new FollowUps(
      this.store,
      this.runs,
      () => this.t3.discover(),
      (next) => this.beginQueued(next),
      (queue) => this.broadcast({ type: 'queue', queue }),
    )
    // A crash after writing the run record but before committing the result
    // can leave a terminal job behind. Never repeat the remote operation.
    for (const job of this.runs.list()) if (job.state !== 'running') this.commitResult(job)
    this.heartbeat = setInterval(() => {
      try {
        this.retryResults()
      } catch {
        /* The durable journal will be retried on the next read or heartbeat. */
      }
      for (const res of this.clients.keys()) res.write(': keep-alive\n\n')
    }, 20000)
  }
  private indexSoon() {
    if (!this.semantic.enabled) return
    clearTimeout(this.reindex)
    this.reindex = setTimeout(() => {
      this.reindex = undefined
      this.semantic.update(embeddingDocuments(this.store.workspace))
    }, 220)
  }
  private searchStatus() {
    const status = this.semantic.status()
    if (this.reindex) status.ready = false
    return status
  }
  private commitResult(record: RunRecord) {
    const s = this.store
    this.pendingResults.add(record.id)
    const finishedAt = record.endedAt ?? Date.now()
    const { workspace, job } = finishTurn(s.workspace, record, finishedAt)
    const committed = workspace !== s.workspace
    if (committed) {
      s.save(s.revision, workspace)
      this.indexSoon()
    }
    this.runs.acknowledge(job.id)
    this.pendingResults.delete(job.id)
    this.retired.delete(job.id)
    this.parentReplies.get(job.id)?.finish(job)
    // A canvas write can include new projects and new version identities.
    // Fetch that authoritative revision instead of replaying it in the browser.
    const inline = committed && job.edit?.status !== 'applied'
    this.broadcast({ type: 'job', job, revision: s.revision, ...(inline && { finishedAt }) })
    this.followUps.finished(job)
  }
  private retryResults() {
    // A transient database error can leave a terminal job in the journal.
    // Retry before reading or overwriting its destination, without another launch.
    for (const id of this.pendingResults) {
      const job = this.runs.get(id)
      if (job) this.commitResult(job)
    }
  }
  private async changeConnection(access?: Access, pairing?: RemotePairing) {
    this.idle()
    this.changingConnection = true
    this.connectionEpoch++
    try {
      let status
      try {
        if (access) await this.t3.connect(access, pairing)
        else await this.t3.disconnect()
      } finally {
        status = await this.t3.discover()
        if (status.connected && status.environmentId) {
          this.store.useEnvironment(status.environmentId)
          for (const p of this.store.workspace.projects) this.configEvent(p.id)
        }
        this.broadcast({ type: 'connection', status })
      }
      return status
    } finally {
      this.changingConnection = false
    }
  }
  private broadcast(data: unknown, except?: string, progress?: JobProgress) {
    let serialized: string | undefined
    let incremental: string | undefined
    for (const [client, { id, progress: compact }] of this.clients) {
      if (id === except) continue
      if (client.writableLength > 8 * 1024 * 1024) {
        client.destroy()
        continue
      }
      if (progress && compact) {
        incremental ??= 'data: ' + JSON.stringify(progress) + '\n\n'
        client.write(incremental)
      } else {
        serialized ??= 'data: ' + JSON.stringify(data) + '\n\n'
        client.write(serialized)
      }
    }
  }
  private configEvent(projectId: string) {
    this.broadcast({ type: 'config', projectId, config: this.readers.connection(projectId) })
  }
  private refreshKeys() {
    for (const p of this.store.workspace.projects) this.configEvent(p.id)
  }

  private async readDesign(
    req: IncomingMessage,
    body: unknown,
    args: z.infer<typeof canvasRead>,
    signal: AbortSignal,
  ) {
    const check = this.readers.authorize(req.headers['x-strata-reader'], body)
    const epoch = this.connectionEpoch
    const status = await this.t3.discover()
    const current = () => {
      if (
        !status.connected ||
        !status.environmentId ||
        this.store.primaryId() !== status.environmentId ||
        this.changingConnection ||
        this.connectionEpoch !== epoch
      )
        throw new SnapshotError('Reconnect the original T3 computer in Strata to read canvases.')
      signal.throwIfAborted()
      return readCanvas(this.store.workspace, check(), args)
    }
    const { text, board } = current()
    const info = { type: 'text', text }
    if (!board) return [info]
    const image = await this.renderer.render(board, { region: args.region, signal })
    // Recheck the grant and its live project links after a slow render.
    if (!same(current().board, board))
      throw new SnapshotError('The canvas changed while rendering. Request it again.')
    return [info, { type: 'image', mimeType: image.mimeType, data: image.bytes.toString('base64') }]
  }
  private idle() {
    if (this.followUps.busy || this.runs.list().some((j) => j.state === 'running'))
      throw new Error('Stop or finish the running agents first.')
  }

  canSuspend() {
    return (
      !this.clients.size &&
      !this.requests &&
      !this.changingConnection &&
      !this.runs.hasJobs &&
      !this.followUps.busy &&
      !this.pendingResults.size &&
      !this.reindex &&
      (!this.semantic.enabled || this.semantic.status().ready)
    )
  }

  // Both the manual action and the model tool use one route. A reply
  // becomes visible to its caller only after it is durable in the receiving discussion.
  private async deliverParent(request: Question, signal: AbortSignal) {
    signal.throwIfAborted()
    const { source } = request
    const epoch = this.connectionEpoch
    const status = await this.t3.discover()
    signal.throwIfAborted()
    if (
      !status.connected ||
      this.changingConnection ||
      epoch !== this.connectionEpoch ||
      (source.via && status.environmentId !== source.via)
    )
      throw new SnapshotError('The T3 Code connection changed. Check the active computer in Strata.')
    if (!allowedModes(undefined, undefined, status.access).includes(request.agent.binding.runtimeMode))
      throw new SnapshotError('The current T3 Code connection cannot contact this agent.')
    const s = this.store
    const { id, agent, boardId, inquiryFrom, update } = prepareInquiry(s, this.runs, request)
    const { projectId, threadId } = agent
    const next = applyThreadUpdate(s.workspace, projectId, update)
    const revision = s.save(s.revision, next, undefined, true)
    this.indexSoon()
    this.broadcast({ type: 'saved', revision, projectId, thread: update })
    const completion = new Promise<Job>((finish) =>
      this.parentReplies.set(id, { finish, onPending: request.onPending, waiting: false }),
    )
    const cancel = () => {
      if (signal.reason?.name !== 'ShutdownError') this.runs.cancel(id)
    }
    const guard = () => {
      signal.throwIfAborted()
      resolveContact(s, this.runs, source, agent)
    }
    try {
      try {
        this.begin(
          { id, projectId, threadId, boardId, mode: 'ask', revision, boundThreadId: agent.binding.threadId },
          { inquiryFrom, beforeSend: guard },
        )
      } catch {
        const error = 'The receiving discussion could not start this question.'
        this.commitResult({
          id,
          projectId,
          threadId,
          createdAt: Date.now(),
          state: 'failed',
          error,
          text: '',
          activities: [],
        })
        throw new SnapshotError(error)
      }
      signal.addEventListener('abort', cancel, { once: true })
      const result = await completion
      if (signal.aborted && result.state === 'failed')
        throw new SnapshotError(
          'Check the receiving discussion in T3 Code to confirm that the agent stopped.',
        )
      guard()
      if (result.state !== 'completed' || !result.text.trim()) {
        if (result.state === 'stopped') throw new SnapshotError('The agent was stopped.')
        if (result.error?.includes('thread is busy'))
          throw new SnapshotError('The agent is busy in T3 Code. Try again when it finishes.')
        throw new SnapshotError('The agent could not answer. Check its discussion in Strata.')
      }
      return result.text
    } finally {
      this.parentReplies.delete(id)
      signal.removeEventListener('abort', cancel)
    }
  }

  private beginQueued({ input, runId, messages, expectedRoute }: QueuedTurn) {
    const { projectId, threadId, boardId, viaEnvironmentId, mode, canvasAccess, delegate, target } = input
    const project = this.store.project(projectId)
    const thread = project.threads.find((t) => t.id === threadId)!
    const binding = this.store.config(projectId).bindings[threadId]
    const update = {
      kind: 'append' as const,
      id: threadId,
      after: thread.messages.at(-1)!.id,
      title: thread.title,
      updatedAt: messages[0].createdAt,
      messages,
    }
    const next = applyThreadUpdate(this.store.workspace, projectId, update)
    const revision = this.store.save(this.store.revision, next, undefined, true)
    this.indexSoon()
    this.broadcast({ type: 'saved', revision, projectId, thread: update })
    try {
      this.begin(
        {
          id: runId,
          projectId,
          threadId,
          boardId,
          viaEnvironmentId,
          target,
          mode,
          canvasAccess,
          delegate,
          revision,
          boundThreadId: binding.threadId,
        },
        undefined,
        expectedRoute,
      )
    } catch (err) {
      this.commitResult({
        id: runId,
        projectId,
        threadId,
        createdAt: Date.now(),
        state: 'failed',
        error: err instanceof Error ? err.message : 'This queued turn could not start.',
        text: '',
        activities: [],
      })
      throw err
    }
  }

  private begin(
    input: z.infer<typeof runInput>,
    incoming?: { inquiryFrom: { projectName: string; threadTitle: string }; beforeSend: () => void },
    expectedRoute?: NativeRoute,
  ): Job {
    const { projectId, threadId, boardId, id: runId, mode } = input
    const existing = this.runs.get(runId)
    if (existing && existing.projectId === projectId && existing.threadId === threadId)
      return publicJob(existing)
    if (this.store.revision !== input.revision)
      throw new Conflict('Save your latest changes before starting the agent.')
    const project = this.store.project(projectId)
    const thread = project.threads.find((t) => t.id === threadId)
    const last = thread?.messages.at(-1)
    const user = thread?.messages.at(-2)
    if (
      !thread ||
      thread.archived ||
      !pendingReply(last, runId) ||
      user?.role !== 'user' ||
      user.steering ||
      !hasPrompt(user)
    )
      throw new Error('The message changed. Check this thread before sending again.')
    if (
      mode === 'edit' &&
      (user.mode !== 'edit' || !input.canvasAccess || thread.canvasAccess !== input.canvasAccess)
    )
      throw new Error('Enable full canvas access for this thread before sending an edit.')
    if (
      (mode !== 'edit' && (input.canvasAccess || user.mode === 'edit')) ||
      (input.delegate && mode !== 'edit')
    )
      throw new Error('The canvas access setting changed. Check this thread before sending again.')
    // A citation is a snapshot of rendered text, possibly taken while the
    // reply was streaming. Validate its source without recopying raw Markdown.
    for (const citation of user.citations ?? []) {
      const source = project.threads
        .find((t) => t.id === citation.threadId)
        ?.messages.find((m) => m.id === citation.messageId)
      if (source?.role !== 'assistant' || source === last)
        throw new Error('A cited reply is unavailable in this project. Remove that citation and try again.')
    }
    const projectCatalog = mode === 'edit' ? linkCatalog(this.store.workspace, project, thread) : undefined
    const config = this.store.config(projectId)
    const binding = config.bindings[threadId]
    if (binding?.readOnly) throw new Error('This is a read-only T3 thread. Start a new thread to continue.')
    if (
      (input.boundThreadId !== undefined && input.boundThreadId !== (binding?.threadId ?? null)) ||
      (binding && input.target && !sameTarget(binding, input.target))
    )
      throw new Error('The linked T3 thread changed. Confirm its workspace before sending again.')
    const source: ParentSource = { projectId, threadId, runId, via: input.viaEnvironmentId }
    if (input.parentAgent) {
      if (incoming || mode !== 'ask' || input.target || input.boundThreadId === undefined)
        throw new Error('Choose an agent and send a text-only question.')
      const agent = manualContact(this.store, projectId, binding, input.parentAgent, user, last!, runId)
      return this.runs.start(project, threadId, boardId, {
        id: runId,
        model: agent.binding.model,
        mode,
        runner: {
          run: async (turn) => {
            turn.onEvent({
              type: 'activity',
              id: 'ask-parent',
              kind: 'status',
              state: 'running',
              title: 'Asking ' + agent.projectName + ' · ' + agent.title,
            })
            const onPending = (waiting: boolean) =>
              turn.onEvent({
                type: 'activity',
                kind: 'status',
                id: 't3-request',
                title: waiting ? 'The agent needs your input in T3 Code' : 'Request closed in T3 Code',
                state: waiting ? 'running' : 'completed',
              })
            return this.deliverParent(
              { source, agent, exchangeId: runId, question: user.text, onPending },
              turn.signal,
            )
          },
        },
      })
    }
    if (!incoming && (user.consultation || last?.consultation))
      throw new Error('Open the original discussion to ask this agent.')
    if (incoming && (!binding || mode !== 'ask' || user.consultation?.direction !== 'fromChild'))
      throw new Error('The receiving discussion changed.')
    const target = binding ?? input.target ?? config.target
    if (!target) throw new Error('Choose a T3 Code machine and project.')
    const images = promptImages(user)
    if (images.length && target.environmentId) throw new Error(linkedImageError)
    const workspace = this.store.workspace
    const allowedProjects = new Set(projectCatalog?.map((p) => p.id))
    source.target = target
    const agents =
      !incoming && hasWords(user) ? contacts(this.store, projectId, binding, target.runtimeMode) : []
    const createRunner = (snapshotKey?: string) => {
      // A linked T3 computer gets a contact key without a snapshot session.
      const parentKey = agents.length ? (snapshotKey ?? randomBytes(16).toString('hex')) : undefined
      const runner = t3Runner(this.t3, {
        expectedRoute,
        onRoute: incoming
          ? undefined
          : (route) => {
              source.native = route
              this.followUps.confirm(runId, route)
            },
        snapshotKey,
        parentKey,
        parentAgents: parentDirectory(agents),
        relay: parentKey
          ? (agent, question, signal) => this.parentQuestions.relay(parentKey, agent, question, signal)
          : undefined,
        restrictParents: (access) => {
          // T3 can lower a bound thread's permissions independently. Trim
          // both the live tool's array and the prompt before the first send.
          const allowed = allowedModes(undefined, undefined, access)
          const eligible = agents.filter((a) => allowed.includes(a.binding.runtimeMode))
          agents.splice(0, agents.length, ...eligible)
          return parentDirectory(agents)
        },
        ...incoming,
        readImage: (image) => this.store.images.read(image),
        target,
        threadId: binding?.threadId,
        title: thread.title,
        requestId: runId,
        projectName: project.name,
        interior: project.interior,
        flowTargets: !incoming
          ? flowDirectory(workspace, project.boards, boardId, user.refs ?? [], promptText(user, false))
          : undefined,
        boards: project.boards,
        boardId,
        mode,
        delegate: input.delegate,
        projectCatalog,
        request: user.text,
        thread,
        comparison: user.comparison && resolveComparison(project.versions, user.comparison),
        decisions: project.threads.flatMap((t) => t.messages.flatMap((m) => m.decisions ?? [])),
        onBind: (b) => {
          if (incoming) return
          // A launch can acknowledge after the owner deleted the project.
          // Never recreate a binding, even if a new thread reused its IDs.
          const discussion = this.store.workspace.projects
            .find((p) => p.id === projectId)
            ?.threads.find((t) => t.id === threadId)
          if (!discussion?.messages.some((m) => m.runId === runId)) return
          this.store.binding(projectId, threadId, { ...target, ...b })
          this.configEvent(projectId)
        },
      })
      return parentKey ? this.parentQuestions.wrap(parentKey, source, agents, runner) : runner
    }
    const runner =
      target.environmentId || incoming
        ? createRunner()
        : this.snapshots.wrap(
            {
              workspace,
              projectId,
              boardId,
              mode: hasWords(user) ? mode : 'ask',
              allowedProjects,
              images,
            },
            createRunner,
          )
    const job = this.runs.start(project, threadId, boardId, {
      id: runId,
      model: target.model,
      mode,
      runner,
      workspace,
      ...(projectCatalog &&
        input.canvasAccess && {
          direct: {
            workspace,
            canvasAccess: input.canvasAccess,
            allowedProjects,
          },
        }),
    })
    return incoming ? job : this.followUps.track(job, target, input.viaEnvironmentId, binding?.threadId)
  }

  private connections() {
    const s = this.store
    return Object.fromEntries(s.workspace.projects.map((p) => [p.id, this.readers.connection(p.id)]))
  }
  private currentJobs() {
    return this.runs
      .list()
      .filter((job) => !this.retired.has(job.id))
      .map(publicJob)
  }
  private async route(path: string, data: unknown): Promise<unknown> {
    const s = this.store
    if (
      this.changingConnection &&
      (path === '/api/run' || path === '/api/follow-up' || path.startsWith('/api/t3/'))
    )
      throw new Error('A T3 Code connection change is in progress.')
    // A tab opened before a service restart may still be displaying a
    // different T3 host's permissions, project picker or list of threads.
    if (['/api/t3/disconnect', '/api/t3/target', '/api/t3/attach', '/api/t3/canvas-key'].includes(path)) {
      const { viaEnvironmentId } = z.object({ viaEnvironmentId: serverKey.optional() }).parse(data)
      if (viaEnvironmentId !== this.remote?.environmentId)
        throw new Conflict('The T3 connection changed. Reload Strata to check the computer.')
    }
    if (['/api/state', '/api/save', '/api/run', '/api/t3/attach', '/api/project/delete'].includes(path))
      this.retryResults()
    switch (path) {
      case '/api/state':
        return {
          workspace: s.workspace,
          tailnetUrl: this.tailnetUrl,
          revision: s.revision,
          jobs: this.currentJobs(),
          queue: this.followUps.list(),
          connections: this.connections(),
          search: this.searchStatus(),
        }
      case '/api/project/delete': {
        const input = deleteRevision.parse(data)
        const { projectId, client } = input
        const jobs = this.runs
          .activeThreads()
          .filter((j) => j.projectId === projectId && !this.retired.has(j.id))
          .map((j) => j.id)
          .sort()
        const queue = this.followUps
          .list()
          .filter((q) => q.projectId === projectId)
          .map((q) => q.id)
          .sort()
        // Launch and queue events can change without advancing the workspace
        // revision. Confirm exactly the impact the owner saw in the dialog.
        if (
          input.revision !== s.revision ||
          !same(jobs, input.jobs.sort()) ||
          !same(queue, input.queue.sort())
        )
          throw new Conflict('The project or its agents changed. Review the details before deleting.')
        const keys = s.canvasKeyCount()
        const revision = s.deleteProject(input.revision, projectId)
        if (keys !== s.canvasKeyCount()) this.refreshKeys()
        // Commit first. A refused or failed write must never interrupt work.
        // No await here, so a queued launch cannot race between these steps.
        this.followUps.prune()
        for (const id of jobs) {
          this.retired.add(id)
          this.runs.cancel(id)
        }
        this.indexSoon()
        this.broadcast({ type: 'saved', revision, client }, client)
        return { revision }
      }
      case '/api/save': {
        if (data && typeof data === 'object' && 'board' in data) {
          const input = boardRevision.parse(data)
          const { projectId, board, client } = input
          const { revision: rev, previous, boardBytes } = s.saveBoard(input.revision, projectId, board)
          if (!('positions' in board) && !sameBoardSearchContent(previous, board)) this.indexSoon()
          // Most edits fit on the existing event stream. Keep large drawings
          // out of its write queue and let those viewers fetch the snapshot.
          const inline = 'positions' in board ? board.positions.length <= 1024 : boardBytes <= 256 * 1024
          this.broadcast(
            { type: 'saved', revision: rev, client, ...(inline && { projectId, board }) },
            client,
          )
          return { revision: rev }
        }
        const input =
          data && typeof data === 'object' && 'thread' in data
            ? threadRevision.parse(data)
            : revision.parse(data)
        if (input.revision !== s.revision) throw new Conflict('The workspace was edited in another window.')
        const workspace =
          'thread' in input ? applyThreadUpdate(s.workspace, input.projectId, input.thread) : input.workspace
        for (const job of this.currentJobs()) {
          if (job.state !== 'running') continue
          const before = s.project(job.projectId).threads.find((t) => t.id === job.threadId)
          const after = workspace.projects
            .find((p) => p.id === job.projectId)
            ?.threads.find((t) => t.id === job.threadId)
          if (!before || !after || after.archived)
            throw new Error('Stop the agent before removing its discussion.')
          const old = before.messages.findIndex((m) => m.runId === job.id)
          const next = after.messages.findIndex((m) => m.runId === job.id)
          // Pin only the two messages associated with this run. Other edits,
          // including pinning decisions while an agent works, remain available.
          if (
            old < 1 ||
            next < 1 ||
            !pendingReply(after.messages[next], job.id) ||
            before.messages[old].id !== after.messages[next].id ||
            before.messages[old - 1].id !== after.messages[next - 1].id ||
            before.messages[old - 1].text !== after.messages[next - 1].text ||
            before.messages[old - 1].mode !== after.messages[next - 1].mode ||
            before.messages[old - 1].steering !== after.messages[next - 1].steering ||
            !!after.messages[next].steering ||
            !same(before.messages[old].consultation, after.messages[next].consultation) ||
            !same(before.messages[old - 1].consultation, after.messages[next - 1].consultation) ||
            !same(before.messages[old - 1].images, after.messages[next - 1].images) ||
            !same(before.messages[old - 1].citations, after.messages[next - 1].citations) ||
            before.messages[old - 1].comparison?.from !== after.messages[next - 1].comparison?.from ||
            before.messages[old - 1].comparison?.to !== after.messages[next - 1].comparison?.to ||
            after.messages[next - 1].role !== 'user'
          )
            throw new Error('Stop the agent before replacing its request or reply.')
        }
        const keys = 'workspace' in input ? s.canvasKeyCount() : undefined
        const rev = s.save(input.revision, workspace, undefined, 'thread' in input)
        if (keys !== undefined && keys !== s.canvasKeyCount()) this.refreshKeys()
        if ('workspace' in input) this.followUps.prune()
        this.indexSoon()
        const notice = { type: 'saved', revision: rev, client: input.client }
        if ('thread' in input && Buffer.byteLength(JSON.stringify(input.thread)) <= 256 * 1024)
          this.broadcast({ ...notice, projectId: input.projectId, thread: input.thread }, input.client)
        else this.broadcast(notice)
        return { revision: rev }
      }
      case '/api/search': {
        const { query, projectId, filter } = z
          .object({
            query: z.string().min(1).max(2000),
            projectId: id.optional(),
            filter: z.enum(searchFilters).default('All'),
          })
          .parse(data)
        return {
          hits: await this.semantic.search(semanticQuery(query), 100, { projectId, filter }),
          status: this.searchStatus(),
        }
      }
      case '/api/search/status':
        if (data && typeof data === 'object' && 'prepare' in data && data.prepare === true)
          this.semantic.prepare()
        return this.searchStatus()
      case '/api/t3/status':
        return this.t3.discover()
      case '/api/t3/connect': {
        const info = connectInput.parse(data)
        return this.changeConnection(info.access, 'pairingCode' in info ? info : undefined)
      }
      case '/api/t3/disconnect':
        return this.changeConnection()
      case '/api/t3/canvas-key': {
        const { projectId, threadId, environmentId, externalId, expected, scope } = keyInput.parse(data)
        if (scope) {
          const epoch = this.connectionEpoch
          const status = await this.t3.discover()
          if (
            !status.connected ||
            !status.environmentId ||
            epoch !== this.connectionEpoch ||
            (s.primaryId() && s.primaryId() !== status.environmentId)
          )
            throw new Conflict('Reconnect the original T3 computer and check this thread.')
          s.useEnvironment(status.environmentId)
        }
        const machine = environmentId ?? s.primaryId()
        if (!machine || (scope && !this.readers.configured(machine)))
          throw new Error('Set up the Strata canvas connector on this T3 computer.')
        if (s.config(projectId).bindings[threadId]?.environmentId !== environmentId)
          throw new Conflict('The linked T3 computer changed. Reopen canvas read access.')
        s.setCanvasKey(projectId, threadId, machine, externalId, expected, scope)
        this.refreshKeys()
        return this.readers.connection(projectId)
      }
      case '/api/t3/machines':
        return this.catalog.machines()
      case '/api/t3/catalog': {
        const { environmentId, query } = environment.parse(data)
        return this.catalog.catalog(environmentId, query)
      }
      case '/api/t3/threads': {
        const { environmentId, projectId, query } = environment
          .extend({ projectId: serverKey.optional() })
          .parse(data)
        return this.catalog.threads(environmentId, projectId, query)
      }
      case '/api/t3/attach': {
        const { projectId, environmentId, externalId } = projectInput
          .extend({ environmentId: serverKey.optional(), externalId: serverKey })
          .parse(data)
        s.project(projectId)
        const epoch = this.connectionEpoch
        const imported = await this.catalog.transcript(environmentId, externalId)
        if (epoch !== this.connectionEpoch)
          throw new Conflict('The T3 connection changed. Refresh the thread list and try again.')
        const { binding, readOnly } = imported
        const project = s.project(projectId)
        const existing = Object.entries(s.config(projectId).bindings).find(
          ([, b]) => b.environmentId === environmentId && b.threadId === externalId,
        )
        const old = existing && project.threads.find((t) => t.id === existing[0])
        if (
          old &&
          this.runs
            .list()
            .some((j) => j.projectId === projectId && j.threadId === old.id && j.state === 'running')
        )
          throw new Error('Wait for this agent to finish before refreshing.')
        const thread = threadSchema.parse(
          old ? refreshTranscript(old, imported.thread, imported.citationRows) : imported.thread,
        )
        // Reading a transcript never opts an existing thread into a new
        // machine, project, model or runtime permission level.
        const config = { ...(old && existing ? existing[1] : binding), readOnly }
        if (!old || JSON.stringify(old) !== JSON.stringify(thread)) {
          const next = produce(s.workspace, (w) => {
            const p = w.projects.find((p) => p.id === projectId)!
            if (old) p.threads[p.threads.findIndex((t) => t.id === old.id)] = thread
            else p.threads.unshift(thread)
          })
          if (Buffer.byteLength(JSON.stringify(next)) > maxRequestBytes - 65536)
            throw new Error('The transcript would exceed the local workspace size limit.')
          const revision = s.save(s.revision, next, { projectId, threadId: thread.id, config })
          this.indexSoon()
          this.broadcast({ type: 'saved', revision })
        } else s.binding(projectId, thread.id, config)
        this.configEvent(projectId)
        return { thread, config, revision: s.revision }
      }
      case '/api/t3/target': {
        const { projectId, target } = projectInput.extend({ target: targetSchema.nullable() }).parse(data)
        s.project(projectId)
        s.binding(projectId, '', target)
        this.configEvent(projectId)
        return this.readers.connection(projectId)
      }
      case '/api/run': {
        const input = runInput.parse(data)
        if (this.remote && input.viaEnvironmentId !== this.remote.environmentId)
          throw new Conflict('The T3 connection changed. Confirm the workspace before sending again.')
        // The browser may be restoring a draft or catching up with a
        // reconnect from a different tab. "Local" means this exact host.
        if (input.viaEnvironmentId) {
          const epoch = this.connectionEpoch
          const status = await this.t3.discover()
          if (
            !status.connected ||
            status.environmentId !== input.viaEnvironmentId ||
            epoch !== this.connectionEpoch
          )
            throw new Error('The T3 connection changed. Confirm the workspace before sending again.')
          const requested = input.parentAgent?.binding ?? input.target
          if (requested && !allowedModes(undefined, undefined, status.access).includes(requested.runtimeMode))
            throw new Error('The T3 access level changed. Check permissions before sending again.')
        }
        return this.begin(input)
      }
      case '/api/follow-up':
        await this.followUps.submit(data)
        return {}
      case '/api/queue/remove':
        this.followUps.remove(data)
        return {}
      case '/api/cancel': {
        const runId = z.object({ id }).parse(data).id
        this.runs.cancel(runId)
        this.followUps.stop(runId)
        return {}
      }
      default:
        throw new Error('Unknown action.')
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    if (path === '/api/health' && req.method === 'GET') return respond(res, { ok: true, app: 'strata' })
    const site = req.headers['sec-fetch-site']
    if (site !== undefined && site !== 'same-origin')
      return respond(res, { error: 'Open Strata locally.' }, 403)
    if (
      path === '/api/events' &&
      req.method === 'GET' &&
      req.headers.accept === 'text/event-stream' &&
      req.headers['sec-fetch-site'] === 'same-origin'
    ) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      })
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'sync',
            jobs: this.currentJobs(),
            queue: this.followUps.list(),
            revision: this.store.revision,
            connections: this.connections(),
          }) +
          '\n\n',
      )
      const query = new URL(req.url || '/', 'http://localhost').searchParams
      this.clients.set(res, { id: query.get('client'), progress: query.get('progress') === '1' })
      res.on('close', () => this.clients.delete(res))
      return
    }
    const imageRoute = path === '/api/images' || path.startsWith('/api/images/')
    const snapshotRoute = path === '/api/agent/mcp' || path === '/api/agent/reader'
    if (!imageRoute && !snapshotRoute && (req.method !== 'POST' || req.headers['x-strata'] !== '1'))
      return respond(res, { error: 'Open Strata locally.' }, 403)
    // A remote operation can outlive the browser connection that started it.
    this.requests++
    try {
      if (imageRoute) return await this.store.images.handle(req, res, path)
      if (snapshotRoute)
        return await handleSnapshotMcp(
          req,
          res,
          (args, signal) => this.snapshots.capture(args, signal),
          (args, signal) => this.parentQuestions.ask(args, signal),
          (args) =>
            this.parentQuestions.list(args, (source) => activeContacts(this.store, this.runs, source)),
          path === '/api/agent/reader'
            ? (body, args, signal) => this.readDesign(req, body, args, signal)
            : undefined,
        )
      const result = await this.route(path, await readJson(req))
      await sendResult(req, res, result)
    } catch (error) {
      const message =
        error instanceof z.ZodError
          ? 'Invalid data at ' + error.issues[0]?.path.join('.') + '. ' + error.issues[0]?.message
          : error instanceof Error
            ? error.message
            : 'This action did not finish.'
      respond(res, { error: message }, error instanceof Conflict ? 409 : 400)
    } finally {
      this.requests--
    }
  }
  close() {
    clearInterval(this.heartbeat)
    for (const res of this.clients.keys()) res.end()
    this.clients.clear()
    this.followUps.close()
    this.runs.close()
    this.snapshots.close()
    clearTimeout(this.reindex)
    this.semantic.close()
    this.store.close()
  }
}
