import { create } from 'zustand'
import { produce } from 'immer'
import {
  type Workspace,
  type Block,
  type Citation,
  type Consultation,
  type Edge,
  type Job,
  type ImageAsset,
  type Project,
  type ProjectLink,
  type Design,
  type Board,
  type Reference,
  type Thread,
  type Message,
  type Proposal,
  type Version,
  type VersionComparison,
  maxCitationLength,
  maxPromptImages,
  promptImages,
  imageCount,
  linkedImageError,
  maxCitationCount,
  maxCitationTotal,
  uid,
} from './lib/model'
import type { ProjectConnection, T3Status, SearchStatus, T3Target, RemoteBinding } from './lib/remote'
import type { QueuedMessage } from './lib/follow-ups'
import {
  citationPosition,
  hasPrompt,
  insertCitation,
  orderedCitations,
  promptPreview,
  promptText,
  trimmedPrompt,
} from './lib/citation-text'
import { applyChanges, designDiff } from './lib/changes'
import { newThread, blankBoard } from './lib/example'
import { post, ApiError, errorText } from './lib/api'
import { uploadImages } from './lib/images'
import { applyJobProgress } from './lib/job-progress'
import { readInitialState, type WorkspaceData as Data } from './lib/startup'
import type { Hit } from './lib/documents'
import { matchingDecision } from './lib/discussions'
import type { SearchFilter } from './lib/search-engine'
import { allowedModes, targetSchema } from './lib/remote'
import { sameTarget } from './lib/target'
import {
  currentParents,
  linkedProjects,
  parentAgents,
  sameParentAgent,
  type ParentAgent,
} from './lib/parent-agents'
import { mergeWorkspace, sameDesign } from './lib/merge'
import { boardEdit, boardSave, boardUpdateSchema, replaceBoard } from './lib/board-save'
import {
  applyJobResult,
  applyThreadUpdate,
  completedJobSchema,
  threadSave,
  threadUpdateSchema,
} from './lib/thread-save'
import { assertWorkspaceFits } from './lib/portable'
import { assertProjectLinks, same } from './lib/project-integrity'
import { resolvePartPath } from './lib/flow-parts'
import {
  changeProjectLink,
  componentAt,
  type ComponentLocation,
  type ProjectChoice,
} from './lib/component-projects'
import {
  comparisonSource,
  defaultPath,
  initialPath,
  projectStepSource,
  rememberPath,
  reconcilePath,
  workingPath,
  type ProjectStep,
} from './lib/project-path'
import { reference, itemFor, findPassage, uniqueRefs, refKey } from './lib/context'

export type Layout = 'split' | 'canvas'
export type SearchReturn = {
  query: string
  filter: SearchFilter
  allProjects: boolean
  selected: string
  messageId?: string
  snippet?: string
  match?: string
}
type SourceLocation = {
  itemId?: string
  messageId: string
  search?: SearchReturn
  decisionId?: string
  citation?: Citation
}
export type { Mode } from './lib/drafts'
import {
  clearedDraft,
  confirmDraft,
  emptyDraft,
  hasDraft,
  loadDrafts,
  storeDraft,
  submissionStatus,
  type Draft,
  type Drafts,
  type Mode,
} from './lib/drafts'
export type Tool = 'select' | 'pan' | 'component' | 'connect' | 'text' | 'note' | 'group' | 'drawing'
export type Dialog =
  | { kind: 'search'; pinned?: boolean; query?: string; resume?: SearchReturn }
  | {
      kind:
        | 'threads'
        | 'agents'
        | 'transcript'
        | 'settings'
        | 'shortcuts'
        | 'walkthroughs'
        | 'createProject'
        | 'createBoard'
        | 'newVersion'
        | 'export'
        | 'archive'
        | 'startAgents'
        | 'import'
        | 'saveError'
    }
  | { kind: 'connect'; intent?: 'import' | 'target' | 'account' | 'thread' }
  | { kind: 'canvasKey'; projectId: string; threadId: string; back?: 'agents' | 'threads' | 'transcript' }
  | {
      kind: 'askParent'
      projectId: string
      threadId?: string
      agent?: { projectId: string; threadId: string }
      question?: string
    }
  | { kind: 'proposalConflict'; threadId: string; messageId: string; reason: string }
  | { kind: 'saveAlternative'; threadId: string; messageId: string }
  | { kind: 'editItem'; id: string; created?: Block; newFlow?: Edge }
  | { kind: 'flows' }
  | {
      kind: 'componentProject'
      location: ComponentLocation
      expected?: ProjectLink
      mode: 'create' | 'link'
      adopt?: string
    }
  | { kind: 'projectLinks' }
  | { kind: 'rename' | 'delete'; type: 'board' | 'thread' | 'project'; id: string }
  | { kind: 'restore'; id: string }
export type ProposalView = {
  threadId: string
  messageId: string
  boards: Design
  proposal: Proposal
  before?: boolean
  index?: number
  overview?: boolean
  comparisonId?: string
}
type Undo = {
  boards: Design
  base: string | null
  change?: { thread: string; id: string; status: Proposal['status'] }
  edit?: { thread: string; id: string; status: 'applied' | 'undone' }
}
type Nav = { projectId: string; boardId: string; threadId: string }
type State = Nav & {
  projectTrail: ProjectStep[]
  loaded: boolean
  fatal?: string
  workspace: Workspace
  undo: Undo[]
  redo: Undo[]
  tool: Tool
  selection: string[]
  focusId?: { id: string }
  notice?: { text: string; undo?: boolean }
  left: boolean
  leftWidth: number
  quiet: boolean
  markers: boolean
  layout: Layout
  chatWidth: number
  chatTab: 'chat' | 'agents'
  chatFocus?: SourceLocation
  designSearch?: SearchReturn & { itemId?: string }
  related?: { messageId: string; boardId: string; items: string[] }
  lens?: Partial<SourceLocation> & { view: 'source' | 'trace' | 'details'; excludedFromDraft?: string }
  traceId?: string
  history: boolean
  versionId?: string
  compare?: string | null
  historyReturn?: Partial<SourceLocation> & {
    threadId: string
    boardId: string
    layout: Layout
    inline: boolean
    versionId?: string
  }
  review?: ProposalView
  dialog?: Dialog
  saving: 'saved' | 'saving' | 'error' | 'conflict'
  saveError?: string
  serverOnline: boolean
  jobs: Record<string, Job>
  queue: QueuedMessage[]
  connections: Record<string, ProjectConnection>
  t3?: T3Status
  search?: SearchStatus
  tailnetUrl?: string
  drafts: Drafts
  uploads: Record<string, { count: number; error?: string }>
  grid: boolean
  snap: boolean
}
function readLocal<T>(key: string, fallback: T, tab = false): T {
  try {
    return JSON.parse((tab ? sessionStorage : localStorage).getItem('strata.' + key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}
function writeLocal(key: string, value: unknown, tab = false) {
  try {
    const storage = tab ? sessionStorage : localStorage
    storage.setItem('strata.' + key, JSON.stringify(value))
  } catch {
    /* Optional preferences */
  }
}
const defaults = { leftWidth: 268, grid: true, snap: true, markers: true }
const layout =
  readLocal<Layout>('layout', innerWidth < 850 ? 'canvas' : 'split') === 'canvas' ? 'canvas' : 'split'
export const defaultChatWidth = () => Math.round(Math.max(334, Math.min(420, innerWidth * 0.3)))
const width = readLocal<number>('chatWidth', defaultChatWidth())
const chatWidth = Number.isFinite(width) ? Math.min(880, Math.max(334, width)) : 420
const navKey = 'nav'
const client = uid()
export const useApp = create<State>(() => ({
  projectId: '',
  projectTrail: [],
  boardId: '',
  threadId: '',
  workspace: { schema: 1, projects: [] },
  loaded: false,
  undo: [],
  redo: [],
  tool: 'select',
  selection: [],
  left: false,
  quiet: false,
  history: false,
  saving: 'saved',
  serverOnline: true,
  connections: {},
  jobs: {},
  queue: [],
  drafts: {},
  uploads: {},
  ...defaults,
  ...readLocal('preferences', {}),
  layout,
  chatWidth,
  chatTab: 'chat',
}))
export const get = useApp.getState,
  set = useApp.setState

useApp.subscribe((s, p) => {
  if (
    s.loaded &&
    (s.projectTrail !== p.projectTrail || s.versionId !== p.versionId || s.projectId !== p.projectId)
  )
    rememberPath(s.projectId, s.versionId, s.projectTrail)
  if (s.loaded && (s.projectId !== p.projectId || s.threadId !== p.threadId || s.boardId !== p.boardId)) {
    // A fresh tab starts at the last project. Reloading an existing tab keeps
    // its own project, including a nested version selected from its parent.
    const nav = { projectId: s.projectId, boardId: s.boardId, threadId: s.threadId }
    writeLocal(navKey, nav, true)
    writeLocal(navKey, nav)
  }
  if (s.layout !== p.layout) writeLocal('layout', s.layout)
  if (s.chatWidth !== p.chatWidth) writeLocal('chatWidth', s.chatWidth)
  if (s.grid !== p.grid || s.snap !== p.snap || s.leftWidth !== p.leftWidth || s.markers !== p.markers) {
    const { grid, snap, leftWidth, markers } = s
    writeLocal('preferences', { grid, snap, leftWidth, markers })
  }
})
const emptyConnection: ProjectConnection = { bindings: {} }
export const currentProject = (s: State = get()) =>
  s.workspace.projects.find((p) => p.id === s.projectId) ?? s.workspace.projects[0]
export const currentThread = (s: State = get()): Thread | undefined =>
  currentProject(s).threads.find((t) => t.id === s.threadId)
export const currentVersion = (s: State = get()) =>
  currentProject(s).versions.find((v) => v.id === s.versionId)
// Keep this temporary return path only while looking at the search destination.
// Panning, zooming or comparing a snapshot should leave the result selected.
export const currentDesignSearch = (s: State = get()) =>
  !s.review && s.selection.length <= 1 && s.selection[0] === s.designSearch?.itemId
    ? s.designSearch
    : undefined
export const currentBoards = (s: State = get()) =>
  s.review?.before
    ? currentProject(s).boards
    : (s.review?.boards ?? currentVersion(s)?.boards ?? currentProject(s).boards)
export const currentBoard = (s: State = get()) =>
  currentBoards(s).find((b) => b.id === s.boardId) ?? currentBoards(s)[0]
export const currentConnection = (s: State = get()) => s.connections[s.projectId] ?? emptyConnection
export const currentBinding = (s: State = get()) =>
  currentConnection(s).bindings[s.threadId] as (RemoteBinding & { readOnly?: boolean }) | undefined
export const draftKey = (s: State = get()) => s.projectId + '/' + (s.threadId || 'canvas/' + s.boardId)
export const currentDraft = (s: State = get()) => s.drafts[draftKey(s)] ?? emptyDraft

// The first connection sets a default for the project. A specific thread or
// draft keeps its own destination, including across a disconnection.
export function workspaceIntent(s: State = get()): 'thread' | 'target' {
  if (currentDraft(s).destination || currentBinding(s)) return 'thread'
  return s.t3?.connected && currentConnection(s).target ? 'thread' : 'target'
}

export function currentTarget(s: State = get()) {
  const binding = currentBinding(s)
  const destination = currentDraft(s).destination
  if (!destination) return binding ?? currentConnection(s).target
  // A reconnect or a launch in another window must never silently redirect
  // a saved request to a different machine, checkout or permission level.
  if (
    !destination.via ||
    destination.via !== s.t3?.environmentId ||
    (destination.threadId && destination.threadId !== binding?.threadId) ||
    (binding && !sameTarget(binding, destination.target))
  )
    return
  return binding ?? destination.target
}
export const locked = (s: State = get()) => !!s.versionId || !!s.review
export const versionLabel = (p: Project, id: string | null | undefined) =>
  id && p.versions.some((v) => v.id === id) ? 'v' + (p.versions.findIndex((v) => v.id === id) + 1) : 'Draft'
export const dirty = (p: Project) => {
  const base = p.versions.find((v) => v.id === p.baseVersionId)
  return base ? !sameDesign(p.boards, base.boards) : !!p.boards.some((b) => b.blocks.length)
}
export function open(dialog?: Dialog) {
  if (dialog?.kind === 'agents' && get().layout === 'split' && !get().quiet) {
    set({ chatTab: 'agents', dialog: undefined })
    return
  }
  set({ dialog })
}

export function highlightMessage(message?: Message) {
  if (!message) {
    if (get().related) set({ related: undefined })
    return
  }
  const board = currentBoard()
  const thread = currentThread()
  const at = thread && findPassage(thread, message.id)
  const items = at?.refs.filter((ref) => ref.boardId === board.id).flatMap((ref) => itemFor(ref) ?? []) ?? []
  if (items.length) set({ related: { messageId: message.id, boardId: board.id, items } })
}
export function changeLayout(layout: Layout) {
  const s = get()
  if (layout === s.layout) return
  const next: Partial<State> = { layout, quiet: false, chatTab: 'chat', related: undefined }
  if (layout === 'split') {
    if (s.lens?.view === 'source' && s.lens.messageId) {
      // Moving the same passage into chat should only resize the drawing.
      // A new focus request here would replace its saved zoom and pan.
      const { messageId, itemId, search, decisionId, citation } = s.lens
      next.chatFocus = { messageId, itemId, search, decisionId, citation }
      next.lens = undefined
    }
    // If the user has just started a canvas draft, it remains a new
    // discussion. Don't attach it to another conversation on a view change.
    if (
      !s.threadId &&
      !hasDraft(currentDraft(s)) &&
      !currentDraft(s).destination &&
      !s.selection.length &&
      !s.lens
    )
      next.threadId = lastDiscussion(currentProject())?.id ?? ''
  } else if (s.chatFocus && !s.lens && !s.review && !s.versionId && !s.selection.length) {
    next.lens = { ...s.chatFocus, view: 'source' }
    next.chatFocus = undefined
  }
  set(next)
}
export function toggleLayout() {
  changeLayout(get().layout === 'split' ? 'canvas' : 'split')
}
export function draftTitle(thread: Thread, projectId = get().projectId, drafts = get().drafts) {
  const draft = drafts[projectId + '/' + thread.id]
  const text = draft && promptPreview(draft).trim()
  if (!thread.messages.length && thread.title === 'New thread' && text)
    return 'Draft · ' + text.split('\n')[0].slice(0, 60)
  return thread.title
}
export function lastDiscussion(project: Project) {
  return project.threads
    .filter((t) => !t.archived)
    .reduce<Thread | undefined>((best, t) => (!best || t.updatedAt > best.updatedAt ? t : best), undefined)
}
export const activeRef = (s: State = get()) => s.lens && reference(currentBoard(s), s.lens.itemId)
export function referencesForSelection() {
  const { selection, lens } = get()
  return (selection.length ? selection : lens?.itemId ? [lens.itemId] : []).flatMap(
    (id) => reference(currentBoard(), id) ?? [],
  )
}
export function draftReferences() {
  const selected = get().lens?.excludedFromDraft === draftKey() ? [] : referencesForSelection()
  return uniqueRefs([...currentDraft().refs, ...selected])
}
export function focusComposer(caret?: number) {
  set({ quiet: false, chatTab: 'chat' })
  const key = draftKey()
  requestAnimationFrame(() => {
    if (key !== draftKey()) return
    const field = document.querySelector<HTMLElement>('.composer [data-instruction]')
    if (!field) return
    field.focus({ preventScroll: true })
    if (caret == null) return
    if (field instanceof HTMLTextAreaElement) field.setSelectionRange(caret, caret)
    else field.dispatchEvent(new CustomEvent('strata-caret', { detail: caret }))
  })
}
let noticeTimer: ReturnType<typeof setTimeout>
export function notify(text: string, undo = false) {
  clearTimeout(noticeTimer)
  set({ notice: { text, undo } })
  noticeTimer = setTimeout(() => set({ notice: undefined }), undo ? 4800 : 3500)
}
export const report = (error: unknown) => notify(errorText(error))
let revision = 0
// Only a directly adjacent, confirmed write can become a safe Undo frame.
// A reconnect may span unrelated edits from several devices.
const canvasCommits = new Map<number, { projectId: string; threadId: string; runId: string }>()
let stored: Workspace | undefined
export const lastSavedWorkspace = () => stored
let saving: Promise<void> | undefined
let pending: ReturnType<typeof setTimeout>
const saveWindowMs = 145
let nextBoardSaveAt = 0
let events: EventSource | undefined
const launching = new Set<string>(),
  cancelled = new Set<string>()
const launchReceipts = new Map<string, Promise<void>>()
let refreshing: Promise<void> | undefined,
  wantRevision = -1

function navFor(p: Project, nav?: Partial<Nav>): Nav {
  return {
    projectId: p.id,
    boardId: p.boards.find((b) => b.id === nav?.boardId)?.id ?? p.boards[0].id,
    threadId: p.threads.find((t) => t.id === nav?.threadId)?.id ?? '',
  }
}

function reconcileJobs(incoming: Job[]) {
  const jobs: Record<string, Job> = {}
  for (const id of launching) if (get().jobs[id]) jobs[id] = get().jobs[id]
  for (const job of incoming) if (job.state === 'running') jobs[job.id] = job
  set({ jobs })
}

function adopt(data: Data | Pick<Data, 'workspace' | 'revision'>, initial = false, linksMayChange = true) {
  if (!initial && data.revision < revision) return
  const s = get()
  let workspace = data.workspace
  if (!initial && stored && s.workspace !== stored) {
    try {
      workspace = mergeWorkspace(stored, s.workspace, data.workspace)
    } catch (e) {
      throw new ApiError(errorText(e), 409)
    }
  }
  let drafts = s.drafts
  if (initial)
    try {
      drafts = loadDrafts(workspace, localStorage, 'jobs' in data ? data : undefined)
    } catch {
      /* Browser storage can be disabled. */
    }
  const nav = initial
    ? (readLocal<Nav | undefined>(navKey, undefined, true) ?? readLocal<Nav | undefined>(navKey, undefined))
    : s
  const project = workspace.projects.find((p) => p.id === nav?.projectId) ?? workspace.projects[0]
  const next = navFor(project, nav)
  // A joined discussion is visible context. Never silently continue an old
  // conversation after a reload without showing its contents or draft.
  if (initial) {
    if (s.layout === 'canvas' && next.threadId && !hasDraft(drafts[project.id + '/' + next.threadId]))
      next.threadId = ''
    if (
      s.layout === 'split' &&
      !next.threadId &&
      nav?.threadId !== '' &&
      !hasDraft(drafts[draftKey({ ...s, ...next })])
    )
      next.threadId = lastDiscussion(project)?.id ?? ''
    const origin = drafts[project.id + '/' + next.threadId]?.queuedBoardId
    if (origin && project.boards.some((board) => board.id === origin)) next.boardId = origin
  }
  const switched = next.projectId !== s.projectId
  const state: Partial<State> = {
    drafts,
    loaded: true,
    fatal: undefined,
    workspace,
    ...(initial && 'jobs' in data && { queue: data.queue ?? [] }),
    ...('jobs' in data && {
      connections: data.connections,
      search: data.search,
      tailnetUrl: data.tailnetUrl,
    }),
    ...next,
  }
  if (
    switched ||
    !currentProject(s) ||
    !sameDesign(currentProject(s).boards, project.boards) ||
    project.baseVersionId !== currentProject(s).baseVersionId
  )
    Object.assign(state, { undo: [], redo: [] })
  if (switched)
    Object.assign(state, {
      projectTrail: [],
      chatTab: 'chat',
      chatFocus: undefined,
      designSearch: undefined,
      dialog: undefined,
      review: undefined,
      history: false,
      historyReturn: undefined,
      compare: undefined,
      versionId: undefined,
      selection: [],
      lens: undefined,
    })
  else {
    const v = project.versions.find((v) => v.id === s.versionId)
    state.compare = comparisonSource(project, v?.id, s.compare)
    if (s.versionId && !v) Object.assign(state, { versionId: undefined, historyReturn: undefined })
    const b = (v?.boards ?? project.boards).find((b) => b.id === s.boardId)
    if (b) {
      state.boardId = b.id
      if (s.selection.length) {
        const missing = new Set(s.selection)
        for (const block of b.blocks) missing.delete(block.id)
        if (missing.size) for (const edge of b.edges) missing.delete(edge.id)
        if (missing.size) state.selection = s.selection.filter((id) => !missing.has(id))
      }
    }
    if (!b || (s.threadId && !next.threadId)) Object.assign(state, { lens: undefined, dialog: undefined })
    if (s.review) {
      const review = s.review
      const current = project.threads
        .find((t) => t.id === review.threadId)
        ?.messages.find((m) => m.id === review.messageId)?.proposal
      try {
        if (!current || current.status !== 'pending') state.review = undefined
        else
          state.review = {
            ...review,
            proposal: current,
            boards: applyChanges(project.boards, current.changes),
          }
      } catch {
        state.review = undefined
        notify('The draft changed. Open the proposal again to review it.')
      }
    }
  }
  if (initial) {
    const path = initialPath(workspace, project)
    state.projectTrail = path.projectTrail
    if (path.versionId) {
      state.versionId = path.versionId
      state.compare = undefined
      state.history = true
      state.left = inlineNavigation(state.layout ?? s.layout)
      const version = project.versions.find((v) => v.id === path.versionId)!
      state.boardId = version.boards.find((b) => b.id === nav?.boardId)?.id ?? version.boards[0].id
    }
  }
  if (!initial && (switched || linksMayChange))
    state.projectTrail = reconcilePath(workspace, project.id, switched ? [] : s.projectTrail)
  const write = canvasCommits.get(data.revision)
  for (const rev of canvasCommits.keys()) if (rev <= data.revision) canvasCommits.delete(rev)
  let canvasSaved = false
  if (!switched && write && write.projectId === project.id && data.revision === revision + 1) {
    const message = project.threads
      .find((t) => t.id === write.threadId)
      ?.messages.findLast((m) => m.runId === write.runId)
    if (message?.edit?.status === 'applied' && message.edit.changes.length) {
      const item = recordUndo()
      item.edit = { thread: write.threadId, id: message.id, status: 'undone' }
      state.undo = [...s.undo.slice(-89), item]
      state.redo = []
      // The visible receipt already announces the save and offers Undo.
      // Keep the toast for a background agent or a hidden conversation.
      const visible =
        !s.quiet &&
        s.threadId === write.threadId &&
        (s.layout === 'split' ? s.chatTab === 'chat' && !s.chatFocus : s.lens?.view === 'source')
      canvasSaved = !locked(s) && !visible
    }
  }
  stored = data.workspace
  revision = data.revision
  if (workspace === stored) Object.assign(state, { saving: 'saved', saveError: undefined })
  set(state)
  if ('jobs' in data) reconcileJobs(data.jobs)
  if (canvasSaved) notify('Canvas changes saved', true)
}

function saveFailure(error: unknown) {
  set({
    saving:
      (error instanceof ApiError && error.status === 409) || get().saving === 'conflict'
        ? 'conflict'
        : 'error',
    saveError: errorText(error),
  })
}

// Apply one edit to the last saved revision. Rebase and review any unsaved
// local work as usual. Live jobs and T3 bindings arrive separately.
function adoptEdit(event: {
  type: string
  revision: number
  projectId?: string
  board?: unknown
  thread?: unknown
  job?: unknown
  finishedAt?: number
}) {
  if (!stored || event.revision !== revision + 1 || saving || refreshing || get().saving === 'conflict')
    return false
  let workspace: Workspace
  try {
    if (event.type === 'job' && typeof event.finishedAt === 'number' && Number.isFinite(event.finishedAt)) {
      workspace = applyJobResult(stored, completedJobSchema.parse(event.job), event.finishedAt)
      if (workspace === stored) return false
    } else if (event.type === 'saved' && event.projectId && event.board && !event.thread) {
      workspace = replaceBoard(stored, event.projectId, boardUpdateSchema.parse(event.board)).workspace
    } else if (event.type === 'saved' && event.projectId && event.thread && !event.board) {
      workspace = applyThreadUpdate(stored, event.projectId, threadUpdateSchema.parse(event.thread))
    } else return false
  } catch {
    return false
  }
  try {
    const linksMayChange = !!event.board && typeof event.board === 'object' && !('positions' in event.board)
    adopt({ workspace, revision: event.revision }, false, linksMayChange)
  } catch (error) {
    saveFailure(error)
    report(error)
  }
  return true
}

// A T3 binding or target can change without advancing the design revision.
// Keep any project configuration updated by the live stream while this
// snapshot was in flight. Other projects still use the server snapshot.
async function readWorkspace() {
  const before = get().connections
  const data = await post<Data>('state')
  const current = get().connections
  if (current !== before) {
    for (const id of Object.keys(data.connections)) {
      if (current[id] && current[id] !== before[id]) data.connections[id] = current[id]
    }
  }
  return data
}

async function saveLoop() {
  let retries = 0
  while (stored !== get().workspace) {
    if (get().saving === 'conflict')
      throw new ApiError(get().saveError ?? 'Another window has a newer copy.', 409)
    const workspace = get().workspace
    try {
      const update = boardSave(stored, workspace)
      if (update) nextBoardSaveAt = performance.now() + saveWindowMs
      const content = update ?? threadSave(stored, workspace) ?? { workspace }
      const saved = await post<{ revision: number }>('save', { ...content, revision, client })
      stored = workspace
      revision = saved.revision
      retries = 0
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || ++retries > 6) throw e
      adopt(await readWorkspace())
    }
  }
  set({ saving: 'saved', saveError: undefined })
}

export async function flush() {
  clearTimeout(pending)
  if (refreshing) await refreshing
  if (!saving && stored !== get().workspace) {
    if (get().saving !== 'conflict') set({ saving: 'saving' })
    saving = saveLoop()
      .catch((error) => {
        saveFailure(error)
        throw error
      })
      .finally(() => {
        saving = undefined
      })
  }
  await saving
  if (stored !== get().workspace) return flush()
}
function changed() {
  if (get().saving === 'conflict') return
  set({ saving: 'saving' })
  clearTimeout(pending)
  // Publish the first canvas edit promptly. Repeated arrow keys share the
  // same deadline instead of delaying other viewers until typing stops.
  const delay = boardEdit(stored, get().workspace)
    ? Math.max(0, nextBoardSaveAt - performance.now())
    : saveWindowMs
  pending = setTimeout(() => void flush().catch(report), delay)
}

// A server result and a user edit may race. Serialize reads with saves and
// rebase against the last shared revision, never against an optimistic edit.
export async function refreshWorkspace(expected: number) {
  wantRevision = Math.max(expected, wantRevision)
  if (saving) await saving
  if (get().saving === 'conflict' || revision >= expected) return
  if (!refreshing) {
    refreshing = (async () => {
      while (revision < wantRevision) {
        const data = await readWorkspace()
        if (data.revision <= revision) break
        adopt(data)
      }
    })()
      .catch((e) => {
        saveFailure(e)
        throw e
      })
      .finally(() => {
        refreshing = undefined
      })
  }
  await refreshing
}

export async function checkT3() {
  try {
    set({ t3: await post<T3Status>('t3/status') })
  } catch (error) {
    set({ t3: { available: false, connected: false, error: errorText(error) } })
  }
}
function onJob(job: Job) {
  if (job.state === 'running') {
    const m = get()
      .workspace.projects.find((p) => p.id === job.projectId)
      ?.threads.find((t) => t.id === job.threadId)
      ?.messages.find((m) => m.runId === job.id)
    if (!m?.finishedAt) set((s) => ({ jobs: { ...s.jobs, [job.id]: job } }))
    return
  }
  const jobs = { ...get().jobs }
  delete jobs[job.id]
  set({ jobs })
  const t = get()
    .workspace.projects.find((p) => p.id === job.projectId)
    ?.threads.find((t) => t.id === job.threadId)
  if (
    t &&
    (get().threadId !== job.threadId ||
      (get().layout === 'canvas' && !get().lens) ||
      get().chatTab === 'agents')
  )
    notify(t.title + { completed: ' finished', failed: ' needs attention', stopped: ' stopped' }[job.state])
}
function subscribe() {
  // Workspace reads can race ahead of, or lag behind, server events.
  // Only the ordered event stream should advance a partial reply.
  const active = new Map<string, Job>()
  events?.close()
  events = new EventSource('/api/events?client=' + client + '&progress=1')
  events.onopen = () => {
    if (!get().serverOnline) void checkT3()
    set({ serverOnline: true })
    if (get().saving === 'error') void flush().catch(report)
  }
  events.onerror = () => set({ serverOnline: false })
  events.onmessage = (event) => {
    let info
    try {
      info = JSON.parse(event.data)
    } catch {
      // With no readable revision, reconnect for an authoritative sync.
      return subscribe()
    }
    if (
      !info ||
      typeof info.type !== 'string' ||
      (info.type === 'saved' && !Number.isSafeInteger(info.revision))
    )
      return subscribe()
    if (info.type === 'job' || info.type === 'progress') {
      const job = info.type === 'job' ? info.job : applyJobProgress(active.get(info.id), info)
      if (!job) return subscribe()
      if (job.state === 'running') active.set(job.id, job)
      else active.delete(job.id)
      if (job.edit?.status === 'applied' && info.revision > revision)
        canvasCommits.set(info.revision, { projectId: job.projectId, threadId: job.threadId, runId: job.id })
      onJob(job)
    }
    if (info.type === 'connection') set({ t3: info.status })
    if (info.type === 'queue' || info.type === 'sync') set({ queue: info.queue ?? [] })
    if (info.type === 'config')
      set((s) => ({ connections: { ...s.connections, [info.projectId]: info.config } }))
    if (info.type === 'sync') {
      active.clear()
      for (const job of info.jobs) if (job.state === 'running') active.set(job.id, job)
      if (info.connections) set({ connections: info.connections })
      reconcileJobs(info.jobs)
    }
    if (info.revision > revision && info.client !== client) {
      if (adoptEdit(info)) return
      void refreshWorkspace(info.revision).catch(report)
    }
  }
}
export async function initialize() {
  try {
    adopt(await readInitialState(), true)
    void checkT3()
    subscribe()
  } catch (error) {
    set({ fatal: errorText(error) })
  }
}
window.addEventListener('beforeunload', (event) => {
  if (stored && stored !== get().workspace) {
    event.preventDefault()
    event.returnValue = true
    void flush().catch(() => {})
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden && stored !== get().workspace && stored) void flush().catch(() => {})
})

export function updateProject(fn: (p: Project) => void, projectId = get().projectId) {
  const old = get().workspace
  const workspace = produce(old, (draft) => {
    const p = draft.projects.find((p) => p.id === projectId)
    if (p) fn(p)
  })
  if (workspace !== old) {
    set({ workspace })
    changed()
  }
}

const clearSurface = {
  related: undefined,
  lens: undefined,
  traceId: undefined,
  threadId: '',
  chatFocus: undefined,
  designSearch: undefined,
  selection: [],
  focusId: undefined,
  dialog: undefined,
  tool: 'select' as const,
}
// In split view the transcript stays open as the user moves through the design.
function clearDiagram() {
  return get().layout === 'split' ? { ...clearSurface, threadId: get().threadId } : clearSurface
}
const clearPreview = {
  review: undefined,
  history: false,
  compare: undefined,
  versionId: undefined,
  historyReturn: undefined,
}
function projectView(p: Project, trail?: ProjectStep[]) {
  return {
    ...clearSurface,
    ...clearPreview,
    ...navFor(p),
    projectTrail: trail ?? defaultPath(get().workspace, p.id),
    chatTab: 'chat',
    threadId: get().layout === 'split' ? (lastDiscussion(p)?.id ?? '') : '',
    undo: [],
    redo: [],
    left: false,
    notice: undefined,
  } satisfies Partial<State>
}
export function selectProject(id: string, trail?: ProjectStep[]) {
  const p = get().workspace.projects.find((p) => p.id === id)
  if (p) set(projectView(p, trail))
}
export function addProject(project: Project, dependencies: Project[] = []) {
  const w = get().workspace
  set({ workspace: { ...w, projects: [project, ...dependencies, ...w.projects] } })
  changed()
  selectProject(project.id)
}
export async function removeProject(projectId: string) {
  const { workspace, jobs, queue } = get()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project || get().projectId !== projectId) throw new Error('This project is no longer open.')
  const active = Object.values(jobs)
    .filter((j) => j.projectId === projectId)
    .map((j) => j.id)
  const pending = queue.filter((q) => q.projectId === projectId).map((q) => q.id)
  await flush()
  if (get().workspace !== workspace)
    throw new Error('The workspace changed. Review the links before deleting.')
  try {
    const result = await post<{ revision: number }>('project/delete', {
      client,
      revision,
      projectId,
      jobs: active,
      queue: pending,
    })
    await refreshWorkspace(result.revision)
  } catch (error) {
    // A missing receipt is not permission to repeat a destructive operation.
    const latest = await readWorkspace().catch(() => undefined)
    if (latest) adopt(latest)
    if (get().workspace.projects.some((p) => p.id === projectId)) throw error
  }
  for (const key of Object.keys(get().drafts))
    if (key.startsWith(projectId + '/')) persistDraft(key, undefined)
  set((s) => ({
    drafts: Object.fromEntries(Object.entries(s.drafts).filter(([k]) => !k.startsWith(projectId + '/'))),
    queue: s.queue.filter((q) => q.projectId !== projectId),
    left: false,
  }))
  notify(project.name + ' deleted')
}

// Keep undo local to each open diagram. A side trip into a subproject can
// restore the parent's stack only while that exact design is still current.
const parentEdits = new WeakMap<
  ProjectStep,
  { undo: Undo[]; redo: Undo[]; boards: Design; base: string | null }
>()
export function selectSubproject(path: ComponentLocation[]) {
  try {
    const trail = workingPath(get().workspace, path)
    const step = trail.at(-1)
    if (step) selectProject(step.childId, trail)
  } catch (e) {
    report(e)
  }
}

export function editComponentProject(blockId: string, mode: 'link' | 'create', boardId = currentBoard().id) {
  if (locked()) return
  const location = { projectId: get().projectId, boardId, blockId }
  const block = componentAt(currentProject().boards, location)
  if (!block) return notify('This component is no longer available.')
  open({ kind: 'componentProject', location, mode, expected: block.projectLink })
}

export function openComponentProject(
  blockId: string,
  view: 'pinned' | 'working' = 'pinned',
  boardId = currentBoard().id,
) {
  const s = get()
  if (s.review) return
  const location = { projectId: s.projectId, boardId, blockId }
  const block = componentAt(currentBoards(s), location)
  const link = block?.projectLink
  const child = link && s.workspace.projects.find((p) => p.id === link.projectId)
  const saved = child?.versions.find((v) => v.id === link?.versionId)
  if (!child || !saved) return notify('The linked design is no longer available.')
  const step: ProjectStep = {
    ...location,
    childId: child.id,
    pinnedId: saved.id,
    versionId: s.versionId,
    threadId: s.threadId || undefined,
    history: s.history,
    compare: s.compare,
    left: s.left,
    layout: s.layout,
  }
  const parent = currentProject(s)
  parentEdits.set(step, { boards: parent.boards, base: parent.baseVersionId, undo: s.undo, redo: s.redo })
  // Enter the exact pin in one navigation. Never expose the working copy
  // between projects or inherit an ancestor's comparison in the child.
  set({
    ...projectView(child, [...s.projectTrail, step]),
    ...revealCanvas(),
    ...(view === 'pinned' && {
      boardId: saved.boards[0].id,
      versionId: saved.id,
      history: true,
      left: inlineNavigation(s.layout),
    }),
  })
}

// Walk the exact chain of saved designs the parent used. The ordinary
// project trail then lets the user retrace every step back to this flow.
export function followFlow(boardId: string, edgeId: string, end: 'from' | 'to') {
  if (get().review) return
  const board = currentBoards().find((b) => b.id === boardId)
  const edge = board?.edges.find((e) => e.id === edgeId)
  const path = edge?.[end === 'from' ? 'fromPart' : 'toPart']
  const block = board?.blocks.find((b) => b.id === edge?.[end])
  if (!edge || !path || !block || !resolvePartPath(get().workspace, block.projectLink, path))
    return notify('This flow has changed. Reopen it to see the current destination.')
  let outer = block.id
  for (const part of path) {
    openComponentProject(outer, 'pinned', boardId)
    boardId = part.boardId
    outer = part.blockId
  }
  selectBoard(boardId, outer)
}

// Return to the design, canvas and exact historical parent the user opened.
// A different pinned child version is applied only on an explicit request.
export function backToAncestor(index: number) {
  const hops = get().projectTrail.length - index
  for (let i = 0; i < hops; i++) backToParent()
}
export function backToParent(
  useVersion?: string,
  destination?: Pick<ProjectStep, 'boardId' | 'blockId' | 'pinnedId'>,
) {
  const s = get()
  const step = s.projectTrail.at(-1)
  if (!step || step.childId !== s.projectId) return
  const parent = s.workspace.projects.find((p) => p.id === step.projectId)
  if (!parent) {
    set({ projectTrail: [] })
    return notify('The parent project is no longer available.')
  }
  const location = destination ? { ...step, ...destination } : step
  const block = projectStepSource(parent, location)
  const link = block?.projectLink
  const snapshot = parent.versions.find((v) => v.id === step.versionId)
  if (
    useVersion &&
    (step.versionId || link?.projectId !== s.projectId || link.versionId !== location.pinnedId)
  )
    return notify('The parent link changed. Check the component before updating.')
  const old = parentEdits.get(step)
  const canRestore = old && parent.baseVersionId === old.base && sameDesign(parent.boards, old.boards)
  const board = (snapshot?.boards ?? parent.boards).find((b) => b.id === location.boardId)
  set({
    ...projectView(parent, s.projectTrail.slice(0, -1)),
    ...(step.layout && { layout: step.layout }),
    ...revealCanvas(),
    ...(board && { boardId: board.id }),
    ...(canRestore && { undo: old.undo, redo: old.redo }),
    ...(step.threadId && parent.threads.some((t) => t.id === step.threadId) && { threadId: step.threadId }),
    left: !!step.left && (inlineNavigation(step.layout) || !snapshot),
    history: !!step.history || !!snapshot,
    versionId: snapshot?.id,
    compare: comparisonSource(parent, snapshot?.id, step.compare),
    selection: block ? [location.blockId] : [],
    ...(destination && { focusId: { id: location.blockId } }),
  })
  if (useVersion) {
    try {
      setComponentProject(location, link, {
        kind: 'existing',
        projectId: step.childId,
        versionId: useVersion,
      })
    } catch (error) {
      report(error)
    }
  }
}

export function setComponentProject(
  location: ComponentLocation,
  expected: ProjectLink | undefined,
  choice: ProjectChoice,
) {
  const s = get()
  if (s.projectId !== location.projectId || locked(s))
    throw new Error('Return to the working copy to change this component.')
  const { workspace, link } = changeProjectLink(s.workspace, location, expected, choice)
  if (workspace === s.workspace) return open()
  if (link) assertWorkspaceFits(workspace, 'Linking this project')
  const frame = recordUndo()
  set({
    workspace,
    undo: [...s.undo.slice(-89), frame],
    redo: [],
    dialog: undefined,
    selection: [location.blockId],
    boardId: location.boardId,
    notice: undefined,
  })
  changed()
  if (choice.kind === 'create') {
    openComponentProject(location.blockId, 'working', location.boardId)
    notify('Subproject created · ' + currentProject(s).name + ' uses v1')
  } else {
    notify(
      link ? 'Linked ' + link.projectName + ' v' + link.versionNumber : 'Subproject unlinked · Project kept',
      true,
    )
  }
  void flush().catch(report)
}

// Keep the drawer breakpoints in sync with surface.css and chat-panel.css.
// A pinned snapshot should be readable immediately, even beside a wide chat.
export function inlineNavigation(layout = get().layout) {
  return innerWidth > (layout === 'split' ? 1280 : 1010)
}

export function selectBoard(id: string, itemId?: string) {
  const board = currentBoards().find((b) => b.id === id)
  if (!board) return
  const hit = itemId && reference(board, itemId)
  set({
    ...clearDiagram(),
    ...revealCanvas(),
    boardId: id,
    selection: hit ? [itemId!] : [],
    focusId: hit ? { id: itemId! } : undefined,
    ...(!get().history || !inlineNavigation() ? { left: false } : {}),
  })
}

// The narrow chat drawer covers the drawing. An explicit navigation to the
// diagram, including a before/after review, should take the reader there.
function revealCanvas() {
  return innerWidth < 850 ? { layout: 'canvas' as const } : {}
}

export function closeLens() {
  const s = get()
  set({ ...clearDiagram(), ...(s.traceId ? { ...clearPreview, left: false } : {}) })
  set({ boardId: currentBoard().id })
}
export function inspectContext(itemId?: string, view: 'details' | 'trace' = 'trace') {
  if (get().review) return
  // projectFocus temporarily brings this subject into view. Changing the
  // editor camera as well would lose the user's zoom when the card closes.
  set({ ...clearDiagram(), lens: { view, itemId }, left: false })
}

export function selectThread(
  threadId: string,
  messageId?: string,
  location?: {
    boardId?: string
    itemId?: string
    search?: SearchReturn
    decisionId?: string
    citation?: Citation
    versionId?: string
    inline?: boolean
    follow?: boolean
    inPlace?: boolean
    workingCopy?: boolean
  },
) {
  const project = currentProject()
  const thread = project.threads.find((t) => t.id === threadId)
  if (!thread) return
  const source = findPassage(thread, messageId)
  const refs = source?.refs ?? []
  const primary = refs.find((r) => itemFor(r)) ?? refs[0]
  const subject = location?.decisionId ? location.itemId : (location?.itemId ?? (primary && itemFor(primary)))
  const boardId =
    location?.boardId ?? primary?.boardId ?? source?.message.boardId ?? thread.boardId ?? currentBoard().id
  const hasItem = (b: Board) => b.id === boardId && (!subject || !!reference(b, subject))
  let versionId: string | undefined
  if (!location?.workingCopy && !project.boards.some(hasItem)) {
    const version =
      project.versions.find(
        (v) => v.id === (location?.versionId ?? source?.message.versionId) && v.boards.some(hasItem),
      ) ?? project.versions.findLast((v) => v.boards.some(hasItem))
    versionId = version?.id
  }
  const boards = project.versions.find((v) => v.id === versionId)?.boards ?? project.boards
  const board = boards.find((b) => b.id === boardId) ?? boards[0]
  const itemId = subject && hasItem(board) ? subject : undefined
  const inline = get().layout === 'canvas' || location?.inline
  // Inline passages, including the original question above a reply, have
  // their own temporary projection. A search or board jump still navigates.
  const inPlace =
    board.id === get().boardId &&
    (location?.inline ||
      location?.inPlace ||
      (!location?.search && !!get().lens && itemId === get().lens?.itemId))
  const at = source
    ? {
        itemId,
        messageId: source.message.id,
        search: location?.search,
        decisionId: location?.decisionId,
        citation: location?.citation,
      }
    : undefined
  set({
    ...clearSurface,
    ...clearPreview,
    ...(inline ? revealCanvas() : {}),
    threadId,
    versionId,
    boardId: board.id,
    left: false,
    quiet: false,
    chatTab: 'chat',
    focusId: itemId && !inPlace ? { id: itemId } : undefined,
    lens: at && inline ? { ...at, view: 'source' } : undefined,
    chatFocus: at && !inline && messageId && !location?.follow ? at : undefined,
  })
  if (!source) focusComposer()
}
export function addThread(title = 'New thread', agent = false) {
  const active = currentThread()
  if (
    !agent &&
    title === 'New thread' &&
    active?.title === title &&
    !active.agent &&
    !active.archived &&
    !active.canvasAccess &&
    !active.messages.length &&
    active.boardId === currentBoard().id &&
    !currentBinding() &&
    !hasDraft(currentDraft()) &&
    !get().uploads[draftKey()] &&
    !currentDraft().destination &&
    currentDraft().mode === 'design'
  ) {
    selectThread(active.id)
    return active
  }
  const t = newThread(title, currentBoard().id)
  t.agent = agent
  updateProject((p) => {
    p.threads.unshift(t)
  })
  selectThread(t.id)
  return t
}
export function archiveThread(id: string, value = true) {
  if (value && Object.values(get().jobs).some((j) => j.threadId === id && j.projectId === get().projectId))
    return notify('Stop the agent before archiving this thread.')
  updateProject((p) => {
    const t = p.threads.find((t) => t.id === id)
    if (t) {
      t.archived = value
      if (value) delete t.canvasAccess
    }
  })
  if (!value) selectThread(id)
  else if (id === get().threadId) {
    closeLens()
    set({ threadId: get().layout === 'split' ? (lastDiscussion(currentProject())?.id ?? '') : '' })
  }
}
export function viewEntry(hit: Hit, query: string, filter: SearchFilter, allProjects: boolean) {
  const { doc: entry, snippet, snippetRanges } = hit
  if (entry.projectId !== get().projectId) selectProject(entry.projectId)
  if (entry.threadId) {
    const range = snippetRanges[0]
    const search = {
      query,
      filter,
      allProjects,
      selected: entry.id,
      messageId: entry.messageId,
      snippet: query.trim() ? snippet : undefined,
      match: range ? snippet.slice(...range) : undefined,
    }
    const p = currentProject()
    const message =
      entry.messageId &&
      p.threads.find((t) => t.id === entry.threadId)?.messages.find((m) => m.id === entry.messageId)
    const decision = message ? matchingDecision(p, message, query, hit.decision) : undefined
    selectThread(entry.threadId, entry.messageId, { ...entry, ...decision, search })
    return
  }
  if (entry.versionId) showVersion(entry.versionId)
  else leavePreview()
  if (entry.boardId) selectBoard(entry.boardId, entry.itemId)
  set({
    dialog: undefined,
    designSearch: { query, filter, allProjects, selected: entry.id, itemId: entry.itemId },
  })
}

function recordUndo(change?: Undo['change']): Undo {
  const p = currentProject()
  return { boards: p.boards, base: p.baseVersionId, change }
}
function saveAction(boards: Design, change?: Undo['change'], restoreId?: string) {
  const s = get()
  const project = currentProject(s)
  const backup =
    restoreId && dirty(project)
      ? snapshot(
          project,
          'Before restoring ' + versionLabel(project, restoreId),
          'Automatically saved your working changes.',
        )
      : undefined
  const workspace = produce(s.workspace, (draft) => {
    const p = draft.projects.find((p) => p.id === project.id)!
    if (backup) p.versions.push(backup)
    p.boards = boards
    if (restoreId) p.baseVersionId = restoreId
  })
  // A restored snapshot may be larger even when no recovery version is needed.
  // Preserve the old diagram, its history and undo if the next save cannot fit.
  if (restoreId || change) assertProjectLinks(workspace)
  if (restoreId) assertWorkspaceFits(workspace, 'Restoring this version')
  set({
    workspace,
    undo: [...s.undo.slice(-89), recordUndo(change)],
    redo: [],
    notice: s.notice?.undo ? undefined : s.notice,
  })
  changed()
}
export function editDesign(fn: (design: Design) => void) {
  if (locked()) return
  const old = currentProject().boards
  const next = produce(old, (draft) => {
    fn(draft)
  })
  if (old !== next) saveAction(next)
}
export function editBoard(fn: (board: Board) => void) {
  const id = currentBoard().id
  editDesign((boards) => {
    const b = boards.find((b) => b.id === id)
    if (b) fn(b)
  })
}
export function addBoard(title: string, board = blankBoard(title)) {
  editDesign((bs) => {
    bs.push(board)
  })
  selectBoard(board.id)
}
export function deleteBoard(id: string) {
  if (currentProject().boards.length < 2 || !currentProject().boards.some((b) => b.id === id)) return
  editDesign((bs) => {
    bs.splice(
      bs.findIndex((b) => b.id === id),
      1,
    )
    for (const b of bs) for (const n of b.blocks) if (n.linkedBoardId === id) delete n.linkedBoardId
  })
  selectBoard(currentBoard().id)
}
export function undo(redo = false) {
  if (locked()) return
  const s = get()
  const key = redo ? 'redo' : 'undo',
    other = redo ? 'undo' : 'redo'
  const frame = s[key].at(-1)
  if (!frame) return
  try {
    const projects = s.workspace.projects.map((p) =>
      p.id === s.projectId ? { ...p, boards: frame.boards } : p,
    )
    assertProjectLinks({ ...s.workspace, projects })
  } catch (error) {
    return report(error)
  }
  const change = frame.change
  const next = recordUndo(
    change ? { ...change, status: change.status === 'applied' ? 'pending' : 'applied' } : undefined,
  )
  if (frame.edit) next.edit = { ...frame.edit, status: frame.edit.status === 'undone' ? 'applied' : 'undone' }
  updateProject((p) => {
    p.boards = frame.boards
    p.baseVersionId = frame.base
    if (frame.edit) {
      const item = frame.edit
      const thread = p.threads.find((t) => t.id === item.thread)
      const receipt = thread?.messages.find((m) => m.id === item.id)?.edit
      if (thread && receipt) {
        receipt.status = item.status
        if (receipt.appliedProposals?.length) {
          const matched = new Set(receipt.appliedProposals)
          for (const m of thread.messages)
            if (matched.has(m.id) && m.proposal && m.proposal.status !== 'dismissed')
              m.proposal.status = item.status === 'applied' ? 'applied' : 'pending'
        }
      }
    }
    if (change) {
      const prop = p.threads
        .find((t) => t.id === change.thread)
        ?.messages.find((m) => m.id === change.id)?.proposal
      if (prop) prop.status = change.status
    }
  })
  set({
    [key]: s[key].slice(0, -1),
    [other]: [...s[other], next],
    selection: [],
    notice: undefined,
    boardId: currentBoard().id,
  })
}
export function showVersion(id?: string, historyReturn?: State['historyReturn'], compare?: string | null) {
  const project = currentProject()
  const version = project.versions.find((v) => v.id === id)
  if (id && !version) return notify('This version is no longer available.')
  const boards = version?.boards ?? project.boards
  set({
    ...clearDiagram(),
    ...revealCanvas(),
    history: true,
    left: true,
    versionId: id,
    boardId: boards.find((board) => board.id === get().boardId)?.id ?? boards[0].id,
    compare: comparisonSource(project, id, compare),
    historyReturn,
    review: undefined,
    quiet: false,
  })
}
export function viewMessageVersion(id: string, messageId?: string, compare?: string | null) {
  const s = get()
  const inline = !!messageId && s.lens?.view === 'source' && s.lens.messageId === messageId
  const source = inline ? s.lens : s.chatFocus
  // Keep a passage's exact excerpt and result list while browsing its design.
  // A chat message about a deleted item can also open from the working copy.
  const origin = messageId && source?.messageId === messageId ? source : undefined
  const back = s.historyReturn
  showVersion(
    id,
    back && back.threadId === s.threadId && back.messageId === messageId
      ? back
      : {
          threadId: s.threadId,
          boardId: s.boardId,
          layout: s.layout,
          versionId: s.history ? undefined : s.versionId,
          inline,
          messageId,
          itemId: origin?.itemId,
          decisionId: origin?.decisionId,
          citation: origin?.citation,
          search: origin?.search,
        },
    compare,
  )
}
export function viewComparison(comparison: VersionComparison, messageId?: string) {
  if (!comparisonVersions(currentProject(), comparison))
    return notify('This comparison is no longer available.')
  viewMessageVersion(comparison.to, messageId, comparison.from)
}
export function leavePreview() {
  const back = get().historyReturn
  if (back && get().history && currentProject().threads.some((t) => t.id === back.threadId)) {
    if (innerWidth < 850) set({ layout: back.layout })
    selectThread(back.threadId, back.messageId, { ...back, workingCopy: !back.versionId, inPlace: true })
    if (!back.messageId) focusComposer()
    return
  }
  set({ ...clearDiagram(), ...clearPreview, left: false })
  set({ boardId: currentBoard().id })
}
export function traceVersion(id?: string) {
  const s = get()
  const itemId = s.lens?.itemId
  set({
    versionId: id,
    history: false,
    historyReturn: undefined,
    compare: undefined,
    traceId: itemId || s.boardId,
    left: false,
    selection: [],
    lens: { itemId, view: 'trace' },
    threadId: s.layout === 'split' ? s.threadId : '',
    focusId: undefined,
  })
}
function snapshot(p: Project, name: string, note: string): Version {
  return { id: uid(), parentId: p.baseVersionId, boards: p.boards, name, note, createdAt: Date.now() }
}
export function saveVersion(name: string, note: string, candidate?: ProposalView) {
  const project = currentProject()
  const next = snapshot(project, name, note)
  if (candidate) {
    const { threadId, messageId } = candidate
    const proposal = project.threads
      .find((t) => t.id === threadId)
      ?.messages.find((m) => m.id === messageId)?.proposal
    if (proposal?.status !== 'pending') throw new Error('This proposal is no longer pending.')
    next.boards = applyChanges(project.boards, proposal.changes)
    if (!sameDesign(candidate.boards, next.boards))
      throw new Error('The design changed. Review the proposal again before saving.')
    next.proposalSource = { threadId, messageId }
  }
  const workspace = produce(get().workspace, (draft) => {
    const p = draft.projects.find((p) => p.id === project.id)!
    p.versions.push(next)
    if (!candidate) p.baseVersionId = next.id
  })
  assertProjectLinks(workspace)
  assertWorkspaceFits(workspace, 'Saving this version')
  set({ workspace })
  changed()
  const projectId = get().projectId
  const label = versionLabel(currentProject(), next.id)
  set({ dialog: undefined, ...(!candidate && { undo: [], redo: [] }), notice: undefined })
  void flush()
    .then(() => {
      if (get().projectId === projectId)
        notify(label + (candidate ? ' saved · Working copy unchanged' : ' saved'))
    })
    .catch(report)
}
export function restore(id: string) {
  const p = currentProject()
  const v = p.versions.find((v) => v.id === id)
  if (!v) throw new Error('This version is no longer available.')
  saveAction(v.boards, undefined, v.id)
  set({ historyReturn: undefined })
  leavePreview()
  notify('Working copy restored from ' + versionLabel(p, id), true)
}
export function previewProposal(messageId: string, threadId = get().threadId, compareOn?: string) {
  const p = currentProject()
  const proposal = p.threads
    .find((t) => t.id === threadId)
    ?.messages.find((m) => m.id === messageId)?.proposal
  if (!proposal || proposal.status !== 'pending') return
  try {
    const boards = applyChanges(p.boards, proposal.changes)
    const prior = compareOn ? get().review : undefined
    const boardId =
      compareOn && proposal.changes.some((c) => c.boardId === compareOn)
        ? compareOn
        : proposal.changes[0].boardId
    const inspected = prior?.index !== undefined ? prior.proposal.changes[prior.index] : undefined
    const index =
      inspected &&
      proposal.changes.findIndex(
        (c) =>
          c.boardId === boardId &&
          c.kind === inspected.kind &&
          (c.after ?? c.before)?.id === (inspected.after ?? inspected.before)?.id,
      )
    const comparisonId =
      prior?.comparisonId ?? (prior ? prior.threadId + '/' + prior.messageId : threadId + '/' + messageId)
    set({
      ...revealCanvas(),
      review: {
        proposal,
        threadId,
        messageId,
        boards,
        comparisonId,
        overview: prior?.overview,
        index: index !== undefined && index >= 0 ? index : undefined,
      },
      boardId,
      tool: 'select',
      selection: [],
      related: undefined,
      left: false,
      versionId: undefined,
      history: false,
      historyReturn: undefined,
      compare: undefined,
      traceId: undefined,
      lens: undefined,
      threadId,
      chatFocus: prior ? { messageId } : undefined,
      chatTab: 'chat',
      dialog: undefined,
    })
  } catch (error) {
    open({ kind: 'proposalConflict', threadId, messageId, reason: errorText(error) })
  }
}
export function decideProposal(messageId: string, status: Proposal['status'], threadId = get().threadId) {
  const p = currentProject()
  const m = p.threads.find((t) => t.id === threadId)?.messages.find((m) => m.id === messageId)
  if (
    !m?.proposal ||
    m.proposal.status === 'applied' ||
    (status === 'applied' && m.proposal.status !== 'pending')
  )
    return
  let changedDesign = false
  if (status === 'applied') {
    try {
      const boards = applyChanges(p.boards, m.proposal.changes)
      changedDesign = !!designDiff(p.boards, boards).length
      if (changedDesign) saveAction(boards, { thread: threadId, id: messageId, status: 'pending' })
    } catch (error) {
      open({ kind: 'proposalConflict', threadId, messageId, reason: errorText(error) })
      return
    }
  }
  updateProject((p) => {
    p.threads.find((t) => t.id === threadId)!.messages.find((m) => m.id === messageId)!.proposal!.status =
      status
  })
  if (get().review) leavePreview()
  if (status === 'applied')
    notify(
      changedDesign ? 'Design changes applied' : 'The design already includes these changes.',
      changedDesign,
    )
}
function persistDraft(key: string, draft?: Draft) {
  try {
    storeDraft(key, draft, localStorage)
  } catch {
    notify('Browser storage is full or unavailable. Keep this window open to preserve your draft.')
  }
}
function updateDraft(key: string, patch: Partial<Draft>) {
  const s = get()
  const draft = { ...emptyDraft, ...s.drafts[key], ...patch }
  if (draft.queuedBoardId && !hasDraft(draft)) delete draft.queuedBoardId
  const binding = key === draftKey(s) ? currentBinding(s) : undefined
  const pending = draft.destination
  if (
    binding &&
    hasDraft(draft) &&
    (!pending ||
      (!pending.threadId && pending.via === s.t3?.environmentId && sameTarget(binding, pending.target)))
  ) {
    // A new T3 installation clears old bindings. Keep an unsent reply from
    // becoming a new launch there, even if the former target was local.
    draft.destination = {
      via: s.t3?.environmentId,
      threadId: binding.threadId,
      target: targetSchema.parse(binding),
    }
  } else if (
    key === draftKey(s) &&
    !pending &&
    !binding &&
    draft.mode !== 'decision' &&
    hasDraft(draft) &&
    s.t3?.connected &&
    s.t3.environmentId
  ) {
    // Another window can change the project default while this draft sits
    // unsent. Remember which computer and permissions were visible at edit time.
    const target = currentConnection(s).target
    if (target) draft.destination = { via: s.t3.environmentId, target }
  }
  persistDraft(key, draft)
  // Only the exact submission is in flight. A subsequent edit must be
  // persisted as new unsent text, even while the receipt is outstanding.
  delete draft.submitting
  set((s) => ({ drafts: { ...s.drafts, [key]: draft } }))
}
export function setDraft(key: string, text: string, refs?: Reference[]) {
  updateDraft(key, { text, ...(refs ? { refs: uniqueRefs(refs) } : {}) })
}
export function setInlineDraft(key: string, text: string, citations: Citation[], refs: Reference[]) {
  updateDraft(key, { text, citations: citations.length ? citations : undefined, refs: uniqueRefs(refs) })
}
const imageLimit = 'Attach up to ' + maxPromptImages + ' images to one message.'
const uploadQueues = new Map<string, Promise<void>>()

function uploadState(key: string, count: number, error?: string) {
  const uploads = { ...get().uploads }
  if (count || error) uploads[key] = { count, error }
  else delete uploads[key]
  set({ uploads })
}

export function dismissImageError(key: string) {
  uploadState(key, get().uploads[key]?.count ?? 0)
}

// An upload is owned by the draft that received the paste. Switching threads
// or typing more while it is in flight cannot move or overwrite the images.
export function pasteDraftImages(key: string, files: File[] | (() => Promise<File>)) {
  const s = get()
  const count = typeof files === 'function' ? 1 : files.length
  if (!count || key !== draftKey(s) || locked(s) || currentThread(s)?.archived || currentBinding(s)?.readOnly)
    return
  const pending = s.uploads[key]?.count ?? 0
  const draft = currentDraft(s)
  if (imageCount(draft) + pending + count > maxPromptImages) return uploadState(key, pending, imageLimit)
  const { projectId, boardId, threadId } = s
  const binding = currentBinding(s)
  const target = currentTarget(s)
  const destination =
    draft.destination ??
    (target && s.t3?.connected && draft.mode !== 'decision'
      ? { via: s.t3.environmentId, threadId: binding?.threadId, target: targetSchema.parse(target) }
      : undefined)
  const refs = draftReferences()
  uploadState(key, pending + count)
  const queue = (uploadQueues.get(key) ?? Promise.resolve()).then(async () => {
    let failure: string | undefined
    try {
      const added = await uploadImages(typeof files === 'function' ? [await files()] : files)
      const project = currentProjectById(projectId)
      if (
        !project ||
        !(threadId
          ? project.threads.some((t) => t.id === threadId)
          : project.boards.some((b) => b.id === boardId))
      )
        return
      const latest = get().drafts[key] ?? emptyDraft
      const images = [...(latest.images ?? []), ...added]
      if (imageCount({ images, citations: latest.citations }) > maxPromptImages) throw new Error(imageLimit)
      updateDraft(key, {
        images,
        refs: latest.refs === draft.refs ? refs : latest.refs,
        destination: latest.destination ?? destination,
      })
    } catch (error) {
      failure = errorText(error)
    } finally {
      const current = get().uploads[key]
      uploadState(key, Math.max(0, (current?.count ?? 0) - count), failure ?? current?.error)
      if (uploadQueues.get(key) === queue) uploadQueues.delete(key)
    }
  })
  uploadQueues.set(key, queue)
}

export function attachDraftImages(images: ImageAsset[]) {
  if (locked() || !images.length) return
  if (currentThread()?.archived || currentBinding()?.readOnly) addThread()
  const key = draftKey()
  const all = [...(currentDraft().images ?? []), ...images]
  if (imageCount(currentDraft()) + images.length + (get().uploads[key]?.count ?? 0) > maxPromptImages)
    return notify(imageLimit)
  updateDraft(key, { images: all, refs: draftReferences() })
  dismissImageError(key)
  focusComposer()
}
export function removeDraftImage(key: string, index: number) {
  const images = get().drafts[key]?.images?.toSpliced(index, 1)
  updateDraft(key, { images: images?.length ? images : undefined })
  dismissImageError(key)
}

export function setDraftDestination(key: string, destination?: Draft['destination']) {
  updateDraft(key, { destination })
}
// This switch grants canvas edits to one discussion. It never changes the
// machine, checkout, model or permission level in T3 Code.
export function canvasAccess(s: State = get()) {
  return s.threadId ? !!currentThread(s)?.canvasAccess : !!currentDraft(s).canvasAccess
}
export function setCanvasAccess(enabled: boolean) {
  const s = get()
  if (locked(s) || currentBinding(s)?.readOnly || currentThread(s)?.archived || canvasAccess(s) === enabled)
    return
  if (!s.threadId) {
    updateDraft(draftKey(s), { canvasAccess: enabled || undefined })
    return
  }
  updateProject((p) => {
    const t = p.threads.find((t) => t.id === s.threadId)
    if (!t) return
    if (enabled) t.canvasAccess = uid()
    else delete t.canvasAccess
  })
  void flush().catch(report)
}
export function setMode(mode: Mode) {
  updateDraft(draftKey(), { mode })
}
export function setRefs(references: Reference[], key = draftKey()) {
  updateDraft(key, { refs: uniqueRefs(references) })
}
export function addRef(r: Reference) {
  setRefs([...currentDraft().refs, r])
  focusComposer()
}

// Plan the insertion without switching threads or mutating the saved draft.
// In Agents, the selected response may belong to a different discussion.
export function prepareCitation(item: Citation, editing?: number) {
  const s = get()
  const thread = currentProject(s).threads.find((t) => t.id === item.threadId)
  if (
    editing === undefined &&
    !thread?.messages.some((m) => m.id === item.messageId && m.role === 'assistant')
  ) {
    notify('That reply is no longer available.')
    return
  }
  const separate =
    editing === undefined && !!(thread?.archived || currentConnection(s).bindings[item.threadId]?.readOnly)
  const key = editing !== undefined ? draftKey(s) : s.projectId + '/' + item.threadId
  const draft = separate ? emptyDraft : (s.drafts[key] ?? emptyDraft)
  const existing = draft.citations ?? []
  if (editing !== undefined) {
    if (!existing[editing] || !same(existing[editing], item)) return
    return { key, draft, separate, items: existing, index: editing, isNew: false }
  }
  if (!item.quote.trim()) return
  if (item.quote.length > maxCitationLength) {
    notify('Highlight a shorter passage to cite, up to 8,000 characters.')
    return
  }
  if (existing.length >= maxCitationCount) {
    notify('Remove a citation before adding another. Each message supports up to 12.')
    return
  }
  if (existing.reduce((n, c) => n + c.quote.length, item.quote.length) > maxCitationTotal) {
    notify('Keep the quoted passages within 16,000 characters per message.')
    return
  }
  const field =
    !separate && key === draftKey(s)
      ? document.querySelector<HTMLElement>('.composer [data-instruction]')
      : null
  const caret = Number(field?.dataset.caret ?? draft.text.length + existing.length)
  const insertion = insertCitation(draft, item, caret)
  return { key, draft, separate, ...insertion, isNew: true }
}

export type CitationPlan = NonNullable<ReturnType<typeof prepareCitation>>

export function commitCitation(plan: CitationPlan, comment: string, focus: boolean, images?: ImageAsset[]) {
  const s = get()
  const { key, draft, separate, items, index, isNew } = plan
  const { threadId, messageId, comment: _old, images: _images, ...rest } = items[index]
  const updated: Citation = {
    threadId,
    messageId,
    ...rest,
    ...(comment && { comment }),
    ...(images?.length && { images }),
  }
  const target = isNew ? threadId : s.threadId
  if ((isNew ? s.projectId + '/' + target : draftKey(s)) !== key) return false
  if (
    isNew &&
    !currentProject(s)
      .threads.find((t) => t.id === threadId)
      ?.messages.some((m) => m.id === messageId && m.role === 'assistant')
  )
    return false
  const current = s.drafts[key] ?? emptyDraft
  if (!separate && (draft.text !== current.text || !same(draft.citations, current.citations))) return false
  const citations = items.with(index, updated)
  if (
    imageCount({ citations, images: separate ? undefined : current.images }) +
      (separate ? 0 : (s.uploads[key]?.count ?? 0)) >
    maxPromptImages
  )
    return false
  if (s.threadId !== target || locked(s) || s.chatTab === 'agents' || s.dialog?.kind === 'agents')
    selectThread(target, messageId, { workingCopy: true, follow: true, inPlace: true })
  else if (s.dialog?.kind === 'transcript') open()
  if (separate) {
    addThread()
    notify('This discussion is read only. Your citation is in a new discussion.')
  }
  updateDraft(draftKey(), { citations, refs: draftReferences() })
  if (focus) focusComposer(citationPosition(updated, draft.text) + index + 1)
  return true
}

export function viewCitation(citation: Citation) {
  const { threadId, messageId } = citation
  const s = get()
  const message = currentProject(s)
    .threads.find((t) => t.id === threadId)
    ?.messages.find((m) => m.id === messageId)
  if (message?.role !== 'assistant')
    return notify('The original reply is unavailable. Its quote is saved here.')
  if (s.layout === 'split' && s.threadId === threadId && !s.lens && !s.dialog) {
    set({ chatTab: 'chat', chatFocus: { messageId, citation } })
    return
  }
  selectThread(threadId, messageId, {
    citation,
    inline: s.layout === 'canvas' || !!s.lens,
    inPlace: true,
    workingCopy: !locked(s),
  })
}

export function visitConsultation(info: Consultation, sourceThreadId = get().threadId) {
  const s = get()
  const project = currentProjectById(info.projectId)
  const thread = project?.threads.find((t) => t.id === info.threadId)
  // Agent questions are recorded as activities on the sending turn. They may still
  // be streaming when the recipient follows the link back to the sender.
  const matches = (other?: Consultation) =>
    other?.exchangeId === info.exchangeId &&
    other.direction !== info.direction &&
    other.projectId === s.projectId &&
    other.threadId === sourceThreadId
  const reply = thread?.messages.findLast((m) => {
    if (matches(m.consultation)) return true
    const activities = (m.runId && s.jobs[m.runId]?.activities) || m.activities
    return activities?.some((a) => matches(a.consultation))
  })
  if (!project || !thread || !reply) return notify('The other side of this exchange is unavailable.')
  const step = s.projectTrail.at(-1)
  if (step?.projectId === project.id) backToParent()
  else if (project.id !== s.projectId && !locked(s)) {
    const links = currentParents(s.workspace, project.id).find((p) => p.project.id === s.projectId)?.links
    const link = links?.find((l) => l.boardId === s.boardId) ?? links?.[0]
    if (link) openComponentProject(link.blockId, 'working', link.boardId)
  }
  // A historical exchange is still readable after its pin has been removed.
  if (get().projectId !== project.id) selectProject(project.id)
  selectThread(thread.id, reply.id, { workingCopy: true })
}

export function comparisonVersions(project: Project, pair?: VersionComparison) {
  if (!pair || pair.from === pair.to) return
  const from = project.versions.find((v) => v.id === pair.from)
  const to = project.versions.find((v) => v.id === pair.to)
  if (from && to) return { from, to }
}
export function discussComparison(comparison: VersionComparison) {
  const p = currentProject()
  const versions = comparisonVersions(p, comparison)
  if (!versions) return notify('Choose two saved versions to compare.')
  const from = versionLabel(p, comparison.from)
  const to = versionLabel(p, comparison.to)
  const drafts = get().drafts
  const existing = p.threads.find((t) => {
    const pair = drafts[p.id + '/' + t.id]?.comparison
    return !t.archived && !t.messages.length && pair?.from === comparison.from && pair.to === comparison.to
  })
  if (existing) {
    selectThread(existing.id)
    return
  }
  // The question has its own draft, independent of any other discussion or
  // workspace binding. Reviewing a historical version never restores it.
  set({ ...clearPreview, boardId: p.boards.find((b) => b.id === get().boardId)?.id ?? p.boards[0].id })
  addThread('Compare ' + from + ' and ' + to)
  updateDraft(draftKey(), {
    mode: 'ask',
    comparison,
    text:
      'What changed from ' +
      from +
      ' to ' +
      to +
      '? Explain the trade-offs and suggest an experiment that would help us choose.',
  })
  focusComposer()
}
export function removeComparison() {
  updateDraft(draftKey(), { comparison: undefined })
  focusComposer()
}
export function beginQuestion(refs = referencesForSelection(), text?: string, mode?: Mode) {
  if (locked()) return
  const active = currentThread()
  const canContinue = get().layout === 'split' && active && !active.archived && !currentBinding()?.readOnly
  set({
    ...clearSurface,
    threadId: canContinue ? active.id : '',
    left: false,
    quiet: false,
    chatTab: 'chat',
    selection: refs
      .filter((r) => r.boardId === currentBoard().id)
      .map(itemFor)
      .filter((i): i is string => !!i),
  })
  const existing = currentDraft()
  if (
    hasDraft(existing) &&
    (text ||
      (mode &&
        mode !== existing.mode &&
        (existing.text || existing.citations?.length || existing.images?.length)))
  )
    addThread()
  const draft = currentDraft()
  updateDraft(draftKey(), {
    refs: uniqueRefs([...draft.refs, ...refs]),
    mode: mode ?? draft.mode,
    text: text ?? draft.text,
  })
  focusComposer()
}

export function sketchDesign() {
  const board = currentBoard()
  const project = currentProject()
  if (project.interior && board.id === project.boards[0].id) {
    beginQuestion(
      [reference(board)!],
      'Sketch the internal design of ' +
        project.name +
        '. Show the parts inside it, give each part a responsibility, and label the connections between them. Keep the enclosing component on the parent canvas.',
      'design',
    )
    return
  }
  beginQuestion(
    [reference(board)!],
    'Sketch the architecture of ' +
      project.name +
      ' on ' +
      board.title +
      '. Propose the main components, describe each responsibility, and label how the parts communicate.',
    'design',
  )
}

export function retryMessage(message: Message) {
  if (locked()) return
  const contact = message.consultation
  if (contact) {
    if (contact.direction !== 'toParent') return visitConsultation(contact)
    return open({
      kind: 'askParent',
      projectId: get().projectId,
      threadId: get().threadId,
      agent: { projectId: contact.projectId, threadId: contact.threadId },
      question: message.text,
    })
  }
  const draft = currentDraft()
  if (
    get().uploads[draftKey()] ||
    (draft.images?.length && !same(draft.images, message.images)) ||
    (draft.text && draft.text !== message.text) ||
    (draft.citations?.length && !same(draft.citations, message.citations))
  ) {
    notify('Finish or clear the current draft before retrying this message.')
    return
  }
  open()
  set({ selection: [] })
  updateDraft(draftKey(), {
    text: message.text,
    refs: message.refs ?? [],
    mode: message.mode === 'edit' ? 'design' : (message.mode ?? 'design'),
    comparison: message.comparison,
    images: message.images,
    citations: message.citations && orderedCitations(message.text, message.citations),
  })
  focusComposer()
}

export function keepDecision(threadId: string, messageId: string, quote: string, refs: Reference[]) {
  quote = quote.trim()
  if (!quote || !refs.length) return
  if (quote.length > 100000) {
    notify('Select a shorter passage to keep as a decision.')
    return
  }
  const msg = currentProject()
    .threads.find((t) => t.id === threadId)
    ?.messages.find((m) => m.id === messageId)
  if (!msg) return notify('That message was removed.')
  const targets = new Set(refs.map(refKey))
  if (
    msg.decisions?.some(
      (d) =>
        d.quote === quote && targets.size === d.refs.length && d.refs.every((r) => targets.has(refKey(r))),
    )
  )
    return notify('This passage is already kept on ' + refs[0].title + '.')
  const createdAt = Date.now()
  updateProject((p) => {
    const selected = p.threads.find((t) => t.id === threadId)!.messages.find((m) => m.id === messageId)!
    ;(selected.decisions ??= []).push({ id: uid(), quote, refs, createdAt })
  })
  notify('Decision kept on ' + refs[0].title)
}
export function unkeepDecision(threadId: string, messageId: string, decisionId: string) {
  updateProject((p) => {
    const m = p.threads.find((t) => t.id === threadId)?.messages.find((m) => m.id === messageId)
    if (m?.decisions) m.decisions = m.decisions.filter((d) => d.id !== decisionId)
  })
  notify('Decision removed. The original words are still in the discussion.')
}

// A steer belongs to the current turn. A queued request captures the mode
// and grant visible at the time it was submitted, independent of later drafts.
const pendingFollowUps = new Set<string>()
function followUpIssue(s: State) {
  if (pendingFollowUps.has(draftKey(s))) return 'The previous message is still being sent.'
  // Switching discussions or reloading can interrupt Edit before it opens
  // its original canvas. Never run the recovered draft on a fallback board.
  const origin = currentDraft(s).queuedBoardId
  if (!origin) return
  const board = currentProject(s).boards.find((b) => b.id === origin)
  if (!board) return 'The original canvas was removed. Restore it or clear this draft before sending.'
  if (s.boardId !== origin) return 'Return to ' + board.title + ' before sending this edited message.'
}

function settleFollowUp(key: string, id: string, draft: Draft) {
  try {
    confirmDraft(key, id, localStorage, draft)
  } catch {
    /* The saved ID will be checked against the host on reload. */
  }
}

export async function sendFollowUp(runId: string, action: 'steer' | 'queue') {
  const s = get()
  const key = draftKey(s)
  const thread = currentThread(s)
  const job = s.jobs[runId]
  const draft = currentDraft(s)
  const binding = currentBinding(s)
  const target = currentTarget(s)
  const issue = followUpIssue(s)
  if (issue) throw new Error(issue)
  if (
    locked(s) ||
    !thread ||
    thread.archived ||
    !job ||
    job.projectId !== s.projectId ||
    job.threadId !== thread.id ||
    thread.messages.at(-1)?.consultation ||
    binding?.readOnly
  )
    throw new Error('This turn is no longer accepting messages. Your draft is still here.')
  if (!s.serverOnline || !s.t3?.connected || !target)
    throw new Error('Check the connection and thread destination before sending.')
  if (draft.mode === 'decision') throw new Error('Local decisions cannot be sent to an agent.')
  if (s.uploads[key]) throw new Error('Finish attaching images before sending.')
  const { text, citations } = trimmedPrompt(draft.text, draft.citations)
  const { images, comparison, mode } = draft
  const refs = draftReferences()
  if (!hasPrompt({ text, citations, images })) throw new Error('Write a message first.')
  if (refs.length > 32) throw new Error('Choose up to 32 references for one request.')
  if (promptText({ text, citations }, false).length > 100000)
    throw new Error('Please split this into shorter requests.')
  if (imageCount(draft) && target.environmentId) throw new Error(linkedImageError)
  if (action === 'steer' && (comparison || imageCount(draft)))
    throw new Error('Use Queue to include images or a saved comparison.')
  const direct = (mode === 'design' || mode === 'delegate') && thread.canvasAccess
  const request = {
    action,
    id: uid(),
    runId,
    projectId: s.projectId,
    threadId: thread.id,
    boardId: currentBoard(s).id,
    viaEnvironmentId: s.t3.environmentId,
    target: targetSchema.parse(target),
    boundThreadId: binding?.threadId ?? null,
    text,
    refs,
    citations,
    images,
    comparison,
    ...(action === 'queue' && {
      mode: direct ? 'edit' : mode,
      ...(direct && { canvasAccess: direct, delegate: mode === 'delegate' }),
    }),
  }
  pendingFollowUps.add(key)
  try {
    // A fast typist can send more guidance while the first user/assistant
    // pair is still saving. Wait for that launch, never a later turn.
    await launchReceipts.get(runId)
    await flush()
    if (!get().jobs[runId]) throw new Error('The agent finished. Your draft is ready to send.')
    // Store the ID before dispatch so a reload can identify the receipt.
    // A fresh edit supersedes this marker and must survive a late response.
    if (get().drafts[key] === draft) persistDraft(key, { ...draft, refs, submitting: request.id })
    try {
      await post('follow-up', request)
    } catch (error) {
      if (error instanceof ApiError) {
        settleFollowUp(key, request.id, draft)
        throw error
      }
      // A lost response can still mean delivery. Reconcile the saved ID
      // instead of retrying a command or silently sending a second question.
      const data = await post<Data>('state').catch(() => undefined)
      if (!data || !submissionStatus(data.workspace, key, request.id, data))
        throw new Error('Delivery is unconfirmed. Check this discussion before sending again.')
    }
    // Do not erase input typed or pasted while waiting for the receipt.
    if (get().drafts[key] === draft) {
      const cleared = { ...emptyDraft, mode }
      settleFollowUp(key, request.id, cleared)
      set((next) => ({ drafts: { ...next.drafts, [key]: cleared } }))
    }
  } finally {
    pendingFollowUps.delete(key)
  }
}

export async function removeQueuedMessage(id: string, restore = false) {
  const s = get()
  const key = draftKey(s)
  const item = s.queue.find((q) => q.id === id && q.projectId === s.projectId && q.threadId === s.threadId)
  if (!item || locked(s)) throw new Error('That queued message is no longer available.')
  if (restore && (hasDraft(currentDraft(s)) || s.uploads[key] || pendingFollowUps.has(key)))
    throw new Error('Finish or clear the current draft before editing a queued message.')
  if (restore && !currentProject(s).boards.some((board) => board.id === item.boardId))
    throw new Error('The original canvas is missing. Restore it before editing this queued message.')
  const previous = s.drafts[key]
  let restored: Draft | undefined
  if (restore) {
    const { text, refs, images, citations, comparison, mode, delegate } = item
    // If this tab closes before removal is confirmed, recover the edit only
    // when the host no longer has the message in its queue or transcript.
    updateDraft(key, {
      text,
      refs,
      images,
      citations,
      comparison,
      submitting: id,
      queuedBoardId: item.boardId,
      mode: mode === 'edit' ? (delegate ? 'delegate' : 'design') : mode,
    })
    restored = get().drafts[key]
    pendingFollowUps.add(key)
  }
  try {
    try {
      await post('queue/remove', { id, projectId: item.projectId, threadId: item.threadId })
    } catch (error) {
      // The server may have removed the item, or it may have started the
      // next turn first. Never resend the removal to find out.
      const rejected = error instanceof ApiError
      const data = rejected ? undefined : await post<Data>('state').catch(() => undefined)
      const status = data && submissionStatus(data.workspace, key, id, data)
      if (!data || status) {
        if (restored && get().drafts[key] === restored) {
          if (rejected || status) settleFollowUp(key, id, previous ?? emptyDraft)
          set((next) => ({ drafts: { ...next.drafts, [key]: previous ?? emptyDraft } }))
        }
        if (rejected) throw error
        if (status === 'queued') throw new Error('This message is still queued. Try again when connected.')
        if (status === 'sent') throw new Error('This message was already sent. Check the discussion.')
        throw new Error('Removal is unconfirmed. Reconnect and reload before editing this message.')
      }
    }
    if (!restored) return
    settleFollowUp(key, id, restored)
    // Selecting a board normally closes an inline discussion. Keep this
    // discussion open but drop unrelated canvas and passage selections.
    if (key === draftKey() && !locked() && currentDraft().queuedBoardId === item.boardId) {
      if (!currentProject().boards.some((board) => board.id === item.boardId))
        throw new Error('The original canvas was removed. Check the destination before sending this draft.')
      set({ ...clearSurface, threadId: item.threadId, boardId: item.boardId })
      focusComposer()
    }
  } finally {
    if (restore) pendingFollowUps.delete(key)
  }
}

export function stopJob(id: string) {
  if (launching.has(id)) cancelled.add(id)
  void post('cancel', { id }).catch(report)
}
function recordInterruption(
  projectId: string,
  threadId: string,
  id: string,
  reason: string,
  stopped = false,
) {
  updateProject((p) => {
    const m = p.threads.find((t) => t.id === threadId)?.messages.find((m) => m.runId === id)
    if (!m || m.finishedAt) return
    if (stopped) m.stopped = true
    else m.error = reason
    m.finishedAt = Date.now()
  }, projectId)
  const jobs = { ...get().jobs }
  delete jobs[id]
  set({ jobs })
}
type SendOptions = {
  threadId?: string
  target?: T3Target
  mode?: Mode | 'edit'
  refs?: Reference[]
  images?: ImageAsset[]
}
export function sendMessage(text: string, options: SendOptions = {}) {
  const issue = !options.threadId && followUpIssue(get())
  if (issue) return Promise.reject(new Error(issue))
  return submitMessage(text, options)
}

export async function sendParentQuestion(question: string, agent: ParentAgent, threadId = get().threadId) {
  const s = get()
  if (s.dialog?.kind === 'askParent' && s.dialog.projectId !== s.projectId)
    throw new Error('Return to the original project before sending this question.')
  if (locked(s)) throw new Error('Return to the working copy to ask another agent.')
  const text = question.trim()
  if (!text) throw new Error('Write a question for the agent.')
  if (text.length > 8000) throw new Error('Keep your question to 8,000 characters or fewer.')
  const source = currentConnection(s).bindings[threadId]
  const parents = linkedProjects(s.workspace, s.projectId)
  const parent = parentAgents(parents, s.connections, source).find((a) => sameParentAgent(a, agent))
  if (!parent) throw new Error('This agent is no longer available. Choose another discussion.')
  if (Object.values(s.jobs).some((j) => j.projectId === parent.projectId && j.threadId === parent.threadId))
    throw new Error('This agent is busy. Wait for it to finish or choose another discussion.')
  return submitMessage(text, { threadId, mode: 'ask', refs: [] }, parent)
}

async function submitMessage(text: string, options: SendOptions, parent?: ParentAgent) {
  const s = get()
  const p = currentProject()
  // Contacting an agent is independent of the ordinary composer, including
  // its attachments, unsent draft, canvas access and chosen T3 destination.
  const draft = !parent && !options.threadId ? currentDraft(s) : undefined
  if (draft && s.uploads[draftKey(s)]) return
  const images = draft ? draft.images : options.images
  const prepared = {
    ...trimmedPrompt(text, draft?.citations),
    images,
  }
  if (!hasPrompt(prepared) || locked()) return
  const attached = promptImages(prepared)
  if (attached.length > maxPromptImages) throw new Error(imageLimit)
  text = prepared.text
  const { citations } = prepared
  const mode = options.mode === 'edit' ? 'design' : (options.mode ?? currentDraft(s).mode)
  const authored = promptText(prepared, false)
  if (authored.length > 100000) {
    notify('Please split this into shorter requests.')
    return
  }
  const prior = p.threads.find((t) => t.id === (options.threadId ?? s.threadId))
  if (options.threadId && !prior) throw new Error('That discussion is no longer available.')
  const binding = prior ? currentConnection().bindings[prior.id] : undefined
  const key = draftKey()
  const comparison = draft?.comparison
  if (
    citations?.some(
      (c) =>
        !p.threads
          .find((t) => t.id === c.threadId)
          ?.messages.some((m) => m.id === c.messageId && m.role === 'assistant'),
    )
  )
    throw new Error('A quoted response is unavailable. Remove its citation before sending.')
  if (comparison && !comparisonVersions(p, comparison))
    throw new Error('Remove the unavailable version comparison before sending.')
  const destination = draft?.destination
  const target =
    parent?.binding ??
    (destination ? currentTarget(s) : (binding ?? options.target ?? currentConnection().target))
  if (prior?.archived || binding?.readOnly)
    throw new Error('Start a new discussion to continue from this reference.')
  if (mode !== 'decision') {
    if (!s.t3?.connected || !target) {
      if (parent) throw new Error('Connect to T3 Code before asking another agent.')
      open({ kind: 'connect', intent: workspaceIntent() })
      return
    }
    if (attached.length && target.environmentId) throw new Error(linkedImageError)
    if (!allowedModes(undefined, undefined, s.t3.access).includes(target.runtimeMode)) {
      if (parent) throw new Error('This agent requires a higher T3 Code access level.')
      notify('This thread requires a higher T3 Code access level.')
      open({ kind: 'connect', intent: 'account' })
      return
    }
  }
  const board = currentBoard()
  const refs = options.refs ?? draftReferences()
  if (refs.length > 32) {
    notify('Choose up to 32 references for one request.')
    return
  }
  const t = prior ?? newThread('New thread', board.id)
  // A new canvas prompt creates its own thread. Transfer the explicit choice
  // to that discussion only, never to the next independent canvas prompt.
  const direct =
    options.mode === 'edit' ||
    (!options.threadId && (mode === 'design' || mode === 'delegate') && canvasAccess(s))
  const grant = direct ? (t.canvasAccess ?? uid()) : undefined
  if (Object.values(s.jobs).some((j) => j.projectId === p.id && j.threadId === t.id))
    throw new Error('Wait for the active agent or start another discussion.')
  const now = Date.now(),
    runId = uid()
  const consultation: Consultation | undefined = parent && {
    direction: 'toParent',
    exchangeId: runId,
    projectId: parent.projectId,
    projectName: parent.projectName,
    threadId: parent.threadId,
    threadTitle: parent.title,
  }
  const source = { boardId: board.id, versionId: p.baseVersionId ?? undefined, fromDraft: dirty(p) }
  const msg: Message = {
    id: uid(),
    role: 'user',
    text,
    createdAt: now,
    refs,
    mode: direct ? 'edit' : mode,
    comparison,
    citations,
    ...(consultation && { consultation }),
    ...(images?.length && { images }),
    ...source,
  }
  const local = mode === 'decision'
  if (local) {
    msg.local = true
    msg.decisions = [
      {
        id: uid(),
        createdAt: now,
        quote: authored || attached.map((image) => image.name).join(', '),
        refs: refs.length ? refs : [reference(board)!],
      },
    ]
  }
  const placeholder: Message = {
    id: uid(),
    role: 'assistant',
    text: '',
    createdAt: now + 1,
    runId,
    model: target?.model,
    ...(consultation && { consultation }),
    ...source,
  }
  updateProject((d) => {
    if (!d.threads.some((n) => n.id === t.id)) d.threads.unshift({ ...t, messages: [] })
    const thread = d.threads.find((n) => n.id === t.id)!
    if (grant) thread.canvasAccess = grant
    if (!thread.messages.length && thread.title === 'New thread')
      thread.title = promptPreview(msg).split('\n')[0].trim().slice(0, 60) || 'New discussion'
    thread.updatedAt = now
    thread.messages.push(msg)
    if (!local) thread.messages.push(placeholder)
  })
  const nextKey = p.id + '/' + t.id
  const chosen = !parent && !local && !binding && target ? { via: s.t3?.environmentId, target } : destination
  // A canvas prompt becomes its own thread on first send. Persist the
  // destination there before dispatch so a rejected launch can be retried
  // on the chosen computer. Leave the next independent canvas prompt clean.
  const cleared = clearedDraft(binding ? undefined : chosen)
  if ((options.threadId || nextKey !== key) && cleared.destination)
    setDraftDestination(nextKey, cleared.destination)
  if (parent) {
    selectThread(t.id, placeholder.id, { boardId: board.id, follow: true })
  } else if (draft) {
    persistDraft(key, {
      text,
      mode,
      refs,
      comparison,
      citations,
      images,
      submitting: msg.id,
      destination: chosen,
      canvasAccess: (!prior && direct) || undefined,
    })
    set((s) => ({ drafts: { ...s.drafts, [key]: nextKey === key ? cleared : emptyDraft } }))
    selectThread(t.id, local ? msg.id : placeholder.id, {
      boardId: board.id,
      itemId: refs[0]?.boardId === board.id ? itemFor(refs[0]) : undefined,
      follow: true,
    })
    if (!local && mode !== 'design') {
      set((s) => ({ drafts: { ...s.drafts, [nextKey]: { ...cleared, mode } } }))
    }
  }
  async function persistMessage() {
    await flush()
    if (draft)
      try {
        confirmDraft(key, msg.id, localStorage)
      } catch {
        /* Checked again on reload. */
      }
  }
  if (local) return persistMessage()
  launching.add(runId)
  let release!: () => void
  launchReceipts.set(
    runId,
    new Promise<void>((resolve) => {
      release = resolve
    }),
  )
  onJob({
    id: runId,
    projectId: p.id,
    threadId: t.id,
    createdAt: now,
    state: 'running',
    text: '',
    activities: [],
    model: target!.model,
  })
  try {
    await persistMessage()
    if (cancelled.has(runId)) {
      recordInterruption(p.id, t.id, runId, '', true)
      return
    }
    const dispatch = () =>
      post<Job>('run', {
        projectId: p.id,
        threadId: t.id,
        boardId: board.id,
        id: runId,
        mode: direct ? 'edit' : mode,
        ...(direct && { canvasAccess: grant, delegate: mode === 'delegate' }),
        ...(parent
          ? {
              parentAgent: {
                projectId: parent.projectId,
                threadId: parent.threadId,
                binding: parent.binding,
              },
            }
          : { target }),
        revision,
        viaEnvironmentId: s.t3?.environmentId,
        boundThreadId: binding?.threadId ?? null,
      })
    // A different agent may have finished after our save. Reconcile only
    // on a revision rejection, which happens before any T3 dispatch.
    try {
      await dispatch()
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error
      const latest = await post<Data>('state')
      await refreshWorkspace(latest.revision)
      if (cancelled.has(runId)) {
        recordInterruption(p.id, t.id, runId, '', true)
        return
      }
      if (!sameDesign(currentProjectById(p.id)?.boards, p.boards))
        throw new Error('The design changed. Check it before trying again.')
      await dispatch()
    }
    if (cancelled.has(runId)) await post('cancel', { id: runId })
  } catch (error) {
    if (error instanceof ApiError) recordInterruption(p.id, t.id, runId, errorText(error))
    else {
      const data = await post<Data>('state').catch(() => null)
      if (data) await refreshWorkspace(data.revision).catch(report)
      if (!data?.jobs.some((j) => j.id === runId)) {
        const jobs = { ...get().jobs }
        delete jobs[runId]
        set({ jobs })
        notify('Could not confirm the run. Check T3 Code before retrying.')
      }
    }
  } finally {
    release()
    launchReceipts.delete(runId)
    launching.delete(runId)
    cancelled.delete(runId)
  }
}
function currentProjectById(id: string) {
  return get().workspace.projects.find((p) => p.id === id)
}
