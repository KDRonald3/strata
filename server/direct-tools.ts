import { z } from 'zod'
import { type CanvasEdit, buildCanvasEdit } from '../src/lib/canvas-edit.ts'
import { changeProjectLink, componentAt, type ProjectChoice } from '../src/lib/component-projects.ts'
import { contains, expandedIds } from '../src/lib/geometry.ts'
import { maxRequestBytes } from '../src/lib/limits.ts'
import {
  blockSchema,
  id,
  title,
  uid,
  versionSchema,
  type Block,
  type Board,
  type ImageAsset,
  type Workspace,
} from '../src/lib/model.ts'
import { tidyPositions } from '../src/lib/tidy.ts'
import {
  editItems,
  itemOperation,
  readTool,
  resolveRoute,
  tool,
  type DeferredRoutes,
  type ItemOperation,
} from './design-tools.ts'
import type { DesignTool } from './runner.ts'

// Use ordinary arrays on the wire. T3 accepts the same shape for every point
// and local validation converts each pair to the editor's normalized tuple.
const points = z
  .array(
    z
      .array(z.number().min(0).max(1))
      .length(2)
      .transform(([x, y]): [number, number] => [x, y]),
  )
  .min(2)
  .max(30000)
  .refine(
    (pairs) => pairs.some(([x, y]) => x !== pairs[0][0] || y !== pairs[0][1]),
    'A stroke needs two distinct points.',
  )
const operation = itemOperation.extend({
  op: z.enum([
    ...itemOperation.shape.op.options,
    'add_canvas',
    'rename_canvas',
    'remove_canvas',
    'move',
    'duplicate',
    'arrange',
    'create_subproject',
    'link_project',
    'unlink_project',
    'save_version',
  ]),
  id: id.optional(),
  block: itemOperation.shape.block
    .unwrap()
    .extend({
      kind: blockSchema.shape.kind.optional(),
      body: blockSchema.shape.body.optional(),
      points: points.optional(),
    })
    .optional(),
  title: title.optional(),
  layout: z.enum(['flow', 'grid']).optional(),
  ids: z.array(id).min(1).max(5000).optional(),
  dx: z.number().min(-2e6).max(2e6).optional(),
  dy: z.number().min(-2e6).max(2e6).optional(),
  toBoardId: id.optional(),
  projectId: id.optional(),
  projectName: title.optional(),
  versionNumber: z.int().positive().optional(),
  includeCanvas: z.boolean().optional(),
  parts: z.string().max(6000).optional(),
  useExample: z.boolean().optional(),
  name: title.optional(),
  note: versionSchema.shape.note.optional(),
})
const batch = z.strictObject({
  title,
  reason: z.string().trim().min(1).max(10000),
  operations: z.array(operation).min(1).max(100),
})
type Operation = z.infer<typeof operation>

// One small, flat schema keeps the provider output portable. Check each
// action's mutually exclusive fields before touching the draft.
function only(action: Operation, ...fields: (keyof Operation)[]) {
  const allowed = new Set<string>(['op', ...fields])
  for (const key of Object.keys(action))
    if (!allowed.has(key)) throw new Error('Unexpected ' + key + ' for ' + action.op + '.')
}

// Move a frame as one selection. Copy whole items locally so a long note
// or stroke is never reconstructed from the model's abbreviated context.
function transformSelection(
  boards: Board[],
  active: string,
  action: Operation,
  allowed: ReadonlySet<string>,
) {
  const copy = action.op === 'duplicate'
  const offset = copy ? 28 : 0
  const { boardId = active, ids, dx = offset, dy = offset, toBoardId = boardId } = action
  if (!copy && !dx && !dy) throw new Error('move needs a nonzero dx or dy.')
  const source = boards.find((b) => b.id === boardId)
  const index = boards.findIndex((b) => b.id === toBoardId)
  if (!source || index < 0) throw new Error('Select a source and destination canvas in this project.')
  const wanted = new Set(ids)
  if (
    !ids ||
    wanted.size !== ids.length ||
    source.blocks.filter((b) => wanted.has(b.id)).length !== ids.length
  )
    throw new Error('Choose distinct block IDs on the source canvas.')
  const selection = expandedIds(ids, source.blocks)
  const translate = (b: Block) => ({ ...b, x: b.x + dx, y: b.y + dy })
  if (!copy) {
    const blocks = source.blocks.map((b) => (selection.has(b.id) ? translate(b) : b))
    boards[index] = { ...source, blocks }
    return 0
  }
  const target = boards[index]
  const internal = source.edges.filter((e) => selection.has(e.from) && selection.has(e.to))
  if (target.blocks.length + selection.size > 5000 || target.edges.length + internal.length > 10000)
    throw new Error('The copied selection would exceed the canvas limit.')
  const copies = new Map<string, string>()
  const blocks = source.blocks
    .filter((b) => selection.has(b.id))
    .map((b) => {
      if (b.projectLink && !allowed.has(b.projectLink.projectId))
        throw new Error('The copied component references a project outside this request.')
      const id = uid()
      copies.set(b.id, id)
      return { ...translate(b), id }
    })
  const edges = internal.map((e) => ({
    ...e,
    id: uid(),
    from: copies.get(e.from)!,
    to: copies.get(e.to)!,
  }))
  boards[index] = { ...target, blocks: target.blocks.concat(blocks), edges: target.edges.concat(edges) }
  return Buffer.byteLength(JSON.stringify({ blocks, edges }))
}

function arrangeBoard(board: Board, action: Operation) {
  const { ids, layout } = action
  if (!layout) throw new Error('arrange needs layout flow or grid.')
  const wanted = ids && new Set(ids)
  const selected = board.blocks.filter((b) =>
    wanted ? wanted.has(b.id) : b.kind !== 'group' && b.kind !== 'drawing',
  )
  if (selected.length < 2 || (ids && ids.length !== selected.length))
    throw new Error('Choose at least two distinct items on the same canvas to arrange.')
  // An unscoped layout tidies each frame independently. An explicit selection
  // follows the editor's exact frame and overlap checks.
  const frames = wanted
    ? []
    : board.blocks.filter((b) => b.kind === 'group').sort((a, b) => a.width * a.height - b.width * b.height)
  const groups = new Map<string | undefined, Block[]>()
  for (const block of selected) {
    const key = frames.find((f) => contains(f, block))?.id
    const group = groups.get(key)
    if (group) group.push(block)
    else groups.set(key, [block])
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const positions = tidyPositions(board, group, layout)
    for (const block of group) Object.assign(block, positions.get(block.id))
  }
}

function linkChoice(workspace: Workspace, action: Operation, allowed: ReadonlySet<string>): ProjectChoice {
  if (action.op === 'unlink_project') {
    only(action, 'boardId', 'id')
    return { kind: 'unlink' }
  }
  if (action.op === 'create_subproject') {
    only(action, 'boardId', 'id', 'name', 'includeCanvas', 'parts', 'useExample')
    if (!action.name) throw new Error('create_subproject needs a name.')
    return {
      kind: 'create',
      name: action.name,
      includeCanvas: action.includeCanvas ?? true,
      parts: action.parts,
      useExample: action.useExample,
    }
  }
  only(action, 'boardId', 'id', 'projectId', 'projectName', 'versionNumber')
  const { projectName, projectId, versionNumber } = action
  if (!!projectId === !!projectName || !versionNumber)
    throw new Error('link_project needs a projectId or unique projectName and its saved versionNumber.')
  // Resolve names against the whole workspace before checking scope. In a
  // restored copy an identically named project can refer to another history.
  const matches = workspace.projects.filter((p) =>
    projectId ? p.id === projectId : p.name.toLowerCase() === projectName?.toLowerCase(),
  )
  if (matches.length !== 1 || !allowed.has(matches[0].id))
    throw new Error('Choose a unique saved project in this request by name or projectId.')
  const target = matches[0]
  const version = target.versions[versionNumber - 1]
  if (!version) throw new Error('Choose a saved version of that project. A working copy cannot be linked.')
  return { kind: 'existing', projectId: target.id, versionId: version.id }
}

function compile(
  workspace: Workspace,
  projectId: string,
  active: string,
  input: z.infer<typeof batch>,
  allowed: Set<string>,
  images?: readonly ImageAsset[],
) {
  const source = workspace.projects.find((p) => p.id === projectId)!
  let boards = [...source.boards]
  const canvasActions = new Set<string>()
  const removed = new Set<string>()
  const items: ItemOperation[] = []
  const transforms: Operation[] = []
  const layouts: Operation[] = []
  const links: Operation[] = []
  let saveVersion: { name: string; note: string } | undefined
  for (const action of input.operations) {
    const { op, id, boardId, title, block, edge } = action
    switch (op) {
      case 'add_canvas':
      case 'rename_canvas':
      case 'remove_canvas': {
        if (op === 'remove_canvas') only(action, 'boardId')
        else only(action, 'boardId', 'title')
        if (!boardId) throw new Error(op + ' needs a boardId.')
        if (canvasActions.has(boardId)) throw new Error('Use just one canvas operation per boardId.')
        canvasActions.add(boardId)
        const index = boards.findIndex((b) => b.id === boardId)
        if (op !== 'add_canvas' && index < 0) throw new Error('The target canvas does not exist.')
        if (op === 'remove_canvas') {
          removed.add(boardId)
          boards.splice(index, 1)
        } else if (!title) throw new Error(op + ' needs a title.')
        else if (op === 'add_canvas') {
          if (index >= 0) throw new Error('This canvas already exists.')
          boards.push({ id: boardId, title, blocks: [], edges: [] })
        } else boards[index] = { ...boards[index], title }
        break
      }
      case 'move':
      case 'duplicate':
        if (op === 'move') only(action, 'boardId', 'ids', 'dx', 'dy')
        else only(action, 'boardId', 'ids', 'dx', 'dy', 'toBoardId')
        transforms.push(action)
        break
      case 'arrange':
        only(action, 'boardId', 'layout', 'ids')
        layouts.push(action)
        break
      case 'create_subproject':
      case 'link_project':
      case 'unlink_project':
        links.push(action)
        break
      case 'save_version':
        only(action, 'name', 'note')
        if (!action.name || saveVersion) throw new Error('Use a single save_version with a name.')
        saveVersion = { name: action.name, note: action.note ?? '' }
        break
      default:
        only(action, 'boardId', 'id', 'block', 'edge')
        if (!id) throw new Error(op + ' needs an item ID.')
        items.push({ op, boardId, id, block, edge })
    }
  }
  // Match deleteBoard in the editor. An explicit edit below can retarget
  // one of these links to a canvas added in this same batch.
  if (removed.size) {
    const lostLink = (block: Block) => block.linkedBoardId && removed.has(block.linkedBoardId)
    boards = boards.map((board) => {
      if (!board.blocks.some(lostLink)) return board
      const blocks = board.blocks.map((block) => {
        if (!lostLink(block)) return block
        const { linkedBoardId, ...rest } = block
        return rest
      })
      return { ...board, blocks }
    })
  }

  // An edge can target a child created or switched in this very batch. Wait
  // to resolve that end until the new pin exists, even if the edge came first.
  const deferred: DeferredRoutes = new Map(links.map((a) => [(a.boardId ?? active) + '/' + a.id, []]))
  if (items.length) {
    const drafts = editItems(boards, active, items, workspace, deferred, images)
    boards = boards.map((board) => drafts.get(board.id)?.draft ?? board)
  }
  let createdBytes = 0
  for (const action of transforms) {
    createdBytes += transformSelection(boards, active, action, allowed)
    if (createdBytes > maxRequestBytes) throw new Error('The copied selection exceeds the workspace limit.')
  }
  for (const action of layouts) {
    const index = boards.findIndex((b) => b.id === (action.boardId ?? active))
    if (index < 0) throw new Error('Cannot arrange a missing canvas.')
    const board = boards[index]
    boards[index] = { ...board, blocks: board.blocks.map((block) => ({ ...block })) }
    arrangeBoard(boards[index], action)
  }
  // buildCanvasEdit validates the final graph and computes the journal once,
  // including any canvas links introduced or removed by this batch.
  let result: Workspace = {
    ...workspace,
    projects: workspace.projects.map((p) => (p.id === projectId ? { ...p, boards } : p)),
  }
  const changed = new Set<string>()
  for (const action of links) {
    const { boardId = active, id: blockId } = action
    if (!blockId) throw new Error(action.op + ' needs a component ID.')
    const key = boardId + '/' + blockId
    if (changed.has(key)) throw new Error('Only one link operation is allowed per component.')
    changed.add(key)
    const location = { projectId, boardId, blockId }
    const parent = result.projects.find((p) => p.id === projectId)!
    const block = componentAt(parent.boards, location)
    if (!block) throw new Error('Choose an existing component to link.')
    const choice = linkChoice(result, action, allowed)
    const next = changeProjectLink(result, location, block.projectLink, choice)
    result = next.workspace
    const routes = deferred.get(key)!
    if (routes.length) {
      const updated = result.projects.find((p) => p.id === projectId)!
      const target = updated.boards.find((board) => board.id === boardId)!
      const anchor = componentAt(updated.boards, location)
      const edges = target.edges.slice()
      for (const { edgeId, end, path } of routes) {
        const at = edges.findIndex((edge) => edge.id === edgeId)
        if (at < 0 || edges[at][end] !== blockId) throw new Error('The flow endpoint no longer exists.')
        edges[at] = { ...edges[at], [end + 'Part']: resolveRoute(result, anchor, path) }
      }
      const boards = updated.boards.map((board) => (board === target ? { ...board, edges } : board))
      result = { ...result, projects: result.projects.map((p) => (p === updated ? { ...p, boards } : p)) }
    }
    if (choice.kind === 'create' && next.link) {
      allowed.add(next.link.projectId)
      // Copying a large detail diagram repeatedly must stop before assembling
      // an unbounded intermediate workspace. The final edit has its own limits.
      const created = result.projects.find((p) => p.id === next.link!.projectId)
      createdBytes += Buffer.byteLength(JSON.stringify(created))
      if (createdBytes > maxRequestBytes)
        throw new Error('The copied subprojects exceed the workspace limit.')
    }
  }
  return buildCanvasEdit(workspace, result, projectId, {
    title: input.title,
    reason: input.reason,
    saveVersion,
  })
}

export function directTools(
  workspace: Workspace,
  projectId: string,
  boardId: string,
  onEdit: (edit: CanvasEdit) => void,
  allowedProjectIds?: ReadonlySet<string>,
  images?: readonly ImageAsset[],
): DesignTool[] {
  const active = workspace.projects.find((p) => p.id === projectId)
  if (!active?.boards.some((b) => b.id === boardId)) throw new Error('Select an existing project and canvas.')
  // Revisions on the server are immutable. Copy only the active design for
  // the turn, without cloning unrelated threads or saved designs.
  const boards = structuredClone(active.boards)
  const allowed = new Set(allowedProjectIds ?? workspace.projects.map((p) => p.id))
  const start = {
    ...workspace,
    projects: workspace.projects.map((p) => (p === active ? { ...p, boards } : p)),
  }
  return [
    readTool(boards, boardId, start),
    tool(
      'propose_changes',
      'Direct edit. Return one complete batch for automatic save in the current project on success. Canvas operations use boardId and title except removals. Block and edge operations use id and optional boardId. Use block.points for normalized drawing pairs. Move or duplicate selections using ids, dx, dy and optional toBoardId for copies. Arrange after item edits, then create, switch or unlink subprojects on component ids. create_subproject takes name and optional internal parts like "Parser -> Validator, Validator -> Executor". link_project requires projectId or unique projectName and a saved versionNumber. Add save_version with name and optional note only on explicit request.',
      batch,
      (input) => {
        const edit = compile(start, projectId, boardId, input, new Set(allowed), images)
        onEdit(edit)
        return { status: 'validated', operations: input.operations.length }
      },
    ),
  ]
}
