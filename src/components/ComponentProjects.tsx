import { useMemo, useState } from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CaretDownIcon,
  DotsThreeIcon,
  CaretRightIcon,
  FlowArrowIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LinkBreakIcon,
  SlidersHorizontalIcon,
  TreeStructureIcon,
} from '@phosphor-icons/react'
import { Part } from '../art/parts'
import { errorText } from '../lib/api'
import {
  componentAt,
  linkedComponents,
  projectPin,
  samePin,
  startingDesign,
  type ComponentLocation,
  type ProjectChoice,
} from '../lib/component-projects'
import { countFlowResets } from '../lib/flow-parts'
import { partSketch } from '../lib/part-sketch'
import { exampleInterior } from '../lib/example-interiors'
import { projectStepSource } from '../lib/project-path'
import { projectAncestors, projectReferences } from '../lib/project-integrity'
import type { Block, Design, Project, Workspace } from '../lib/model'
import {
  backToParent,
  backToAncestor,
  currentBoards,
  currentProject,
  currentVersion,
  dirty,
  editComponentProject,
  get,
  locked,
  open,
  openComponentProject,
  selectBoard,
  selectProject,
  setComponentProject,
  showVersion,
  useApp,
  versionLabel,
  type Dialog,
} from '../state'
import { Button, Menu, Modal } from './ui'

const close = () => open()
type ComponentDialog = Extract<Dialog, { kind: 'componentProject' }>

function projectOptions(projects: Project[], parent: Project, ancestors: Set<string>) {
  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const p of projects) {
    if (names.has(p.name)) duplicates.add(p.name)
    names.add(p.name)
  }
  return projects
    .filter((p) => p.id !== parent.id)
    .map((p) => ({
      id: p.id,
      name: p.name + (duplicates.has(p.name) ? ' · ' + p.id.slice(-6) : ''),
      disabled: ancestors.has(p.id),
    }))
}

export function ComponentProjectDialog({ d }: { d: ComponentDialog }) {
  if (d.adopt && d.expected)
    return (
      <RerouteFlows
        d={d}
        request={{ kind: 'existing', projectId: d.expected.projectId, versionId: d.adopt }}
        cancel={close}
      />
    )
  return <ProjectPicker d={d} />
}

// A route survives a rename or a compatible version change. Ask only if
// specific endpoints would fall back to the enclosing component.
function flowImpact(workspace: Workspace, location: ComponentLocation, request: ProjectChoice) {
  const parent = workspace.projects.find((p) => p.id === location.projectId)
  const board = parent?.boards.find((b) => b.id === location.boardId)
  const block = board?.blocks.find((b) => b.id === location.blockId)
  if (!parent || !board || !block?.projectLink) return
  const next = request.kind === 'existing' ? request : undefined
  const target = next && workspace.projects.find((p) => p.id === next.projectId)
  const version = target?.versions.find((v) => v.id === next?.versionId)
  if (next && (!target || (!version && (next.versionId || target.versions.length)))) return
  const pin = target && version ? projectPin(target, version.id) : undefined
  const parts = new Set<string>()
  const count = countFlowResets(workspace, board, block.id, pin, (path) => parts.add(path.at(-1)!.title))
  if (!count) return
  const names =
    [...parts].slice(0, 3).join(', ') + (parts.size > 3 ? ' and ' + (parts.size - 3) + ' more' : '')
  return { parent, board, block, target, pin, count, names }
}

function RerouteFlows({
  d,
  request,
  cancel,
}: {
  d: ComponentDialog
  request: ProjectChoice
  cancel: () => void
}) {
  const workspace = useApp((s) => s.workspace)
  const step = useApp((s) => s.projectTrail.at(-1))
  const [error, fail] = useState('')
  const impact = flowImpact(workspace, d.location, request)
  const stale =
    !impact ||
    !samePin(impact.block.projectLink, d.expected) ||
    (!!d.adopt && (step?.projectId !== d.location.projectId || step.childId !== d.expected?.projectId))
  const unlink = request.kind === 'unlink'
  const count = impact?.count
  function confirm() {
    if (stale) return
    try {
      if (d.adopt && d.expected) {
        const { boardId, blockId } = d.location
        backToParent(d.adopt, { boardId, blockId, pinnedId: d.expected.versionId })
      } else setComponentProject(d.location, d.expected, request)
    } catch (e) {
      fail(errorText(e))
    }
  }
  return (
    <Modal
      title={stale ? 'Flows changed' : 'Reroute ' + count + (count === 1 ? ' flow?' : ' flows?')}
      onClose={cancel}
      className="component-project"
    >
      <div className="modal-body">
        {stale ? (
          <p role="alert">The component or its flows changed in another window. Review the link again.</p>
        ) : (
          <>
            <p>
              {impact.target ? (
                <>
                  Switching to{' '}
                  <strong>
                    {impact.target.name} v{impact.pin?.versionNumber ?? 1}
                  </strong>
                </>
              ) : (
                <>
                  Unlinking <strong>{impact.block.title}</strong>
                </>
              )}{' '}
              will disconnect {count === 1 ? 'a flow' : count + ' flows'} on{' '}
              <strong>{impact.board.title}</strong> from <strong>{impact.names}</strong>.
            </p>
            <div className="flow-reset-note">
              <FlowArrowIcon size={18} />
              <span>
                {count === 1 ? 'This flow' : count + ' flows'} will connect to{' '}
                <strong>{impact.block.title}</strong> as a whole. Saved versions of {impact.parent.name} keep
                their original routes.
              </span>
            </div>
          </>
        )}
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
      </div>
      <footer className="modal-footer">
        <button type="button" className="btn ghost" data-focus onClick={cancel}>
          Cancel
        </button>
        {!stale && (
          <button type="button" className="btn primary" onClick={confirm}>
            {unlink ? 'Unlink and reroute' : 'Update and reroute'}
          </button>
        )}
      </footer>
    </Modal>
  )
}

function ProjectPicker({ d }: { d: ComponentDialog }) {
  const workspace = useApp((s) => s.workspace)
  const parent = useApp(currentProject)
  const readOnly = useApp(locked)
  const { location, expected } = d
  const block = componentAt(parent.boards, location)
  const detail =
    block?.linkedBoardId !== location.boardId && parent.boards.find((b) => b.id === block?.linkedBoardId)
  const [mode, setMode] = useState(d.mode)
  const create = mode === 'create'
  const options = useMemo(
    () => (create ? [] : projectOptions(workspace.projects, parent, projectAncestors(workspace, parent.id))),
    [workspace, parent, create],
  )
  const valid = options.filter((item) => !item.disabled)
  const [name, setName] = useState(block?.title ?? '')
  const [include, setInclude] = useState(true)
  const [parts, setParts] = useState('')
  const [custom, setCustom] = useState<boolean>()
  const starter = useMemo(
    () =>
      create &&
      block &&
      startingDesign(parent, location.boardId, block, 'preview', include && detail ? detail.id : undefined),
    [create, parent, location.boardId, block, include, detail],
  )
  const optionalExample = useMemo(
    () =>
      create &&
      !starter &&
      block &&
      exampleInterior(parent, location.boardId, block, 'preview', undefined, true),
    [create, starter, parent, location.boardId, block],
  )
  const suggested =
    starter && !custom ? starter.board : optionalExample && custom === false ? optionalExample : undefined
  const preview = useMemo(() => {
    if (suggested || !parts.trim()) return
    try {
      return partSketch(parts, 'preview')
    } catch {
      // A half-typed arrow is common. Show validation feedback on submit.
      return
    }
  }, [parts, suggested])
  const [first, setFirst] = useState('Initial design')
  const [choice, choose] = useState(() => {
    const match = valid.filter((item) => item.name === block?.title)
    const id =
      expected?.projectId ?? (match.length === 1 ? match[0].id : valid.length === 1 ? valid[0].id : '')
    const project = workspace.projects.find((p) => p.id === id)
    return { id, version: expected?.versionId ?? project?.versions.at(-1)?.id }
  })
  const [error, fail] = useState('')
  const [pending, review] = useState<ProjectChoice>()
  const target = workspace.projects.find((p) => p.id === choice.id)
  const init = target?.versions.length === 0
  const selected = target?.versions.find((v) => v.id === choice.version)
  const unchanged = !!expected && target?.id === expected.projectId && selected?.id === expected.versionId
  const stale =
    readOnly || parent.id !== location.projectId || !block
      ? 'The original component is no longer available. Return to the working copy.'
      : !samePin(expected, block.projectLink)
        ? 'The project link changed in another window. Reopen the component to review it.'
        : ''
  const invalid = !create && choice.id && !valid.some((p) => p.id === choice.id)
  const disabled =
    !!stale || (create ? !name.trim() : !target || invalid || unchanged || (init ? !first.trim() : !selected))
  const title = create ? 'Open as project' : expected ? 'Change project or version' : 'Link existing project'
  const action = create
    ? 'Create and open'
    : init
      ? 'Save v1 and link'
      : expected
        ? 'Update link'
        : 'Link project'
  function commit(request: ProjectChoice) {
    try {
      if (expected && flowImpact(workspace, location, request)) return review(request)
      setComponentProject(location, expected, request)
    } catch (e) {
      fail(errorText(e))
    }
  }
  if (pending) return <RerouteFlows d={d} request={pending} cancel={() => review(undefined)} />
  return (
    <Modal title={title} onClose={close} className="component-project">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (disabled) return
          if (create)
            commit({
              kind: 'create',
              name,
              includeCanvas: !!detail && include,
              parts: suggested ? undefined : parts,
              useExample: !!suggested && !!optionalExample,
            })
          else if (target)
            commit({
              kind: 'existing',
              projectId: target.id,
              versionId: choice.version,
              firstVersionName: first,
            })
        }}
      >
        <div className="modal-body">
          {block && (
            <div className="project-source">
              <Part glyph={block.glyph} color={block.color} size={43} />
              <div className="fill">
                <strong>{block.title}</strong>
                <small>
                  {parent.name} · {parent.boards.find((b) => b.id === location.boardId)?.title}
                </small>
              </div>
              {expected && (
                <span
                  className="project-pin-note"
                  title={expected.projectName + ' · ' + expected.versionName}
                >
                  Uses v{expected.versionNumber}
                </span>
              )}
            </div>
          )}
          {create ? (
            <>
              <label className="field">
                Project name
                <input
                  data-focus
                  required
                  maxLength={150}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <section className="initial-parts" aria-label="Starting design">
                <div className="initial-heading">
                  <span className="field">
                    Internal parts
                    {!suggested && <span className="optional">Optional</span>}
                  </span>
                  {(starter || optionalExample) && (
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => {
                        setCustom(!!suggested)
                        fail('')
                      }}
                    >
                      {suggested
                        ? 'Enter my own'
                        : starter && starter.kind === 'linked'
                          ? 'Use linked canvas'
                          : 'Use Orbit example'}
                    </button>
                  )}
                </div>
                {suggested ? (
                  <div className="initial-grid">
                    {suggested.blocks.slice(0, 6).map((part) => (
                      <span key={part.id} title={part.title}>
                        <Part glyph={part.glyph} color={part.color} size={25} />
                        <span className="truncate">{part.title}</span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <>
                    <div className="field">
                      <textarea
                        aria-label="Internal parts"
                        aria-describedby="part-hint"
                        placeholder="Parser → Validator → Executor"
                        rows={2}
                        maxLength={6000}
                        value={parts}
                        onChange={(e) => {
                          setCustom(true)
                          setParts(e.target.value)
                          fail('')
                        }}
                      />
                    </div>
                    <p id="part-hint" className="field-help">
                      Separate parts with commas or new lines. Use → or -&gt; to connect them.
                    </p>
                  </>
                )}
                <p className="initial-count" aria-live="polite">
                  {suggested
                    ? starter && starter.kind === 'linked'
                      ? 'Opens a copy of “' +
                        suggested.title +
                        '” · ' +
                        suggested.blocks.length +
                        (suggested.blocks.length === 1 ? ' item' : ' items')
                      : 'Editable example · ' + suggested.edges.length + ' connections'
                    : preview
                      ? preview.blocks.length +
                        (preview.blocks.length === 1 ? ' part' : ' parts') +
                        ' · ' +
                        preview.edges.length +
                        (preview.edges.length === 1 ? ' connection' : ' connections')
                      : !parts.trim() && 'Leave blank to design on the canvas or sketch with T3.'}
                </p>
              </section>
              {detail && (
                <label className="check">
                  <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
                  <span>Include a copy of “{detail.title}” and its linked canvases</span>
                </label>
              )}
              <p>
                <strong>{parent.name}</strong> will use <strong>v1</strong> of this design until you choose
                another version.
              </p>
            </>
          ) : (
            <>
              {options.length > 0 && (
                <label className="field">
                  Project
                  <select
                    data-focus
                    aria-label="Project"
                    value={choice.id}
                    onChange={(e) => {
                      const id = e.target.value
                      const next = workspace.projects.find((p) => p.id === id)
                      choose({
                        id,
                        version: expected?.projectId === id ? expected.versionId : next?.versions.at(-1)?.id,
                      })
                      fail('')
                    }}
                  >
                    <option value="" disabled>
                      Choose a project
                    </option>
                    {options.map((p) => (
                      <option value={p.id} disabled={p.disabled} key={p.id}>
                        {p.name}
                        {p.disabled ? ' · Already a parent' : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {options.length !== valid.length && (
                <p className="field-help">
                  Projects that already use {parent.name} are unavailable to prevent a circular link.
                </p>
              )}
              {invalid ? (
                <div className="alert" role="alert">
                  That project is no longer available. Choose another project.
                </div>
              ) : !valid.length ? (
                <>
                  <p>
                    There are no other projects to link yet. You can start a new subproject from this
                    component.
                  </p>
                  <button type="button" className="btn" onClick={() => setMode('create')}>
                    Open as project
                  </button>
                </>
              ) : (
                target &&
                (init ? (
                  <>
                    <p>
                      <strong>{target.name}</strong> has no saved versions. Save its current canvases as v1
                      and link this component to that snapshot.
                    </p>
                    <label className="field">
                      Version name
                      <input
                        required
                        maxLength={150}
                        value={first}
                        onChange={(e) => setFirst(e.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <fieldset className="pin-choices">
                      <legend>Saved version</legend>
                      <div>
                        {target.versions.toReversed().map((v, i) => {
                          const label = 'v' + (target.versions.length - i)
                          const pinned = expected?.projectId === target.id && v.id === expected.versionId
                          return (
                            <label key={v.id}>
                              <input
                                type="radio"
                                name="version"
                                aria-label={label + ' · ' + v.name}
                                value={v.id}
                                checked={choice.version === v.id}
                                onChange={() => choose({ id: target.id, version: v.id })}
                              />
                              <span className="fill">
                                <strong>
                                  {label} · {v.name}
                                </strong>
                                <small>
                                  {new Date(v.createdAt).toLocaleDateString(undefined, {
                                    month: 'short',
                                    day: 'numeric',
                                    year: 'numeric',
                                  })}
                                  {v.note && ' · ' + v.note}
                                </small>
                              </span>
                              {(pinned || !i) && (
                                <span className="pin-state">{pinned ? 'In use' : 'Latest'}</span>
                              )}
                            </label>
                          )
                        })}
                      </div>
                    </fieldset>
                    {!selected && (
                      <p role="alert">A version was saved in another window. Choose a version to link.</p>
                    )}
                    <p>
                      Only the working copy of <strong>{parent.name}</strong> will change. Saved versions keep
                      their original links.
                    </p>
                  </>
                ))
              )}
            </>
          )}
          {(stale || error) && (
            <div className="alert" role="alert">
              {stale || error}
            </div>
          )}
        </div>
        <footer className="modal-footer">
          {expected && !create && (
            <button
              type="button"
              disabled={!!stale}
              className="btn ghost unlink-project"
              title="Keep the project and remove this link"
              onClick={() => commit({ kind: 'unlink' })}
            >
              <LinkBreakIcon /> Unlink
            </button>
          )}
          <button type="button" className="btn ghost" onClick={close}>
            Cancel
          </button>
          {(create || valid.length > 0) && (
            <button type="submit" className="btn primary" disabled={disabled}>
              {action}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  )
}

function Ancestors() {
  const trail = useApp((s) => s.projectTrail)
  const projects = useApp((s) => s.workspace.projects)
  const byId = new Map(projects.map((p) => [p.id, p]))
  const locations = trail.slice(0, -1).map((frame, index) => {
    const project = byId.get(frame.projectId)
    const label = project
      ? project.name + (frame.versionId ? ' ' + versionLabel(project, frame.versionId) : '')
      : 'Removed project'
    return { label, disabled: !project, onClick: () => backToAncestor(index) }
  })
  const prior = locations.at(-1)!
  return (
    <div className="ancestor-links">
      {locations.length > 1 && (
        <Menu label="All parent projects" items={locations} className="ancestor-all">
          <DotsThreeIcon weight="bold" />
        </Menu>
      )}
      <button
        className="ancestor-up"
        aria-label={'Go to ' + prior.label}
        title={prior.label}
        onClick={prior.onClick}
      >
        <span className="truncate">{prior.label}</span>
      </button>
      <CaretRightIcon size={12} />
    </div>
  )
}

// Duplicating a component also copies its name and pin. Only add location
// hints when the canvas, name and version would otherwise look identical.
function placementPositions(placements: ReturnType<typeof linkedComponents>) {
  if (placements.length < 2) return
  const groups = new Map<string, Block[]>()
  const positions = new Map<Block, string>()
  for (const { boardId, block, link } of placements) {
    const key = boardId + '/' + link.versionId + '/' + block.title
    const group = groups.get(key)
    if (group) group.push(block)
    else groups.set(key, [block])
  }
  for (const blocks of groups.values()) {
    if (blocks.length < 2) continue
    blocks.forEach((block, i) => {
      const { x, y } = block
      const other = blocks.length === 2 ? blocks[1 - i] : undefined
      if (other && (x !== other.x || y !== other.y)) {
        const side = x < other.x ? 'Left' : 'Right'
        const level = y < other.y ? 'Upper' : 'Lower'
        positions.set(block, y === other.y ? side : x === other.x ? level : level + ' ' + side.toLowerCase())
      } else {
        // An ordinal also distinguishes stacked copies at the same point.
        positions.set(block, `${i + 1} of ${blocks.length} · X ${Math.round(x)}, Y ${Math.round(y)}`)
      }
    })
  }
  return positions
}

export function ProjectReturn() {
  const trail = useApp((s) => s.projectTrail)
  const step = trail.at(-1)
  const parent = useApp((s) => step && s.workspace.projects.find((p) => p.id === step.projectId))
  const p = useApp(currentProject)
  const v = useApp(currentVersion)
  const reviewing = useApp((s) => !!s.review)
  const saved = useMemo(
    () => (step && !reviewing ? (v?.id ?? (!dirty(p) && p.baseVersionId)) : undefined),
    [p.boards, p.baseVersionId, step, v, reviewing],
  )
  const placements = useMemo(
    () =>
      parent && !step?.versionId
        ? linkedComponents(parent.boards).filter(({ link }) => link.projectId === p.id)
        : [],
    [parent?.boards, step?.versionId, p.id],
  )
  const positions = useMemo(() => placementPositions(placements), [placements])
  if (!parent || !step || step.childId !== p.id) return null
  const source = projectStepSource(parent, step)
  const link = source?.projectLink
  const active = source && link?.projectId === p.id
  const canUpdate =
    active &&
    !step.versionId &&
    step.pinnedId === link.versionId &&
    saved &&
    placements.some((item) => item.link.versionId !== saved)
  const origin = parent.name + (step.versionId ? ' ' + versionLabel(parent, step.versionId) : '')
  const useLabel = 'Use ' + versionLabel(p, saved || undefined) + ' in ' + parent.name
  function adopt({ boardId, block, link }: (typeof placements)[number]) {
    if (!saved || !parent) return
    const location = { projectId: parent.id, boardId, blockId: block.id }
    const request = { kind: 'existing', projectId: p.id, versionId: saved } as const
    if (flowImpact(get().workspace, location, request)) {
      open({ kind: 'componentProject', location, expected: link, mode: 'link', adopt: saved })
      return
    }
    backToParent(
      saved,
      placements.length > 1 ? { boardId, blockId: block.id, pinnedId: link.versionId } : undefined,
    )
  }
  const adoptText = saved && (
    <span className="truncate">
      Use {versionLabel(p, saved)}
      <span> in {parent.name}</span>
    </span>
  )
  return (
    <nav className="project-return" aria-label="Subproject navigation">
      {trail.length > 1 && <Ancestors />}
      <button
        className="parent-return"
        aria-label={'Back to ' + origin}
        title={'Back to ' + origin}
        onClick={() => backToParent()}
      >
        <ArrowLeftIcon size={15} />
        <span className="truncate">{origin}</span>
      </button>
      {active && (
        <span
          className="parent-pin"
          title={origin + ' uses ' + link.projectName + ' v' + link.versionNumber + ' for ' + source.title}
        >
          {placements.length > 1 ? placements.length + ' links' : 'Uses v' + link.versionNumber}
        </span>
      )}
      <CaretRightIcon size={12} />
      <button
        className="child-links"
        title="View subprojects and parent links"
        onClick={() => open({ kind: 'projectLinks' })}
      >
        <TreeStructureIcon size={15} />
        <span className="truncate">{p.name}</span>
        <span className="subproject-kind">Subproject</span>
      </button>
      {canUpdate &&
        (placements.length === 1 ? (
          <button
            className="adopt-pin"
            aria-label={useLabel}
            title={useLabel}
            onClick={() => adopt(placements[0])}
          >
            {adoptText}
            <ArrowRightIcon size={14} />
          </button>
        ) : (
          <Menu
            label={useLabel}
            align="end"
            className="adopt-pin"
            items={placements.map((placement) => {
              const { block, boardTitle, link } = placement
              const position = positions?.get(block)
              // Only a direct visit from a component records the source layout.
              const opened = position && step.layout && block === source
              return {
                label: position ? position + ' · ' + block.title : block.title,
                info: (opened ? 'Opened here · ' : '') + boardTitle + ' · Uses v' + link.versionNumber,
                disabled: link.versionId === saved,
                onClick: () => adopt(placement),
              }
            })}
          >
            {adoptText}
            <CaretDownIcon size={14} />
          </Menu>
        ))}
    </nav>
  )
}

export function PinSummary({ boards }: { boards: Design }) {
  const pins = useMemo(() => linkedComponents(boards), [boards])
  if (!pins.length) return null
  return (
    <div className="pin-summary">
      <strong>Subproject versions</strong>
      <div>
        {pins.map(({ link, boardId, boardTitle, block }) => (
          <span
            key={boardId + '/' + block.id}
            title={boardTitle + ' · ' + block.title + ' · ' + link.versionName}
          >
            {link.projectName} v{link.versionNumber}
          </span>
        ))}
      </div>
    </div>
  )
}

export function VersionPins({ boards }: { boards: Design }) {
  const links = useMemo(() => linkedComponents(boards), [boards])
  if (!links.length) return null
  return (
    <>
      <div className="miniheading">Subprojects</div>
      {links.map(({ link, boardId, boardTitle, block }) => (
        <button
          key={boardId + '/' + block.id}
          className="nav-line history-pin"
          title={boardTitle + ' · ' + block.title + ' · ' + link.versionName}
          onClick={() => openComponentProject(block.id, 'pinned', boardId)}
        >
          <GitBranchIcon size={16} />
          <span className="truncate">
            {link.projectName} v{link.versionNumber}
          </span>
        </button>
      ))}
    </>
  )
}

function parentLinks(projects: Project[], id: string) {
  const live = [],
    history = []
  for (const parent of projects) {
    if (parent.id === id) continue
    for (const ref of projectReferences(parent)) {
      if (ref.link.projectId !== id) continue
      const version = parent.versions[ref.number - 1]
      const item = { parent, version, ...ref }
      if (version) history.push(item)
      else live.push(item)
    }
  }
  return { live, history: history.sort((a, b) => b.version.createdAt - a.version.createdAt) }
}

export function ProjectLinks() {
  const p = useApp(currentProject)
  const boards = useApp(currentBoards)
  const current = useApp(currentVersion)
  const projects = useApp((s) => s.workspace.projects)
  const readOnly = useApp(locked)
  const links = useMemo(() => linkedComponents(boards), [boards])
  const byId = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects])
  const { live, history } = useMemo(() => parentLinks(projects, p.id), [projects, p.id])
  function inbound({ parent, version, board, block, number, link }: (typeof live)[number]) {
    return (
      <button
        className="project-usage"
        key={[parent.id, number, board.id, block.id].join('/')}
        onClick={() => {
          selectProject(parent.id)
          if (version) showVersion(version.id)
          selectBoard(board.id, block.id)
        }}
      >
        <TreeStructureIcon />
        <span className="fill">
          <strong>
            {parent.name}
            {version && ' v' + number + ' · ' + version.name}
          </strong>
          <small>
            {board.title} · {block.title}
          </small>
        </span>
        <span className="project-pin-note">Uses v{link.versionNumber}</span>
        <CaretRightIcon size={14} />
      </button>
    )
  }
  return (
    <Modal title="Subprojects" onClose={close} className="project-links">
      <div className="modal-body">
        <section>
          <h3>
            {p.name} · {current ? versionLabel(p, current.id) + ' · ' + current.name : 'Working copy'}
          </h3>
          {!links.length && (
            <p>
              {current
                ? 'This version has no subprojects.'
                : 'Right-click a component and choose “Open as project” or “Link existing project” to give it an independent version history.'}
            </p>
          )}
          {links.map(({ block, link, boardId, boardTitle }) => {
            const child = byId.get(link.projectId)
            const latest = child?.versions.length ?? 0
            return (
              <div className="project-usage" key={boardId + '/' + block.id}>
                <button
                  className="fill"
                  title="Open pinned version"
                  onClick={() => openComponentProject(block.id, 'pinned', boardId)}
                >
                  <span className="sr-only">Open pinned version · </span>
                  <Part glyph={block.glyph} color={block.color} size={34} />
                  <span className="fill">
                    <strong>
                      {link.projectName} v{link.versionNumber} · {link.versionName}
                    </strong>
                    <small>
                      {boardTitle} · {block.title}
                      {child && child.name !== link.projectName && ' · Now ' + child.name}
                    </small>
                    {!readOnly && latest > link.versionNumber && (
                      <small className="newer-pin">v{latest} available</small>
                    )}
                  </span>
                </button>
                <Button
                  label={'Open project · ' + (child?.name ?? link.projectName)}
                  icon={FolderOpenIcon}
                  onClick={() => openComponentProject(block.id, 'working', boardId)}
                />
                {!readOnly && (
                  <Button
                    label={'Change project or version · ' + block.title}
                    icon={SlidersHorizontalIcon}
                    onClick={() => editComponentProject(block.id, 'link', boardId)}
                  />
                )}
              </div>
            )
          })}
        </section>
        {!!live.length && (
          <section>
            <h3>Used by</h3>
            {live.map(inbound)}
          </section>
        )}
        {!!history.length && (
          <details>
            <summary>Used in saved designs ({history.length})</summary>
            {history.map(inbound)}
          </details>
        )}
      </div>
    </Modal>
  )
}
