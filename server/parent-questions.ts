import { randomBytes } from 'node:crypto'
import { uid, type Consultation } from '../src/lib/model.ts'
import { sameParentAgent, type ParentAgent } from '../src/lib/parent-agents.ts'
import type { T3Target } from '../src/lib/remote.ts'
import type { Runner, RunOptions } from './runner.ts'
import { SnapshotError, type DirectoryRequest, type ParentRequest } from './snapshot-mcp.ts'

// Only the workspace host can construct a route. The model sees a numbered
// directory valid for one turn, never a native thread ID or a filesystem path.
export type ParentSource = {
  projectId: string
  threadId: string
  runId: string
  via?: string
  // Omitted for a direct question from the person using the editor.
  target?: T3Target
  native?: { threadId: string; runtimeMode: string }
}
export type Question = {
  source: ParentSource
  agent: ParentAgent
  exchangeId: string
  question: string
  // Show a prompt to visit the parent without exposing its private
  // approval details, commands, or other intermediate activity.
  onPending: (waiting: boolean) => void
}
export type Deliver = (request: Question, signal: AbortSignal) => Promise<string>

type Answer = { text: string } | { error: string }
type Exchange = {
  number: number
  question: string
  result: Promise<Answer>
}

type Session = {
  signal: AbortSignal
  turn: RunOptions
  source: ParentSource
  agents: ParentAgent[]
  exchanges: Map<string, Exchange>
}

const unavailable = 'This contact is unavailable. Use the key from an active Strata request.'
const limit = 12
const answerLimit = 16000

function entry(a: ParentAgent, i: number) {
  return {
    agent: i + 1,
    projectName: a.projectName,
    title: a.title,
    relation: a.relation,
    distance: a.distance,
    components: a.links.slice(0, 6).map(({ title, versionNumber }) => ({ title, versionNumber })),
  }
}

export function parentDirectory(agents: ParentAgent[]) {
  return agents.map(entry)
}

function bounded(answer: string) {
  return answer.length <= answerLimit
    ? answer
    : answer.slice(0, answerLimit).replace(/[\uD800-\uDBFF]$/, '') +
        '…\n[Long reply shortened. The full answer is in the receiving discussion.]'
}

function waitForAnswer(result: Promise<Answer>, signal: AbortSignal, timeout?: number) {
  signal.throwIfAborted()
  return new Promise<Answer | undefined>((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => {
      clear()
      reject(signal.reason)
    }
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            clear()
            resolve(undefined)
          }, timeout)
    signal.addEventListener('abort', abort, { once: true })
    void result.then((answer) => {
      clear()
      resolve(answer)
    })
  })
}

// A tool call may time out while a parent is thinking. Its ticket, the
// deduplication table and the right to collect the answer stay with this
// particular child turn, across retries and HTTP connections.
export class ParentQuestions {
  private sessions = new Map<string, Session>()
  constructor(
    private readonly deliver: Deliver,
    private readonly checkAccess: (source: ParentSource, agent: ParentAgent) => void,
    private readonly waitMs = 12_000,
  ) {}

  wrap(key: string, source: ParentSource, agents: ParentAgent[], runner: Runner): Runner {
    if (!agents.length) return runner
    return {
      run: async (turn) => {
        turn.signal.throwIfAborted()
        const lifetime = new AbortController()
        const signal = AbortSignal.any([turn.signal, lifetime.signal])
        this.sessions.set(key, { signal, turn, source, agents, exchanges: new Map() })
        try {
          return await runner.run(turn)
        } finally {
          this.sessions.delete(key)
          lifetime.abort()
        }
      },
    }
  }

  private async send(session: Session, agent: ParentAgent, question: string): Promise<Answer> {
    const { source, signal, turn } = session
    const exchangeId = uid()
    const consultation: Consultation = {
      direction: 'toParent',
      exchangeId,
      projectId: agent.projectId,
      projectName: agent.projectName,
      threadId: agent.threadId,
      threadTitle: agent.title,
    }
    const activity = (state: 'running' | 'completed' | 'failed', detail: string, waiting = false) =>
      turn.onEvent({
        type: 'activity',
        kind: 'agent',
        id: 'parent-' + exchangeId,
        title: (waiting ? 'Input needed in ' : 'Ask ') + agent.projectName + ' · ' + agent.title,
        consultation,
        state,
        detail,
      })
    activity('running', question)
    const onPending = (waiting: boolean) => {
      if (!signal.aborted) activity('running', question, waiting)
    }
    // A child can finish without polling for a pending answer. Mark that
    // activity before Runs finalizes the turn, even if T3 is still stopping.
    const expired = () => activity('failed', question + '\n\nThe request ended before the agent replied.')
    signal.addEventListener('abort', expired, { once: true })
    try {
      const answer = await this.deliver({ source, agent, exchangeId, question, onPending }, signal)
      signal.throwIfAborted()
      const text = bounded(answer)
      activity('completed', question + '\n\n' + text)
      return { text }
    } catch (error) {
      const reason =
        error instanceof SnapshotError
          ? error.message
          : 'The agent could not answer. Check its Strata discussion.'
      if (!signal.aborted) activity('failed', question + '\n\n' + reason)
      return { error: reason }
    } finally {
      signal.removeEventListener('abort', expired)
    }
  }

  private session(key: string) {
    const session = this.sessions.get(key)
    if (!session || session.signal.aborted) throw new SnapshotError(unavailable)
    return session
  }

  // Agent numbers stay tied to this request even as replies change the
  // discussion order. Omit closed, disconnected and rebound destinations.
  list({ key, query = '', offset = 0 }: DirectoryRequest, find: (source: ParentSource) => ParentAgent[]) {
    const session = this.session(key)
    const address = (a: ParentAgent) => a.projectId + '/' + a.threadId
    const current = new Map(find(session.source).map((a) => [address(a), a]))
    const words = query.toLowerCase().split(/\s+/)
    const agents = []
    let nextOffset
    for (let i = offset; i < session.agents.length; i++) {
      const candidate = session.agents[i]
      const live = current.get(address(candidate))
      if (!live || !sameParentAgent(candidate, live)) continue
      const name = (live.projectName + ' ' + live.title).toLowerCase()
      if (!words.every((word) => name.includes(word))) continue
      if (agents.length === 25) {
        nextOffset = i
        break
      }
      agents.push(entry(live, i))
    }
    return JSON.stringify({ agents, nextOffset })
  }

  async ask(request: ParentRequest, client: AbortSignal) {
    return JSON.stringify(await this.resolve(request, client, this.waitMs))
  }

  // Some existing T3 sessions still have an older tool list. Their typed
  // output can use the same per-turn directory, journal and retry receipt.
  async relay(key: string, agent: number, question: string, client: AbortSignal) {
    const reply = await this.resolve({ key, agent, question }, client)
    if (reply.status !== 'answered') throw new SnapshotError(unavailable)
    return {
      data: { agent, project: reply.project, discussion: reply.discussion, question, answer: reply.answer },
      check: () => {
        const session = this.session(key)
        if (!session.agents[agent - 1]) throw new SnapshotError(unavailable)
        this.checkAccess(session.source, session.agents[agent - 1])
      },
    }
  }

  private async resolve(request: ParentRequest, client: AbortSignal, timeout?: number) {
    const session = this.session(request.key)
    const signal = AbortSignal.any([client, session.signal])
    signal.throwIfAborted()
    const { agents, exchanges } = session
    let ticket = request.ticket
    if (request.ticket === undefined) {
      const number = request.agent ?? (agents.length === 1 ? 1 : 0)
      const agent = agents[number - 1]
      if (!agent) throw new SnapshotError('Choose one agent number from this request’s Strata directory.')
      const question = request.question.trim()
      for (const [id, prior] of exchanges) {
        if (prior.number === number && prior.question === question) {
          ticket = id
          break
        }
      }
      if (ticket === undefined) {
        if (exchanges.size >= limit)
          throw new SnapshotError('This request has reached its agent question limit.')
        ticket = randomBytes(16).toString('hex')
        const result = this.send(session, agent, question)
        exchanges.set(ticket, { number, question, result })
      }
    }
    const exchange = ticket && exchanges.get(ticket)
    if (!exchange) throw new SnapshotError('This ticket does not belong to the active request.')
    const result = await waitForAnswer(exchange.result, signal, timeout)
    signal.throwIfAborted()
    if (!result)
      return {
        status: 'working' as const,
        ticket,
        next: 'Call this Strata tool again with the same key and this ticket. The question has already been sent.',
      }
    if ('error' in result) throw new SnapshotError(result.error)
    const agent = agents[exchange.number - 1]
    this.checkAccess(session.source, agent)
    return {
      status: 'answered' as const,
      agent: exchange.number,
      project: agent.projectName,
      discussion: agent.title,
      answer: result.text,
    }
  }
}
