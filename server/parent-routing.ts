import { sameDesign } from '../src/lib/merge.ts'
import { uid, type Consultation, type Message } from '../src/lib/model.ts'
import {
  linkedProjects,
  parentAgents,
  sameParentAgent,
  sameThread,
  type ParentAgent,
} from '../src/lib/parent-agents.ts'
import { same } from '../src/lib/project-integrity.ts'
import { allowedModes, type RemoteBinding } from '../src/lib/remote.ts'
import { sameTarget } from '../src/lib/target.ts'
import type { ParentSource, Question } from './parent-questions.ts'
import type { Runs } from './runs.ts'
import { SnapshotError } from './snapshot-mcp.ts'
import type { Storage } from './storage.ts'

type Destination = Pick<ParentAgent, 'projectId' | 'threadId' | 'binding'>
const unavailable = 'This agent is no longer available. Check the project link and discussion.'
const busy = 'This agent is busy. Wait for it to finish or choose another discussion.'

// Only load destinations in the same live hierarchy. The source
// binding can be absent on a new discussion, including its very first turn.
export function contacts(store: Storage, projectId: string, binding?: RemoteBinding, access?: string) {
  const projects = linkedProjects(store.workspace, projectId)
  const configs = Object.fromEntries(projects.map(({ project }) => [project.id, store.config(project.id)]))
  const agents = parentAgents(projects, configs, binding)
  if (!access) return agents
  const allowed = allowedModes(undefined, undefined, access)
  return agents.filter((a) => allowed.includes(a.binding.runtimeMode))
}

export function manualContact(
  store: Storage,
  projectId: string,
  binding: RemoteBinding | undefined,
  destination: Destination,
  user: Message,
  reply: Message,
  runId: string,
) {
  const agent = contacts(store, projectId, binding).find((a) => sameParentAgent(a, destination))
  if (!agent) throw new SnapshotError(unavailable)
  const expected: Consultation = {
    direction: 'toParent',
    exchangeId: runId,
    projectId: agent.projectId,
    projectName: agent.projectName,
    threadId: agent.threadId,
    threadTitle: agent.title,
  }
  if (
    user.mode !== 'ask' ||
    user.local ||
    !user.text.trim() ||
    user.text.length > 8000 ||
    user.comparison ||
    user.images?.length ||
    user.citations?.length ||
    user.refs?.length ||
    !same(user.consultation, expected) ||
    !same(reply.consultation, expected)
  )
    throw new SnapshotError('Confirm the agent and send a text-only question of up to 8,000 characters.')
  return agent
}

// Repeat the checks after asynchronous work, including T3 preflight. An old
// directory entry cannot silently follow a rebind or resurrect a removed pin.
export function activeContacts(store: Storage, runs: Runs, source: ParentSource) {
  const active = runs.activeThreads()
  if (
    !active.some(
      (j) => j.id === source.runId && j.projectId === source.projectId && j.threadId === source.threadId,
    )
  )
    throw new SnapshotError('The sending discussion is no longer active.')
  const binding = store.config(source.projectId).bindings[source.threadId]
  if (
    binding?.readOnly ||
    (source.native && source.native.threadId !== binding?.threadId) ||
    (binding && source.target && !sameTarget(binding, source.target))
  )
    throw new SnapshotError(unavailable)
  // A launch receipt may confirm less access than the original request.
  return contacts(store, source.projectId, binding, source.native?.runtimeMode ?? source.target?.runtimeMode)
}

export function resolveContact(store: Storage, runs: Runs, source: ParentSource, expected: ParentAgent) {
  const agent = activeContacts(store, runs, source).find((a) => sameParentAgent(a, expected))
  if (!agent) throw new SnapshotError(unavailable)
  return agent
}

export function prepareInquiry(store: Storage, runs: Runs, request: Question) {
  const { source, exchangeId, question } = request
  const agent = resolveContact(store, runs, source, request.agent)
  const sender = store.project(source.projectId)
  const from = sender.threads.find((t) => t.id === source.threadId)!
  const recipient = store.project(agent.projectId)
  const thread = recipient.threads.find((t) => t.id === agent.threadId)!
  // The same T3 thread may also be open in another Strata project.
  for (const job of runs.activeThreads()) {
    if (job.projectId === recipient.id && job.threadId === thread.id) throw new SnapshotError(busy)
    const binding = store.config(job.projectId).bindings[job.threadId]
    if (binding && sameThread(binding, agent.binding)) throw new SnapshotError(busy)
  }
  const last = thread.messages.at(-1)
  if (
    last?.role === 'assistant' &&
    last.runId &&
    !last.text &&
    !last.error &&
    !last.stopped &&
    last.finishedAt === undefined
  )
    throw new SnapshotError(busy)
  const boardId =
    agent.links.find((l) => l.boardId === thread.boardId)?.boardId ??
    agent.links[0]?.boardId ??
    recipient.boards.find((b) => b.id === thread.boardId)?.id ??
    recipient.boards[0].id
  const refs = agent.links.slice(0, 32).map(({ boardId, blockId, title }) => ({ boardId, blockId, title }))
  const inquiryFrom = { projectName: sender.name, threadTitle: from.title }
  const consultation: Consultation = {
    direction: 'fromChild',
    exchangeId,
    projectId: sender.id,
    threadId: from.id,
    ...inquiryFrom,
  }
  const id = uid()
  const now = Date.now()
  const base = recipient.versions.find((v) => v.id === recipient.baseVersionId)
  const context = {
    consultation,
    boardId,
    versionId: base?.id,
    fromDraft: !base || !sameDesign(recipient.boards, base.boards),
  }
  const messages: Message[] = [
    { id: uid(), role: 'user', text: question, mode: 'ask', createdAt: now, refs, ...context },
    {
      id: uid(),
      role: 'assistant',
      text: '',
      runId: id,
      model: agent.binding.model,
      createdAt: now + 1,
      ...context,
    },
  ]
  const update = {
    kind: 'append' as const,
    id: thread.id,
    after: last?.id ?? null,
    title: thread.title,
    updatedAt: now,
    messages,
  }
  return { id, agent, boardId, inquiryFrom, update }
}
