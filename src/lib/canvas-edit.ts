import { createHash } from 'node:crypto'
import { boardChanges, designDiff } from './changes.ts'
import { internalDesign, internalDetail, linkedComponents } from './component-projects.ts'
import { maxRequestBytes } from './limits.ts'
import {
  designSchema,
  projectSchema,
  proposalSchema,
  uid,
  versionSchema,
  type Block,
  type Board,
  type CanvasReceipt,
  type Change,
  type Design,
  type Edge,
  type Project,
  type Workspace,
} from './model.ts'
import { assertWorkspaceFits, checkGraph } from './portable.ts'
import { assertProjectLinks, same } from './project-integrity.ts'

type EditInfo = {
  title: string
  reason: string
  saveVersion?: { name: string; note: string }
}
type BoardEdit = {
  id: string
  title?: { before: string; after: string }
  changes: Change[]
  routedEnds?: string
}

// Internal run journal only. Never send this patch to T3 or store it in a
// discussion. Replaying the same finished run must use the same minted IDs.
export type CanvasEdit = {
  projectId: string
  baseVersionId: string | null
  title: string
  reason: string
  added: Board[]
  removed: { id: string; digest: string }[]
  boards: BoardEdit[]
  created: Project[]
  saveVersion?: { id: string; name: string; note: string; source: string; count: number }
}

function digest(boards: Design) {
  // Parse into schema order, so JSON round trips and drag-generated objects
  // with different key ordering guard the same design.
  return createHash('sha256')
    .update(JSON.stringify(designSchema.parse(boards)))
    .digest('hex')
}

// A pin switch may have had no routed edges at turn start. A user can add
// one before the turn finishes, and an unrelated child may reuse the same
// IDs. Guard just those endpoints, leaving labels and geometry mergeable.
function routedEnds(board: Board, changes: Change[]) {
  const anchors = new Set<string>()
  for (const change of changes)
    if (
      change.kind === 'block' &&
      change.before?.projectLink &&
      !same(change.before.projectLink, change.after?.projectLink)
    )
      anchors.add(change.before.id)
  if (!anchors.size) return
  const hash = createHash('sha256')
  for (const edge of board.edges)
    for (const end of ['from', 'to'] as const) {
      const path = edge[`${end}Part`]
      if (path && anchors.has(edge[end]))
        hash.update(
          JSON.stringify([edge.id, end, edge[end], path.map((p) => [p.boardId, p.blockId, p.title])]),
        )
    }
  return hash.digest('hex')
}

function current(workspace: Workspace, id: string) {
  const project = workspace.projects.find((p) => p.id === id)
  if (!project) throw new Error('The project for this edit is no longer available.')
  return project
}

function validated(boards: Design) {
  const result = designSchema.safeParse(boards)
  if (!result.success || !same(result.data, boards))
    throw new Error('The edit would leave an invalid design or exceed a canvas limit.')
  checkGraph(boards)
}

// Rebuild the initial canvas from the source and the optional list of parts.
// The exterior can move without changing the internal design. A concurrent
// change to its responsibility or a copied detail still invalidates the edit.
function matchesParent(child: Project, parent: Project, original: Project) {
  const [home] = child.boards
  if (!child.interior) return false
  return linkedComponents(parent.boards).some(({ link, block, boardId }) => {
    if (link.projectId !== child.id || block.color !== child.color) return false
    if (block.title !== child.interior?.title || block.body !== child.interior.body) return false
    const include = child.boards.length > 1 || home.id === block.linkedBoardId
    const seed = internalDesign(
      parent,
      boardId,
      block,
      home.id,
      include,
      child.interior.parts,
      child.interior.example,
    )
    if (!same(seed.interior, child.interior) || (seed.home && !same(home, seed.home))) return false
    const details = seed.home ? child.boards.slice(1) : child.boards
    const pending = new Set(seed.detailId ? [seed.detailId] : [])
    let next = 0
    for (const id of pending) {
      const copy = details[next++]
      const board = parent.boards.find((b) => b.id === id)
      if (!copy || copy.id !== id || !board || copy.title !== board.title || !same(copy.edges, board.edges))
        return false
      if (copy.blocks.length !== board.blocks.length) return false
      // Link operations run in order. A pin in a detail canvas might be
      // switched either before or after the copy in this same batch.
      const prior = original.boards.find((b) => b.id === id)
      const pins = new Map(prior?.blocks.map((b) => [b.id, b.projectLink]))
      for (const [index, item] of board.blocks.entries()) {
        const copied = copy.blocks[index]
        const projectLink = copied.projectLink
        if (!same(projectLink, item.projectLink) && !same(projectLink, pins.get(item.id))) return false
        const expected = internalDetail({ ...item, projectLink }, id, boardId, child.interior)
        if (!same(copied, expected)) return false
        if (expected.linkedBoardId) pending.add(expected.linkedBoardId)
      }
    }
    return pending.size === details.length
  })
}

// Only changeProjectLink can create a project. Its first version is the
// independent internal design, with one empty local discussion.
function newChild(input: Project, parent: Project, original: Project) {
  const child = projectSchema.parse(input)
  const [version] = child.versions
  const [thread] = child.threads
  const [home] = child.boards
  if (
    !same(child, input) ||
    child.sample ||
    child.versions.length !== 1 ||
    version.parentId !== null ||
    version.proposalSource ||
    version.name !== 'Initial design' ||
    version.id !== child.baseVersionId ||
    !same(version.boards, child.boards) ||
    child.threads.length !== 1 ||
    thread.title !== 'New thread' ||
    thread.createdAt !== thread.updatedAt ||
    thread.messages.length ||
    thread.boardId !== home.id ||
    thread.agent ||
    thread.archived ||
    thread.canvasAccess ||
    !matchesParent(child, parent, original)
  )
    throw new Error('A new subproject must start with its internal design, one version and an empty thread.')
  checkGraph(child.boards)
  return child
}

function checkOrder(before: { id: string }[], after: { id: string }[]) {
  const positions = new Map(before.map(({ id }, i) => [id, i]))
  let last = -1
  for (const item of after) {
    const index = positions.get(item.id) ?? before.length
    if (index < last) throw new Error('Canvas edits must preserve the order of existing items.')
    last = index
  }
}

export function buildCanvasEdit(
  before: Workspace,
  after: Workspace,
  projectId: string,
  info: EditInfo,
): CanvasEdit {
  const original = current(before, projectId)
  const target = current(after, projectId)
  const ids = new Set(before.projects.map((p) => p.id))
  const kept = after.projects.filter((p) => ids.has(p.id))
  if (
    before.schema !== after.schema ||
    kept.length !== before.projects.length ||
    kept.some((p, i) => !same(before.projects[i], p === target ? { ...p, boards: original.boards } : p))
  )
    throw new Error('A canvas edit can only change the working copy of its own project.')

  validated(target.boards)
  assertProjectLinks(after, before)
  const created = after.projects.filter((p) => !ids.has(p.id)).map((p) => newChild(p, target, original))
  const edit: CanvasEdit = {
    ...proposalSchema.pick({ title: true, reason: true }).parse(info),
    projectId,
    baseVersionId: original.baseVersionId,
    added: [],
    removed: [],
    boards: [],
    created,
  }
  checkOrder(original.boards, target.boards)
  const remaining = new Map(original.boards.map((b) => [b.id, b]))
  let count = 0
  for (const board of target.boards) {
    const previous = remaining.get(board.id)
    if (!previous) {
      edit.added.push(structuredClone(board))
      count++
      continue
    }
    remaining.delete(board.id)
    if (previous === board) continue
    checkOrder(previous.blocks, board.blocks)
    checkOrder(previous.edges, board.edges)
    const changes = boardChanges(previous, board)
    const title = previous.title === board.title ? undefined : { before: previous.title, after: board.title }
    if (title || changes.length)
      edit.boards.push({ id: board.id, title, changes, routedEnds: routedEnds(previous, changes) })
    count += changes.length + Number(!!title)
  }
  for (const board of remaining.values()) edit.removed.push({ id: board.id, digest: digest([board]) })
  count += edit.removed.length
  if (info.saveVersion) {
    edit.saveVersion = {
      ...versionSchema.pick({ name: true, note: true }).parse(info.saveVersion),
      id: uid(),
      source: digest(original.boards),
      count: original.versions.length,
    }
  }
  if (!count && !edit.saveVersion) throw new Error('The requested edit does not change this design.')
  if (count > 500 || Buffer.byteLength(JSON.stringify(edit)) > maxRequestBytes)
    throw new Error('This edit is too large. Split it into smaller changes.')
  assertWorkspaceFits(after, 'Applying these canvas edits')
  return edit
}

function conflict(subject: string): never {
  throw new Error(
    '“' + subject + '” changed while the agent was working. Check the latest design and try again.',
  )
}

function mergeItems<T extends Block | Edge>(items: T[], changes: { before: T | null; after: T | null }[]) {
  if (!changes.length) return items
  const index = new Map(items.map((item) => [item.id, item]))
  for (const { before, after } of changes) {
    if (!before) {
      if (!after || index.has(after.id)) conflict(after?.id ?? 'Canvas item')
      index.set(after.id, after)
      continue
    }
    const item = index.get(before.id)
    const name = ('title' in before ? before.title : before.label) || before.id
    if (!item || ('kind' in before && (!('kind' in item) || item.kind !== before.kind))) conflict(name)
    if (!after) {
      if (!same(item, before)) conflict(name)
      index.delete(before.id)
      continue
    }
    if ('from' in before && 'from' in after && 'from' in item) {
      // The external anchor and the path inside it are one endpoint. A
      // concurrent rewire must never redirect an agent's internal target.
      for (const end of ['from', 'to'] as const) {
        const key = `${end}Part` as const
        if (before[end] !== after[end] && !same(item[key], before[key])) conflict(name)
        if (!same(before[key], after[key]) && item[end] !== before[end]) conflict(name)
      }
    }
    // A drag may land while the agent is changing a description. Compare
    // only the edited fields, treating a version pin as one indivisible value.
    const next = { ...item }
    for (const key of Object.keys({ ...before, ...after }) as (keyof T)[]) {
      if (same(before[key], after[key])) continue
      if (!same(before[key], item[key])) conflict(name)
      if (after[key] === undefined) delete next[key]
      else next[key] = after[key]
    }
    index.set(before.id, next)
  }
  return [...index.values()]
}

function applyBoards(boards: Design, edit: CanvasEdit): Design {
  const index = new Map(boards.map((b) => [b.id, b]))
  for (const removal of edit.removed) {
    const board = index.get(removal.id)
    if (!board || digest([board]) !== removal.digest) conflict(board?.title ?? removal.id)
    index.delete(removal.id)
  }
  for (const board of edit.added) {
    if (index.has(board.id)) conflict(board.title)
    index.set(board.id, board)
  }
  for (const { id, title, changes, routedEnds: guard } of edit.boards) {
    const board = index.get(id)
    if (!board || (title && title.before !== board.title)) conflict(board?.title ?? id)
    if (guard && routedEnds(board, changes) !== guard) conflict(board.title)
    const merged = {
      ...board,
      title: title?.after ?? board.title,
      blocks: mergeItems(
        board.blocks,
        changes.filter((change) => change.kind === 'block'),
      ),
      edges: mergeItems(
        board.edges,
        changes.filter((change) => change.kind === 'edge'),
      ),
    }
    for (const change of changes) {
      if (change.kind !== 'edge' || !change.after) continue
      for (const end of ['from', 'to'] as const) {
        const expected = change[`${end}Pin`]
        if (!expected) continue
        const anchor = merged.blocks.find((b) => b.id === change.after![end])
        if (!same(anchor?.projectLink, expected)) conflict(anchor?.title ?? change.after[end])
      }
    }
    index.set(id, merged)
  }
  const result = [...index.values()]
  // Validate the final graph in one pass. Interdependent additions, removals
  // and link changes need not be valid halfway through the edit.
  validated(result)
  return result
}

export function applyCanvasEdit(
  workspace: Workspace,
  projectId: string,
  edit: CanvasEdit,
  finishedAt: number,
): { workspace: Workspace; receipt: CanvasReceipt } {
  const project = current(workspace, projectId)
  if (edit.projectId !== projectId) throw new Error('This edit belongs to a different project.')
  if (project.baseVersionId !== edit.baseVersionId) conflict(project.name + ' base version')
  const save = edit.saveVersion
  if (save && (project.versions.length !== save.count || digest(project.boards) !== save.source))
    throw new Error('The design changed while the agent was working. Review it before saving a version.')
  const boards = applyBoards(project.boards, edit)
  const target = { ...project, boards }
  for (const child of edit.created) if (!matchesParent(child, target, project)) conflict(child.name)
  if (save) {
    const { id, name, note } = save
    if (project.versions.some((v) => v.id === id)) conflict(name)
    target.versions = [
      ...project.versions,
      { id, name, note, parentId: project.baseVersionId, createdAt: finishedAt, boards },
    ]
    target.baseVersionId = save.id
  }
  const projects = [...edit.created, ...workspace.projects.map((p) => (p === project ? target : p))]
  const next = { ...workspace, projects }
  assertProjectLinks(next, workspace)
  const receipt: CanvasReceipt = {
    title: edit.title,
    reason: edit.reason,
    status: 'applied',
    changes: designDiff(project.boards, boards),
    ...(save && { versionId: save.id }),
  }
  assertWorkspaceFits(next, 'Saving these canvas edits')
  return { workspace: next, receipt }
}
