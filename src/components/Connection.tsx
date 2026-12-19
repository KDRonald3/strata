import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  ArrowRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  ChatCircleIcon,
  DesktopIcon,
  PaperclipIcon,
  PlusIcon,
  ShieldCheckIcon,
  SpinnerGapIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  type Access,
  type Machine,
  type T3Target,
  type T3Status,
  type ProjectConnection,
  type RemoteCatalog,
  type RemoteModel,
  type RemoteThread,
  type RuntimeMode,
  accessSchema,
  allowedModes,
  threadRestriction,
} from '../lib/remote'
import { maxPromptImages, type ImageAsset, type Reference } from '../lib/model'
import { chooseImages, linkedImageError, uploadImages } from '../lib/images'
import { promptPreview } from '../lib/citation-text'
import {
  addThread,
  currentBinding,
  currentConnection,
  currentDraft,
  currentProject,
  currentTarget,
  currentBoard,
  get,
  open,
  notify,
  set,
  useApp,
  flush,
  sendMessage,
  checkT3,
  report,
  updateProject,
  draftKey,
  setDraftDestination,
  locked,
  referencesForSelection,
} from '../state'
import { post, errorText } from '../lib/api'
import { remoteHost, workspaceComputer } from '../lib/workspace-host'
import { Button, Menu, Modal, Select } from './ui'
import { attachThread } from './remote-actions'
import { newThread } from '../lib/example'
import { t3ThreadURL } from './Chat'
import { ImageStrip, imageInputHandlers } from './Images'
import '../agent-images.css'

import { levels, label, targetDescription } from '../lib/access'

function Status({ busy, text }: { busy?: boolean; text: string }) {
  return (
    <div className={busy ? 'busy-line' : 'alert'} role="status">
      {busy ? <SpinnerGapIcon className="spin" /> : <WarningCircleIcon />}
      {text}
    </div>
  )
}

// Invalidate results during render. A previous computer's catalog should never be
// selectable while the next request is in flight, even for one frame.
function useT3Data<T>(route: string, params?: object, delay = 0) {
  const session = useApp((s) => s.t3)
  const [tick, retry] = useState(0)
  const body = JSON.stringify(params)
  const key =
    session?.connected && body
      ? JSON.stringify([
          route,
          body,
          session.origin,
          session.environmentId,
          session.access,
          session.expiresAt,
          tick,
        ])
      : undefined
  const [result, finish] = useState<{ key: string; data?: T; error?: string }>()
  useEffect(() => {
    if (!key || !body) return
    const c = new AbortController()
    const run = () =>
      void post<T>(route, JSON.parse(body), c.signal)
        .then((data) => {
          if (!c.signal.aborted) finish({ key, data })
        })
        .catch((e) => {
          if (!c.signal.aborted) finish({ key, error: errorText(e) })
        })
    const timer = delay ? setTimeout(run, delay) : undefined
    if (!timer) run()
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [key, body, route, delay])
  const current = key === result?.key ? result : undefined
  return { data: current?.data, error: current?.error, refresh: () => retry((v) => v + 1) }
}

type Intent = 'target' | 'thread' | 'account' | 'import'
type AccountProps = {
  status?: T3Status
  busy: boolean
  start: (value: boolean) => void
  done: (access: Access) => void
  close: () => void
}
function AccountPane({ status, busy, start, done, close }: AccountProps) {
  const prior = accessSchema.safeParse(status?.access)
  const host = status?.remoteComputer ?? remoteHost
  const computer = host ?? workspaceComputer
  // Discovery messages refer to the computer running T3, which can differ
  // from the computer running this browser.
  const issue = host
    ? status?.error
        ?.replace('on this computer', 'on ' + host)
        .replace('the local server', 'the server on ' + host)
    : status?.error
  const [choice, choose] = useState<Access>()
  const access = choice ?? (prior.success ? prior.data : 'approval-required')
  const [error, fail] = useState('')
  const pairing = !!status?.remoteComputer && (!status.connected || status.access !== access)
  const code = useRef<HTMLInputElement>(null)
  const [entered, markEntered] = useState(false)
  function clearPairing() {
    if (code.current) code.current.value = ''
    markEntered(false)
  }
  async function submit(connect: boolean) {
    if (busy || !status || get().t3 !== status) return
    const pairingCode = connect && pairing ? code.current?.value.trim() : undefined
    if (connect && pairing && (!pairingCode || !status.origin || !status.environmentId)) return
    clearPairing()
    fail('')
    start(true)
    try {
      // Bind this single use to the server that requested it. The browser
      // never saves the code in preferences, drafts or a reusable session.
      const info = await post<T3Status>(
        connect ? 't3/connect' : 't3/disconnect',
        pairingCode
          ? { access, pairingCode, origin: status.origin, environmentId: status.environmentId }
          : !connect && status.remoteComputer
            ? { access, viaEnvironmentId: status.environmentId }
            : { access },
      )
      set({ t3: info })
      if (connect && !info.connected)
        throw new Error(info.error || 'T3 Code did not authorize this connection.')
      if (connect) done(access)
      else {
        notify('T3 Code disconnected')
        close()
      }
    } catch (e) {
      fail(errorText(e))
      await checkT3()
    } finally {
      start(false)
    }
  }
  return (
    <>
      <div className="modal-body connection-body">
        <div className="provider-row">
          <div className="provider-icon">
            <DesktopIcon size={24} />
          </div>
          <div className="fill">
            <strong>T3 Code</strong>
            <small>
              {status?.connected
                ? label(status.access) + ' access on ' + computer
                : status?.available
                  ? 'Running on ' + computer
                  : (host ?? 'Local environment')}
            </small>
          </div>
          {status?.connected && <CheckCircleIcon className="success" weight="fill" size={21} />}
        </div>
        {!status ? (
          <Status busy text="Checking T3 Code…" />
        ) : status.error || !status.available ? (
          <Status text={issue || 'Start T3 Code on ' + computer + ' to connect.'} />
        ) : null}
        {status?.available && (
          <>
            <p>
              {status.remoteComputer && <>Strata saves your work on {workspaceComputer}. </>}
              T3 Code runs agents on {computer} or a linked computer. To use your ChatGPT subscription, sign
              in to Codex in T3 Code and choose a Codex model here.
            </p>
            <Select
              label="Access level"
              disabled={busy}
              value={access}
              options={accessSchema.options.map((id) => ({ id, name: levels[id].name }))}
              onChange={(v) => {
                clearPairing()
                choose(v as Access)
              }}
            />
            <p className={'field-help ' + (access === 'full-access' ? 'danger' : '')}>
              {levels[access].note}
            </p>
            {pairing && (
              <>
                <label className="field">
                  One-time pairing code
                  <input
                    ref={code}
                    type="password"
                    autoComplete="one-time-code"
                    autoCapitalize="off"
                    spellCheck={false}
                    aria-describedby="t3-pairing-help"
                    required
                    disabled={busy}
                    maxLength={4096}
                    onChange={(e) => markEntered(!!e.currentTarget.value.trim())}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                      e.preventDefault()
                      void submit(true)
                    }}
                  />
                </label>
                <p id="t3-pairing-help" className="field-help">
                  On {computer}, open T3 Code → Sharing &amp; access and create a pairing code for{' '}
                  {label(access)} access.
                </p>
              </>
            )}
            <div className="notice-box">
              <ShieldCheckIcon size={18} />
              <span>
                Only messages you send include the current design. Review proposed canvas changes here. File
                edits follow permissions in T3 Code.
              </span>
            </div>
            {status.connected && status.expiresAt != null && (
              <p>
                Access expires {new Date(status.expiresAt).toLocaleDateString()}. You can revoke it under
                Sharing &amp; access in T3 Code.
              </p>
            )}
          </>
        )}
        {error && error !== status?.error && <Status text={error} />}
        {(status?.connected || status?.savedSession) && (
          <button className="btn ghost danger" disabled={busy} onClick={() => void submit(false)}>
            {status.connected ? 'Disconnect' : 'Reset saved session'}
          </button>
        )}
      </div>
      <footer className="modal-footer">
        <button className="btn ghost" disabled={busy} onClick={close}>
          Cancel
        </button>
        {status?.available ? (
          <button
            className="btn primary"
            disabled={busy || (pairing && (!entered || !status.origin || !status.environmentId))}
            onClick={() => {
              if (status.connected && status.access === access) done(access)
              else void submit(true)
            }}
          >
            {busy && <SpinnerGapIcon className="spin" />}
            {!status.connected ? 'Connect T3 Code' : status.access === access ? 'Continue' : 'Update access'}
          </button>
        ) : (
          <button
            className="btn"
            disabled={busy || !status}
            onClick={() => {
              fail('')
              void checkT3()
            }}
          >
            <ArrowClockwiseIcon />
            Check again
          </button>
        )}
      </footer>
    </>
  )
}

function MachineSelect({
  machines,
  selected,
  onChange,
  disabled,
}: {
  machines: Machine[]
  selected?: string
  onChange: (machine: Machine) => void
  disabled?: boolean
}) {
  const primary = useApp((s) => s.t3?.remoteComputer)
  const hostOption = primary ? primary + ' (T3 host)' : remoteHost ? remoteHost + ' (Strata host)' : undefined
  const options = machines.map((m) => ({
    id: m.id ?? '',
    name: m.local
      ? (hostOption ?? m.label + ' (this computer)')
      : m.label + (m.status !== 'reachable' ? ' (' + m.status + ')' : ''),
    disabled: m.status !== 'reachable',
  }))
  if (!machines.some((m) => m.id === selected))
    options.unshift({ id: selected ?? '', name: 'Computer unavailable', disabled: true })
  return (
    <Select
      label="Computer"
      value={selected ?? ''}
      options={options}
      disabled={disabled}
      onChange={(v) => {
        const m = machines.find((m) => (m.id ?? '') === v)
        if (m) onChange(m)
      }}
    />
  )
}

function modelKey(instance: string, model: string) {
  return JSON.stringify([instance, model])
}
function modelLabel({ driverKind, instanceId, label }: RemoteModel) {
  const provider = driverKind === 'codex' ? 'Codex' : driverKind === 'claudeAgent' ? 'Claude' : driverKind
  return [label, provider, ...(instanceId === driverKind ? [] : [instanceId])].join(' · ')
}
type TargetDraft = {
  environmentId?: string
  projectId: string
  model?: string
  mode?: RuntimeMode
  worktree: boolean
}
function targetDraft(initial?: T3Target): TargetDraft {
  return {
    environmentId: initial?.environmentId,
    projectId: initial?.projectId ?? '',
    model: initial ? modelKey(initial.instanceId, initial.model) : undefined,
    mode: initial?.runtimeMode,
    worktree: !!initial?.worktree,
  }
}
function TargetFields({
  machines,
  onChange,
  editor,
  simple = false,
  disabled = false,
}: {
  machines: Machine[]
  onChange: (target?: T3Target) => void
  editor: { draft: TargetDraft; change: (draft: TargetDraft) => void }
  simple?: boolean
  disabled?: boolean
}) {
  const { access, remoteComputer } = useApp((s) => s.t3) ?? {}
  const { draft, change } = editor
  const { environmentId, projectId, mode, worktree } = draft
  const machine = machines.find((m) => m.id === environmentId && m.status === 'reachable')
  const {
    data: catalog,
    error,
    refresh,
  } = useT3Data<RemoteCatalog>('t3/catalog', machine ? { environmentId } : undefined)
  const project = catalog?.projects.find((p) => p.id === projectId)
  const preferred = catalog?.models.find(
    (m) =>
      m.model === project?.defaultModel &&
      (!project.defaultInstanceId || m.instanceId === project.defaultInstanceId),
  )
  // A new workspace should start on Codex even if the T3 project's usual
  // model belongs to another provider. A saved or explicit choice always
  // wins, including when it is unavailable and must be replaced by hand.
  const codex = catalog?.models.filter((m) => m.driverKind === 'codex') ?? []
  const available = (m: RemoteModel) => allowedModes(m, catalog, access, machine?.access).length > 0
  const chosen = draft.model
    ? catalog?.models.find((m) => modelKey(m.instanceId, m.model) === draft.model)
    : preferred?.driverKind === 'codex' && available(preferred)
      ? preferred
      : (codex.find(available) ?? codex[0] ?? preferred ?? catalog?.models[0])
  const modes = allowedModes(chosen, catalog, access, machine?.access)
  // A supervised connection can offer just one valid policy. Reuse it on
  // first setup so the user doesn't have to make the same choice twice.
  // Any wider grant or unavailable saved policy still needs a deliberate choice.
  const permission = mode
    ? modes.find((id) => id === mode)
    : modes.length === 1 && modes[0] === 'approval-required'
      ? modes[0]
      : undefined
  const missingProject = !!projectId && !project
  const publish = useEffectEvent(onChange)
  useLayoutEffect(() => {
    if (!machine || missingProject || !chosen || !permission) {
      publish(undefined)
      return
    }
    publish({
      environmentId: machine.id,
      environmentLabel: machine.local && remoteComputer ? remoteComputer : machine.label,
      projectId: project?.id,
      projectTitle: project?.title,
      instanceId: chosen.instanceId,
      model: chosen.model,
      runtimeMode: permission,
      worktree: !!project && worktree,
    })
  }, [machine, remoteComputer, missingProject, project, chosen, permission, worktree])
  function projectChanged(id: string) {
    change({
      ...draft,
      projectId: id,
      worktree: false,
      mode: undefined,
    })
  }
  return (
    <div className={'target-fields ' + (simple ? 'simple' : '')}>
      <MachineSelect
        machines={machines}
        disabled={disabled}
        selected={environmentId}
        onChange={(m) => change({ ...targetDraft(), environmentId: m.id })}
      />
      {!machine ? (
        <Status text="The selected computer is unavailable. Check its link in T3 Code or choose another computer." />
      ) : error ? (
        <div className="inline">
          <Status text={error} />
          <Button icon={ArrowClockwiseIcon} label="Try again" onClick={refresh} />
        </div>
      ) : !catalog ? (
        <Status busy text="Loading T3 workspaces…" />
      ) : (
        <>
          <Select
            label="T3 project"
            disabled={disabled}
            value={projectId}
            options={[
              ...(missingProject ? [{ id: projectId, name: 'Project unavailable', disabled: true }] : []),
              { id: '', name: 'New scratch folder' },
              ...catalog.projects.map((p) => ({ id: p.id, name: p.title })),
            ]}
            onChange={projectChanged}
          />
          {missingProject ? (
            <Status text="Choose an available project or a new scratch folder." />
          ) : (
            !simple && (
              <p className="field-help path">
                {project?.path ??
                  'Each new thread gets its own folder on ' +
                    (machine.local ? (remoteComputer ?? workspaceComputer) : machine.label) +
                    '.'}
              </p>
            )
          )}
          {catalog.models.length ? (
            <Select
              label="Model in T3 Code"
              disabled={disabled}
              value={chosen ? modelKey(chosen.instanceId, chosen.model) : ''}
              onChange={(model) => change({ ...draft, model })}
              options={[
                ...(!chosen
                  ? [{ id: '', name: 'Saved model unavailable · choose a model', disabled: true }]
                  : []),
                ...catalog.models.map((m) => ({
                  id: modelKey(m.instanceId, m.model),
                  name: modelLabel(m),
                })),
              ]}
            />
          ) : (
            <Status text="No models are available. Sign in to an agent in T3 Code." />
          )}
          {chosen && chosen.driverKind !== 'codex' && (
            <p className="field-help">
              To use your ChatGPT subscription, choose a Codex instance signed in with ChatGPT on{' '}
              {machine.local && remoteComputer ? remoteComputer : machine.label}.
            </p>
          )}
          {chosen &&
            (modes.length ? (
              <Select
                label="Thread permissions"
                disabled={disabled}
                value={permission ?? ''}
                options={[
                  ...(!permission ? [{ id: '', name: 'Choose permissions', disabled: true }] : []),
                  ...modes.map((id) => ({ id, name: levels[id].name })),
                ]}
                onChange={(id) => change({ ...draft, mode: id as RuntimeMode })}
              />
            ) : (
              <Status
                text={
                  access === 'read-only' || machine.access === 'read-only'
                    ? 'This connection is read only. Choose another computer or update access.'
                    : 'This model cannot run with the available permissions. Choose another model or update access.'
                }
              />
            ))}
          {chosen && !!modes.length && mode && !permission && (
            <Status text={label(mode) + ' is unavailable here. Choose a supported permission level.'} />
          )}
          {permission && (!simple || permission === 'full-access') && (
            <p className={'field-help ' + (permission === 'full-access' ? 'danger' : '')}>
              {permission === 'full-access'
                ? 'This agent can run commands and write files without asking.'
                : levels[permission].note}
            </p>
          )}
          {project && (
            <label className="check worktree">
              <input
                type="checkbox"
                disabled={disabled}
                checked={worktree}
                onChange={(e) => change({ ...draft, worktree: e.target.checked })}
              />
              Use a separate Git worktree
            </label>
          )}
        </>
      )}
    </div>
  )
}

const restrictions = {
  'read-only': 'Read only',
  permissions: 'Needs more access',
  unsupported: 'Unsupported permissions',
  busy: 'In progress',
  linked: 'T3 checks ownership',
}
function ThreadPicker({
  machines,
  initial,
  start,
}: {
  machines: Machine[]
  initial?: T3Target
  start: (busy: boolean) => void
}) {
  const { access, remoteComputer } = useApp((s) => s.t3) ?? {}
  const [environmentId, pick] = useState(initial?.environmentId)
  const [projectId, chooseProject] = useState(initial?.projectId ?? '')
  const [query, type] = useState('')
  const [busy, wait] = useState<string>()
  const [failure, fail] = useState('')
  const machine = machines.find((m) => m.id === environmentId && m.status === 'reachable')
  const catalog = useT3Data<RemoteCatalog>('t3/catalog', machine ? { environmentId } : undefined)
  const missingProject =
    !!projectId && !!catalog.data && !catalog.data.projects.some((p) => p.id === projectId)
  const threads = useT3Data<RemoteThread[]>(
    't3/threads',
    machine && !missingProject ? { environmentId, projectId: projectId || undefined, query } : undefined,
    query ? 180 : 0,
  )
  async function attach(id: string) {
    start(true)
    wait(id)
    fail('')
    try {
      await attachThread(id, environmentId, true)
    } catch (e) {
      fail(errorText(e))
    } finally {
      wait(undefined)
      start(false)
    }
  }
  const projects = catalog.data?.projects ?? []
  return (
    <>
      <div className="inline fields">
        <MachineSelect
          machines={machines}
          selected={environmentId}
          disabled={!!busy}
          onChange={(m) => {
            pick(m.id)
            chooseProject('')
            fail('')
          }}
        />
        <Select
          label="Project"
          value={projectId}
          disabled={!!busy || !machine}
          options={[
            { id: '', name: 'All projects' },
            ...(projectId && !projects.some((p) => p.id === projectId)
              ? [
                  {
                    id: projectId,
                    name: missingProject
                      ? 'Project unavailable'
                      : (initial?.projectTitle ?? 'Selected project'),
                    disabled: true,
                  },
                ]
              : []),
            ...projects.map((p) => ({ id: p.id, name: p.title })),
          ]}
          onChange={(id) => {
            chooseProject(id)
            fail('')
          }}
        />
      </div>
      <label className="field">
        <input
          placeholder="Find a T3 thread by title"
          aria-label="Find a T3 thread"
          disabled={!!busy}
          value={query}
          onChange={(e) => {
            type(e.target.value)
            fail('')
          }}
          maxLength={256}
        />
      </label>
      {failure && <Status text={failure} />}
      {catalog.error && (
        <div className="inline">
          <Status text={catalog.error} />
          <Button icon={ArrowClockwiseIcon} label="Retry catalog" onClick={catalog.refresh} />
        </div>
      )}
      {!machine ? (
        <Status text="The selected computer is unavailable. Check its link in T3 Code or choose another computer." />
      ) : missingProject ? (
        <Status text="This project is unavailable. Choose another project to browse threads." />
      ) : threads.error ? (
        <div className="inline">
          <Status text={threads.error} />
          <Button icon={ArrowClockwiseIcon} label="Retry threads" onClick={threads.refresh} />
        </div>
      ) : !threads.data ? (
        <Status busy text="Loading threads…" />
      ) : threads.data.length ? (
        <div className="t3-list">
          {threads.data.map((t) => {
            const restriction = threadRestriction(t, catalog.data, access, machine.access)
            const details = [
              restriction ? restrictions[restriction] : t.status,
              label(t.runtimeMode),
              t.model,
            ].join(' · ')
            return (
              <button
                key={t.id}
                title={t.title + ' · ' + details}
                disabled={!!busy}
                onClick={() => void attach(t.id)}
              >
                <ChatCircleIcon size={16} />
                <span className="fill truncate">
                  {t.title}
                  <small className="truncate">{details}</small>
                </span>
                {busy === t.id ? <SpinnerGapIcon className="spin" /> : <CaretRightIcon size={14} />}
              </button>
            )
          })}
        </div>
      ) : (
        <p>No matching threads on {machine.local ? (remoteComputer ?? workspaceComputer) : machine.label}.</p>
      )}
      <p className="field-help">
        Open a thread to import its messages into {remoteHost ? 'search on ' + remoteHost : 'local search'}.
        Replies continue in T3 Code when the thread is idle and your access permits it.
        {environmentId &&
          machine &&
          machine.access !== 'full-access' &&
          ' This link can only continue threads it started.'}
      </p>
    </>
  )
}

export function ConnectionDialog({
  intent = 'target',
  onReturn,
}: {
  intent?: Intent
  onReturn?: () => void
}) {
  const status = useApp((s) => s.t3)
  const p = useApp(currentProject)
  const binding = useApp(currentBinding)
  const initial = useApp(currentTarget)
  const destination = useApp((s) => currentDraft(s).destination)
  const defaultTarget = useApp((s) => currentConnection(s).target)
  const preview = useApp(locked)
  const { data: machines, error, refresh } = useT3Data<Machine[]>('t3/machines', {})
  const [page, show] = useState<Intent>(intent)
  const [target, choose] = useState<T3Target>()
  const [editing, edit] = useState<{ key: string; draft: TargetDraft }>()
  const [busy, start] = useState(false)
  const [failure, fail] = useState('')
  const connected = status?.connected
  const forThread = page === 'thread'
  // Keep in-progress choices while visiting Access or reconnecting to the
  // same T3 host. Never carry these IDs into another host or discussion.
  const serverKey = JSON.stringify([status?.remoteComputer, status?.origin, status?.environmentId])
  const editorKey = JSON.stringify([serverKey, page, forThread ? draftKey() : p.id])
  const connectedThread = forThread && binding
  const needsConfirmation = forThread && destination && !initial
  const threadURL = connectedThread && t3ThreadURL(binding.threadId, binding.environmentId)
  const boundMachine = machines?.find((m) => m.id === binding?.environmentId)
  const restriction = binding && threadRestriction(binding, undefined, status?.access, boundMachine?.access)
  const close = onReturn ?? (() => open())
  const nav = (i: Intent) => {
    if (page === i) return
    show(i)
    choose(undefined)
    fail('')
  }
  async function save() {
    if (!target || busy || !machines || !connected || connectedThread) return
    const key = draftKey()
    const dialog = get().dialog
    const stillHere = () =>
      get().projectId === p.id &&
      get().dialog === dialog &&
      draftKey() === key &&
      get().t3?.connected &&
      get().t3?.environmentId === status?.environmentId &&
      get().t3?.origin === status?.origin &&
      get().t3?.access === status?.access
    start(true)
    fail('')
    try {
      await flush()
      if (!stillHere()) throw new Error('The project or connection changed. Choose a workspace again.')
      if (forThread) {
        if (currentBinding()) throw new Error('This discussion is already linked to a T3 Code thread.')
        if (!status?.environmentId)
          throw new Error('Check the T3 Code connection before choosing a workspace.')
        setDraftDestination(key, { via: status.environmentId, target })
      } else {
        const config = await post<ProjectConnection>('t3/target', {
          projectId: p.id,
          target,
          ...(status?.remoteComputer && { viaEnvironmentId: status.environmentId }),
        })
        if (!stillHere()) return
        set((s) => ({ connections: { ...s.connections, [p.id]: config } }))
      }
      notify('Using ' + (target.projectTitle ?? 'a scratch folder') + ' on ' + target.environmentLabel)
      close()
    } catch (e) {
      fail(errorText(e))
    } finally {
      start(false)
    }
  }
  const tabs: Intent[] = onReturn ? ['target', 'account'] : ['target', 'import', 'account']
  return (
    <Modal
      title={!connected ? 'Connect T3 Code' : 'T3 Code'}
      onClose={() => {
        if (!busy) close()
      }}
      className="connect-dialog"
    >
      {connected && (
        <div className="switch-tabs">
          {tabs.map((i) => (
            <button
              key={i}
              disabled={busy}
              className={page === i || (page === 'thread' && i === 'target') ? 'on' : ''}
              onClick={() => nav(i === 'target' && intent === 'thread' ? 'thread' : i)}
            >
              {i === 'target' ? 'Workspace' : i === 'import' ? 'Threads' : 'Access'}
            </button>
          ))}
        </div>
      )}
      {!connected || page === 'account' ? (
        <AccountPane
          key={JSON.stringify([serverKey, status?.available, status?.connected, status?.access])}
          status={status}
          busy={busy}
          start={start}
          close={close}
          done={(access) => {
            refresh()
            nav(
              !onReturn && (access === 'read-only' || intent === 'import')
                ? 'import'
                : intent === 'thread'
                  ? 'thread'
                  : 'target',
            )
          }}
        />
      ) : connectedThread ? (
        <div className="modal-body">
          <div className="provider-row">
            <DesktopIcon size={22} />
            <div className="fill">
              <strong>{binding.environmentLabel}</strong>
              <small>
                {binding.projectTitle ?? 'Scratch folder'} · {binding.model} · {binding.instanceId}
              </small>
              <small>
                {label(binding.runtimeMode)}
                {binding.worktree ? ' · Separate worktree' : ''}
                {restriction ? ' · ' + restrictions[restriction] : ''}
              </small>
            </div>
          </div>
          {machines && boundMachine?.status !== 'reachable' && (
            <Status text="The linked computer is unavailable." />
          )}
          {error && <Status text={error} />}
          {needsConfirmation && (
            <>
              <Status text="This draft was written for a different workspace. Confirm this thread’s destination before sending." />
              <button
                className="btn"
                disabled={busy || !boundMachine || boundMachine.status !== 'reachable'}
                onClick={() => {
                  setDraftDestination(draftKey())
                  close()
                }}
              >
                Use this linked workspace
              </button>
            </>
          )}
          <p>
            This discussion is linked to a T3 thread. Start a new discussion to change its computer, model or
            permissions.
          </p>
          {threadURL && (
            <a className="btn" href={threadURL} target="_blank" rel="noreferrer">
              Open in T3 Code <ArrowSquareOutIcon size={15} />
            </a>
          )}
          <button
            className="btn"
            disabled={preview}
            onClick={() => {
              if (locked()) return
              addThread()
              open({ kind: 'connect', intent: 'thread' })
              nav('thread')
            }}
          >
            <PlusIcon />
            New discussion
          </button>
        </div>
      ) : (
        <>
          <div className="modal-body">
            {error || machines?.length === 0 ? (
              <>
                <Status text={error || 'No computers are available.'} />
                <button className="btn" onClick={refresh}>
                  Retry
                </button>
              </>
            ) : !machines ? (
              <Status busy text="Finding linked computers…" />
            ) : page === 'import' ? (
              <ThreadPicker key={serverKey} machines={machines} initial={initial} start={start} />
            ) : (
              <>
                <p>
                  {forThread
                    ? 'Choose where this discussion will run.'
                    : 'Choose the default workspace for new discussions in ' + p.name + '.'}
                </p>
                {needsConfirmation && (
                  <Status text="The saved workspace belongs to a different T3 connection. Choose a destination for this draft." />
                )}
                <TargetFields
                  key={editorKey}
                  machines={machines}
                  editor={{
                    draft:
                      editing?.key === editorKey
                        ? editing.draft
                        : targetDraft(forThread ? initial : defaultTarget),
                    change: (draft) => edit({ key: editorKey, draft }),
                  }}
                  onChange={choose}
                  disabled={busy}
                />
              </>
            )}
            {failure && <Status text={failure} />}
          </div>
          {page !== 'import' && (
            <footer className="modal-footer">
              <button className="btn ghost" disabled={busy} onClick={close}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={busy || !target || !machines?.length}
                onClick={() => void save()}
              >
                Use workspace
              </button>
            </footer>
          )}
        </>
      )}
    </Modal>
  )
}

const outputLabel = { design: 'Can propose', ask: 'Text only', edit: 'Full canvas access' }
const imageLimit = `Attach up to ${maxPromptImages} images per agent.`
type Assignment = {
  key: number
  prompt: string
  mode: keyof typeof outputLabel
  refs: Reference[]
  images: (ImageAsset | { batch: symbol; index: number })[]
  imageError?: string
  target?: T3Target
  custom?: { draft: TargetDraft; origin?: string }
}
function assignment(key: number, refs: Reference[]): Assignment {
  const ref = refs.length ? refs[key % refs.length] : undefined
  return { key, prompt: '', mode: 'design', refs: ref ? [ref] : [], images: [] }
}
export function RunAgents() {
  const status = useApp((s) => s.t3)
  const target = useApp((s) => currentConnection(s).target)
  const p = useApp(currentProject)
  const board = useApp(currentBoard)
  const preview = useApp(locked)
  const [scope] = useState(() => ({ projectId: p.id, boardId: board.id, refs: referencesForSelection() }))
  const [connecting, connect] = useState(false)
  const [rows, change] = useState<Assignment[]>(() =>
    Array.from({ length: Math.max(2, scope.refs.length) }, (_, i) => assignment(i, scope.refs)),
  )
  const [next, inc] = useState(rows.length)
  const { data: machines, error, refresh } = useT3Data<Machine[]>('t3/machines', {})
  const machine = machines?.find((m) => m.id === target?.environmentId && m.status === 'reachable')
  const catalog = useT3Data<RemoteCatalog>(
    't3/catalog',
    target && machine ? { environmentId: machine.id } : undefined,
  )
  const model = catalog.data?.models.find(
    (m) => m.model === target?.model && m.instanceId === target.instanceId,
  )
  const usable = !!(
    target &&
    model &&
    allowedModes(model, catalog.data, status?.access, machine?.access).includes(target.runtimeMode) &&
    (!target.projectId || catalog.data?.projects.some((project) => project.id === target.projectId))
  )
  const tasks = rows.map((r) => ({
    ...r,
    images: r.images.filter((image) => 'id' in image),
    imageCount: r.images.length,
    pending: r.images.some((image) => 'batch' in image),
    restriction:
      r.images.length > maxPromptImages
        ? imageLimit
        : r.images.length && (r.custom ? r.custom.draft.environmentId : target?.environmentId)
          ? linkedImageError
          : undefined,
  }))
  const valid = tasks.filter((r) => r.prompt.trim() || r.images.length)
  const expired = scope.projectId !== p.id || scope.boardId !== board.id
  const missingRef = valid.some((row) =>
    row.refs.some(
      (ref) =>
        ref.boardId !== board.id ||
        (ref.blockId && !board.blocks.some((b) => b.id === ref.blockId)) ||
        (ref.edgeId && !board.edges.some((e) => e.id === ref.edgeId)),
    ),
  )
  const canStart =
    !preview &&
    !expired &&
    !missingRef &&
    !tasks.some((r) => r.pending || r.imageError || r.restriction) &&
    status?.connected &&
    target &&
    machines?.length &&
    valid.length &&
    valid.every((r) => (r.custom ? r.target : usable))
  const update = (key: number, patch: Partial<Assignment> | ((r: Assignment) => Partial<Assignment>)) =>
    change((prior) =>
      prior.map((r) => (r.key === key ? { ...r, ...(typeof patch === 'function' ? patch(r) : patch) } : r)),
    )
  async function attach(row: { key: number; imageCount: number }, files: File[]) {
    if (!files.length) return
    if (row.imageCount + files.length > maxPromptImages) {
      update(row.key, { imageError: imageLimit })
      return
    }
    // Reserve positions in this task before starting the upload. Batches may
    // finish out of order and deleting a task can renumber its neighbours.
    const batch = Symbol()
    update(row.key, (r) => ({
      images: [...r.images, ...files.map((_, index) => ({ batch, index }))],
      imageError: undefined,
    }))
    try {
      const images = await uploadImages(files)
      update(row.key, (r) => ({
        images: r.images.map((item) => ('batch' in item && item.batch === batch ? images[item.index] : item)),
      }))
    } catch (error) {
      update(row.key, (r) => ({
        images: r.images.filter((item) => !('batch' in item && item.batch === batch)),
        imageError: errorText(error),
      }))
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!canStart || locked() || get().projectId !== scope.projectId || currentBoard().id !== scope.boardId)
      return
    const threads = valid.map((r) => ({
      ...newThread(
        promptPreview({ text: r.prompt.trim(), images: r.images }).split('\n')[0].slice(0, 55),
        scope.boardId,
      ),
      agent: true,
    }))
    updateProject((p) => {
      p.threads.unshift(...threads)
    }, scope.projectId)
    open({ kind: 'agents' })
    for (const [i, r] of valid.entries())
      void sendMessage(r.prompt, {
        threadId: threads[i].id,
        mode: r.mode,
        target: r.custom ? r.target : target,
        refs: r.refs,
        images: r.images,
      }).catch(report)
  }
  if (connecting)
    return (
      <ConnectionDialog
        onReturn={() => {
          refresh()
          catalog.refresh()
          connect(false)
        }}
      />
    )
  return (
    <Modal title="Run agents in parallel" onClose={() => open()} className="agent-modal">
      <form onSubmit={submit}>
        <div className="modal-body">
          <p>
            Each task gets a T3 thread on <strong>{board.title}</strong>. Full canvas access saves edits to{' '}
            <strong>{p.name}</strong> without review. T3 controls file edits, even for text replies. Use
            separate worktrees for overlapping changes.
          </p>
          {preview ? (
            <Status text="Return to your working copy before starting agents." />
          ) : expired ? (
            <Status text="The project or canvas changed. Reopen this form on the intended canvas." />
          ) : (
            missingRef && (
              <Status text="A referenced item was removed. Detach it before starting the agent." />
            )
          )}
          {error && (
            <div className="inline">
              <Status text={error} />
              <Button icon={ArrowClockwiseIcon} label="Retry computers" onClick={refresh} />
            </div>
          )}
          {!status?.connected || !target ? (
            <button type="button" className="btn" disabled={expired} onClick={() => connect(true)}>
              Choose a T3 workspace
              <ArrowRightIcon />
            </button>
          ) : (
            <>
              <div className="provider-row">
                <DesktopIcon size={19} />
                <div className="fill" title={targetDescription(target)}>
                  <div className="truncate">
                    <strong>{target.projectTitle ?? 'Scratch folder'}</strong> · {target.environmentLabel}
                  </div>
                  <small className="truncate">
                    {target.model} · {target.instanceId} · {label(target.runtimeMode)}
                    {target.worktree ? ' · Separate worktree' : ''}
                  </small>
                </div>
                <button className="btn ghost" type="button" disabled={expired} onClick={() => connect(true)}>
                  Change
                </button>
              </div>
              {catalog.error ? (
                <div className="inline">
                  <Status text={catalog.error} />
                  <Button icon={ArrowClockwiseIcon} label="Retry workspace" onClick={catalog.refresh} />
                </div>
              ) : machines && (!machine || (catalog.data && !usable)) ? (
                <Status text="Your default workspace, model or permissions are unavailable. Change the default or choose a workspace for each task." />
              ) : (
                !error && !usable && <Status busy text="Checking workspace…" />
              )}
            </>
          )}
          {tasks.map((r, i) => (
            <div
              className="task-editor"
              key={r.key}
              {...imageInputHandlers((files) => void attach(r, files))}
            >
              <div className="inline">
                <strong>Agent {i + 1}</strong>
                <span className="fill" />
                <Menu
                  className={r.mode === 'edit' ? 'btn ghost task-edit' : 'btn ghost'}
                  label={'Agent ' + (i + 1) + ' output'}
                  valueLabel={outputLabel[r.mode]}
                  align="end"
                  items={[
                    {
                      label: 'Text only',
                      info: 'Return an answer in this discussion',
                      selected: r.mode === 'ask',
                      onClick: () => update(r.key, { mode: 'ask' }),
                    },
                    {
                      label: 'Can propose changes',
                      info: 'Offer canvas edits for your review',
                      selected: r.mode === 'design',
                      onClick: () => update(r.key, { mode: 'design' }),
                    },
                    {
                      label: outputLabel.edit,
                      info: 'Apply and save edits without review in this thread',
                      selected: r.mode === 'edit',
                      onClick: () => update(r.key, { mode: 'edit' }),
                    },
                  ]}
                >
                  {outputLabel[r.mode]}
                  <CaretDownIcon size={12} />
                </Menu>
                <Button
                  label={'Attach images to agent ' + (i + 1)}
                  icon={PaperclipIcon}
                  disabled={r.imageCount >= maxPromptImages}
                  onClick={() =>
                    void chooseImages()
                      .then((files) => attach(r, files))
                      .catch((error) => update(r.key, { imageError: errorText(error) }))
                  }
                />
                <Button
                  label={'Remove task ' + (i + 1)}
                  icon={TrashIcon}
                  disabled={rows.length <= 1}
                  onClick={() => change((prior) => prior.filter((n) => n.key !== r.key))}
                />
              </div>
              {!!r.refs.length && (
                <div className="reference-line">
                  {r.refs.map((ref) => (
                    <span
                      className="ref-tag"
                      key={ref.edgeId ?? ref.blockId ?? ref.boardId}
                      title={ref.title}
                    >
                      <span className="truncate">{ref.title}</span>
                      <button
                        type="button"
                        aria-label={'Detach ' + ref.title + ' from agent ' + (i + 1)}
                        onClick={() => update(r.key, { refs: [] })}
                      >
                        <XIcon size={13} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                aria-label={'Agent ' + (i + 1) + ' task'}
                value={r.prompt}
                onChange={(e) => update(r.key, { prompt: e.target.value })}
                placeholder={
                  i === 0 ? 'Review the memory boundaries…' : 'Test the message queue in a small program…'
                }
                maxLength={60000}
                rows={2}
              />
              <ImageStrip
                images={r.images}
                pending={r.pending}
                onRemove={(index) =>
                  update(r.key, (row) => ({
                    images: row.images.filter((item) => item !== r.images[index]),
                    imageError: row.imageError === imageLimit ? undefined : row.imageError,
                  }))
                }
              />
              {r.imageError && (
                <div className="alert task-image-error" role="alert">
                  <WarningCircleIcon />
                  <span className="fill">{r.imageError}</span>
                  <Button
                    label={'Dismiss image error for agent ' + (i + 1)}
                    icon={XIcon}
                    onClick={() => update(r.key, { imageError: undefined })}
                  />
                </div>
              )}
              {r.restriction && <Status text={r.restriction} />}
              {status?.connected && target && (
                <>
                  <button
                    type="button"
                    className="task-target full"
                    disabled={!machines?.length}
                    aria-expanded={!!r.custom}
                    onClick={() =>
                      update(r.key, {
                        custom: r.custom
                          ? undefined
                          : { draft: targetDraft(target), origin: status.environmentId },
                        target: undefined,
                      })
                    }
                  >
                    <DesktopIcon size={14} />
                    <span className="truncate">
                      {r.custom ? 'Use project default' : 'Choose a different workspace'}
                    </span>
                    <CaretRightIcon size={13} />
                  </button>
                  {r.custom && !!machines?.length && (
                    <TargetFields
                      simple
                      editor={{
                        draft:
                          r.custom.origin === status.environmentId
                            ? r.custom.draft
                            : { ...r.custom.draft, mode: undefined },
                        change: (draft) =>
                          update(r.key, {
                            custom: { draft, origin: status.environmentId },
                            target: undefined,
                          }),
                      }}
                      machines={machines}
                      onChange={(v) => update(r.key, { target: v })}
                    />
                  )}
                </>
              )}
            </div>
          ))}
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              change((prior) => [...prior, assignment(next, scope.refs)])
              inc(next + 1)
            }}
          >
            <PlusIcon />
            Add agent
          </button>
        </div>
        <footer className="modal-footer">
          <button className="btn ghost" type="button" onClick={() => open()}>
            Cancel
          </button>
          <button className="btn primary" disabled={!canStart}>
            Run {valid.length || ''} {valid.length === 1 ? 'agent' : 'agents'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
