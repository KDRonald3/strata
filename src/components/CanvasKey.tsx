import { useState } from 'react'
import { KeyIcon, RobotIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { post, errorText } from '../lib/api'
import type { Thread } from '../lib/model'
import { canvasScope, type CanvasKey, type CanvasScope, type ProjectConnection } from '../lib/remote'
import { sameThread } from '../lib/parent-agents'
import { currentConnection, currentProject, flush, get, open, set, useApp, type Dialog } from '../state'
import { Modal } from './ui'
import '../canvas-key.css'

const labels = { project: 'This project', tree: 'Project and subprojects', all: 'All projects' }

export function showCanvasKey(threadId: string) {
  const { projectId, dialog } = get()
  const from = dialog?.kind
  const back = from === 'agents' || from === 'threads' || from === 'transcript' ? from : undefined
  open({ kind: 'canvasKey', projectId, threadId, back })
}

export function CanvasKeyButton({ thread, access }: { thread: Thread; access?: CanvasKey }) {
  const other = useApp((s) =>
    access && access.scope !== 'all' && access.projectId !== s.projectId
      ? s.workspace.projects.find((p) => p.id === access.projectId)?.name
      : undefined,
  )
  const label = other
    ? other + (access?.scope === 'tree' ? ' and subprojects' : '')
    : access && labels[access.scope]
  return (
    <button
      className="agent-key"
      aria-label="Canvas read access"
      aria-description={thread.title}
      aria-haspopup="dialog"
      title={'Canvas read access · ' + (label ?? 'Off')}
      data-active={!!access || undefined}
      onClick={() => showCanvasKey(thread.id)}
    >
      <KeyIcon size={15} weight={access ? 'fill' : 'regular'} />
      <span className="truncate">{label ?? 'Read access'}</span>
    </button>
  )
}

type Request = Extract<Dialog, { kind: 'canvasKey' }>
export function CanvasKeyDialog({ d }: { d: Request }) {
  const { projectId, threadId } = d
  const p = useApp(currentProject)
  const config = useApp(currentConnection)
  const t3 = useApp((s) => s.t3)
  const thread = p.threads.find((t) => t.id === threadId)
  const binding = config.bindings[threadId]
  const key = config.canvasKeys?.[threadId]
  const origin = useApp((s) => s.workspace.projects.find((project) => project.id === key?.projectId))
  const [initial] = useState({ binding, host: t3?.environmentId })
  const [choice, choose] = useState<{ id?: string; scope: CanvasScope }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revoked, setRevoked] = useState(false)
  const stale =
    p.id !== projectId ||
    !thread ||
    thread.archived ||
    !binding ||
    !initial.binding ||
    !sameThread(initial.binding, binding) ||
    (initial.host && t3?.environmentId && initial.host !== t3.environmentId)
  const scope = choice && choice.id === key?.id ? choice.scope : (key?.scope ?? 'project')
  const name = origin?.name ?? p.name
  const environment = binding?.environmentId ?? t3?.environmentId
  const unavailable = stale
    ? 'This discussion changed. Reopen canvas read access to check the linked thread.'
    : !t3?.connected
      ? 'Connect T3 Code to issue a key or change its scope.'
      : !environment || !config.canvasReaders?.includes(environment)
        ? 'Set up the Strata canvas connector on this T3 computer to enable reads.'
        : ''
  const changed = key?.scope !== scope
  const status = () => {
    if (!key) return revoked ? 'Revoked' : 'Off'
    return unavailable ? 'Paused' : changed ? 'Unsaved' : 'Key active'
  }
  const close = () => {
    if (!busy) open(d.back && p.id === projectId ? { kind: d.back } : undefined)
  }
  async function update(next: CanvasScope | null) {
    if (busy || stale || (next && unavailable)) return
    setBusy(true)
    setError('')
    try {
      if (next) await flush()
      if (get().dialog !== d) return
      if (next && get().t3?.environmentId !== t3?.environmentId)
        throw new Error('The T3 computer changed. Reopen canvas read access.')
      const updated = await post<ProjectConnection>('t3/canvas-key', {
        projectId,
        threadId,
        viaEnvironmentId: t3?.remoteComputer ? t3.environmentId : undefined,
        environmentId: binding.environmentId,
        externalId: binding.threadId,
        expected: key?.id ?? null,
        scope: next,
      })
      // A newer grant or binding may have arrived on the event stream.
      if (get().connections[projectId] === config)
        set((s) => ({ connections: { ...s.connections, [projectId]: updated } }))
      choose(undefined)
      setRevoked(!next)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Canvas read access" className="canvas-key" onClose={close}>
      <div className="modal-body">
        {!stale && (
          <>
            <div className="provider-row">
              <RobotIcon size={22} />
              <div className="fill">
                <strong>{thread.title}</strong>
                <small title={binding.threadId}>
                  {binding.environmentLabel} · {binding.threadId.slice(-8)}
                </small>
              </div>
              <span role="status" data-active={(!!key && !unavailable) || undefined}>
                <KeyIcon size={14} weight={key ? 'fill' : 'regular'} />
                {status()}
              </span>
            </div>
            <p>
              Let this agent read working canvases and saved versions when you message it in T3 Code. Editing
              and computer permissions stay separate.
            </p>
            {origin && origin.id !== p.id && (
              <p>
                This thread’s key was issued in <strong>{name}</strong>. Scope changes apply there.
              </p>
            )}
            <fieldset disabled={busy || !!unavailable}>
              <legend className="sr-only">Read scope</legend>
              {canvasScope.options.map((value) => {
                const detail = {
                  project: name + ' only',
                  tree: name + ' and all linked subprojects',
                  all: 'Every current and future project in Strata',
                }[value]
                return (
                  <label key={value}>
                    <input
                      type="radio"
                      name="scope"
                      aria-label={labels[value]}
                      aria-description={detail}
                      checked={scope === value}
                      onChange={() => choose({ id: key?.id, scope: value })}
                    />
                    <span>
                      <strong>{labels[value]}</strong>
                      <small>{detail}</small>
                    </span>
                  </label>
                )
              })}
            </fieldset>
            {key && !unavailable && (
              <p className="field-help">
                Ask this agent to use <code>read_canvas</code>. If the tool is missing, choose
                <strong> Restart agent session</strong> in T3 Code when the agent is idle. Archiving the
                original discussion revokes the key.
              </p>
            )}
          </>
        )}
        {(error || unavailable) && (
          <div className="alert" role="alert">
            <WarningCircleIcon /> {error || unavailable}
          </div>
        )}
      </div>
      <footer className="modal-footer" aria-busy={busy}>
        {!stale && key && (
          <button className="btn ghost danger" disabled={busy} onClick={() => void update(null)}>
            Revoke key
          </button>
        )}
        <button className="btn ghost" disabled={busy} onClick={close}>
          {unavailable || !changed || revoked ? 'Done' : 'Cancel'}
        </button>
        {!unavailable && changed && (
          <button className="btn primary" disabled={busy} onClick={() => void update(scope)}>
            {key ? 'Save changes' : 'Issue read key'}
          </button>
        )}
      </footer>
    </Modal>
  )
}
