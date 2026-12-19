import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  id,
  promptImages,
  type Job,
  type Message,
  type Project,
  type Proposal,
  type Workspace,
} from '../src/lib/model.ts'
import type { JobProgress } from '../src/lib/job-progress.ts'
import { designTools } from './design-tools.ts'
import { directTools } from './direct-tools.ts'
import type { CanvasEdit } from '../src/lib/canvas-edit.ts'
import type { Runner, RunEvent } from './runner.ts'

type Options = {
  id: string
  model?: string
  mode: 'ask' | 'design' | 'delegate' | 'edit'
  runner: Runner
  workspace?: Workspace
  direct?: { workspace: Workspace; canvasAccess: string; allowedProjects: ReadonlySet<string> }
}
// This is the server-side recovery journal only. The browser receives the
// authoritative result and a receipt, never an instruction it should execute.
export type RunRecord = Job & { canvasWrite?: { grant: string; edit: CanvasEdit } }
export function publicJob({ canvasWrite: _, ...job }: RunRecord): Job {
  return job
}
type Live = {
  controller: AbortController
  cancelFlush?: () => void
  stopTimer?: NodeJS.Timeout
  nextUpdate: number
  offset: number
  changed: Set<number>
  steer?: (message: Message) => Promise<void>
  started?: boolean
  ready?: () => void
  pending?: Promise<void>
}
const interrupted =
  'Strata disconnected. Work may still be running. Check your T3 Code thread before trying again.'
const stopUnconfirmed =
  'T3 Code did not confirm the stop. Work may still be running. Check your T3 Code thread before trying again.'
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

// SQLite can skip unchanged pages of an equal-size update. Give the answer
// and command list independent space to grow, so appending a word doesn't
// move every command. The row is still a complete, ordinary JSON snapshot.
function checkpoint(job: Job) {
  if (job.state !== 'running') return JSON.stringify(job)
  const { activities, ...rest } = job
  const answer = JSON.stringify(rest).slice(0, -1)
  const commands = ',"activities":' + JSON.stringify(activities) + '}'
  if (answer.length + commands.length < 4096) return answer + commands
  const pad = (value: string) => {
    const remainder = Buffer.byteLength(value) % 4096
    return remainder ? value + ' '.repeat(4096 - remainder) : value
  }
  return pad(answer) + pad(commands)
}

export class Runs {
  private readonly jobs = new Map<string, RunRecord>()
  private readonly live = new Map<Job, Live>()
  private readonly write: StatementSync
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly notify: (job: RunRecord, progress?: JobProgress) => void,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS finished_runs (id TEXT PRIMARY KEY) WITHOUT ROWID;
    `)
    this.write = db.prepare(
      'INSERT INTO agent_runs (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
    )
    for (const row of db.prepare('SELECT payload FROM agent_runs ORDER BY rowid').all()) {
      const job = JSON.parse(row.payload as string) as RunRecord
      this.jobs.set(job.id, job)
      if (job.state === 'running') this.finish(job, 'failed', interrupted)
    }
  }

  get(id: string) {
    const job = this.jobs.get(id)
    return job && structuredClone(job)
  }

  list() {
    return structuredClone([...this.jobs.values()])
  }

  // Routing a question should not copy every running response and command log.
  activeThreads() {
    return Array.from(this.live.keys(), ({ id, projectId, threadId }) => ({ id, projectId, threadId }))
  }

  accepting(id: string) {
    const job = this.jobs.get(id)
    const live = job && this.live.get(job)
    return !!live && !live.controller.signal.aborted
  }

  // Guidance stays on its original job, even when a new task starts in the
  // same discussion. Serialize simultaneous edits from different windows.
  async steer(id: string, message: Message) {
    const job = this.jobs.get(id)
    const live = job && this.live.get(job)
    const unavailable = 'This turn is no longer accepting guidance. Your draft is still here.'
    if (!job || !live || live.controller.signal.aborted) throw new Error(unavailable)
    const deliver = async () => {
      const signal = live.controller.signal
      if (!live.started && !signal.aborted) {
        // The browser can submit guidance before a new T3 thread is bound.
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            live.ready = undefined
            resolve()
          }
          const timer = setTimeout(finish, 12000)
          live.ready = finish
          signal.addEventListener('abort', finish, { once: true })
        })
      }
      if (!live.steer || signal.aborted || !this.live.has(job)) throw new Error(unavailable)
      await live.steer(message)
      if (!this.live.has(job))
        throw new Error('The agent ended during delivery. Check T3 Code before sending this message again.')
      job.steers = [...(job.steers ?? []), message]
      // A new user message needs a full event. Token updates can then
      // continue from this exact snapshot without resending the guidance.
      this.publish(job, false, true)
    }
    const result = (live.pending ?? Promise.resolve()).then(deliver)
    live.pending = result.catch(() => {})
    await result
  }

  // A finished run still needs the server until the workspace has acknowledged it.
  get hasJobs() {
    return this.jobs.size > 0
  }

  start(project: Project, threadId: string, boardId: string, options: Options): Job {
    if (this.closed) throw new Error('The agent service is closed.')
    if (
      !id.safeParse(options.id).success ||
      !['ask', 'design', 'delegate', 'edit'].includes(options.mode) ||
      typeof options.runner?.run !== 'function'
    )
      throw new Error('Invalid run request.')
    if (this.jobs.has(options.id)) throw new Error('This run already exists.')
    if (this.db.prepare('SELECT 1 FROM finished_runs WHERE id = ?').get(options.id))
      throw new Error('This run already finished. Start a new request to run it again.')
    for (const job of this.live.keys()) {
      if (job.threadId === threadId && job.projectId === project.id)
        throw new Error('A run is already active in this thread.')
    }
    const thread = project.threads.find((t) => t.id === threadId)
    const board = project.boards.find((b) => b.id === boardId)
    if (!thread || !board) throw new Error('The thread or canvas could not be found.')
    const job: RunRecord = {
      id: options.id,
      projectId: project.id,
      threadId,
      model: options.model,
      createdAt: Date.now(),
      state: 'running',
      text: '',
      activities: [],
    }
    const controller = new AbortController()
    const runner = options.runner
    let proposal: Proposal | undefined
    const direct = options.mode === 'edit' ? options.direct : undefined
    if (
      options.mode === 'edit' &&
      (!direct || !direct.canvasAccess || direct.canvasAccess !== thread.canvasAccess)
    )
      throw new Error('Enable full canvas access for this thread first.')
    let edit: CanvasEdit | undefined
    // Only the user message paired with this run can supply new images.
    // Historical attachments and other open discussions stay out of scope.
    const user = thread.messages.at(-2)
    const reply = thread.messages.at(-1)
    const images =
      reply?.role === 'assistant' && reply.runId === job.id && user?.role === 'user'
        ? promptImages(user)
        : undefined
    const tools = direct
      ? directTools(
          direct.workspace,
          project.id,
          boardId,
          (result) => {
            edit = result
          },
          direct.allowedProjects,
          images,
        )
      : designTools(
          project.boards,
          boardId,
          (p) => {
            proposal = p
          },
          options.workspace,
          images,
        ).filter((tool) => options.mode !== 'ask' || tool.name === 'read_design')

    this.jobs.set(job.id, job)
    const live: Live = { controller, nextUpdate: 0, offset: 0, changed: new Set() }
    this.live.set(job, live)
    try {
      this.publish(job, true)
    } catch (error) {
      this.jobs.delete(job.id)
      this.live.delete(job)
      throw error
    }

    // Return the initial state before any transport callback, even on a synchronous failure.
    void Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted()
        let final: string
        try {
          final = await runner.run({
            model: job.model,
            signal: controller.signal,
            tools,
            onEvent: (event) => this.event(job, event),
            onSteer: (send) => {
              live.started = true
              live.steer = send
              live.ready?.()
            },
          })
        } finally {
          live.started = true
          live.steer = undefined
          live.ready?.()
          if (live.pending) await live.pending
        }
        if (!this.live.has(job)) return
        // A late tool result must never commit a drawing after cancellation.
        if (direct && controller.signal.aborted) controller.signal.throwIfAborted()
        if (final.trim()) job.text = clip(final, 2_000_000)
        if (proposal) job.proposal = proposal
        if (direct && edit) job.canvasWrite = { grant: direct.canvasAccess, edit }
        if (!job.text.trim() && !proposal && !edit)
          throw new Error('T3 Code returned no response. Check your thread before trying again.')
        this.finish(job, 'completed')
      } catch (error) {
        if (!this.live.has(job)) return
        if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          this.finish(job, 'stopped')
          return
        }
        this.finish(
          job,
          'failed',
          error instanceof Error && error.message.trim()
            ? clip(error.message, 1600)
            : controller.signal.aborted
              ? stopUnconfirmed
              : 'Check your T3 Code thread for the run status.',
        )
      }
    })
    return structuredClone(job)
  }

  private event(job: Job, event: RunEvent) {
    const live = this.live.get(job)
    if (!live || live.stopTimer) return
    if (event.type === 'text') {
      if (job.text.length < 2_000_000) job.text = clip(job.text + event.delta, 2_000_000)
    } else {
      const { type: _, ...activity } = event
      let index = job.activities.findIndex((a) => a.id === activity.id)
      const old = job.activities[index]
      if (old) Object.assign(old, activity, { detail: activity.detail ?? old.detail })
      else index = job.activities.push(activity) - 1
      live.changed.add(index)
    }
    // T3 often returns many events together after a long wait. Flush that
    // batch on the next tick and throttle only sustained output.
    if (live.cancelFlush) return
    const flush = () => {
      live.cancelFlush = undefined
      live.nextUpdate = performance.now() + 120
      this.publish(job)
    }
    const delay = Math.ceil(live.nextUpdate - performance.now())
    if (delay > 0) {
      const timer = setTimeout(flush, delay)
      live.cancelFlush = () => clearTimeout(timer)
    } else {
      const task = setImmediate(flush)
      live.cancelFlush = () => clearImmediate(task)
    }
  }

  private publish(job: Job, initial = false, full = false) {
    const payload = checkpoint(job)
    try {
      this.write.run(job.id, payload)
    } catch (error) {
      // Never launch an untracked job. For turns already in flight, a disk
      // error should not kill the server or prevent delivery to the editor.
      if (initial) throw error
      console.warn('Could not save the latest run update. The run is still available in memory.')
    }
    // Never let a client mutate a running record or disconnect an agent.
    try {
      const live = this.live.get(job)
      if (!live) return this.notify(JSON.parse(payload) as Job)
      const snapshot = {
        ...job,
        activities: job.activities.map((a) => ({ ...a })),
        ...(job.steers && { steers: structuredClone(job.steers) }),
      }
      if (initial || full) {
        this.notify(snapshot)
        live.offset = job.text.length
        live.changed.clear()
        return
      }
      const progress: JobProgress = {
        type: 'progress',
        id: job.id,
        offset: live.offset,
        text: job.text.slice(live.offset),
      }
      if (live.changed.size) progress.changes = Array.from(live.changed, (i) => [i, snapshot.activities[i]])
      this.notify(snapshot, progress)
      live.offset = job.text.length
      live.changed.clear()
    } catch {
      /* The durable update is still available on reconnect. */
    }
  }

  private finish(job: RunRecord, state: Exclude<Job['state'], 'running'>, error?: string) {
    const live = this.live.get(job)
    live?.cancelFlush?.()
    clearTimeout(live?.stopTimer)
    this.live.delete(job)
    job.activities = job.activities.filter((activity) => activity.id !== 't3-stop')
    job.state = state
    job.endedAt = Date.now()
    if (error) job.error = error
    if (state !== 'completed') {
      delete job.proposal
      delete job.canvasWrite
    }
    for (const activity of job.activities) {
      if (activity.state === 'running') activity.state = state === 'completed' ? 'completed' : 'failed'
    }
    this.publish(job)
  }

  cancel(id: string) {
    const job = this.jobs.get(id)
    const live = job && this.live.get(job)
    if (!job || !live || live.stopTimer) return
    // A remote interrupt needs confirmation. Keep this thread reserved until
    // the runner settles, with a final deadline if the bridge never responds.
    live.cancelFlush?.()
    live.stopTimer = setTimeout(() => this.finish(job, 'failed', stopUnconfirmed), 30_000)
    live.changed.add(job.activities.length)
    job.activities.push({
      id: 't3-stop',
      kind: 'status',
      title: 'Requesting stop in T3 Code',
      state: 'running',
    })
    this.publish(job)
    live.controller.abort()
  }

  acknowledge(id: string) {
    const job = this.jobs.get(id)
    if (job && job.state !== 'running') {
      // Keep the idempotency key after dropping the payload. A stale browser
      // must not dispatch the same work again, even after deleting a thread.
      this.db.prepare('INSERT OR IGNORE INTO finished_runs (id) VALUES (?)').run(id)
      this.db.prepare('DELETE FROM agent_runs WHERE id = ?').run(id)
      this.jobs.delete(id)
    }
  }

  close() {
    this.closed = true
    for (const [job, live] of this.live) {
      this.finish(job, 'failed', interrupted)
      // The bridge can release its listener without interrupting remote work.
      live.controller.abort(new DOMException(interrupted, 'ShutdownError'))
    }
  }
}
