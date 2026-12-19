import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  ArrowRightIcon,
  CaretRightIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  DatabaseIcon,
  DesktopIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  FileImageIcon,
  FileSvgIcon,
  FolderOpenIcon,
  HardDrivesIcon,
  KeyboardIcon,
  LinkIcon,
  PlayCircleIcon,
  UploadSimpleIcon,
  TreeStructureIcon,
  GitBranchIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import {
  get,
  set,
  currentProject,
  currentBoard,
  currentConnection,
  useApp,
  open,
  addProject,
  addBoard,
  saveVersion,
  locked,
  dirty,
  currentBoards,
  updateProject,
  editDesign,
  deleteBoard,
  archiveThread,
  restore,
  versionLabel,
  notify,
  removeProject,
  report,
  flush,
  lastSavedWorkspace,
  type Dialog,
} from '../state'
import type { Color, Project } from '../lib/model'
import type { SearchStatus } from '../lib/remote'
import { offlineHelp, remoteHost, savedLabel } from '../lib/workspace-host'
import { blankProject, exampleProject } from '../lib/example'
import { assertImportFits, backupDependencies, readCanvasArchive, readProjectArchive } from '../lib/portable'
import { assertArchiveSize, canvasFile, markdownFile, projectFile, restoreImages } from '../lib/image-archive'
import { designDiff } from '../lib/changes'
import { recoveryProjects, sameDesign } from '../lib/merge'
import { post, errorText, download } from '../lib/api'
import { Modal } from './ui'
import { projectReferences } from '../lib/project-integrity'
import { planProjectDeletion } from '../lib/project-deletion'
import { ComponentProjectDialog, PinSummary, ProjectLinks } from './ComponentProjects'
import { SearchDialog } from './Search'
import { Walkthroughs } from './Walkthroughs'
import { Discussions, Transcript, AgentPanel, copy } from './Chat'
import { ParentAgentDialog } from './ParentAgents'
import { CanvasKeyDialog } from './CanvasKey'
import { ConnectionDialog, RunAgents } from './Connection'
import { Inspector, Swatches } from './Inspector'
import { Flows } from './Flows'
import { ProposalConflict } from './ProposalConflict'
import { exportDrawing } from '../lib/board-export'

const close = () => open()
function Footer({
  label,
  disabled = false,
  danger = false,
  busy = false,
  projectId,
}: {
  label: string
  disabled?: boolean
  danger?: boolean
  busy?: boolean
  projectId?: string
}) {
  return (
    <footer className="modal-footer">
      {projectId && (
        <button
          className="btn ghost danger delete-project"
          type="button"
          onClick={() => open({ kind: 'delete', type: 'project', id: projectId })}
        >
          Delete project
        </button>
      )}
      <button className="btn ghost" type="button" disabled={busy} onClick={close}>
        Cancel
      </button>
      <button
        className={'btn ' + (danger ? 'destructive' : 'primary')}
        type="submit"
        disabled={busy || disabled}
      >
        {label}
      </button>
    </footer>
  )
}

// Follow incoming values until a field is edited. Keep the original value for
// that field while the user types so an incoming revision can't hide a clash.
function useDraftField<T extends string>(saved: T) {
  const [edit, change] = useState<{ base: T; value: T }>()
  const value = edit?.value ?? saved
  const changed = !!edit && value.trim() !== edit.base
  const conflict = changed && saved !== edit.base && saved !== value.trim()
  const update = (next: T) => change({ base: edit?.base ?? saved, value: next })
  const resolve = (keep: boolean) => {
    if (conflict) change(keep ? { base: saved, value } : undefined)
  }
  return { value, changed, conflict, update, resolve }
}

function NameDialog({ d }: { d: Dialog }) {
  const p = useApp(currentProject)
  const active = useApp((s) => s.review)
  const alternative = d.kind === 'saveAlternative'
  const [candidate] = useState(() => (alternative ? active : undefined))
  const [originalBase] = useState(p.baseVersionId)
  const [error, fail] = useState('')
  const stale =
    alternative &&
    (!candidate ||
      !active ||
      active.messageId !== d.messageId ||
      active.threadId !== d.threadId ||
      originalBase !== p.baseVersionId ||
      !sameDesign(candidate.boards, active.boards))
  const rename = d.kind === 'rename'
  const isProject = d.kind === 'createProject' || (rename && d.type === 'project')
  const isVersion = d.kind === 'newVersion' || alternative
  const isBoard = d.kind === 'createBoard' || (rename && d.type === 'board')
  const initial = rename
    ? isProject
      ? p.name
      : isBoard
        ? p.boards.find((b) => b.id === d.id)?.title
        : p.threads.find((t) => t.id === d.id)?.title
    : (candidate?.proposal.title ?? '')
  const [projectId] = useState(p.id)
  const name = useDraftField(initial ?? '')
  const color = useDraftField<Color>(rename ? p.color : 'violet')
  const [note, write] = useState(
    () => candidate?.proposal.reason.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, '') ?? '',
  )
  const [review, showReview] = useState(false)
  const [example, include] = useState(false)
  const noun = isProject ? 'project' : isBoard ? 'canvas' : isVersion ? 'version' : 'thread'
  const title = rename
    ? isProject
      ? 'Project settings'
      : 'Rename ' + noun
    : isVersion
      ? alternative
        ? 'Save proposal as version'
        : 'Save version'
      : 'New ' + noun
  const id = versionLabel(p, p.baseVersionId)
  const next = 'v' + (p.versions.length + 1)
  const base = isVersion ? p.versions.find((v) => v.id === p.baseVersionId) : undefined
  const changes = useMemo(
    () => (isVersion ? designDiff(base?.boards ?? [], candidate?.boards ?? p.boards) : []),
    [isVersion, base, candidate, p.boards],
  )
  const missing = rename && (p.id !== projectId || initial === undefined)
  const conflicts = rename && (name.conflict || (isProject && color.conflict))
  function resolve(keep: boolean) {
    name.resolve(keep)
    color.resolve(keep)
    showReview(false)
  }
  function submit(ev: FormEvent) {
    ev.preventDefault()
    const value = name.value.trim()
    if (!value || missing || stale) return
    if (conflicts) {
      showReview(true)
      return
    }
    if (isVersion) {
      try {
        saveVersion(value, note.trim(), candidate)
      } catch (error) {
        fail(errorText(error))
      }
      return
    } else if (!rename && isProject)
      addProject(
        example
          ? { ...exampleProject({ alternatives: true }), name: value, color: color.value }
          : blankProject(value, color.value),
      )
    else if (!rename && isBoard) addBoard(value)
    else if (rename) {
      if (d.type === 'board')
        editDesign((boards) => {
          const b = boards.find((b) => b.id === d.id)
          if (b && name.changed) b.title = value
        })
      else
        updateProject((project) => {
          if (d.type === 'project') {
            if (name.changed) project.name = value
            if (color.changed) project.color = color.value
          } else {
            const t = project.threads.find((t) => t.id === d.id)
            if (t && name.changed) t.title = value
          }
        })
    }
    close()
  }
  return (
    <Modal title={title} onClose={close}>
      <form onSubmit={submit}>
        <div className="modal-body">
          {isVersion && (
            <div className="version-summary">
              <GitBranchIcon size={20} />
              {id}
              <ArrowRightIcon size={16} />
              <strong>{next}</strong>
              <span className="fill" />
              {changes.length} {changes.length === 1 ? 'change' : 'changes'} · {p.boards.length}{' '}
              {p.boards.length === 1 ? 'canvas' : 'canvases'}
            </div>
          )}
          <label className="field">
            {isVersion ? 'Version name' : 'Name'}
            <input
              data-focus
              value={name.value}
              placeholder={
                isVersion
                  ? 'e.g. Separate driver processes'
                  : isProject
                    ? 'Project name'
                    : isBoard
                      ? 'Canvas name'
                      : 'Thread title'
              }
              maxLength={150}
              onChange={(e) => name.update(e.target.value)}
              required
            />
          </label>
          {isProject && (
            <div className="field">
              Project color
              <Swatches value={color.value} onChange={color.update} />
            </div>
          )}
          {missing ? (
            <div className="alert" role="alert">
              This {noun} is no longer available. Copy your edits before closing.
            </div>
          ) : (
            review &&
            conflicts && (
              <div className="alert rename-conflict" role="alert">
                <span>
                  Another window{' '}
                  {name.conflict && (
                    <>
                      renamed this {noun} to “{initial}”
                    </>
                  )}
                  {name.conflict && color.conflict && ' and '}
                  {color.conflict && <>changed the project color to {p.color}</>}. Choose which edits to keep
                  before saving.
                </span>
                <div className="inline">
                  <button type="button" className="btn" onClick={() => resolve(false)}>
                    Use saved values
                  </button>
                  <button type="button" className="btn" onClick={() => resolve(true)}>
                    Keep my edits
                  </button>
                </div>
              </div>
            )
          )}
          {isProject && !rename && (
            <label className="check">
              <input type="checkbox" checked={example} onChange={(e) => include(e.target.checked)} />
              Start with Orbit OS and two driver proposals
            </label>
          )}
          {isVersion && (
            <>
              <label className="field">
                Notes <span className="optional">Optional</span>
                <textarea
                  rows={4}
                  maxLength={8000}
                  placeholder="What changed, and why?"
                  value={note}
                  onChange={(e) => write(e.target.value)}
                />
              </label>
              <PinSummary boards={candidate?.boards ?? p.boards} />
              {alternative ? (
                <p>
                  Save all canvases with the proposed changes{dirty(p) ? ' and your unversioned edits' : ''}.
                  Your working copy stays as it is and the proposal remains open.
                </p>
              ) : (
                <p>Save every canvas in {p.name} together. Conversations stay searchable across versions.</p>
              )}
              {(stale || error) && (
                <div className="alert" role="alert">
                  {stale ? 'The design or proposal changed. Review it again before saving.' : error}
                </div>
              )}
            </>
          )}
        </div>
        <Footer
          label={rename ? 'Save changes' : isVersion ? 'Save ' + next : 'Create ' + noun}
          projectId={rename && isProject && !missing ? projectId : undefined}
          disabled={!name.value.trim() || missing || stale || (review && conflicts)}
        />
      </form>
    </Modal>
  )
}

function DeletionImpact({ project }: { project: Project }) {
  const workspace = useApp((s) => s.workspace)
  const active = useApp((s) => Object.values(s.jobs).filter((j) => j.projectId === project.id).length)
  const queued = useApp((s) => s.queue.filter((q) => q.projectId === project.id).length)
  const { references, children } = useMemo(
    () => ({
      references: planProjectDeletion(workspace, project.id).references,
      children: !projectReferences(project).next().done,
    }),
    [workspace, project],
  )
  return (
    <>
      <p>
        Delete <strong>{project.name}</strong> and all its canvases, versions and conversations
        {remoteHost ? ' on ' + remoteHost : ''}? This cannot be undone.
      </p>
      {references.length ? (
        <div className="deletion-links">
          <strong>These projects will lose links</strong>
          {references.map((ref) => (
            <p key={ref.projectId}>
              <strong>{ref.name}</strong>
              {' · '}
              {[
                ref.working && 'Working copy',
                ...ref.saved,
                ref.flowEnds && ref.flowEnds + (ref.flowEnds === 1 ? ' flow endpoint' : ' flow endpoints'),
              ]
                .filter(Boolean)
                .join(', ')}
            </p>
          ))}
          <p>
            Strata will unlink components in working copies and saved versions. Cards and connections stay.{' '}
            {references.some((r) => r.flowEnds) &&
              'Flows into this project will end at the nearest remaining component.'}
          </p>
        </div>
      ) : (
        <p>
          {children
            ? 'No other project links to this one.'
            : 'This project is not linked to any other project.'}
        </p>
      )}
      {!!children && <p>Linked subprojects will remain available separately.</p>}
      {!!(active || queued) && (
        <p>
          {!!active && (
            <strong>
              Strata will request a stop for {active} running {active === 1 ? 'agent' : 'agents'}.{' '}
            </strong>
          )}
          {!!queued && (
            <>
              It will discard {queued} queued {queued === 1 ? 'message' : 'messages'}.{' '}
            </>
          )}
        </p>
      )}
      {workspace.projects.length === 1 && <p>Strata will open an empty project.</p>}
      <p>Your T3 threads and files will remain.</p>
    </>
  )
}

function Confirm({ d }: { d: Extract<Dialog, { kind: 'restore' | 'delete' | 'rename' }> }) {
  const p = useApp(currentProject)
  const [error, fail] = useState('')
  const restoring = d.kind === 'restore'
  const deleting = d.kind === 'delete' && d.type === 'project'
  const [busy, waiting] = useState(false)
  const v = restoring ? p.versions.find((v) => v.id === d.id) : undefined
  const title = restoring ? 'Restore ' + versionLabel(p, d.id) : 'Delete ' + d.type
  const name = restoring
    ? v?.name
    : d.type === 'project'
      ? p.name
      : p.boards.find((b) => b.id === d.id)?.title
  async function confirm(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    if (restoring) {
      try {
        restore(d.id)
      } catch (cause) {
        fail(errorText(cause))
        return
      }
    } else if (deleting) {
      waiting(true)
      try {
        await removeProject(d.id)
      } catch (cause) {
        fail(errorText(cause))
        waiting(false)
      }
      return
    } else if (d.type === 'board') deleteBoard(d.id)
    close()
  }
  return (
    <Modal title={title + '?'} onClose={() => !busy && close()}>
      <form onSubmit={confirm}>
        <div className="modal-body">
          {deleting ? (
            <DeletionImpact project={p} />
          ) : restoring ? (
            <p>
              <strong>{name}</strong> will become the working copy.{' '}
              {dirty(p) ? 'Your current draft will be saved as a separate version first. ' : ''}Future
              versions can branch from here. All conversations stay available.
            </p>
          ) : (
            <p>
              Remove <strong>{name}</strong> from this design? You can undo this change.
            </p>
          )}
          {error && (
            <div className="alert" role="alert">
              {error}
            </div>
          )}
        </div>
        <Footer label={busy ? 'Deleting…' : title} danger={!restoring} busy={busy} />
      </form>
    </Modal>
  )
}
function ExportDialog() {
  const p = useApp(currentProject)
  const workspace = useApp((s) => s.workspace)
  const backupNote = useMemo(() => {
    try {
      const count = backupDependencies(p, workspace).length
      return count
        ? 'Includes working copies, versions and all conversations for this project and ' +
            count +
            ' linked ' +
            (count === 1 ? 'project' : 'projects')
        : 'Working copy, versions and all threads'
    } catch (e) {
      return errorText(e)
    }
  }, [p, workspace])
  const b = useApp(currentBoard)
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  async function run(fn: () => Promise<void> | void) {
    const dialog = get().dialog
    try {
      wait(true)
      await fn()
      if (get().dialog === dialog) close()
      notify('Download started')
    } catch (e) {
      fail(errorText(e))
    } finally {
      wait(false)
    }
  }
  const exports = [
    {
      title: 'Vector image',
      note: 'Scalable diagram',
      type: 'SVG',
      icon: FileSvgIcon,
      action: () => exportDrawing(b, 'svg'),
    },
    {
      title: 'PNG image',
      note: 'High-resolution, white background',
      type: 'PNG',
      icon: FileImageIcon,
      action: () => exportDrawing(b, 'png'),
    },
    {
      title: 'Obsidian canvas',
      note: b.blocks.some((block) => block.image)
        ? 'Images show as titles in Obsidian and reopen in Strata'
        : 'Editable blocks and connections',
      type: 'CANVAS',
      icon: TreeStructureIcon,
      action: async () => download(await canvasFile(b), b.title + '.canvas'),
    },
    {
      title: 'Design document',
      note: 'All canvases and their descriptions',
      type: 'MD',
      icon: FileTextIcon,
      action: async () => download(await markdownFile({ ...p, boards: currentBoards() }), p.name + '.md'),
    },
    {
      title: 'Project backup',
      note: backupNote,
      type: 'JSON',
      icon: DatabaseIcon,
      action: async () => download(await projectFile(p, workspace), p.name + '.strata.json'),
    },
  ]
  return (
    <Modal title="Export" onClose={close}>
      <div className="modal-body export-list">
        {exports.map(({ title, note, type, icon: Icon, action }, i) => (
          <div key={title}>
            {(i === 0 || i === 3) && <span className="miniheading">{i === 0 ? b.title : p.name}</span>}
            <button onClick={() => void run(action)} disabled={busy}>
              <Icon size={22} />
              <span className="fill">
                <strong>{title}</strong>
                <small>{note}</small>
              </span>
              <kbd>{type}</kbd>
              <DownloadSimpleIcon size={16} />
            </button>
          </div>
        ))}
        {error && <p className="alert">{error}</p>}
      </div>
    </Modal>
  )
}

function ImportDialog() {
  const [error, fail] = useState(''),
    [busy, wait] = useState(false)
  async function importFile(file: File | undefined) {
    if (!file || busy) return
    const { dialog, projectId } = get()
    const stillOpen = () => get().dialog === dialog && get().projectId === projectId
    wait(true)
    try {
      assertArchiveSize(file.size)
      const text = await file.text()
      if (!stillOpen()) return
      const isCanvas = file.name.toLowerCase().endsWith('.canvas')
      if (isCanvas && locked()) throw new Error('Return to your working copy to import a canvas.')
      const contents = isCanvas
        ? readCanvasArchive(text, file.name.slice(0, -7).trim() || 'Imported canvas', currentProject().boards)
        : readProjectArchive(text)
      const item = 'board' in contents ? { projectId, board: contents.board } : contents.projects
      const workspace = get().workspace
      assertImportFits(workspace, item)
      if (contents.images.size) {
        await restoreImages(contents.images)
        if (!stillOpen()) return
        if (get().workspace !== workspace) assertImportFits(get().workspace, item)
      }
      if ('board' in contents) {
        if (locked()) throw new Error('Return to your working copy to import a canvas.')
        const { board } = contents
        addBoard(board.title, board)
        notify('Canvas imported')
      } else {
        const [p, ...dependencies] = contents.projects
        addProject(p, dependencies)
        notify(
          dependencies.length
            ? 'Imported ' +
                p.name +
                ' and ' +
                dependencies.length +
                ' linked ' +
                (dependencies.length === 1 ? 'project' : 'projects')
            : 'Imported ' + p.name + ' as a new project',
        )
      }
      close()
    } catch (e) {
      fail(errorText(e))
    } finally {
      wait(false)
    }
  }
  return (
    <Modal title="Import a design" onClose={close}>
      <div className="modal-body">
        <label
          className="file-drop"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            void importFile(e.dataTransfer.files[0])
          }}
        >
          <UploadSimpleIcon size={27} />
          <strong>{busy ? 'Reading file…' : 'Choose a file or drop it here'}</strong>
          <span>.canvas or .strata.json</span>
          <input
            disabled={busy}
            aria-label="Choose a file"
            type="file"
            accept=".canvas,.json,application/json"
            onChange={(e) => void importFile(e.target.files?.[0])}
          />
        </label>
        <p>
          Obsidian canvases open in this project. Strata backups open as new projects, with versions and
          threads intact.
        </p>
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  )
}

function Settings() {
  const status = useApp((s) => s.t3),
    p = useApp(currentProject),
    grid = useApp((s) => s.grid),
    markers = useApp((s) => s.markers),
    snap = useApp((s) => s.snap)
  const active = useApp(currentConnection)
  const search = useApp((s) => s.search)
  const link = useApp((s) => s.tailnetUrl) ?? (remoteHost ? location.origin + '/' : undefined)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function checkProgress() {
      try {
        const next = await post<SearchStatus>('search/status', {}, controller.signal)
        if (controller.signal.aborted) return
        set({ search: next })
        if (next.available && !next.ready) timer = setTimeout(checkProgress, 900)
      } catch (error) {
        if (!controller.signal.aborted) report(error)
      }
    }
    void checkProgress()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [])
  return (
    <Modal title="Settings" onClose={close} className="settings">
      <div className="modal-body">
        <section>
          <h3>{p.name}</h3>
          {p.sample && <p>This example includes an editable OS design and sample conversations.</p>}
          <button onClick={() => open({ kind: 'rename', type: 'project', id: p.id })}>
            <FolderOpenIcon />
            Project settings
            <span className="fill" />
            <CaretRightIcon />
          </button>
          <button onClick={() => open({ kind: 'connect', intent: 'target' })}>
            <DesktopIcon />
            T3 workspace
            <span className="fill" />
            <small>{active.target?.environmentLabel ?? (status?.connected ? 'Choose' : 'Connect')}</small>
            <CaretRightIcon />
          </button>
        </section>
        <section>
          <h3>Canvas</h3>
          <label>
            Show dot grid
            <input
              role="switch"
              type="checkbox"
              checked={grid}
              onChange={(e) => set({ grid: e.target.checked })}
            />
          </label>
          <label>
            Show discussions on canvas
            <input
              role="switch"
              type="checkbox"
              checked={markers}
              onChange={(e) => set({ markers: e.target.checked })}
            />
          </label>
          <label>
            Snap to other components
            <input
              role="switch"
              type="checkbox"
              checked={snap}
              onChange={(e) => set({ snap: e.target.checked })}
            />
          </label>
          <button onClick={() => open({ kind: 'shortcuts' })}>
            <KeyboardIcon />
            Keyboard shortcuts
            <span className="fill" />
            <CaretRightIcon />
          </button>
        </section>
        <section>
          <h3>{remoteHost ? 'Data on ' + remoteHost : 'Local data'}</h3>
          {remoteHost && (
            <p>Projects and conversations are saved on {remoteHost}. Unsent drafts stay in this browser.</p>
          )}
          <p>
            {search?.available
              ? (search.ready
                  ? 'Semantic search is ready. '
                  : remoteHost
                    ? 'Indexing messages. '
                    : 'Indexing messages locally. ') +
                search.indexed +
                ' of ' +
                search.total +
                ' passages indexed.'
              : (search?.error ??
                (remoteHost ? 'Keyword search is available.' : 'Local keyword search is available.'))}
          </p>
          {link && (
            <button title={link} onClick={() => copy(link)}>
              <LinkIcon />
              Copy private link
              <span className="fill" />
              <small>Tailscale</small>
            </button>
          )}
          <button onClick={() => open({ kind: 'connect', intent: 'account' })}>
            <HardDrivesIcon />
            T3 Code access
            <span className="fill" />
            <small className="truncate">
              {status?.remoteComputer && status.remoteComputer + ' · '}
              {status?.connected ? 'Connected' : 'Not connected'}
            </small>
            <CaretRightIcon />
          </button>
          <button onClick={() => open({ kind: 'import' })}>
            <UploadSimpleIcon />
            Import design
            <span className="fill" />
            <CaretRightIcon />
          </button>
          <button
            onClick={() => {
              set({ selection: [] })
              open({ kind: 'export' })
            }}
          >
            <DownloadSimpleIcon />
            Export or back up
            <span className="fill" />
            <CaretRightIcon />
          </button>
        </section>
      </div>
    </Modal>
  )
}

const shortcuts = [
  ['Search across the workspace', 'Ctrl K'],
  ['Save a version', 'Ctrl S'],
  ['Switch chat and canvas views', 'Alt J'],
  ['Focus the canvas', 'Ctrl .'],
  ['Discussions', 'Ctrl J'],
  ['Ask about the selection', '/'],
  ['Paste an image on the canvas or into a prompt', 'Ctrl V'],
  ['Cite highlighted response text', 'Alt Enter'],
  ['Save a citation to the draft', 'Enter'],
  ['New line in a comment', 'Shift Enter'],
  ['Send the draft from a citation', 'Ctrl Enter'],
  ['Steer the running agent', 'Ctrl Enter'],
  ['Queue a follow-up while the agent works', 'Enter'],
  ['New line in a message', 'Shift Enter'],
  ['Trace a decision', 'I'],
  ['Toggle navigation', 'Ctrl \\'],
  ['Select or pan', 'V / H'],
  ['Pan temporarily', 'Space + drag'],
  ['Add component', 'C'],
  ['Connect two components', 'A'],
  ['Draw a frame', 'F'],
  ['Text, note or pen', 'T / N / P'],
  ['Edit the selected item', 'Enter'],
  ['Select several items', 'Shift + click'],
  ['Duplicate selection', 'Ctrl D'],
  ['Undo or redo', 'Ctrl Z / Ctrl Shift Z'],
  ['Move by 10 pixels', 'Shift + arrow'],
  ['Ignore alignment guides', 'Alt + drag'],
  ['Zoom in or out', '+ / −'],
  ['Actual size', '0'],
  ['Fit canvas or selection', '1 / 2'],
  ['Mention a component', '@'],
  ['Keyboard shortcuts', '?'],
]
function Shortcuts() {
  return (
    <Modal title="Keyboard shortcuts" onClose={close}>
      <div className="modal-body shortcuts">
        <button className="text-link" onClick={() => open({ kind: 'walkthroughs' })}>
          <PlayCircleIcon size={16} />
          Watch walkthroughs
        </button>
        {shortcuts.map(([name, key]) => (
          <div className="inline" key={name}>
            <span className="fill">{name}</span>
            <kbd>{key.replaceAll('Ctrl', navigator.platform.includes('Mac') ? '⌘' : 'Ctrl')}</kbd>
          </div>
        ))}
      </div>
    </Modal>
  )
}
function SaveIssue() {
  const state = useApp((s) => s.saving),
    error = useApp((s) => s.saveError)
  const online = useApp((s) => s.serverOnline)
  const workspace = useApp((s) => s.workspace)
  const active = useApp((s) => s.projectId)
  const saved = lastSavedWorkspace()
  const rows = useMemo(() => {
    const projects = recoveryProjects(saved, workspace)
    // Importing a backup preserves its title. Distinguish those copies both
    // in this list and on disk without changing the actual project names.
    const copies = new Map<string, typeof projects>()
    for (const row of projects) {
      const group = copies.get(row.project.name)
      if (group) group.push(row)
      else copies.set(row.project.name, [row])
    }
    return projects.map((row) => {
      const group = copies.get(row.project.name)!
      const duplicate = group.length > 1
      const label = row.project.name + (duplicate ? ' (' + (group.indexOf(row) + 1) + ')' : '')
      return { ...row, label, duplicate }
    })
  }, [saved, workspace])
  const [downloads, track] = useState<Record<string, Project>>({})
  const [downloading, setDownloading] = useState('')
  const [failure, fail] = useState('')
  const [retrying, wait] = useState(false)
  const conflict = state === 'conflict'
  async function downloadProject(project: Project, label: string) {
    try {
      setDownloading(project.id)
      const file = await projectFile(project, workspace.projects.includes(project) ? workspace : saved)
      download(file, label + '.strata.json')
      track((s) => ({ ...s, [project.id]: project }))
      fail('')
    } catch (e) {
      fail(errorText(e))
    } finally {
      setDownloading('')
    }
  }
  async function retry() {
    const dialog = get().dialog
    wait(true)
    try {
      await flush()
      if (get().dialog !== dialog) return
      if (get().saving === 'saved' && get().serverOnline) {
        close()
        notify(savedLabel)
      }
    } catch (e) {
      fail(errorText(e))
    } finally {
      wait(false)
    }
  }
  return (
    <Modal title="Save status" onClose={close} className="save-dialog">
      <div className="modal-body">
        {(error || !online) && (
          <div className="alert" role="alert">
            <WarningCircleIcon size={17} />
            <span>{error ?? offlineHelp}</span>
          </div>
        )}
        <div className="backup-intro">
          <h3>Project backups</h3>
          <p>
            {conflict ? 'Reloading discards unsaved edits in every project. ' : ''}You can import any backup
            as a separate project.
          </p>
        </div>
        <div className="backup-list">
          {rows.map(({ project, changed, removed, label, duplicate }) => {
            const status =
              (removed
                ? 'Deletion pending · Last saved copy'
                : changed
                  ? 'Unsaved changes'
                  : 'No local changes') + (project.id === active ? ' · Open project' : '')
            const started = downloads[project.id] === project
            return (
              <button
                key={project.id}
                onClick={() => void downloadProject(project, label)}
                disabled={!!downloading}
                aria-busy={downloading === project.id}
                title={label + '.strata.json'}
                aria-description={started ? 'Download started' : undefined}
              >
                <FolderOpenIcon size={20} />
                <span className="fill">
                  <span className="sr-only">Download backup of </span>
                  <strong>{label}</strong>
                  {duplicate && <small>{project.boards[0].title}</small>}
                  <small className={changed ? 'changed' : ''}>{status}</small>
                </span>
                {started ? (
                  <CheckCircleIcon className="success" size={18} />
                ) : (
                  <DownloadSimpleIcon size={18} />
                )}
              </button>
            )
          })}
        </div>
        {failure && failure !== error && (
          <div className="alert" role="alert">
            {failure}
          </div>
        )}
      </div>
      <footer className="modal-footer">
        <button className="btn ghost" onClick={close}>
          Cancel
        </button>
        {conflict ? (
          <button className="btn" onClick={() => location.reload()}>
            Reload saved workspace
          </button>
        ) : (
          state !== 'saved' && (
            <button
              className="btn primary"
              disabled={retrying || state === 'saving'}
              onClick={() => void retry()}
            >
              {retrying ? 'Retrying…' : 'Retry save'}
            </button>
          )
        )}
      </footer>
    </Modal>
  )
}

export function Dialogs({ dialog: d }: { dialog: Dialog }) {
  switch (d.kind) {
    case 'componentProject':
      return <ComponentProjectDialog d={d} />
    case 'projectLinks':
      return <ProjectLinks />
    case 'flows':
      return <Flows />
    case 'proposalConflict':
      return <ProposalConflict d={d} />
    case 'threads':
      return <Discussions />
    case 'agents':
      return <AgentPanel />
    case 'canvasKey':
      return <CanvasKeyDialog d={d} />
    case 'askParent':
      return <ParentAgentDialog d={d} />
    case 'transcript':
      return <Transcript />
    case 'search':
      return <SearchDialog pinned={d.pinned} initial={d.query} resume={d.resume} />
    case 'editItem':
      return <Inspector key={d.id} id={d.id} created={d.created} newFlow={d.newFlow} />
    case 'connect':
      return <ConnectionDialog intent={d.intent} />
    case 'startAgents':
      return <RunAgents />
    case 'settings':
      return <Settings />
    case 'shortcuts':
      return <Shortcuts />
    case 'walkthroughs':
      return <Walkthroughs />
    case 'export':
      return <ExportDialog />
    case 'import':
      return <ImportDialog />
    case 'delete':
    case 'restore':
      return <Confirm d={d} />
    case 'archive':
      return (
        <Modal title="Archived threads" onClose={close}>
          <div className="modal-body">
            {currentProject().threads.some((t) => t.archived) ? (
              currentProject()
                .threads.filter((t) => t.archived)
                .map((t) => (
                  <div key={t.id} className="inline archive-row">
                    <ChatCircleIcon />
                    <span className="fill truncate">{t.title}</span>
                    <button className="btn" onClick={() => archiveThread(t.id, false)}>
                      Restore
                    </button>
                  </div>
                ))
            ) : (
              <p>Archived threads will appear here. You can still find them in Search.</p>
            )}
          </div>
        </Modal>
      )
    case 'saveError':
      return <SaveIssue />
    default:
      return <NameDialog d={d} />
  }
}
