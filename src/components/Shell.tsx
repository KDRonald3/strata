import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
} from 'react'
import '../version-history.css'
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  CaretDownIcon,
  CaretLeftIcon,
  ChatCircleIcon,
  ClockCounterClockwiseIcon,
  CornersOutIcon,
  DesktopIcon,
  DownloadSimpleIcon,
  DotsThreeIcon,
  FlowArrowIcon,
  GearSixIcon,
  GitBranchIcon,
  GraphIcon,
  KeyIcon,
  KeyboardIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlayCircleIcon,
  PlusIcon,
  QuestionIcon,
  SidebarIcon,
  SpinnerGapIcon,
  StackIcon,
  StarIcon,
  TreeStructureIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
  ChatTeardropTextIcon,
  UploadSimpleIcon,
  RobotIcon,
} from '@phosphor-icons/react'
import { ProjectMenu } from './ProjectMenu'
import { ProjectReturn, VersionPins } from './ComponentProjects'
import { savedLabel } from '../lib/workspace-host'
import {
  useApp,
  currentBoard,
  currentBoards,
  currentDesignSearch,
  draftTitle,
  currentConnection,
  currentProject,
  currentThread,
  currentVersion,
  inlineNavigation,
  locked,
  dirty,
  get,
  set,
  open,
  selectBoard,
  selectThread,
  showVersion,
  discussComparison,
  leavePreview,
  versionLabel,
  archiveThread,
  addThread,
  undo,
  initialize,
  closeLens,
  focusComposer,
  toggleLayout,
} from '../state'
import { designDiff, describeChanges, type ChangeSummary } from '../lib/changes'
import type { Board, Project, Thread } from '../lib/model'
import { Button, Menu, type MenuItems } from './ui'
import { Canvas } from './Canvas'
import { VersionChanges, useComparisonNavigation, type ComparisonNavigation } from './VersionChanges'
import { VersionCompare } from './VersionCompare'
import { ChatPanel } from './ChatPanel'
import { showCanvasKey } from './CanvasKey'
import { Composer } from './Chat'
import { CitationEditor } from './CitationEditor'
import { ImagePreview } from './Images'
import { Dialogs } from './Dialogs'

function toggleLeft() {
  set((s) => ({ left: !s.left, history: s.history || !!s.versionId }))
}
function searchWorkspace() {
  open({ kind: 'search', resume: currentDesignSearch() })
}
function PanelGrip() {
  function drag(e: PointerEvent<HTMLDivElement>) {
    e.preventDefault()
    const element = e.currentTarget
    const initial = element.parentElement!.offsetWidth,
      start = e.clientX
    const resize = (ev: globalThis.PointerEvent) =>
      set({
        leftWidth: Math.round(
          Math.max(246, Math.min(initial + ev.clientX - start, Math.min(innerWidth * 0.36, 415))),
        ),
      })
    const up = () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('pointermove', resize)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', resize)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  return (
    <div className="splitter grip-left" onPointerDown={drag} onDoubleClick={() => set({ leftWidth: 268 })} />
  )
}

export function boardMenu(b: Board, p: Project): MenuItems {
  return [
    {
      label: 'Rename canvas',
      icon: PencilSimpleIcon,
      onClick: () => open({ kind: 'rename', id: b.id, type: 'board' }),
    },
    {
      label: 'Export canvas',
      icon: DownloadSimpleIcon,
      onClick: () => {
        selectBoard(b.id)
        open({ kind: 'export' })
      },
    },
    null,
    {
      label: 'Delete canvas',
      disabled: p.boards.length === 1,
      danger: true,
      icon: TrashIcon,
      onClick: () => open({ kind: 'delete', id: b.id, type: 'board' }),
    },
  ]
}
export function threadMenu(t: Thread): MenuItems {
  const config = currentConnection()
  return [
    !t.archived &&
      !!config.bindings[t.id] && {
        label: 'Canvas read access',
        icon: KeyIcon,
        selected: !!config.canvasKeys?.[t.id],
        onClick: () => showCanvasKey(t.id),
      },
    {
      label: 'Rename thread',
      icon: PencilSimpleIcon,
      onClick: () => open({ kind: 'rename', id: t.id, type: 'thread' }),
    },
    {
      label: t.archived ? 'Unarchive thread' : 'Archive thread',
      icon: ArchiveIcon,
      onClick: () => archiveThread(t.id, !t.archived),
    },
  ]
}

function Sidebar() {
  const p = useApp(currentProject)
  const b = useApp(currentBoard)
  const t = useApp(currentThread)
  const jobs = useApp((s) => s.jobs)
  const connected = useApp((s) => s.t3?.connected)
  const target = useApp(currentConnection).target
  const drafts = useApp((s) => s.drafts)
  const [hidden, toggle] = useState(false)
  const [boardsHidden, toggleBoards] = useState(false)
  return (
    <>
      <div className="brand top">
        <img src="/strata.svg" width="26" alt="" />
        <span>Strata</span>
        <span className="fill" />
        <Button label="Hide navigation" icon={SidebarIcon} onClick={toggleLeft} />
      </div>
      <div className="nav-body">
        <div className="primary-nav">
          <ProjectMenu p={p} />
          <button className="nav-line" onClick={searchWorkspace}>
            <MagnifyingGlassIcon size={17} />
            <span className="fill">Search</span>
            <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} K</kbd>
          </button>
          <button className="nav-line" onClick={() => showVersion()}>
            <ClockCounterClockwiseIcon size={17} />
            Version history
          </button>
          <button className="nav-line" onClick={() => open({ kind: 'projectLinks' })}>
            <TreeStructureIcon size={17} />
            Subprojects
          </button>
          <button className="nav-line" onClick={() => open({ kind: 'flows' })}>
            <FlowArrowIcon size={17} />
            Flows
          </button>
        </div>
        <div className="nav-section canvases">
          <div className="section-title">
            <button
              className="section-toggle"
              aria-expanded={!boardsHidden}
              onClick={() => toggleBoards(!boardsHidden)}
            >
              Canvases
              <CaretDownIcon size={11} />
            </button>
            <Button label="New canvas" icon={PlusIcon} onClick={() => open({ kind: 'createBoard' })} />
          </div>
          {!boardsHidden &&
            p.boards.map((board) => {
              const Icon =
                board.id === 'boot'
                  ? FlowArrowIcon
                  : board.id === 'memory'
                    ? StackIcon
                    : board.id === 'ipc'
                      ? GraphIcon
                      : TreeStructureIcon
              return (
                <div className={'nav-row ' + (board.id === b.id ? 'chosen' : '')} key={board.id}>
                  <button
                    className="nav-line"
                    onClick={() => selectBoard(board.id)}
                    onDoubleClick={() => open({ kind: 'rename', id: board.id, type: 'board' })}
                    aria-current={board.id === b.id ? 'page' : undefined}
                  >
                    <Icon size={17} weight={board.id === b.id ? 'bold' : 'regular'} />
                    <span className="truncate">{board.title}</span>
                  </button>
                  <Menu
                    className="row-menu ib"
                    label={'Options for ' + board.title}
                    items={boardMenu(board, p)}
                  >
                    <DotsThreeIcon weight="bold" />
                  </Menu>
                </div>
              )
            })}
        </div>
        <div className="nav-section threads">
          <div className="section-title">
            <button className="section-toggle" aria-expanded={!hidden} onClick={() => toggle(!hidden)}>
              Threads
              <CaretDownIcon size={11} />
            </button>
            <div className="inline">
              <Menu
                className="ib"
                label="Thread options"
                items={[
                  {
                    label: 'Open from T3 Code',
                    icon: LinkIcon,
                    onClick: () => open({ kind: 'connect', intent: 'import' }),
                  },
                  {
                    label: 'Pinned messages',
                    icon: StarIcon,
                    onClick: () => open({ kind: 'search', pinned: true }),
                  },
                  { label: 'Archived threads', icon: ArchiveIcon, onClick: () => open({ kind: 'archive' }) },
                ]}
              >
                <DotsThreeIcon size={18} weight="bold" />
              </Menu>
              <Button label="New thread" icon={PlusIcon} onClick={() => addThread()} />
            </div>
          </div>
          {!hidden &&
            p.threads
              .filter((thread) => !thread.archived)
              .toSorted((a, b) => b.updatedAt - a.updatedAt)
              .map((thread) => {
                const running = Object.values(jobs).find(
                  (j) => j.projectId === p.id && j.threadId === thread.id,
                )
                const Icon = thread.agent ? RobotIcon : ChatCircleIcon
                return (
                  <div
                    key={thread.id}
                    className={'nav-row thread-row ' + (t?.id === thread.id ? 'selected-thread' : '')}
                  >
                    <button
                      className="nav-line"
                      onClick={() => selectThread(thread.id)}
                      aria-current={t?.id === thread.id ? 'true' : undefined}
                    >
                      {running ? <SpinnerGapIcon className="spin" size={16} /> : <Icon size={16} />}
                      <span className="truncate">{draftTitle(thread, p.id, drafts)}</span>
                    </button>
                    <Menu
                      label={'Options for ' + thread.title}
                      items={threadMenu(thread)}
                      className="row-menu ib"
                    >
                      <DotsThreeIcon weight="bold" />
                    </Menu>
                  </div>
                )
              })}
          {!hidden && !p.threads.some((t) => !t.archived) && (
            <button className="nav-line soft" onClick={() => addThread()}>
              <PlusIcon /> Start a thread
            </button>
          )}
        </div>
      </div>
      <div className="nav-bottom">
        <button
          className="nav-line connection-nav"
          onClick={() => open({ kind: 'connect', intent: connected ? 'target' : 'account' })}
        >
          <DesktopIcon size={17} />
          <span className="truncate">{target?.environmentLabel ?? 'T3 Code'}</span>
          {connected ? (
            <span className="status-dot" title="Connected" />
          ) : (
            <span className="link-small">Connect</span>
          )}
        </button>
        <div className="inline">
          <button className="nav-line fill" onClick={() => open({ kind: 'settings' })}>
            <GearSixIcon size={17} />
            Settings
          </button>
          <Button
            label="Keyboard shortcuts"
            icon={QuestionIcon}
            onClick={() => open({ kind: 'shortcuts' })}
          />
        </div>
      </div>
    </>
  )
}

function HistoryPanel({ diff, navigation }: { diff: ChangeSummary[]; navigation: ComparisonNavigation }) {
  const p = useApp(currentProject)
  const v = useApp(currentVersion)
  const compare = useApp((s) => s.compare)
  const historyReturn = useApp((s) => s.historyReturn)
  const other = p.versions.find((version) => version.id === compare)
  const backLabel = historyReturn ? 'Back to discussion' : 'Back to workspace'
  const boards = useApp(currentBoards)
  const timeline = useRef<HTMLDivElement>(null)
  const unsaved = useMemo(() => dirty(p), [p.boards, p.baseVersionId])
  const origin = v?.proposalSource
  const hasSource =
    origin && p.threads.find((t) => t.id === origin.threadId)?.messages.some((m) => m.id === origin.messageId)
  useLayoutEffect(() => {
    const list = timeline.current
    const trigger = document.activeElement
    if (!list || !(trigger instanceof HTMLElement) || !trigger.matches(':focus-visible')) return
    list.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus({ preventScroll: true })
    return () => {
      if (trigger.isConnected && list.parentElement?.contains(document.activeElement))
        trigger.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => {
    const list = timeline.current
    const current = list?.querySelector('[aria-current="true"]')
    if (!list || !current) return
    const reveal = () => current.scrollIntoView({ block: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [v?.id])

  // Use one tab stop no matter how many snapshots the project has.
  function moveVersion(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)
    )
      return
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.timeline-row'))
    const index = rows.findIndex((row) => row === e.target)
    if (index < 0) return
    e.preventDefault()
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : index + (e.key === 'ArrowDown' ? 1 : -1)
    if (next === index || !rows[next]) return
    rows[next].focus({ preventScroll: true })
    rows[next].click()
  }
  return (
    <>
      <div className="top history-top">
        <Button icon={CaretLeftIcon} label={backLabel} onClick={leavePreview} />
        <strong>Version history</strong>
        <span className="fill" />
        <Button icon={SidebarIcon} label="Hide navigation" onClick={toggleLeft} />
      </div>
      <div className="history-stack">
        <div
          ref={timeline}
          className="nav-body history-content history-timeline"
          role="group"
          aria-label="Design versions"
          aria-keyshortcuts="ArrowDown ArrowUp Home End"
          onKeyDown={moveVersion}
        >
          <button
            className={'timeline-row ' + (!v ? 'on' : '')}
            aria-current={!v ? 'true' : undefined}
            tabIndex={!v ? 0 : -1}
            onClick={() => showVersion(undefined, historyReturn)}
          >
            <span className="timeline-dot" />
            <span>
              Working copy<small>{unsaved ? 'Unversioned changes' : 'Up to date'}</small>
            </span>
          </button>
          {p.versions.toReversed().map((version) => (
            <button
              key={version.id}
              className={'timeline-row ' + (v?.id === version.id ? 'on' : '')}
              aria-current={v?.id === version.id ? 'true' : undefined}
              tabIndex={v?.id === version.id ? 0 : -1}
              onClick={() => showVersion(version.id, historyReturn)}
            >
              <span className="timeline-dot" />
              <span>
                <span className="version-id">{versionLabel(p, version.id)}</span> {version.name}
                <small>
                  {new Date(version.createdAt).toLocaleDateString(undefined, {
                    day: 'numeric',
                    month: 'short',
                  })}{' '}
                  at {time(version.createdAt)}
                  {version.proposalSource ? ' · Proposal' : ''}
                  {version.parentId &&
                  (version.proposalSource ||
                    version.parentId !== p.versions[p.versions.indexOf(version) - 1]?.id)
                    ? ' from ' + versionLabel(p, version.parentId)
                    : ''}
                </small>
              </span>
            </button>
          ))}
          {!p.versions.length && <p>Save a version to keep a point you can return to.</p>}
          {!v && (
            <button className="btn full" onClick={() => open({ kind: 'newVersion' })}>
              <PlusIcon />
              Save version
            </button>
          )}
        </div>
        {v && (
          <section
            key={v.id}
            className="nav-body history-content history-details"
            aria-label="Version comparison"
          >
            <label className="field compare">
              Compare with
              <select
                aria-label="Compare with"
                value={compare === null ? 'draft' : compare === 'draft' ? 'saved:draft' : (compare ?? '')}
                onChange={(e) => {
                  const value = e.target.value
                  set({
                    compare:
                      value === 'draft' ? null : value === 'saved:draft' ? 'draft' : value || undefined,
                    left: inlineNavigation(),
                  })
                }}
              >
                <option value="">No comparison</option>
                <option value="draft">Working copy</option>
                {p.versions
                  .filter((ver) => ver.id !== v.id)
                  .map((ver) => (
                    <option key={ver.id} value={ver.id === 'draft' ? 'saved:draft' : ver.id}>
                      {versionLabel(p, ver.id)} · {ver.name}
                    </option>
                  ))}
              </select>
            </label>
            {origin && hasSource && (
              <button
                className="version-origin text-link"
                onClick={() => selectThread(origin.threadId, origin.messageId, { inline: true })}
              >
                <ChatCircleIcon size={15} />
                View original proposal
              </button>
            )}
            {v.note &&
              (v.note.length > 105 || v.note.split('\n').length > 3 ? (
                <details className="version-note">
                  <summary>Notes for {versionLabel(p, v.id)}</summary>
                  <p>{v.note}</p>
                </details>
              ) : (
                <p className="version-note">{v.note}</p>
              ))}
            {compare !== undefined && (
              <div className="miniheading comparison-heading">
                <span>
                  {diff.length} change{diff.length === 1 ? '' : 's'}
                </span>
                {other && diff.length > 0 && (
                  <button
                    className="text-link"
                    onClick={() => discussComparison({ from: other.id, to: v.id })}
                  >
                    <ChatCircleIcon size={14} />
                    Ask about changes
                  </button>
                )}
              </div>
            )}
            {compare !== undefined && (
              <VersionChanges
                key={compare ?? 'working:copy'}
                diff={diff}
                version={v}
                compare={compare}
                navigation={navigation}
              />
            )}
            <VersionPins boards={boards} />
            <div className="miniheading">Canvases</div>
            {boards.map((item) => (
              <button
                key={item.id}
                className={'nav-line ' + (navigation.boardId === item.id ? 'chosen' : '')}
                onClick={() => (compare === undefined ? selectBoard(item.id) : navigation.show(item.id))}
              >
                <TreeStructureIcon size={16} />
                <span className="truncate">{item.title}</span>
              </button>
            ))}
          </section>
        )}
      </div>
      <div className="history-actions">
        {v && (
          <button className="btn full" onClick={() => open({ kind: 'restore', id: v.id })}>
            <ArrowCounterClockwiseIcon />
            Restore {versionLabel(p, v.id)}
          </button>
        )}
        <button className={'btn full' + (v ? ' primary' : '')} onClick={leavePreview}>
          {v && !historyReturn ? 'Open working copy' : backLabel}
        </button>
      </div>
    </>
  )
}

function TopBar({ navigation }: { navigation?: ComparisonNavigation }) {
  const p = useApp(currentProject),
    b = useApp(currentBoard),
    v = useApp(currentVersion)
  const left = useApp((s) => s.left),
    review = useApp((s) => s.review)
  const save = useApp((s) => s.saving),
    online = useApp((s) => s.serverOnline)
  const running = useApp((s) => Object.values(s.jobs).filter((j) => j.projectId === s.projectId).length)
  const canUndo = useApp((s) => s.undo.length > 0),
    canRedo = useApp((s) => s.redo.length > 0)
  const marks = useApp((s) => s.markers)
  const resume = useApp(currentDesignSearch)
  const split = useApp((s) => s.layout === 'split')
  const historic = !!v || !!review
  const saveIssue = !online || save === 'error' || save === 'conflict'
  const unsaved = useMemo(() => dirty(p), [p.boards, p.baseVersionId])
  const label = versionLabel(p, v?.id ?? p.baseVersionId)
  const compare = useApp((s) => s.compare)
  const relatedBoard =
    navigation && navigation.boardId !== b.id
      ? (compare === null ? p.boards : p.versions.find((ver) => ver.id === compare)?.boards)?.find(
          (board) => board.id === navigation.boardId,
        )
      : undefined
  const title = relatedBoard?.title ?? b.title
  const onExport = () => {
    open({ kind: 'export' })
  }
  return (
    <header className="hud">
      <div className="crumbs float">
        <button
          className="brand-button"
          type="button"
          title={left ? 'Hide navigation' : 'Projects and canvases'}
          aria-label={left ? 'Hide navigation' : 'Show navigation'}
          aria-expanded={left}
          onClick={toggleLeft}
        >
          <img src="/strata.svg" width="25" alt="Strata" />
          <CaretDownIcon size={11} />
        </button>
        <span className="bar" />
        <ProjectMenu p={p} compact />
        <span className="crumb-sep">/</span>
        <Menu
          className="canvas-name"
          label="Canvas menu"
          valueLabel={title}
          items={[
            ...currentBoards().map((board) => ({
              label: board.title,
              selected: board.id === (navigation?.boardId ?? b.id),
              icon: TreeStructureIcon,
              onClick: () => (navigation ? navigation.show(board.id) : selectBoard(board.id)),
            })),
            ...(!historic
              ? [
                  null,
                  {
                    label: 'New canvas',
                    icon: PlusIcon,
                    onClick: () => open({ kind: 'createBoard' } as const),
                  },
                  ...boardMenu(b, p),
                ]
              : []),
          ]}
        >
          <span className="truncate">{title}</span>
          <CaretDownIcon size={13} />
        </Menu>
        {!review && (
          <button
            className="version-switch"
            title="Version history"
            aria-label={'View version history · ' + label}
            onClick={() => (v ? set({ left: true, history: true }) : showVersion())}
          >
            <GitBranchIcon size={14} />
            {label}
            {unsaved && !v && p.baseVersionId && <span className="unsaved-dot" />}
          </button>
        )}
        {saveIssue ? (
          <Button
            label="Check save status"
            className="warning"
            icon={WarningCircleIcon}
            onClick={() => open({ kind: 'saveError' })}
          />
        ) : (
          <span className="sr-only" role="status">
            {save === 'saving' ? 'Saving…' : savedLabel}
          </span>
        )}
      </div>
      {!historic && (canUndo || canRedo) && (
        <div className="float hud-history">
          <Button
            label="Undo"
            short="Ctrl Z"
            icon={ArrowUUpLeftIcon}
            disabled={!canUndo}
            onClick={() => undo()}
          />
          <Button
            label="Redo"
            short="Ctrl Shift Z"
            icon={ArrowUUpRightIcon}
            disabled={!canRedo}
            onClick={() => undo(true)}
          />
        </div>
      )}
      <div className="float top-actions">
        <Button
          label="Search"
          title={resume ? 'Back to search results  (Ctrl K)' : 'Search  (Ctrl K)'}
          icon={MagnifyingGlassIcon}
          onClick={searchWorkspace}
        />
        <span className="bar" />
        {!split && (
          <>
            <button
              className="action-link"
              aria-label="Discussions"
              onClick={() => open({ kind: 'threads' })}
            >
              <ChatTeardropTextIcon size={17} />
              <span>Discussions</span>
            </button>
            <button className="action-link" aria-label="Agents" onClick={() => open({ kind: 'agents' })}>
              <RobotIcon size={18} />
              <span>Agents</span>
              {running > 0 && <b className="counter">{running}</b>}
            </button>
          </>
        )}
        {!historic ? (
          <button
            className="btn primary save-version"
            title="Save version"
            aria-label="Save version"
            onClick={() => open({ kind: 'newVersion' })}
          >
            <PlusIcon size={16} weight="bold" />
            <span>Save version</span>
          </button>
        ) : (
          <button className="btn exit-preview" aria-label="Close preview" onClick={leavePreview}>
            <XIcon size={15} />
            <span>Close preview</span>
          </button>
        )}
        {!split && (
          <button
            aria-label="Show chat"
            title="Show chat (Alt J)"
            className="layout-toggle open-chat"
            onClick={toggleLayout}
          >
            <SidebarIcon mirrored size={17} />
            <span>Show chat</span>
          </button>
        )}
        <Menu
          label="Workspace actions"
          align="end"
          className="ib more-menu"
          items={[
            { label: 'Version history', icon: ClockCounterClockwiseIcon, onClick: () => showVersion() },
            !review && {
              label: 'Subprojects',
              icon: TreeStructureIcon,
              onClick: () => open({ kind: 'projectLinks' }),
            },
            !review && { label: 'Flows', icon: FlowArrowIcon, onClick: () => open({ kind: 'flows' }) },
            { label: 'Export', icon: DownloadSimpleIcon, onClick: onExport },
            !historic && { label: 'Import', icon: UploadSimpleIcon, onClick: () => open({ kind: 'import' }) },
            null,
            !historic && { label: 'Undo', icon: ArrowUUpLeftIcon, disabled: !canUndo, onClick: () => undo() },
            !historic && {
              label: 'Redo',
              icon: ArrowUUpRightIcon,
              disabled: !canRedo,
              onClick: () => undo(true),
            },
            {
              label: split ? 'Use canvas mode' : 'Show chat',
              icon: SidebarIcon,
              shortcut: 'Alt J',
              onClick: toggleLayout,
            },
            {
              label: 'All discussions',
              icon: ChatTeardropTextIcon,
              shortcut: 'Ctrl J',
              onClick: () => open({ kind: 'threads' }),
            },
            {
              label: 'Show discussions on canvas',
              icon: ChatCircleIcon,
              selected: marks,
              onClick: () => set({ markers: !marks }),
            },
            {
              label: 'Focus canvas',
              icon: CornersOutIcon,
              shortcut: 'Ctrl .',
              onClick: toggleFocus,
            },
            {
              label: 'Walkthroughs',
              icon: PlayCircleIcon,
              onClick: () => open({ kind: 'walkthroughs' }),
            },
            {
              label: 'Keyboard shortcuts',
              icon: KeyboardIcon,
              shortcut: '?',
              onClick: () => open({ kind: 'shortcuts' }),
            },
            { label: 'Settings', icon: GearSixIcon, onClick: () => open({ kind: 'settings' }) },
          ]}
        >
          <DotsThreeIcon weight="bold" size={19} />
        </Menu>
      </div>
    </header>
  )
}

function toggleFocus() {
  set((s) => ({ quiet: !s.quiet, left: s.compare !== undefined && s.left, lens: undefined }))
}

function time(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

function Workspace() {
  const p = useApp(currentProject),
    b = useApp(currentBoard),
    v = useApp(currentVersion)
  const compare = useApp((s) => s.compare),
    review = useApp((s) => s.review),
    notice = useApp((s) => s.notice)
  const tracing = useApp((s) => !!s.traceId)
  const history = useApp((s) => s.history),
    left = useApp((s) => s.left),
    width = useApp((s) => s.leftWidth)
  const dialog = useApp((s) => s.dialog),
    quiet = useApp((s) => s.quiet)
  const split = useApp((s) => s.layout === 'split'),
    chatWidth = useApp((s) => s.chatWidth)
  const other = compare === null ? p.boards : p.versions.find((ver) => ver.id === compare)?.boards
  const comparing = !!(v && other && !review && !tracing)
  const showLeft = left && !(comparing && quiet)
  const diff = useMemo(
    () =>
      review
        ? review.before
          ? []
          : describeChanges(p.boards, review.proposal.changes)
        : v && other
          ? designDiff(other, v.boards)
          : [],
    [p.boards, v, other, review],
  )
  const navigation = useComparisonNavigation(diff, v)
  const removed = useMemo(
    () =>
      review
        ? (p.boards
            .find((board) => board.id === b.id)
            ?.blocks.filter((n) =>
              diff.some((d) => d.boardId === b.id && d.id === n.id && d.action === 'removed'),
            ) ?? [])
        : [],
    [p.boards, review, b.id, diff],
  )
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || get().dialog || document.querySelector('[role="menu"]')) return
      const k = e.key.toLowerCase(),
        mod = e.metaKey || e.ctrlKey
      if (e.altKey && k === 'j') {
        e.preventDefault()
        toggleLayout()
        return
      }
      if (mod && k === 'k') {
        e.preventDefault()
        searchWorkspace()
        return
      }
      if (mod && k === 's') {
        e.preventDefault()
        const current = get().review
        if (current)
          open({ kind: 'saveAlternative', threadId: current.threadId, messageId: current.messageId })
        else if (!locked()) open({ kind: 'newVersion' })
        return
      }
      if (mod && k === '\\') {
        e.preventDefault()
        toggleLeft()
        return
      }
      if (mod && k === 'j') {
        e.preventDefault()
        open({ kind: 'threads' })
        return
      }
      if (mod && k === '.') {
        e.preventDefault()
        toggleFocus()
        return
      }
      if ((e.target as Element).closest('textarea,select,input,[contenteditable=true]')) return
      if (k === '?') {
        e.preventDefault()
        open({ kind: 'shortcuts' })
      }
      if (k === '/' && !mod && !locked()) {
        e.preventDefault()
        set({ quiet: false })
        focusComposer()
      }
      if (k === 'escape') {
        if (get().quiet) set({ quiet: false })
        else if (get().lens) closeLens()
        else if (locked() || get().history) leavePreview()
        else set({ left: false })
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  return (
    <div
      className={
        'app ' +
        (showLeft ? 'with-left ' : '') +
        (history ? 'history-open ' : '') +
        (split && !quiet ? 'with-chat ' : '') +
        (quiet ? 'quiet' : '')
      }
      style={
        { '--left': Math.max(history ? 285 : 246, width) + 'px', '--chat': chatWidth + 'px' } as CSSProperties
      }
    >
      <button className="left-backdrop" aria-label="Close navigation" onClick={toggleLeft} />
      {showLeft && (
        <aside className="left" aria-label="Project navigation">
          {history ? <HistoryPanel diff={diff} navigation={navigation} /> : <Sidebar />}
          <PanelGrip />
        </aside>
      )}
      <main>
        <h1 className="sr-only">
          {p.name} / {b.title}
        </h1>
        {!quiet && <ProjectReturn />}
        {!quiet ? (
          <TopBar navigation={comparing ? navigation : undefined} />
        ) : (
          !comparing && (
            <Button
              className="float leave-quiet"
              label="Show tools"
              icon={CornersOutIcon}
              onClick={() => set({ quiet: false })}
            />
          )
        )}
        <div className="canvas-container">
          {comparing && v && other ? (
            <VersionCompare
              key={JSON.stringify([p.id, compare, v.id])}
              version={v}
              source={other}
              diff={diff}
              navigation={navigation}
            />
          ) : (
            <Canvas changes={tracing ? undefined : diff} removed={tracing ? undefined : removed} />
          )}
          {v && !comparing && !quiet && !left && !tracing && (
            <button className="preview-banner" onClick={() => set({ left: true, history: true })}>
              <strong className="truncate">
                {versionLabel(p, v.id)} · {v.name}
              </strong>
              <span>Version history</span>
            </button>
          )}
        </div>
        {!quiet && !split && !locked() && <Composer />}
      </main>
      {split && !quiet && <ChatPanel />}
      {dialog && <Dialogs key={dialog.kind} dialog={dialog} />}
      <CitationEditor />
      <ImagePreview />
      {notice && (
        <div className="toast" role="status">
          {notice.text}
          {notice.undo && <button onClick={() => undo()}>Undo</button>}
          <Button label="Dismiss" icon={XIcon} onClick={() => set({ notice: undefined })} />
        </div>
      )}
    </div>
  )
}
export function Shell() {
  const loaded = useApp((s) => s.loaded),
    fatal = useApp((s) => s.fatal)
  useEffect(() => {
    void initialize()
  }, [])
  if (!loaded)
    return (
      <div className="loading">
        <img src="/strata.svg" width="38" alt="Strata" />
        {fatal ? (
          <>
            <p>{fatal}</p>
            <button className="btn" onClick={() => void initialize()}>
              Try again
            </button>
          </>
        ) : (
          <SpinnerGapIcon size={22} className="spin" />
        )}
      </div>
    )
  return <Workspace />
}
