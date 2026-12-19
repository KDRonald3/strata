import { useEffect, useState, type PointerEvent, type KeyboardEvent } from 'react'
import {
  ArrowBendUpLeftIcon,
  ArrowClockwiseIcon,
  ArrowLeftIcon,
  CaretDownIcon,
  ChatCircleDotsIcon,
  ChatCircleIcon,
  ChatCenteredTextIcon,
  CheckCircleIcon,
  ClockCounterClockwiseIcon,
  DesktopIcon,
  DotsThreeIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitDiffIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
  RobotIcon,
  SidebarIcon,
  SpinnerGapIcon,
  StarIcon,
} from '@phosphor-icons/react'
import {
  useApp,
  set,
  addThread,
  draftTitle,
  currentProject,
  comparisonVersions,
  currentThread,
  currentBoard,
  currentTarget,
  currentBinding,
  currentDraft,
  canvasAccess,
  sketchDesign,
  workspaceIntent,
  report,
  open,
  locked,
  leavePreview,
  toggleLayout,
  defaultChatWidth,
  selectThread,
  beginQuestion,
  referencesForSelection,
  versionLabel,
} from '../state'
import { AgentActivity, Composer, Conversation, T3ThreadLink, WorkspaceName } from './Chat'
import { useAgentActions } from './ParentAgents'
import { Button, Menu } from './ui'
import { threadMenu } from './Shell'
import { attachThread } from './remote-actions'
import { clamp } from '../lib/geometry'
import { targetDescription } from '../lib/access'

export const chatLimit = () => Math.min(880, Math.max(334, Math.round(innerWidth * 0.56)))
function ChatGrip() {
  const width = useApp((s) => s.chatWidth)
  const [limit, updateLimit] = useState(chatLimit)
  useEffect(() => {
    const resized = () => updateLimit(chatLimit())
    window.addEventListener('resize', resized)
    return () => window.removeEventListener('resize', resized)
  }, [])
  function drag(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    el.focus({ preventScroll: true })
    const x = e.clientX
    const current = el.parentElement!.offsetWidth
    el.setPointerCapture(e.pointerId)
    const move = (e: globalThis.PointerEvent) =>
      set({ chatWidth: Math.round(clamp(current + x - e.clientX, 334, chatLimit())) })
    const done = () => {
      el.removeEventListener('lostpointercapture', done)
      el.removeEventListener('pointermove', move)
      document.body.classList.remove('resizing-chat')
    }
    document.body.classList.add('resizing-chat')
    el.addEventListener('pointermove', move)
    el.addEventListener('lostpointercapture', done)
  }
  function resize(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 64 : 16
    const current = e.currentTarget.parentElement!.offsetWidth
    const change = (
      {
        ArrowLeft: current + step,
        ArrowRight: current - step,
        Home: 334,
        End: chatLimit(),
        Enter: defaultChatWidth(),
      } as Record<string, number>
    )[e.key]
    if (change !== undefined) {
      e.preventDefault()
      e.stopPropagation()
      set({ chatWidth: clamp(change, 334, chatLimit()) })
    }
  }
  return (
    <div
      className="splitter grip-right"
      role="separator"
      aria-label="Resize chat"
      aria-orientation="vertical"
      aria-controls="chat-panel"
      aria-valuemin={334}
      aria-valuemax={limit}
      aria-valuenow={Math.min(width, limit)}
      tabIndex={0}
      onPointerDown={drag}
      onKeyDown={resize}
      title="Drag to resize chat · Double-click to reset"
      onDoubleClick={() => set({ chatWidth: defaultChatWidth() })}
    />
  )
}
function NewChat() {
  const b = useApp(currentBoard),
    status = useApp((s) => s.t3)
  const project = useApp(currentProject)
  const selection = useApp((s) => s.selection)
  const draft = useApp(currentDraft)
  const direct = useApp(canvasAccess)
  const versions = comparisonVersions(project, draft.comparison)
  if (versions)
    return (
      <div className="new-chat compare-chat">
        <div className="thumbnail">
          <GitDiffIcon weight="duotone" size={30} />
        </div>
        <h3>Compare saved designs</h3>
        <div className="compare-chat-versions">
          {[versions.from, versions.to].map((version) => (
            <div key={version.id}>
              <span>{versionLabel(project, version.id)}</span>
              <div>
                <strong>{version.name}</strong>
                {version.note && <p>{version.note}</p>}
              </div>
            </div>
          ))}
        </div>
        <p>Your question includes notes from both versions and a summary of the changes.</p>
      </div>
    )
  const attached = selection.length ? referencesForSelection() : draft.refs
  const subject = attached.length === 1 ? attached[0].title : undefined
  const blank =
    !b.blocks.length && attached.every((ref) => ref.boardId === b.id && !ref.edgeId && !ref.blockId)
  const inside = project.interior && b.id === project.boards[0].id
  return (
    <div className="new-chat">
      <div className="thumbnail">
        <ChatCircleDotsIcon weight="duotone" size={30} />
      </div>
      <h3>
        {blank
          ? inside
            ? 'What goes inside ' + project.name + '?'
            : 'Plan ' + project.name
          : 'Discuss ' + (subject ?? (inside ? project.name : b.title))}
      </h3>
      <p>
        {blank
          ? inside
            ? direct
              ? 'Describe the parts and how they work together. T3 can draw and save them here.'
              : 'Ask T3 to break the component into parts. Review the connections before adding them to your canvas.'
            : direct
              ? 'Describe the system you want to build. The agent can draw and save the first sketch directly on the canvas.'
              : 'Describe the system you want to build. You can review the first sketch before adding it to the canvas.'
          : attached.length
            ? 'Your selection is attached to the next message.'
            : 'Select a component or connection to include it in your question.'}
      </p>
      <div className="starters">
        {blank ? (
          <>
            <button onClick={sketchDesign}>
              <GitBranchIcon />
              {inside ? 'Sketch internal design' : 'Sketch a first design'}
            </button>
            <button
              onClick={() =>
                beginQuestion(
                  [],
                  'Help me identify the key requirements and constraints for ' +
                    project.name +
                    '. Ask one question at a time.',
                  'ask',
                )
              }
            >
              <ChatCircleIcon />
              Work through requirements
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() =>
                beginQuestion(
                  referencesForSelection(),
                  subject
                    ? 'Explain the responsibilities and trade-offs of ' + subject + '.'
                    : 'Walk me through this design. What assumptions should I test?',
                  'ask',
                )
              }
            >
              <ChatCircleIcon />
              Explain {subject ? 'the selection' : 'this design'}
            </button>
            <button
              onClick={() =>
                beginQuestion(
                  referencesForSelection(),
                  'Propose an alternative design and explain the trade-offs.',
                  'design',
                )
              }
            >
              <GitBranchIcon />
              Explore an alternative
            </button>
          </>
        )}
        <button onClick={() => beginQuestion(referencesForSelection(), undefined, 'decision')}>
          <CheckCircleIcon />
          Record a local decision
        </button>
      </div>
      {!status?.connected && (
        <button className="text-link" onClick={() => open({ kind: 'connect', intent: 'target' })}>
          <DesktopIcon />
          Connect T3 Code
        </button>
      )}
    </div>
  )
}
export function ChatPanel() {
  const p = useApp(currentProject)
  const { askAgent } = useAgentActions()
  const t = useApp(currentThread)
  const tab = useApp((s) => s.chatTab)
  const target = useApp(currentTarget)
  const connected = useApp((s) => s.t3?.connected)
  const binding = useApp(currentBinding)
  const focus = useApp((s) => s.chatFocus)
  const selectedMessage = useApp((s) => s.lens?.messageId)
  const active = useApp((s) => Object.values(s.jobs).filter((j) => j.projectId === s.projectId).length)
  const readOnly = useApp(locked)
  const review = useApp((s) => s.review)
  const version = useApp((s) => s.versionId)
  const [syncing, sync] = useState(false)
  const drafts = useApp((s) => s.drafts)
  const threadName = t && (t.messages.length || t.title !== 'New thread') ? t.title : 'New chat'
  const history = p.threads.filter((n) => !n.archived).toSorted((a, b) => b.updatedAt - a.updatedAt)
  return (
    <aside className="right" id="chat-panel" aria-label="Chat sidebar">
      <h2 className="sr-only">Project conversations</h2>
      <ChatGrip />
      <div className="chat-top">
        <button
          className={'side-tab ' + (tab === 'chat' ? 'active' : '')}
          aria-pressed={tab === 'chat'}
          onClick={() => set({ chatTab: 'chat' })}
        >
          <ChatCenteredTextIcon size={17} />
          Chat
        </button>
        <button
          className={'side-tab ' + (tab === 'agents' ? 'active' : '')}
          aria-pressed={tab === 'agents'}
          onClick={() => set({ chatTab: 'agents' })}
        >
          <RobotIcon size={18} />
          Agents{active > 0 && <span className="counter">{active}</span>}
        </button>
        <span className="fill" />
        <Button label="New chat" icon={NotePencilIcon} onClick={() => addThread()} />
        <button
          className="layout-toggle collapse-right"
          aria-label="Use canvas mode"
          title="Move discussions onto the canvas (Alt J)"
          onClick={toggleLayout}
        >
          <SidebarIcon size={17} mirrored />
          <span>Canvas mode</span>
        </button>
      </div>
      {tab === 'agents' ? (
        <AgentActivity />
      ) : (
        <>
          <div className="thread-heading">
            <Menu
              label="Switch thread"
              valueLabel={threadName}
              className="thread-select"
              items={[
                ...history.slice(0, 12).map((n) => ({
                  label: draftTitle(n, p.id, drafts),
                  selected: n.id === t?.id,
                  icon: n.agent ? RobotIcon : ChatCircleIcon,
                  onClick: () => selectThread(n.id),
                })),
                null,
                { label: 'All discussions', icon: FolderOpenIcon, onClick: () => open({ kind: 'threads' }) },
                {
                  label: 'Open from T3 Code',
                  icon: LinkIcon,
                  onClick: () => open({ kind: 'connect', intent: 'import' }),
                },
              ]}
            >
              <span className="truncate">{threadName}</span>
              <CaretDownIcon size={13} />
            </Menu>
            <span className="fill" />
            {askAgent && (
              <Button {...askAgent} className="ask-parent">
                <span>{askAgent.label}</span>
              </Button>
            )}
            {binding && (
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
            )}
            <Button
              label="Search messages"
              icon={MagnifyingGlassIcon}
              onClick={() => open({ kind: 'search' })}
            />
            <Menu
              className="ib"
              label="Chat options"
              align="end"
              items={[
                {
                  label: 'All discussions',
                  icon: ChatCircleDotsIcon,
                  onClick: () => open({ kind: 'threads' }),
                },
                {
                  label: 'Pinned messages',
                  icon: StarIcon,
                  onClick: () => open({ kind: 'search', pinned: true }),
                },
                {
                  label: 'Archived discussions',
                  icon: ClockCounterClockwiseIcon,
                  onClick: () => open({ kind: 'archive' }),
                },
                null,
                ...(t ? threadMenu(t) : []),
                {
                  label: 'Open from T3 Code',
                  icon: LinkIcon,
                  onClick: () => open({ kind: 'connect', intent: 'import' }),
                },
              ]}
            >
              <DotsThreeIcon weight="bold" size={18} />
            </Menu>
          </div>
          {focus?.search && (
            <button className="return-search" onClick={() => open({ kind: 'search', resume: focus.search })}>
              <ArrowLeftIcon size={14} />
              {focus.search.query ? (
                <>
                  Back to results for <span className="truncate">“{focus.search.query}”</span>
                </>
              ) : focus.search.filter === 'Pinned' ? (
                'Back to pinned messages'
              ) : (
                'Back to search'
              )}
            </button>
          )}
          {t?.messages.length ? (
            <Conversation key={t.id} thread={t} highlight={focus?.messageId ?? selectedMessage} docked />
          ) : (
            <NewChat />
          )}
          {readOnly ? (
            <div className="chat-lock">
              <span>{review ? 'Reviewing a proposal' : 'Viewing ' + versionLabel(p, version)}</span>
              <button className="btn" onClick={leavePreview}>
                <ArrowBendUpLeftIcon />
                Return to working copy
              </button>
            </div>
          ) : (
            <div className="composer-area">
              <Composer docked />
              <div className="chat-workspace">
                <button
                  title={connected && target ? targetDescription(target) : undefined}
                  onClick={() => open({ kind: 'connect', intent: workspaceIntent() })}
                >
                  <DesktopIcon size={15} />
                  {connected && <span className="status-dot" />}
                  {connected && target ? (
                    <WorkspaceName target={target} />
                  ) : (
                    <span className="truncate">{connected ? 'Choose workspace' : 'Connect T3 Code'}</span>
                  )}
                  <CaretDownIcon size={11} />
                </button>
                <span className="fill" />
                {binding ? <T3ThreadLink /> : p.sample ? <span>Example project</span> : null}
              </div>
            </div>
          )}
        </>
      )}
    </aside>
  )
}
