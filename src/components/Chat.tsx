import { remoteHost } from '../lib/workspace-host'
import { memo, useEffect, useMemo, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  ArrowDownIcon,
  ArrowSquareOutIcon,
  ArrowUpIcon,
  AtIcon,
  CameraIcon,
  PaperclipIcon,
  BookmarkSimpleIcon,
  CaretDownIcon,
  CaretRightIcon,
  ChatCircleDotsIcon,
  ChatCircleIcon,
  CheckIcon,
  CheckCircleIcon,
  CodeIcon,
  CopyIcon,
  CubeIcon,
  DesktopIcon,
  DotsThreeIcon,
  FileTextIcon,
  GitDiffIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  OpenAiLogoIcon,
  PenNibIcon,
  PlusIcon,
  RobotIcon,
  SpinnerGapIcon,
  SquareIcon,
  TerminalWindowIcon,
  TreeStructureIcon,
  UsersThreeIcon,
  WarningCircleIcon,
  XIcon,
  StopIcon,
  ArrowRightIcon,
  GitBranchIcon,
} from '@phosphor-icons/react'
import {
  useApp,
  get,
  set,
  addThread,
  addRef,
  beginQuestion,
  canvasAccess,
  setCanvasAccess,
  currentDraft,
  draftKey,
  draftTitle,
  retryMessage,
  setMode,
  setRefs,
  keepDecision,
  highlightMessage,
  referencesForSelection,
  draftReferences,
  focusComposer,
  currentBinding,
  currentConnection,
  currentTarget,
  workspaceIntent,
  currentThread,
  currentBoard,
  currentProject,
  selectThread,
  updateProject,
  stopJob,
  open,
  leavePreview,
  locked,
  undo,
  selectBoard,
  sendMessage,
  sendFollowUp,
  setDraft,
  pasteDraftImages,
  removeDraftImage,
  dismissImageError,
  setInlineDraft,
  notify,
  report,
  showVersion,
  viewMessageVersion,
  viewComparison,
  comparisonVersions,
  removeComparison,
  versionLabel,
  previewProposal,
  decideProposal,
  type Mode,
} from '../state'
import { Menu, Button, Modal, type MenuItems } from './ui'
import {
  connectionName,
  findPassage,
  itemFor,
  reference,
  refKey,
  jobStatus,
  questionBefore,
} from '../lib/context'
import { allowedModes, type T3Target } from '../lib/remote'
import { threadMenu } from './Shell'
import { CanvasKeyButton } from './CanvasKey'
import type {
  Activity,
  CanvasReceipt,
  Consultation,
  Message,
  Thread,
  Job,
  Reference,
  VersionComparison,
} from '../lib/model'
import { Part } from '../art/parts'
import { attachThread } from './remote-actions'
import { decisionTarget, discussionEntries, type DiscussionFilter } from '../lib/discussions'
import { revealPassage } from '../lib/passage-highlight'
import { UserPrompt, PassageActions } from './Citations'
import { ConsultationLink, useAgentActions } from './ParentAgents'
import { AgentQueue, FollowUpActions, QueuedMessages, Steered, useAgentQueues } from './FollowUps'
import { usePendingCitation } from './CitationEditor'
import { InlineInstruction } from './InlineInstruction'
import { ImageStrip, imageInputHandlers } from './Images'
import { chooseImages, linkedImageError } from '../lib/images'
import { imageCount, maxPromptImages } from '../lib/model'
import { hasPrompt, promptPreview, promptText } from '../lib/citation-text'
import { targetDescription, label as accessLabel } from '../lib/access'
import '../canvas-access.css'

const modes: Record<Mode, { name: string; detail: string; icon: typeof CubeIcon }> = {
  decision: {
    name: 'Decision',
    detail: 'Save now without running an agent. Future prompts can include this decision.',
    icon: CheckCircleIcon,
  },
  design: { name: 'Design', detail: 'Review proposed canvas edits', icon: PenNibIcon },
  ask: { name: 'Ask', detail: 'Get a text reply', icon: ChatCircleIcon },
  delegate: { name: 'Delegate', detail: 'Ask the agent to use subagents', icon: UsersThreeIcon },
}
const time = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

function openRef(r: Reference, m?: Message) {
  const p = currentProject()
  const contains = (boards: typeof p.boards) =>
    boards.some(
      (b) =>
        b.id === r.boardId &&
        (r.blockId
          ? b.blocks.some((n) => n.id === r.blockId)
          : r.edgeId
            ? b.edges.some((e) => e.id === r.edgeId)
            : true),
    )
  if (contains(p.boards)) leavePreview()
  else {
    // Messages can refer to a draft item before its first saved version.
    // Follow the exact item, keeping the separate version link on the original base.
    const old =
      p.versions.find((v) => v.id === m?.versionId && contains(v.boards)) ??
      p.versions.findLast((v) => contains(v.boards))
    if (!old) return notify('This item is no longer on the canvas.')
    showVersion(old.id)
  }
  selectBoard(r.boardId, itemFor(r))
}

function ReferenceTag({
  item,
  message,
  remove,
}: {
  item: Reference
  message?: Message
  remove?: () => void
}) {
  const block = currentProject()
    .boards.find((b) => b.id === item.boardId)
    ?.blocks.find((n) => n.id === item.blockId)
  return (
    <span className="ref-tag">
      <button onClick={() => openRef(item, message)}>
        {block ? <Part glyph={block.glyph} color={block.color} size={17} /> : <TreeStructureIcon size={14} />}
        <span className="truncate">{item.title}</span>
      </button>
      {remove && (
        <button aria-label={'Remove ' + item.title} onClick={remove}>
          <XIcon size={12} />
        </button>
      )}
    </span>
  )
}

export function ComparisonTag({
  pair,
  messageId,
  removable = false,
}: {
  pair: VersionComparison
  messageId?: string
  removable?: boolean
}) {
  const project = useApp(currentProject)
  const versions = comparisonVersions(project, pair)
  const from = versionLabel(project, pair.from)
  const to = versionLabel(project, pair.to)
  return (
    <span className="ref-tag comparison-tag">
      {versions ? (
        <button
          onClick={() => viewComparison(pair, messageId)}
          title={from + ' · ' + versions.from.name + ' → ' + to + ' · ' + versions.to.name}
          aria-label={'View comparison ' + from + ' → ' + to}
        >
          <GitDiffIcon size={15} />
          {from + ' → ' + to}
        </button>
      ) : (
        <span>Comparison unavailable</span>
      )}
      {removable && (
        <button aria-label="Remove comparison" onClick={removeComparison}>
          <XIcon size={12} />
        </button>
      )}
    </span>
  )
}

function ActivityLine({ item }: { item: Activity }) {
  const failed = item.state === 'failed',
    running = item.state === 'running'
  const Icon = running
    ? SpinnerGapIcon
    : item.kind === 'agent'
      ? RobotIcon
      : item.kind === 'command'
        ? TerminalWindowIcon
        : item.kind === 'file'
          ? FileTextIcon
          : CodeIcon
  return (
    <>
      <Icon size={15} className={running ? 'spin' : undefined} />
      <span className="truncate" title={item.title}>
        {item.title}
      </span>
      {failed ? (
        <span className="activity-failed">Failed</span>
      ) : running ? (
        <span>Running</span>
      ) : (
        <CheckCircleIcon size={14} className="success" aria-label="Completed" />
      )}
    </>
  )
}

export function Activities({ activities, threadId }: { activities: Activity[]; threadId?: string }) {
  const contacts = activities.filter((a) => a.consultation)
  const items = activities.filter((a) => a.kind !== 'status' && !a.consultation)
  return (
    <>
      {contacts.map((item) => (
        <div className="consultation-activity" key={item.id}>
          <ConsultationLink info={item.consultation!} threadId={threadId} />
          <ActivityGroup items={[item]} />
        </div>
      ))}
      {!!items.length && <ActivityGroup items={items} />}
    </>
  )
}

function ActivityGroup({ items }: { items: Activity[] }) {
  const running = items.filter((a) => a.state === 'running').length
  const failed = items.filter((a) => a.state === 'failed').length
  const single = items.length === 1 && (!running || !!items[0].consultation)
  const row = (item: Activity, standalone = false) => {
    if (!item.detail)
      return (
        <div key={item.id} className={standalone ? 'activity activity-line' : 'activity-line'}>
          <ActivityLine item={item} />
        </div>
      )
    return (
      <details key={item.id} className={standalone ? 'activity' : undefined}>
        <summary>
          <CaretRightIcon className="activity-chevron" size={13} />
          <ActivityLine item={item} />
        </summary>
        <pre>{item.detail}</pre>
      </details>
    )
  }
  if (single) return row(items[0], true)
  return (
    <details className="activity">
      <summary>
        <CaretRightIcon className="activity-chevron" size={13} />
        <span>{running ? running + ' running' : items.length + ' actions'}</span>
        {!!failed && <span className="activity-failed">{failed} failed</span>}
      </summary>
      {items.map((item) => row(item))}
    </details>
  )
}

export function WorkspaceName({ target }: { target: T3Target }) {
  return (
    <>
      <span className="truncate">
        {target.environmentLabel} · {target.projectTitle ?? 'Scratch folder'}
      </span>
      {target.worktree && <GitBranchIcon size={14} aria-label="Separate worktree" />}
    </>
  )
}

export function t3ThreadURL(id: string, environment?: string) {
  const t3 = get().t3
  if (!t3?.origin || !t3.environmentId) return ''
  const local = encodeURIComponent(t3.environmentId)
  const origin = remoteHost && t3.webOrigin ? t3.webOrigin : t3.origin
  if (remoteHost && /^http:\/\/(?:127\.|\[::1\])/.test(origin)) return ''
  return (
    origin +
    '/' +
    (environment && environment !== t3.environmentId
      ? 'linked/' + local + '/' + encodeURIComponent(environment)
      : local) +
    '/' +
    encodeURIComponent(id)
  )
}
export function T3ThreadLink({ consultation }: { consultation?: Consultation }) {
  const binding = useApp((s) =>
    consultation?.direction === 'toParent'
      ? s.connections[consultation.projectId]?.bindings[consultation.threadId]
      : currentBinding(s),
  )
  const target = useApp((s) => s.t3)
  if (!target?.connected || !binding) return null
  const url = t3ThreadURL(binding.threadId, binding.environmentId)
  if (!url) return null
  return (
    <a className="ext-thread" href={url} target="_blank" rel="noreferrer">
      Open in T3 Code <ArrowSquareOutIcon size={14} />
    </a>
  )
}
export function PendingRequest({ item, consultation }: { item?: Activity; consultation?: Consultation }) {
  if (item?.id !== 't3-request') return null
  return (
    <div className="pending-request">
      {item.detail && <p>{item.detail}</p>}
      <T3ThreadLink consultation={consultation} />
    </div>
  )
}

export const ResponseText = memo(function ResponseText({
  text,
  messageId,
  threadId,
}: {
  text: string
  messageId: string
  threadId: string
}) {
  return (
    <div className="md" data-passage={messageId} data-cite-thread={threadId}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }) => <span>{alt || 'Image'}</span>,
          table: ({ children }) => (
            <div className="table-wrap">
              <table>{children}</table>
            </div>
          ),
          h1: ({ children }) => <h3>{children}</h3>,
          h2: ({ children }) => <h3>{children}</h3>,
          pre: ({ children }) => (
            <div className="code">
              <Button
                label="Copy code"
                icon={CopyIcon}
                onClick={(e) => copy(e.currentTarget.nextElementSibling?.textContent ?? '')}
              />
              <pre>{children}</pre>
            </div>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  )
})
export function copy(text: string) {
  void navigator.clipboard
    .writeText(text)
    .then(() => notify('Copied to clipboard'))
    .catch(report)
}
export function messageRole(m: Message) {
  const model = m.model?.toLowerCase()
  if (!model && currentProject().sample && !currentBinding()) return 'Codex'
  if (model?.includes('gpt') || model?.includes('codex')) return 'Codex'
  if (model?.includes('claude')) return 'Claude'
  return 'Assistant'
}
export function ProposalCard({ message: m }: { message: Message }) {
  const p = m.proposal!
  const count = p.changes.length
  return (
    <div className={'change-card ' + p.status}>
      <div className="change-caption">
        <div className="change-symbol">
          {p.status === 'applied' ? (
            <CheckIcon weight="bold" size={17} />
          ) : (
            <GitDiffIcon weight="bold" size={18} />
          )}
        </div>
        <div className="fill">
          <strong>{p.title}</strong>
          <small>
            {count} {count === 1 ? 'change' : 'changes'}
            {p.status !== 'pending' ? ' · ' + p.status : ''}
          </small>
        </div>
        {p.status === 'pending' && (
          <Button label="Dismiss changes" icon={XIcon} onClick={() => decideProposal(m.id, 'dismissed')} />
        )}
      </div>
      {p.status === 'pending' && (
        <div className="change-actions">
          <button onClick={() => previewProposal(m.id)}>
            Review changes <ArrowRightIcon size={15} />
          </button>
        </div>
      )}
      {p.status === 'dismissed' && (
        <button className="text-link" onClick={() => decideProposal(m.id, 'pending')}>
          Reopen proposal
        </button>
      )}
    </div>
  )
}

const editStatus = { applied: 'Applied and saved', conflict: 'Changes not applied', undone: 'Undone' }

function EditChange({ change, message }: { change: CanvasReceipt['changes'][number]; message: Message }) {
  const p = currentProject()
  const id = change.id === change.boardId ? undefined : change.id
  const target = (boards: typeof p.boards) =>
    boards.find((b) => b.id === change.boardId && !!reference(b, id))
  const live = target(p.boards)
  const previous = live
    ? undefined
    : (p.versions.find(
        (v) =>
          v.id === (change.action === 'removed' ? message.versionId : message.edit?.versionId) &&
          target(v.boards),
      ) ?? p.versions.findLast((v) => target(v.boards)))
  const board = live ?? (previous && target(previous.boards))
  const label = (
    <span className="fill">
      <strong>
        {change.label}
        {id && board && board.id !== message.boardId && <span> · {board.title}</span>}
      </strong>
      <small>
        {change.action[0].toUpperCase() + change.action.slice(1)} · {change.detail}
      </small>
    </span>
  )
  if (!live && !previous) return <div className="edit-change">{label}</div>
  return (
    <button
      className="edit-change"
      onClick={() => {
        if (previous) {
          viewMessageVersion(previous.id, message.id)
          set({ boardId: change.boardId, focusId: id ? { id } : undefined, selection: id ? [id] : [] })
        } else {
          // A receipt is part of the discussion. Keep it active for follow-up
          // edits even when revealing the item dismisses the inline card.
          const { threadId } = get()
          if (locked()) leavePreview()
          selectBoard(change.boardId, id)
          if (threadId && get().threadId !== threadId) set({ threadId })
        }
      }}
    >
      {label}
      {previous && <small>{versionLabel(p, previous.id)}</small>}
      <ArrowRightIcon size={14} />
    </button>
  )
}

type EditResultProps = { message: Message; previous?: Message; inline?: boolean }

function EditReceipt({ message, previous, inline }: EditResultProps) {
  const edit = message.edit!
  const [expanded, expand] = useState(false)
  const readOnly = useApp(locked)
  const redo = edit.status === 'undone'
  const latest = useApp((s) => s[redo ? 'redo' : 'undo'].at(-1)?.edit?.id === message.id)
  // Keep just one edit landmark when the same result is also on the canvas,
  // or a long discussion contains a number of older receipts.
  const primary = useApp((s) =>
    inline ? s.layout === 'canvas' : currentThread(s)?.messages.at(-1)?.id === message.id,
  )
  const p = currentProject()
  const version = edit.versionId && p.versions.find((v) => v.id === edit.versionId)
  const conflict = edit.status === 'conflict'
  const Icon = conflict ? WarningCircleIcon : redo ? ArrowCounterClockwiseIcon : CheckIcon
  const count = edit.changes.length
  return (
    <section
      role={primary ? 'region' : 'group'}
      aria-label="Canvas edit"
      className={'change-card canvas-edit ' + edit.status}
    >
      <div className="change-caption">
        <div className="change-symbol">
          <Icon weight="bold" size={17} />
        </div>
        <div className="fill">
          <strong>{edit.title}</strong>
          <small role="status">{editStatus[edit.status]}</small>
        </div>
        {!readOnly && latest && !conflict && (
          <button
            className="edit-undo"
            aria-label={redo ? 'Redo canvas edit' : 'Undo canvas edit'}
            title={
              (redo ? 'Redo' : 'Undo') +
              ' in the working copy. Saved versions and subprojects stay available.'
            }
            onClick={() => undo(redo)}
          >
            {redo ? <ArrowClockwiseIcon size={14} /> : <ArrowCounterClockwiseIcon size={14} />}
            {redo ? 'Redo' : 'Undo'}
          </button>
        )}
      </div>
      {conflict && (
        <div className="edit-conflict">
          {edit.error || edit.reason || 'The agent could not apply this edit.'}
          {previous?.role === 'user' && !readOnly && (
            <button onClick={() => retryMessage(previous)}>Edit and retry</button>
          )}
        </div>
      )}
      {version && !conflict && (
        <button className="edit-version" onClick={() => viewMessageVersion(version.id, message.id)}>
          <GitBranchIcon size={15} />
          <span className="truncate">
            View {versionLabel(p, version.id)} · {version.name}
          </span>
          <ArrowSquareOutIcon size={14} />
        </button>
      )}
      {count > 0 && !conflict && (
        <details onToggle={(e) => expand(e.currentTarget.open)}>
          <summary>
            <CaretRightIcon weight="bold" size={12} />
            {count} {count === 1 ? 'change' : 'changes'}
          </summary>
          {expanded && (
            <div className="edit-list">
              {edit.reason && <p>{edit.reason}</p>}
              {edit.changes.map((change) => (
                <EditChange key={change.boardId + '/' + change.id} change={change} message={message} />
              ))}
            </div>
          )}
        </details>
      )}
    </section>
  )
}

export function CanvasEditResult({ message, previous, inline }: EditResultProps) {
  if (message.role !== 'assistant') return null
  if (message.edit) return <EditReceipt message={message} previous={previous} inline={inline} />
  if (
    previous?.mode === 'edit' &&
    message.finishedAt &&
    !message.error &&
    !message.stopped &&
    !message.proposal
  )
    return <small className="edit-empty">No canvas changes submitted</small>
  return null
}

function Bubble({
  m,
  thread,
  job,
  highlight,
  transient = false,
}: {
  m: Message
  thread: Thread
  job?: Job
  highlight: boolean
  transient?: boolean
}) {
  const linked = useApp((s) => s.related?.messageId === m.id)
  const user = m.role === 'user'
  const author = messageRole(m)
  const body = job?.text ?? m.text
  const activities = job?.activities ?? m.activities ?? []
  const status = job && jobStatus(job)
  const v = currentProject().versions.find((v) => v.id === m.versionId)
  const pin = () =>
    updateProject((p) => {
      const msg = p.threads.find((t) => t.id === thread.id)!.messages.find((item) => item.id === m.id)!
      msg.pinned = !msg.pinned
    })
  const index = thread.messages.indexOf(m)
  const prev = user ? undefined : questionBefore(thread, index)
  const paired =
    user &&
    m.consultation &&
    thread.messages[index + 1]?.consultation?.exchangeId === m.consultation.exchangeId
  return (
    <article
      className={
        'bubble ' +
        (user ? 'from-you' : 'from-agent') +
        (highlight ? ' result-focus' : '') +
        (linked ? ' linked-message' : '')
      }
      data-msg={m.id}
      onPointerEnter={() => highlightMessage(m)}
      onPointerLeave={() => highlightMessage()}
    >
      {!user && (
        <header>
          {author === 'Codex' ? <OpenAiLogoIcon size={20} weight="bold" /> : <RobotIcon size={19} />}
          <strong>{author}</strong>
          <time title={new Date(m.createdAt).toLocaleString()}>{time(m.createdAt)}</time>
          {m.pinned && <BookmarkSimpleIcon weight="fill" size={13} />}
        </header>
      )}
      <div className={user ? 'user-copy' : 'answer-copy'}>
        {m.steering && <Steered />}
        {m.consultation && !paired && <ConsultationLink info={m.consultation} threadId={thread.id} />}
        {paired && m.consultation && (
          <small className="consultation-direction">
            {m.consultation.direction === 'toParent' ? 'To ' : 'From '}
            {m.consultation.projectName}
          </small>
        )}
        {user && m.mode === 'edit' && (
          <small className="edit-granted">
            <PenNibIcon size={13} />
            Full canvas access
          </small>
        )}
        {!!(m.comparison || (!m.edit && m.refs?.length)) && (
          <div className="reference-line">
            {m.comparison && <ComparisonTag pair={m.comparison} messageId={m.id} />}
            {!m.edit && m.refs?.map((r, i) => <ReferenceTag key={i} item={r} message={m} />)}
          </div>
        )}
        {!user && <Activities activities={activities} threadId={thread.id} />}
        {user ? (
          <UserPrompt message={m} />
        ) : (
          body && <ResponseText text={body} messageId={m.id} threadId={thread.id} />
        )}
        {m.decisions?.length === 1 && (
          <button
            className="message-kept"
            title={m.decisions[0].quote}
            onClick={() => selectThread(thread.id, m.id, decisionTarget(m.decisions![0]))}
          >
            <CheckCircleIcon size={14} weight="fill" />
            Decision · {m.decisions[0].refs[0]?.title}
          </button>
        )}
        {m.decisions && m.decisions.length > 1 && (
          <Menu
            className="message-kept"
            label="Saved passages"
            valueLabel={m.decisions.length + ' decisions'}
            items={m.decisions.toReversed().map((decision) => ({
              label: decision.refs[0].title,
              info: decision.quote.slice(0, 120),
              icon: CheckCircleIcon,
              onClick: () => selectThread(thread.id, m.id, decisionTarget(decision)),
            }))}
          >
            <CheckCircleIcon size={14} weight="fill" />
            {m.decisions.length} decisions
            <CaretDownIcon size={12} />
          </Menu>
        )}
        {m.proposal && <ProposalCard message={m} />}
        {!job && <CanvasEditResult message={m} previous={prev} />}
        {job && (
          <div className="streaming">
            <SpinnerGapIcon className="spin" size={15} />
            {status?.title ?? 'Waiting for T3 Code'}
          </div>
        )}
        {job && <PendingRequest item={status} consultation={m.consultation} />}
        {m.stopped && <p className="stopped">Stop requested. Check the thread in T3 Code.</p>}
        {m.error && (
          <div className="failure">
            <WarningCircleIcon size={17} />
            <span>{m.error}</span>
          </div>
        )}
        {(m.error || m.stopped) && (
          <div className="retry">
            {prev?.role === 'user' && prev.consultation?.direction !== 'fromChild' && (
              <button onClick={() => retryMessage(prev)}>
                <ArrowClockwiseIcon size={14} />
                Retry
              </button>
            )}
            <T3ThreadLink consultation={m.consultation} />
          </div>
        )}
        {!job && m.runId && !m.finishedAt && !m.text && !m.error && !m.stopped && (
          <p className="stopped">No result recorded. Check the T3 thread before retrying.</p>
        )}
        {!job && !transient && (
          <div className="msg-actions">
            <Button label={m.pinned ? 'Unpin message' : 'Pin message'} onClick={pin}>
              <BookmarkSimpleIcon size={14} weight={m.pinned ? 'fill' : 'regular'} />
            </Button>
            <Button
              label="Show on canvas"
              icon={TreeStructureIcon}
              onClick={() => selectThread(thread.id, m.id, { inline: true })}
            />
            {body || m.citations?.length ? (
              <Button label="Copy message" onClick={() => copy(user ? promptText(m) : body)}>
                <CopyIcon size={14} />
              </Button>
            ) : null}
            {v && v.id !== m.edit?.versionId && (
              <button onClick={() => viewMessageVersion(v.id, m.id)} title={'View ' + v.name}>
                {versionLabel(currentProject(), v.id)}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

export function keepFromMessage(m: Message, t: Thread, quote?: string, refs?: Reference[]) {
  const r = refs?.length ? refs : referencesForSelection()
  const linked = r.length ? r : (findPassage(t, m.id)?.refs.filter((v) => !!itemFor(v)) ?? [])
  const final = linked.length ? linked : [reference(currentBoard())!]
  keepDecision(t.id, m.id, quote || promptText(m, false), final)
}

export function Conversation({
  thread,
  highlight,
  docked = false,
}: {
  thread: Thread
  highlight?: string
  docked?: boolean
}) {
  const jobs = useApp((s) => s.jobs)
  const focus = useApp((s) => (s.lens?.messageId ? s.lens : s.chatFocus))
  const ref = useRef<HTMLDivElement>(null)
  const length = thread.messages.length
  const found = highlight ? thread.messages.findIndex((m) => m.id === highlight) : -1
  const windowFor = () => ({
    from: Math.max(0, found >= 0 ? found - 14 : length - 36),
    end: found >= 0 ? Math.min(found + 15, length) : length,
  })
  const [range, update] = useState(windowFor)
  const [above, setAbove] = useState(false)
  const [jump, doJump] = useState(0)
  const follow = useRef(!highlight)
  const manual = useRef(false)
  const scrolling = useRef<{ id: string; offset: number } | undefined>(undefined)
  const previous = useRef({ highlight, length })
  const last = thread.messages.at(-1)
  const activeJob = last?.runId ? jobs[last.runId] : undefined
  const elFor = (el: HTMLElement, id?: string) =>
    id && Array.from(el.querySelectorAll<HTMLElement>('[data-msg]')).find((n) => n.dataset.msg === id)
  function latest() {
    if (docked) set({ chatFocus: undefined })
    follow.current = true
    scrolling.current = undefined
    update({ from: Math.max(0, length - 36), end: length })
    doJump((n) => n + 1)
  }
  useLayoutEffect(() => {
    const old = previous.current
    previous.current = { highlight, length }
    if (highlight !== old.highlight || length < old.length) {
      follow.current = !highlight
      scrolling.current = undefined
      update(windowFor())
    } else if (length > old.length) {
      if (last?.role === 'user' || (last?.runId && !last.finishedAt)) follow.current = true
      if (follow.current) update({ from: Math.max(0, length - 36), end: length })
    }
  }, [highlight, length])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const target = scrolling.current
    const node = elFor(el, target?.id ?? highlight)
    if (target && node) el.scrollTop += node.getBoundingClientRect().top - target.offset
    else if (follow.current) el.scrollTop = el.scrollHeight
    else if (node && highlight)
      el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - 24
    scrolling.current = undefined
    setAbove(range.end < length || el.scrollHeight - el.clientHeight - el.scrollTop > 50)
    if (!target && node && highlight && focus?.messageId === highlight) {
      const decision = thread.messages[found]?.decisions?.find((d) => d.id === focus.decisionId)
      const search = focus.search?.messageId === highlight ? focus.search : undefined
      return revealPassage(
        el,
        node.querySelector('.user-copy,.answer-copy>.md'),
        decision?.quote ?? search?.snippet,
        decision ? undefined : search?.match,
        focus.citation,
      )
    }
  }, [range, highlight, jump, focus])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const bottom = () => {
      if (follow.current) el.scrollTop = el.scrollHeight
      setAbove(range.end < length || el.scrollHeight - el.clientHeight - el.scrollTop > 50)
    }
    const observer = new ResizeObserver(bottom)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [range])
  useLayoutEffect(() => {
    const el = ref.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [activeJob, last])
  function more(previous: boolean) {
    const el = ref.current!
    const list = el.querySelectorAll<HTMLElement>('[data-msg]')
    const node = previous ? list[0] : list[list.length - 1]
    follow.current = false
    if (node) scrolling.current = { id: node.dataset.msg!, offset: node.getBoundingClientRect().top }
    const from = previous ? Math.max(0, range.from - 32) : Math.max(range.from, range.end - 52)
    const end = previous ? Math.min(range.end, range.from + 52) : Math.min(length, range.end + 32)
    update({ from, end })
  }
  return (
    <div className="conversation">
      <div
        className="chat-scroll"
        ref={ref}
        tabIndex={0}
        role="region"
        aria-label="Messages"
        onPointerDown={() => {
          manual.current = true
        }}
        onWheel={() => {
          manual.current = true
        }}
        onKeyDown={() => {
          manual.current = true
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          const atEnd = range.end >= length && el.scrollHeight - el.clientHeight - el.scrollTop < 50
          if (manual.current) follow.current = atEnd && !highlight
          setAbove(!atEnd)
        }}
      >
        <div className="messages-inner">
          {range.from > 0 && (
            <button className="load-older" onClick={() => more(true)}>
              Show earlier messages
            </button>
          )}
          {thread.messages.slice(range.from, range.end).flatMap((m) => {
            const job = m.runId ? jobs[m.runId] : undefined
            // Until the reply commits, steering messages belong to the live
            // run. Keep them visible without allowing edits to unsaved rows.
            const bubble = (
              <Bubble key={m.id} m={m} thread={thread} job={job} highlight={m.id === highlight} />
            )
            return job?.steers?.length
              ? [
                  ...job.steers.map((guide) => (
                    <Bubble key={guide.id} m={guide} thread={thread} highlight={false} transient />
                  )),
                  bubble,
                ]
              : bubble
          })}
          {range.end < length && (
            <button className="load-older" onClick={() => more(false)}>
              Show later messages
            </button>
          )}
        </div>
      </div>
      {docked && above && (
        <button className="to-bottom float" aria-label="Jump to latest" onClick={latest}>
          <ArrowDownIcon size={15} />
          Latest
        </button>
      )}
      <PassageActions
        scope={ref}
        onKeep={(id, quote) => {
          const m = thread.messages.find((m) => m.id === id)
          if (m) keepFromMessage(m, thread, quote)
        }}
      />
    </div>
  )
}

export function Transcript() {
  const thread = useApp(currentThread)
  const highlight = useApp((s) => s.lens?.messageId ?? s.chatFocus?.messageId)
  const length = thread?.messages.length ?? 0
  const binding = useApp(currentBinding)
  const [syncing, sync] = useState(false)
  if (!thread) return null
  return (
    <Modal title={thread.title} className="reading" onClose={() => open()}>
      <div className="reading-head">
        <span>
          {length} {length === 1 ? 'message' : 'messages'}
          {currentProject().sample && !binding ? ' · Example project' : ''}
        </span>
        <span className="fill" />
        {binding && (
          <>
            <T3ThreadLink />
            <Button
              label="Refresh from T3 Code"
              icon={syncing ? SpinnerGapIcon : ArrowClockwiseIcon}
              disabled={syncing}
              onClick={() => {
                sync(true)
                void attachThread(binding.threadId, binding.environmentId)
                  .catch(report)
                  .finally(() => sync(false))
              }}
            />
          </>
        )}
        <Button label="Search messages" icon={MagnifyingGlassIcon} onClick={() => open({ kind: 'search' })} />
        <Menu label="Discussion options" align="end" className="ib" items={threadMenu(thread)}>
          <DotsThreeIcon weight="bold" size={18} />
        </Menu>
      </div>
      <Conversation key={thread.id} thread={thread} highlight={highlight} />
      <footer className="modal-footer">
        <span className="soft">Highlight a reply to cite it or save a decision.</span>
        <span className="fill" />
        <button className="btn primary" onClick={() => open()}>
          Back to canvas
        </button>
      </footer>
    </Modal>
  )
}

function fitInstruction(input: HTMLElement) {
  if (!(input instanceof HTMLTextAreaElement)) return
  input.style.height = 'auto'
  input.style.height = Math.min(input.scrollHeight, 140) + 'px'
}

export function Composer({ docked = false }: { docked?: boolean }) {
  const t = useApp(currentThread)
  const { askAgent } = useAgentActions()
  const granted = useApp(canvasAccess)
  const project = useApp((s) => currentProject(s).name)
  const connected = useApp((s) => s.t3?.connected)
  const status = useApp((s) => s.t3)
  const target = useApp(currentTarget)
  const binding = useApp(currentBinding)
  const key = useApp(draftKey)
  const { text, mode, refs: explicit, comparison, citations, images } = useApp(currentDraft)
  const uploads = useApp((s) => s.uploads[key])
  const count = imageCount({ images, citations })
  const linked = count > 0 && mode !== 'decision' && !!target?.environmentId
  const job = useApp((s) =>
    Object.values(s.jobs).find((j) => j.threadId === s.threadId && j.projectId === s.projectId),
  )
  const [sending, setSending] = useState<{ key: string; action: 'steer' | 'queue' }>()
  const busy = sending?.key === key ? sending.action : undefined
  const board = useApp(currentBoard)
  const input = useRef<HTMLElement>(null)
  const preview = usePendingCitation(key)
  // Keep undo available while the user is still editing after deleting the
  // last chip. Return to the normal textarea on blur or a discussion change.
  const [undoKey, setUndoKey] = useState<string>()
  const chips = preview ?? citations
  const rich = !!chips?.length || undoKey === key
  const ready = !uploads && !linked && hasPrompt({ text, citations, images })
  const [compact, setCompact] = useState(false)
  const selected = useApp((s) => s.selection)
  const lens = useApp((s) => s.lens)
  const [at, setAt] = useState<string>()
  const [focused, setFocused] = useState(false)
  const [focus, setFocus] = useState(0)
  const eligible = board.blocks.filter((n) => n.kind !== 'drawing')
  const connections = useMemo(() => {
    let titles: Map<string, string> | undefined
    return board.edges
      .filter((e) => e.label || e.fromPart || e.toPart)
      .map((e) => {
        if (!e.fromPart && !e.toPart) return { id: e.id, label: e.label }
        titles ??= new Map(board.blocks.map((n) => [n.id, n.title]))
        return { id: e.id, label: connectionName(e, titles.get(e.from), titles.get(e.to)) }
      })
  }, [board])
  const suggestions =
    at === undefined
      ? []
      : eligible.filter((n) => n.title.toLowerCase().includes(at.toLowerCase())).slice(0, 8)
  const references = draftReferences()
  const limited = t?.archived || binding?.readOnly
  const canEdit = mode === 'design' || mode === 'delegate'
  const editing = job && t?.messages.at(-2)?.mode === 'edit'
  const direct = canEdit && granted
  const accessHint =
    'Design and Delegate can save edits to ' +
    project +
    ' without review until you turn this off in this discussion. T3 file permissions stay the same.'
  const needsAccess =
    connected && target && !allowedModes(undefined, undefined, status?.access).includes(target.runtimeMode)
  const stopping = job && jobStatus(job)?.id === 't3-stop'
  const unavailable = !job
    ? undefined
    : stopping
      ? 'Waiting for the agent to stop.'
      : t?.messages.at(-1)?.consultation
        ? 'Wait for the agent to reply before sending a follow-up.'
        : mode === 'decision'
          ? 'Decisions stay local. Choose another mode to message this agent.'
          : undefined
  const queueOnly = count
    ? 'Use Queue to send images after this turn.'
    : comparison
      ? 'Use Queue for version comparisons.'
      : undefined
  useLayoutEffect(() => {
    if (input.current) fitInstruction(input.current)
  }, [text, key, focused, rich])
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    // A pane drag can rewrap the same draft without a keystroke. Only respond
    // to width changes so adjusting the height cannot trigger a resize loop.
    let width = 0
    const resized = () => {
      const next = el.offsetWidth
      if (next === width) return
      width = next
      setCompact(!docked && width < 310)
      fitInstruction(el)
    }
    resized()
    const observer = new ResizeObserver(resized)
    observer.observe(el)
    return () => observer.disconnect()
  }, [limited, docked, rich, key])
  useEffect(() => {
    setAt(undefined)
    setUndoKey(undefined)
  }, [key])
  async function follow(action: 'steer' | 'queue') {
    if (!job || !ready || busy || limited) return
    const reason = unavailable || (action === 'steer' && queueOnly)
    if (reason) return notify(reason)
    setAt(undefined)
    const pending = { key, action }
    setSending(pending)
    input.current?.focus({ preventScroll: true })
    try {
      await sendFollowUp(job.id, action)
      // Clearing the last citation replaces the rich editor with a textarea.
      // Continue typing there unless focus moved elsewhere in the meantime.
      if (rich)
        requestAnimationFrame(() => {
          if (draftKey() === key && document.activeElement === document.body && !get().dialog)
            input.current?.focus({ preventScroll: true })
        })
    } catch (error) {
      report(error)
    } finally {
      setSending((current) => (current === pending ? undefined : current))
    }
  }
  function send() {
    if (!ready || job || limited || busy) return
    input.current?.blur()
    setAt(undefined)
    void sendMessage(text, { refs: references }).catch(report)
  }
  function add(r: Reference) {
    if (at !== undefined) setDraft(key, text.slice(0, text.lastIndexOf('@')))
    addRef(r)
    setAt(undefined)
  }
  function removeRef(r: Reference) {
    setRefs((explicit ?? []).filter((x) => refKey(x) !== refKey(r)))
    if (r.boardId !== board.id) return
    if (selected.includes(itemFor(r) ?? '')) set({ selection: selected.filter((i) => i !== itemFor(r)) })
    if (lens?.itemId && lens.itemId === itemFor(r)) set({ lens: { ...lens, excludedFromDraft: key } })
  }
  function rememberCaret(el: HTMLTextAreaElement) {
    // Some browsers reset selectionEnd when touch selection moves into a
    // different element, even while the textarea retains keyboard focus.
    if (window.getSelection()?.isCollapsed !== false) el.dataset.caret = String(el.selectionEnd)
  }
  function mention(value: string) {
    setAt(value.match(/(?:^|\s)@([^@\n]{0,30})$/)?.[1])
    setFocus(0)
  }
  function keydown(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (suggestions.length) {
      if (e.key === 'Escape') {
        e.preventDefault()
        setAt(undefined)
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setFocus((focus + (e.key === 'ArrowUp' ? -1 : 1) + suggestions.length) % suggestions.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const n = suggestions[focus] ?? suggestions[0]
        add(reference(board, n.id)!)
        return
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      input.current?.blur()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      if (e.repeat) return
      if (job) void follow(e.ctrlKey || e.metaKey ? 'steer' : 'queue')
      else send()
    }
  }
  const ModeIcon = modes[mode].icon
  const detail =
    docked ||
    !!focused ||
    !!text ||
    !!selected.length ||
    !!explicit?.length ||
    !!chips?.length ||
    !!images?.length ||
    !!uploads ||
    !!comparison ||
    !!job ||
    (!!t && !lens)
  const origin = references[0]?.title
  const shortHint = job
    ? 'Steer or queue…'
    : direct
      ? 'Describe an edit…'
      : mode === 'decision'
        ? 'Record a decision…'
        : mode === 'delegate'
          ? 'Assign a task…'
          : t?.messages.length
            ? 'Continue…'
            : mode === 'ask'
              ? 'Ask a question…'
              : 'Ask or edit…'
  const placeholder =
    mode === 'decision'
      ? 'Record a decision on ' + (origin ?? board.title) + '…'
      : job
        ? 'Guide this turn or queue a follow-up…'
        : direct
          ? mode === 'delegate'
            ? 'Describe the edits to delegate…'
            : 'Describe what to change on ' + (origin ?? board.title) + '…'
          : docked
            ? origin
              ? 'Ask about ' + origin + '…'
              : mode === 'ask'
                ? 'Ask about this design…'
                : mode === 'delegate'
                  ? 'Describe the tasks to delegate…'
                  : 'Ask about the design or request a change…'
            : t?.messages.length
              ? 'Continue on ' + (origin ?? t.title) + '…'
              : origin
                ? 'Ask about ' + origin + ' or propose a change…'
                : 'Ask about the system or describe a change…'
  const imageLimit = count + (uploads?.count ?? 0) >= maxPromptImages
  function choose() {
    void chooseImages()
      .then((files) => {
        if (files.length && draftKey() === key) {
          pasteDraftImages(key, files)
          focusComposer()
        }
      })
      .catch(report)
  }
  const control: MenuItems = [
    { label: 'Attach images', icon: PaperclipIcon, disabled: imageLimit, onClick: choose },
    {
      label: 'Attach canvas snapshot',
      icon: CameraIcon,
      disabled: imageLimit || !board.blocks.length,
      onClick: () => {
        pasteDraftImages(key, async () => {
          const { boardAttachment } = await import('../lib/board-export')
          return boardAttachment(board)
        })
        focusComposer()
      },
    },
    null,
    askAgent,
    { label: 'Reference canvas', icon: TreeStructureIcon, onClick: () => add(reference(board)!) },
    null,
    ...eligible.map((n) => ({
      label: n.title,
      selected: references.some((r) => r.blockId === n.id),
      icon: CubeIcon,
      onClick: () => add(reference(board, n.id)!),
    })),
    ...connections.map(({ id, label }) => ({
      label,
      icon: GitBranchIcon,
      onClick: () => add(reference(board, id)!),
    })),
  ]
  return (
    <>
      <div
        className={docked ? 'composer docked-composer' : 'composer float'}
        data-active={detail || undefined}
        data-working={!!job || undefined}
        {...(!limited && imageInputHandlers((files) => pasteDraftImages(key, files)))}
        // Keep controls in place while focus moves from the textarea to a
        // switch, reference or thread button. This also works with Tab.
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false)
        }}
      >
        {suggestions.length > 0 && (
          <div className="mention-menu float">
            {suggestions.map((n, i) => (
              <button
                key={n.id}
                className={i === focus ? 'focused' : ''}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => add(reference(board, n.id)!)}
              >
                <Part glyph={n.glyph} color={n.color} size={20} />
                {n.title}
              </button>
            ))}
          </div>
        )}
        <div className="composer-context">
          <QueuedMessages key={key} />
          {detail && !!(comparison || references.length || (t && !docked)) && (
            <div className="reference-line">
              {comparison && <ComparisonTag pair={comparison} removable />}
              {!docked && t && (t.messages.length > 0 || !comparison) && (
                <span className="ref-tag discussion-tag">
                  <button
                    className="truncate"
                    onClick={() =>
                      t.messages.length ? open({ kind: 'transcript' }) : open({ kind: 'threads' })
                    }
                  >
                    <ChatCircleIcon size={13} />
                    <span className="truncate">{t.title}</span>
                  </button>
                  <button aria-label="Start a separate discussion" onClick={() => beginQuestion(references)}>
                    <XIcon size={12} />
                  </button>
                </span>
              )}
              {references.map((r) => (
                <ReferenceTag item={r} key={refKey(r)} remove={() => removeRef(r)} />
              ))}
            </div>
          )}
          {!limited && (
            <ImageStrip
              images={images}
              pending={!!uploads?.count}
              onRemove={(i) => removeDraftImage(key, i)}
            />
          )}
        </div>
        {!limited && (uploads?.error || linked) && (
          <div role="alert" className="composer-image-error">
            <WarningCircleIcon size={16} />
            <span className="fill">{uploads?.error || linkedImageError}</span>
            {uploads?.error && (
              <Button label="Dismiss image error" icon={XIcon} onClick={() => dismissImageError(key)} />
            )}
          </div>
        )}
        {!limited && job && !linked && !uploads?.error && (unavailable || queueOnly) && (
          <div className="follow-up-note" role="status">
            {unavailable || queueOnly}
          </div>
        )}
        {limited ? (
          <div className="read-only-reason">
            <span>This discussion is read only.</span>
            <button className="btn" onClick={() => beginQuestion(references)}>
              <PlusIcon />
              New discussion
            </button>
          </div>
        ) : (
          <div className="composer-controls">
            <Menu
              above
              label="Agent mode"
              valueLabel={modes[mode].name}
              className="mode-picker"
              items={(['design', 'ask', 'delegate', 'decision'] as Mode[]).map((m) => ({
                label: modes[m].name,
                info:
                  granted && m === 'design'
                    ? 'Apply canvas edits without review'
                    : granted && m === 'delegate'
                      ? 'Use subagents and apply canvas edits without review'
                      : modes[m].detail,
                selected: m === mode,
                icon: modes[m].icon,
                onClick: () => {
                  setMode(m)
                  focusComposer()
                },
              }))}
            >
              <ModeIcon size={18} />
              <span>{modes[mode].name}</span>
              <CaretDownIcon size={11} />
            </Menu>
            <span className="bar" />
            {rich ? (
              <InlineInstruction
                key={key}
                input={input}
                value={{ text, citations: chips ?? [] }}
                onChange={(next) => {
                  setUndoKey(next.citations.length ? undefined : key)
                  setInlineDraft(key, next.text, next.citations, references)
                  mention(next.text)
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => {
                  setAt(undefined)
                  setUndoKey(undefined)
                }}
                onKeyDown={keydown}
              />
            ) : (
              <textarea
                key={key}
                data-instruction=""
                placeholder={compact ? shortHint : placeholder}
                ref={(el) => {
                  input.current = el
                }}
                value={text}
                maxLength={100000}
                rows={docked ? 2 : 1}
                aria-label="Design instruction"
                onChange={(e) => {
                  const value = e.target.value
                  e.currentTarget.dataset.caret = String(e.currentTarget.selectionEnd)
                  setDraft(key, value, references)
                  mention(value)
                }}
                onSelect={(e) => rememberCaret(e.currentTarget)}
                onBlur={(e) => {
                  rememberCaret(e.currentTarget)
                  setAt(undefined)
                }}
                onFocus={() => setFocused(true)}
                onKeyDown={keydown}
              />
            )}
            <Button
              label="Attach images"
              className="attach-images"
              icon={PaperclipIcon}
              disabled={imageLimit}
              onClick={choose}
            />
            <Menu className="ib add-context" above align="end" label="Add context" items={control}>
              <AtIcon size={19} />
            </Menu>
            {docked && (
              <button
                className="chat-target"
                aria-label={
                  mode === 'decision'
                    ? 'Local decision'
                    : connected && target
                      ? 'Choose model and workspace · ' + target.model
                      : 'T3 Code'
                }
                title={
                  mode === 'decision'
                    ? 'Save locally'
                    : connected && target
                      ? targetDescription(target)
                      : 'Choose a T3 Code workspace'
                }
                disabled={mode === 'decision'}
                onClick={() => open({ kind: 'connect', intent: needsAccess ? 'account' : workspaceIntent() })}
              >
                <span className="truncate">
                  {mode === 'decision' ? 'Local' : connected && target ? target.model : 'T3 Code'}
                </span>
                {mode !== 'decision' && <CaretDownIcon size={11} />}
              </button>
            )}
            {job ? (
              <>
                <FollowUpActions
                  send={follow}
                  ready={ready}
                  busy={busy}
                  unavailable={unavailable}
                  queueOnly={queueOnly}
                  queueMode={modes[mode].name + ' mode' + (direct ? ' with autosave' : '')}
                />
                <Button
                  className="send"
                  label="Stop agent"
                  disabled={stopping}
                  onClick={() => stopJob(job.id)}
                >
                  <SquareIcon weight="fill" size={12} />
                </Button>
              </>
            ) : (
              <Button
                className="send"
                label={mode === 'decision' ? 'Save decision' : 'Send message'}
                disabled={!ready || !!busy}
                onClick={send}
              >
                {mode === 'decision' ? (
                  <CheckIcon size={17} weight="bold" />
                ) : (
                  <ArrowUpIcon size={19} weight="bold" />
                )}
              </Button>
            )}
          </div>
        )}
        {!limited && (canEdit || editing) && (
          <div className="canvas-access">
            <button
              type="button"
              role="switch"
              aria-label="Full canvas access"
              aria-checked={granted}
              aria-description={accessHint}
              title={accessHint}
              onClick={() => setCanvasAccess(!granted)}
            >
              <span className="canvas-access-track" aria-hidden="true" />
              Full canvas access
            </button>
            <span className="truncate" title={accessHint}>
              {granted ? 'Autosave in ' + project : 'Review first'}
            </span>
          </div>
        )}
        {!docked && (focused || text || images?.length || needsAccess || (binding && !lens)) && !limited && (
          <div className="compose-foot">
            {mode === 'decision' ? (
              <span>No agent runs now · Available as future context</span>
            ) : (
              <button
                className="truncate"
                onClick={() => open({ kind: 'connect', intent: needsAccess ? 'account' : workspaceIntent() })}
              >
                <DesktopIcon size={13} />
                <span
                  className="truncate"
                  title={connected && target ? targetDescription(target) : undefined}
                >
                  {needsAccess
                    ? 'Review T3 permissions'
                    : connected && target
                      ? target.environmentLabel +
                        ' · ' +
                        target.model +
                        ' · ' +
                        accessLabel(target.runtimeMode)
                      : 'Choose a T3 Code workspace'}
                </span>
                <CaretDownIcon size={11} />
              </button>
            )}
            <span className="fill" />
            {!!t && <T3ThreadLink />}
          </div>
        )}
      </div>
      {!docked && (
        <button
          className="computer-switch"
          title={connected && target ? targetDescription(target) : undefined}
          onClick={() => open({ kind: 'connect', intent: workspaceIntent() })}
        >
          <DesktopIcon size={17} />
          {connected && <span className="status-dot" />}
          {connected && target ? <WorkspaceName target={target} /> : 'T3 Code'}
          <CaretDownIcon size={12} />
        </button>
      )}
    </>
  )
}

export function Discussions() {
  const p = useApp(currentProject)
  const drafts = useApp((s) => s.drafts)
  const jobs = useApp((s) => s.jobs)
  const [filter, choose] = useState<DiscussionFilter>('All')
  const [query, type] = useState('')
  const [limit, load] = useState(60)
  const entries = useMemo(() => discussionEntries(p, filter), [p.threads, filter])
  const terms = query.trim().toLowerCase()
  const rows = !terms
    ? entries
    : entries.filter(({ t, source, decision }) =>
        [
          draftTitle(t, p.id, drafts),
          decision?.quote,
          decision?.refs.map((r) => r.title).join(' '),
          source?.proposal?.title,
          source?.proposal?.reason,
          source?.edit?.title,
          source?.edit?.reason,
        ].some((text) => text?.toLowerCase().includes(terms)),
      )
  return (
    <Modal title="Discussions" className="discussion-list" onClose={() => open()}>
      <div className="discussion-actions">
        <div className="switch-tabs">
          {(['All', 'Decisions', 'Proposals'] as const).map((f) => (
            <button
              key={f}
              className={f === filter ? 'on' : ''}
              aria-pressed={f === filter}
              onClick={() => {
                choose(f)
                load(60)
              }}
            >
              {f}
            </button>
          ))}
        </div>
        <span className="fill" />
        <Button
          label="Search all messages"
          icon={MagnifyingGlassIcon}
          onClick={() => open({ kind: 'search' })}
        />
        <Menu
          className="ib"
          align="end"
          label="All discussion options"
          items={[
            {
              label: 'Open from T3 Code',
              icon: LinkIcon,
              onClick: () => open({ kind: 'connect', intent: 'import' }),
            },
            {
              label: 'Pinned messages',
              icon: BookmarkSimpleIcon,
              onClick: () => open({ kind: 'search', pinned: true }),
            },
            { label: 'Archived discussions', icon: FileTextIcon, onClick: () => open({ kind: 'archive' }) },
          ]}
        >
          <DotsThreeIcon size={18} weight="bold" />
        </Menu>
      </div>
      {(entries.length > 6 || filter !== 'All' || query) && (
        <input
          className="filter-input"
          type="search"
          value={query}
          placeholder={
            filter === 'All'
              ? 'Find a discussion by name'
              : filter === 'Decisions'
                ? 'Find a decision or component'
                : 'Find a proposal'
          }
          aria-label="Filter discussions"
          onChange={(e) => {
            type(e.target.value)
            load(60)
          }}
        />
      )}
      <div className="discussion-rows">
        {rows.slice(0, limit).map(({ t, source, decision, at }) => {
          const live =
            filter === 'All' && Object.values(jobs).find((j) => j.projectId === p.id && j.threadId === t.id)
          const proposal = filter === 'Proposals' ? source?.proposal : undefined
          const label = decision
            ? decision.refs[0].title + ' · ' + t.title
            : proposal
              ? proposal.title + ' · ' + proposal.status
              : draftTitle(t, p.id, drafts)
          const detail =
            decision?.quote ??
            proposal?.reason ??
            (live
              ? (jobStatus(live)?.title ?? 'Working…')
              : (source?.edit?.title ??
                source?.proposal?.title ??
                source?.decisions?.at(-1)?.quote ??
                (source ? promptPreview(source) : 'New discussion')))
          const Icon = live
            ? SpinnerGapIcon
            : decision
              ? CheckCircleIcon
              : proposal || source?.edit || source?.proposal?.status === 'pending'
                ? GitDiffIcon
                : source?.decisions?.length
                  ? CheckCircleIcon
                  : t.agent
                    ? RobotIcon
                    : ChatCircleDotsIcon
          return (
            <div className="discussion-row" key={t.id + '/' + source?.id + '/' + decision?.id}>
              <button
                className="row-main"
                onClick={() =>
                  selectThread(t.id, source?.id, decision ? decisionTarget(decision) : undefined)
                }
              >
                <Icon size={19} className={live ? 'spin' : source?.decisions?.length ? 'success' : ''} />
                <span className="fill">
                  <strong className="truncate">{label}</strong>
                  <small className="truncate" title={detail.slice(0, 480)}>
                    {detail}
                  </small>
                </span>
                <time>{new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</time>
              </button>
              <Menu className="ib" align="end" label={'Options for ' + t.title} items={threadMenu(t)}>
                <DotsThreeIcon size={16} />
              </Menu>
            </div>
          )
        })}
        {rows.length > limit && (
          <button className="load-older" onClick={() => load(limit + 60)}>
            Show more
          </button>
        )}
        {!rows.length && (
          <p className="no-items">
            {filter === 'All'
              ? 'No matching discussions.'
              : filter === 'Decisions'
                ? 'No matching decisions.'
                : 'No matching proposals.'}
          </p>
        )}
      </div>
      <footer className="modal-footer">
        <button className="btn ghost" onClick={() => open({ kind: 'connect', intent: 'import' })}>
          <LinkIcon />
          Open from T3 Code
        </button>
        <span className="fill" />
        <button className="btn primary" onClick={() => addThread()}>
          <PlusIcon />
          New discussion
        </button>
      </footer>
    </Modal>
  )
}
// The preview sits in a button, so keep the rendered words without creating
// nested links, code controls or block elements. Parse only the short prefix.
const AgentExcerpt = memo(function AgentExcerpt({ text }: { text: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} skipHtml allowedElements={[]} unwrapDisallowed>
      {text}
    </Markdown>
  )
})

export function AgentActivity() {
  const panel = useRef<HTMLDivElement>(null)
  const [expanded, expand] = useState<string>()
  const p = useApp(currentProject)
  const { askAgent, from } = useAgentActions()
  const config = useApp(currentConnection)
  const active = useApp((s) => s.jobs)
  const queues = useAgentQueues()
  const byThread = new Map(
    Object.values(active)
      .filter((j) => j.projectId === p.id)
      .map((j) => [j.threadId, j]),
  )
  const sortGroup = (t: Thread) => {
    const job = byThread.get(t.id)
    if (!job) return 2
    return jobStatus(job)?.id === 't3-request' ? 0 : 1
  }
  const threads = p.threads
    .filter((t) => !t.archived && (t.agent || t.messages.some((m) => m.runId) || config.bindings[t.id]))
    .sort((a, b) => sortGroup(a) - sortGroup(b) || b.updatedAt - a.updatedAt)
  const connected = useApp((s) => s.t3?.connected)
  const readOnly = useApp(locked)
  return (
    <div className="agent-panel" ref={panel}>
      <PassageActions scope={panel} />
      <div className="agent-heading">
        <h3>Agent activity</h3>
        {askAgent && (
          <Button {...askAgent} className="ask-parent">
            <span>{askAgent.label}</span>
          </Button>
        )}
        <button className="btn" disabled={readOnly} onClick={() => open({ kind: 'startAgents' })}>
          <PlusIcon />
          Run agents
        </button>
      </div>
      <p>
        {readOnly
          ? 'Return to the working copy to run new agents.'
          : 'Select parts of the design to give each agent a subject, or send several agents to explore the same problem.'}
      </p>
      {!connected && (
        <button className="btn full" onClick={() => open({ kind: 'connect', intent: 'target' })}>
          <DesktopIcon />
          Connect T3 Code
        </button>
      )}
      {threads.length > 0 ? (
        <>
          <div className="miniheading">{byThread.size ? byThread.size + ' running' : 'Recent threads'}</div>
          {threads.map((t) => {
            const job = byThread.get(t.id)
            const queue = queues.get(t.id)
            const status = job && jobStatus(job)
            const waiting = status?.id === 't3-request'
            const last = t.messages.findLast((m) => m.role === 'assistant')
            const binding = config.bindings[t.id]
            const askFrom = from(t.id)
            const parent = last?.consultation?.direction === 'toParent' ? last.consultation : undefined
            const response = job?.text || last?.text
            const showing = !!last && expanded === t.id
            return (
              <div className="agent-entry" key={t.id}>
                <button className="agent-item" onClick={() => selectThread(t.id)}>
                  {waiting ? (
                    <WarningCircleIcon className="needs-input" size={18} weight="fill" />
                  ) : job ? (
                    <SpinnerGapIcon className="spin" size={18} />
                  ) : last?.error || last?.edit?.status === 'conflict' ? (
                    <WarningCircleIcon size={18} />
                  ) : last && !last.stopped ? (
                    <CheckCircleIcon size={18} className="success" />
                  ) : (
                    <RobotIcon size={18} />
                  )}
                  <span>
                    <strong>{t.title}</strong>
                    {queue && <AgentQueue {...queue} />}
                    <small title={!parent && binding ? targetDescription(binding) : undefined}>
                      {parent
                        ? [parent.projectName, parent.threadTitle, last?.model].filter(Boolean).join(' · ')
                        : binding
                          ? [
                              binding.environmentLabel,
                              binding.projectTitle ?? 'Scratch folder',
                              binding.worktree ? 'Worktree' : null,
                              binding.model,
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : last?.model}
                    </small>
                    {job || last?.error || last?.stopped || last?.edit ? (
                      <span>
                        {job
                          ? status?.detail && waiting
                            ? status.detail
                            : (status?.title ?? 'Running…')
                          : (last?.error ??
                            (last?.stopped
                              ? 'Stop requested'
                              : last?.edit && editStatus[last.edit.status] + ' · ' + last.edit.title))}
                      </span>
                    ) : (
                      last &&
                      response &&
                      !showing && (
                        <span
                          className="agent-excerpt"
                          data-passage={last.id}
                          data-cite-thread={t.id}
                          onClick={(event) => {
                            const selection = window.getSelection()
                            if (
                              selection &&
                              !selection.isCollapsed &&
                              selection.containsNode(event.currentTarget, true)
                            )
                              event.stopPropagation()
                          }}
                        >
                          <AgentExcerpt text={response.slice(0, 140)} />
                        </span>
                      )
                    )}
                  </span>
                  <CaretRightIcon size={14} />
                </button>
                {job && <Button label="Stop agent" icon={StopIcon} onClick={() => stopJob(job.id)} />}
                {binding && <CanvasKeyButton thread={t} access={config.canvasKeys?.[t.id]} />}
                {askFrom && (
                  <button
                    className="ask-from-agent"
                    aria-label="Ask agent from this discussion"
                    aria-description={t.title}
                    disabled={askFrom.disabled || !!job}
                    onClick={askFrom.onClick}
                  >
                    <askFrom.icon size={15} />
                    {askFrom.label}
                  </button>
                )}
                {last && response && (
                  <>
                    <button
                      className="show-agent-response"
                      aria-expanded={showing}
                      onClick={() => expand(showing ? undefined : t.id)}
                    >
                      <CaretDownIcon size={13} weight="bold" />
                      {showing ? 'Hide response' : 'Show response'}
                    </button>
                    {showing && (
                      <div className="agent-response">
                        {last.consultation && <ConsultationLink info={last.consultation} threadId={t.id} />}
                        <Activities
                          activities={(job?.activities ?? last.activities ?? []).filter(
                            (a) => a.consultation,
                          )}
                          threadId={t.id}
                        />
                        <ResponseText text={response} messageId={last.id} threadId={t.id} />
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </>
      ) : (
        <div className="agent-empty">
          <UsersThreeIcon weight="duotone" size={34} />
          <span>No agents running</span>
        </div>
      )}
    </div>
  )
}

export function AgentPanel() {
  return (
    <Modal title="Agents" className="agents-dialog" onClose={() => open()}>
      <AgentActivity />
    </Modal>
  )
}
