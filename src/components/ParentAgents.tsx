import { useMemo, useState, type FormEvent } from 'react'
import {
  ArrowBendRightUpIcon,
  ArrowUpRightIcon,
  ChatCircleIcon,
  ChatsCircleIcon,
  DesktopIcon,
  PaperPlaneTiltIcon,
  SpinnerGapIcon,
  TreeStructureIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import { errorText } from '../lib/api'
import { targetDescription } from '../lib/access'
import type { Consultation } from '../lib/model'
import {
  linkedProjects,
  parentAgents,
  sameParentAgent,
  sameThread,
  type ParentAgent,
} from '../lib/parent-agents'
import { allowedModes } from '../lib/remote'
import { locked, open, sendParentQuestion, useApp, visitConsultation, type Dialog } from '../state'
import { Modal, Select } from './ui'
import '../parent-agents.css'

export function useAgentActions() {
  const workspace = useApp((s) => s.workspace)
  const projectId = useApp((s) => s.projectId)
  const threadId = useApp((s) => s.threadId)
  const readOnly = useApp(locked)
  const connections = useApp((s) => s.connections)
  const localAgents = useMemo(() => {
    const projects = linkedProjects(workspace, projectId)
    // Linked projects can start a discussion even if they have no agents yet.
    return projects.length > 1 ? null : parentAgents(projects, connections)
  }, [workspace, projectId, connections])
  function from(id: string) {
    const source = connections[projectId]?.bindings[id]
    if (localAgents && !localAgents.some((a) => !source || !sameThread(source, a.binding))) return null
    return {
      label: 'Ask agent',
      icon: ChatsCircleIcon,
      disabled: readOnly || !!source?.readOnly,
      onClick: () => open({ kind: 'askParent', projectId, threadId: id }),
    }
  }
  return { askAgent: from(threadId), from }
}

export function ConsultationLink({ info, threadId }: { info: Consultation; threadId?: string }) {
  const other = info.projectName + ' · ' + info.threadTitle
  const outgoing = info.direction === 'toParent'
  return (
    <button
      type="button"
      className="consultation-link"
      aria-label={'Open ' + other}
      aria-description={outgoing ? 'Question sent to this discussion' : 'Question from this discussion'}
      title={'Open discussion · ' + other}
      onClick={() => visitConsultation(info, threadId)}
    >
      {outgoing ? <ArrowBendRightUpIcon size={15} /> : <ChatCircleIcon size={15} />}
      <span className="truncate">{other}</span>
      <ArrowUpRightIcon size={12} />
    </button>
  )
}

type Request = Extract<Dialog, { kind: 'askParent' }>

function duplicates(names: string[]) {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) repeated.add(name)
    seen.add(name)
  }
  return repeated
}

function relationship({ relation, distance }: ReturnType<typeof linkedProjects>[number]) {
  return {
    same: 'This project',
    parent: 'Parent project',
    child: 'Subproject',
    ancestor: distance + ' levels above',
    descendant: distance + ' levels below',
    sibling: 'Sibling project',
    related: 'Linked project',
  }[relation]
}

// Keep the selected native thread, machine and permissions stable as other
// agents finish or workspaces reconnect while the question is being written.
export function ParentAgentDialog({ d }: { d: Request }) {
  const workspace = useApp((s) => s.workspace)
  const source = useApp((s) => s.projectId)
  const lockedView = useApp(locked)
  const trail = useApp((s) => s.projectTrail.at(-1))
  const connections = useApp((s) => s.connections)
  const jobs = useApp((s) => s.jobs)
  const t3 = useApp((s) => s.t3)
  const originProject = workspace.projects.find((p) => p.id === d.projectId)
  const thread = originProject?.threads.find((t) => t.id === d.threadId)
  const sourceBinding = thread && connections[d.projectId]?.bindings[thread.id]
  const { projects, agents } = useMemo(() => {
    const linked = linkedProjects(workspace, d.projectId)
    const agents = parentAgents(linked, connections, sourceBinding)
    const available = new Set(agents.map((a) => a.projectId))
    const projects = linked.filter(({ project }) => project.id !== d.projectId || available.has(project.id))
    return { projects, agents }
  }, [workspace, d.projectId, connections, sourceBinding])
  const busy = useMemo(() => {
    const entries = Object.values(jobs)
    return (projectId: string, threadId?: string) => {
      if (!threadId) return false
      const binding = connections[projectId]?.bindings[threadId]
      return entries.some((job) => {
        if (job.projectId === projectId && job.threadId === threadId) return true
        const running = connections[job.projectId]?.bindings[job.threadId]
        return !!(binding && running && sameThread(binding, running))
      })
    }
  }, [jobs, connections])
  function firstAgent(projectId: string, threadId?: string) {
    const choices = agents.filter((a) => a.projectId === projectId)
    return (
      choices.find((a) => a.threadId === threadId && !busy(projectId, a.threadId)) ??
      choices.find((a) => !busy(projectId, a.threadId)) ??
      choices[0]
    )
  }
  const [projectId, setProject] = useState(
    () =>
      d.agent?.projectId ??
      agents.find((a) => a.projectId === trail?.projectId && !busy(a.projectId, a.threadId))?.projectId ??
      agents.find((a) => !busy(a.projectId, a.threadId))?.projectId ??
      agents[0]?.projectId ??
      projects[0]?.project.id ??
      '',
  )
  const [selection, choose] = useState<ParentAgent | undefined>(() =>
    d.agent
      ? agents.find((a) => a.projectId === projectId && a.threadId === d.agent?.threadId)
      : firstAgent(projectId, trail?.projectId === projectId ? trail.threadId : undefined),
  )
  const [via, setVia] = useState(t3?.environmentId)
  const [question, setQuestion] = useState(d.question ?? '')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const destination = projects.find((p) => p.project.id === projectId)
  const choices = useMemo(() => agents.filter((a) => a.projectId === projectId), [agents, projectId])
  const agent =
    selection && via === t3?.environmentId ? choices.find((a) => sameParentAgent(a, selection)) : undefined
  const origin =
    (originProject?.name ?? 'Project') +
    ' · ' +
    (thread && thread.title !== 'New thread' ? thread.title : 'New discussion')
  const modes = allowedModes(undefined, undefined, t3?.access)
  const projectOptions = useMemo(() => {
    const repeated = duplicates(projects.map(({ project }) => project.name))
    return projects.map(({ project }) => ({
      id: project.id,
      name: project.name + (repeated.has(project.name) ? ' · ' + project.id.slice(-6) : ''),
    }))
  }, [projects])
  const agentOptions = useMemo(() => {
    const repeated = duplicates(choices.map((a) => a.title))
    return choices.map((a) => ({
      id: a.threadId,
      name:
        a.title +
        (repeated.has(a.title) ? ' · ' + a.binding.environmentLabel + ' · ' + a.threadId.slice(-6) : '') +
        (busy(a.projectId, a.threadId) ? ' · Busy' : ''),
    }))
  }, [choices, busy])
  function issue() {
    if (!originProject || source !== d.projectId || (d.threadId && !thread))
      return 'The original discussion is no longer available. Reopen the question from the original project.'
    if (lockedView) return 'Return to the working copy to send a question.'
    if (thread?.archived || sourceBinding?.readOnly) return 'Start a new discussion to ask another agent.'
    if (!destination) return 'The project link changed. Choose a linked project.'
    if (!t3?.connected) return 'Connect to T3 Code before sending a question.'
    if (!choices.length)
      return 'Open ' + destination.project.name + ' and start or import a writable agent discussion first.'
    if (!agent) return 'The destination changed. Choose an agent to continue.'
    if (!modes.includes(agent.binding.runtimeMode))
      return 'This agent requires a higher T3 Code access level.'
    if (Object.values(jobs).some((j) => j.projectId === d.projectId && j.threadId === d.threadId))
      return 'Wait for the agent in this discussion to finish.'
    if (busy(projectId, agent.threadId))
      return 'This agent is busy. Wait for it to finish or choose another agent.'
    if (question.trim().length > 8000) return 'Shorten your question to 8,000 characters.'
  }
  const problem = issue()
  const ready = !sending && !problem && !!question.trim() && !!agent
  const cancel = () => {
    if (!sending) open()
  }
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!ready || !agent) return
    setSending(true)
    setError('')
    try {
      await sendParentQuestion(question.trim(), agent, d.threadId ?? '')
    } catch (e) {
      setError(errorText(e))
      setSending(false)
    }
  }
  function select(agent?: ParentAgent) {
    choose(agent)
    setVia(t3?.environmentId)
    setError('')
  }
  return (
    <Modal title="Ask agent" className="parent-agent" onClose={cancel}>
      <form onSubmit={send} aria-busy={sending}>
        <div className="modal-body">
          <div className="consultation-source" title={origin}>
            <ChatCircleIcon size={15} />
            <span className="truncate">From {origin}</span>
          </div>
          <div className="parent-fields">
            <Select
              label="Project"
              value={destination?.project.id ?? ''}
              disabled={sending || !projects.length}
              options={[
                ...(!destination ? [{ id: '', name: 'Choose a project', disabled: true }] : []),
                ...projectOptions,
              ]}
              onChange={(id) => {
                setProject(id)
                select(firstAgent(id))
              }}
            />
            <Select
              label="Agent"
              value={agent?.threadId ?? ''}
              disabled={sending || !choices.length}
              options={[
                ...(!agent
                  ? [
                      {
                        id: '',
                        name: choices.length ? 'Choose an agent' : 'No agents available',
                        disabled: true,
                      },
                    ]
                  : []),
                ...agentOptions,
              ]}
              onChange={(id) => select(choices.find((a) => a.threadId === id))}
            />
          </div>
          {destination && (
            <div className="parent-context">
              {agent && (
                <div>
                  <DesktopIcon size={16} />
                  <span>{targetDescription(agent.binding)}</span>
                </div>
              )}
              <div>
                <TreeStructureIcon size={16} />
                <span>
                  {[
                    relationship(destination),
                    ...destination.links.map(
                      (link) => link.title + ' v' + link.versionNumber + ' on ' + link.boardTitle,
                    ),
                  ].join(' · ')}
                </span>
              </div>
            </div>
          )}
          <label className="field">
            Question
            <textarea
              rows={4}
              value={question}
              placeholder="What would you like to ask this agent?"
              disabled={sending}
              onChange={(e) => {
                setQuestion(e.target.value)
                setError('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form?.requestSubmit()
                }
              }}
            />
          </label>
          {!sending && (problem || error) ? (
            <div className="alert" role="alert">
              <WarningCircleIcon size={16} />
              <span>{problem || error}</span>
            </div>
          ) : (
            <p className="field-help">
              Strata sends your question directly to the selected agent. Both discussions show the reply.
            </p>
          )}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn ghost" disabled={sending} onClick={cancel}>
            Cancel
          </button>
          <button
            className="btn primary"
            type="submit"
            disabled={!ready}
            aria-keyshortcuts="Control+Enter Meta+Enter"
          >
            {sending ? <SpinnerGapIcon className="spin" /> : <PaperPlaneTiltIcon />}
            {sending ? 'Sending…' : 'Send question'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
