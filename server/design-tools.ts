import { z } from 'zod'
import { applyChanges, boardChanges } from '../src/lib/changes.ts'
import { arrange } from '../src/lib/arrange.ts'
import { imageContext, projectLinkContext } from './version-context.ts'
import {
  blockSchema,
  edgeSchema,
  id,
  maxPromptImages,
  proposalSchema,
  title,
  type Block,
  type Board,
  type Design,
  type Edge,
  type ImageAsset,
  type PartPath,
  type ProjectLink,
  type Proposal,
  type Reference,
  type Workspace,
} from '../src/lib/model.ts'

const read = z.strictObject({
  boardId: id.optional(),
  itemId: id.optional(),
  parts: z.boolean().optional(),
  overview: z.boolean().optional(),
  offset: z.int().min(0).max(100000).optional(),
})

// Titles alone also work when the same batch creates a subproject. Its
// directory of saved boards and items doesn't exist until the link is made.
const route = z.array(z.strictObject({ boardId: id.optional(), blockId: id.optional(), title })).max(64)
type Route = z.infer<typeof route>
export type DeferredRoutes = Map<string, { edgeId: string; end: 'from' | 'to'; path: Route }[]>

function pinnedBoards(workspace: Workspace, pin?: ProjectLink) {
  if (!pin) return
  const target = workspace.projects.find((project) => project.id === pin.projectId)
  const snapshot = target?.versions[pin.versionNumber - 1]
  if (snapshot?.id === pin.versionId && snapshot.name === pin.versionName) return snapshot.boards
}

export function resolveRoute(workspace: Workspace | undefined, anchor: Block | undefined, path: Route) {
  let pin = anchor?.projectLink
  const resolved: PartPath = []
  for (const { boardId, blockId, title } of path) {
    const boards = workspace && pinnedBoards(workspace, pin)
    let match: { boardId: string; block: Block } | undefined
    for (const board of boards ?? []) {
      if (boardId && boardId !== board.id) continue
      for (const block of board.blocks) {
        if (block.kind !== 'component' || (blockId && block.id !== blockId) || title !== block.title) continue
        if (match) throw new Error('Ambiguous flow part “' + title + '”. Specify boardId and blockId.')
        match = { boardId: board.id, block }
      }
    }
    if (!match) throw new Error('Flow part “' + title + '” is missing from the pinned version.')
    resolved.push({ boardId: match.boardId, blockId: match.block.id, title: match.block.title })
    pin = match.block.projectLink
  }
  return resolved
}

// A pin is a read-only directory of *component names* for routing. Never
// include child bodies, discussions, working copies or private project IDs.
export type FlowTarget = { boardId: string; itemId: string; path: PartPath }
function* flowTargets(
  workspace: Workspace,
  roots: { boardId: string; block: Block }[],
): Generator<FlowTarget> {
  const queue = roots.map(({ boardId, block }) => ({
    boardId,
    itemId: block.id,
    pin: block.projectLink,
    path: [] as PartPath,
  }))
  // Traverse breadth first and bound shared subgraphs independently of the
  // message budget, including projects that reuse one child many times.
  let remaining = 1024
  for (const { boardId, itemId, pin, path } of queue) {
    if (!pin || path.length === 64) continue
    for (const board of pinnedBoards(workspace, pin) ?? []) {
      for (const part of board.blocks) {
        if (part.kind !== 'component') continue
        const next = [...path, { boardId: board.id, blockId: part.id, title: part.title }]
        yield { boardId, itemId, path: next }
        if (--remaining === 0) return
        if (part.projectLink) queue.push({ boardId, itemId, pin: part.projectLink, path: next })
      }
    }
  }
}

// T3's structured-output transport gets one prompt, not an interactive
// read_design call. Prefer selected components and names in the request
// before the runner applies its remaining text budget.
export function flowDirectory(
  workspace: Workspace,
  boards: Design,
  activeId: string,
  refs: Reference[],
  request: string,
) {
  const active = boards.find((b) => b.id === activeId)
  if (!active) return []
  const selected = new Set(refs.map((ref) => ref.boardId + '/' + ref.blockId))
  for (const ref of refs) {
    if (!ref.edgeId) continue
    const edge = boards.find((b) => b.id === ref.boardId)?.edges.find((e) => e.id === ref.edgeId)
    if (edge) {
      selected.add(ref.boardId + '/' + edge.from)
      selected.add(ref.boardId + '/' + edge.to)
    }
  }
  const query = request.slice(0, 16000).toLowerCase()
  const roots = [active, ...boards.filter((b) => b !== active)]
    .flatMap((board) =>
      board.blocks
        .filter((b) => b.projectLink)
        .map((block) => ({
          boardId: board.id,
          block,
          rank:
            Number(selected.has(board.id + '/' + block.id)) * 4 +
            Number(query.includes(block.title.toLowerCase())) * 2 +
            Number(board === active),
        })),
    )
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 64)
  return [...flowTargets(workspace, roots)]
    .map((entry) => ({ entry, match: Number(query.includes(entry.path.at(-1)!.title.toLowerCase())) }))
    .sort((a, b) => b.match - a.match)
    .slice(0, 128)
    .map(({ entry }) => entry)
}

// Keep tool strings, arrays and objects explicit on the wire. Cross-field constraints
// that depend on the action are enforced here rather than via vendor-specific schemas.
export const itemOperation = z.strictObject({
  op: z.enum(['add_block', 'update_block', 'remove_block', 'add_edge', 'update_edge', 'remove_edge']),
  boardId: id.optional(),
  id,
  block: blockSchema
    // A proposal can edit the card. Changing the referenced project or
    // choosing a different saved version is an explicit workspace action.
    .omit({ id: true, points: true, projectLink: true, image: true })
    .extend({
      kind: z.enum(['component', 'note', 'group', 'text', 'image']),
      attachment: z
        .int()
        .min(1)
        .max(maxPromptImages)
        .describe('For a new image only. Numbered from 1 in this request.'),
      body: z.string().max(10000),
      linkedBoardId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{0,100}$/)
        .describe('Use an empty string to clear the link.'),
    })
    .partial()
    .strict()
    .optional(),
  edge: edgeSchema
    .omit({ id: true })
    .extend({ fromPart: route, toPart: route })
    .partial()
    .strict()
    .optional(),
})
const propose = z.strictObject({
  title,
  reason: z.string().trim().min(1).max(10000),
  operations: z.array(itemOperation).min(1).max(100),
})

function lookup(boards: Design, boardId: string) {
  const board = boards.find((board) => board.id === boardId)
  if (!board) throw new Error(`Canvas “${boardId}” does not exist. Use read_design with overview=true.`)
  return board
}

function readDesign(
  boards: Design,
  activeBoardId: string,
  input: z.infer<typeof read>,
  workspace?: Workspace,
) {
  const { boardId = activeBoardId, overview, itemId, offset = 0 } = input
  const index = boards.map((b) => ({
    id: b.id,
    title: b.title,
    blocks: b.blocks.length,
    edges: b.edges.length,
  }))
  const page = (start: number, count: number, total: number) =>
    start + count < total ? start + count : undefined
  if (input.parts) {
    const block = lookup(boards, boardId).blocks.find((item) => item.id === itemId)
    if (!workspace || !block?.projectLink) throw new Error('Choose an itemId linked to a saved project.')
    const parts = [...flowTargets(workspace, [{ boardId, block }])].map((entry) => entry.path)
    return {
      boardId,
      itemId,
      parts: parts.slice(offset, offset + 32),
      nextOffset: page(offset, 32, parts.length),
    }
  }
  if (overview)
    return {
      activeBoardId,
      boards: index.slice(offset, offset + 50),
      nextOffset: page(offset, 50, index.length),
    }

  const board = lookup(boards, boardId)
  if (itemId) {
    const item = [...board.blocks, ...board.edges].find((item) => item.id === itemId)
    if (!item) throw new Error(`Item “${itemId}” is missing on “${board.title}”.`)
    if (!('body' in item)) return { boardId, edge: item }
    return {
      boardId,
      block: {
        ...item,
        image: imageContext(item.image),
        projectLink: projectLinkContext(item.projectLink),
        points: undefined,
        body: item.body.slice(offset, offset + 12000),
      },
      nextOffset: page(offset, 12000, item.body.length),
    }
  }

  const end = offset + 32
  return {
    activeBoardId,
    boards: index.slice(0, 25),
    totalBoards: index.length,
    board: {
      id: board.id,
      title: board.title,
      blocks: board.blocks.slice(offset, end).map(({ points, body, ...block }) => ({
        ...block,
        image: imageContext(block.image),
        projectLink: projectLinkContext(block.projectLink),
        body: body.slice(0, 400),
        bodyLength: body.length,
      })),
      edges: board.edges.slice(
        Math.max(0, offset - board.blocks.length),
        Math.max(0, end - board.blocks.length),
      ),
    },
    nextOffset: page(offset, 32, board.blocks.length + board.edges.length),
  }
}

type BlockFields = Partial<Omit<Block, 'id' | 'projectLink' | 'image'>>
export type ItemOperation = Omit<z.infer<typeof itemOperation>, 'block'> & {
  block?: BlockFields & { attachment?: number }
}
const sizes = {
  component: [234, 96],
  group: [480, 220],
  note: [210, 154],
  text: [210, 48],
  drawing: [180, 120],
} as const

/** Fit into the first free row across three columns, or honor a supplied axis. */
function position(occupied: Block[], { x, y }: BlockFields, w: number, h: number) {
  if (x !== undefined && y !== undefined) return { x, y }
  const gap = 32
  const left = occupied.length ? Math.min(...occupied.map((b) => b.x)) : 0
  const top = occupied.length ? Math.min(...occupied.map((b) => b.y)) : 0
  if (y !== undefined) {
    let column = left
    for (const b of occupied.toSorted((a, b) => a.x - b.x)) {
      if (b.y + b.height + gap <= y || b.y >= y + h + gap) continue
      if (b.x >= column + w + gap) break
      column = Math.max(column, b.x + b.width + gap)
    }
    return { x: column, y }
  }
  const sorted = occupied.toSorted((a, b) => a.y - b.y)
  const columns = x !== undefined ? [x] : [left, left + w + gap, left + 2 * (w + gap)]
  return columns
    .map((x) => {
      let row = top
      for (const b of sorted) {
        if (b.x + b.width + gap <= x || b.x >= x + w + gap) continue
        if (b.y >= row + h + gap) break
        row = Math.max(row, b.y + b.height + gap)
      }
      return { x, y: row }
    })
    .sort((a, b) => a.y - b.y)[0]
}

// Use the same initial size bounds as the editor. An explicit width or height
// scales the other axis. Supplying both fits the image inside the requested box.
function imageSize(image: ImageAsset, { width, height }: BlockFields) {
  const { width: w, height: h } = image
  const scale =
    width || height
      ? Math.min((width ?? 10000) / w, (height ?? 10000) / h)
      : Math.min(Math.max(1, 120 / Math.max(w, h)), 644 / w, 444 / h)
  const bounded = (pixels: number) => Math.min(10000, Math.max(1, pixels * scale))
  return { width: bounded(w), height: bounded(h) }
}

function newBlock(id: string, input: BlockFields, image?: ImageAsset): Block {
  const { kind = 'component' } = input
  if (kind === 'image') {
    if (!image)
      throw new Error('Choose an image attached to this request using block.attachment, starting at 1.')
    return {
      id,
      kind,
      image,
      title: 'Image',
      body: '',
      glyph: 'display',
      color: 'slate',
      x: 0,
      y: 0,
      ...input,
      ...imageSize(image, input),
    }
  }
  if (!input.title && kind !== 'drawing') throw new Error('add_block needs a title.')
  const [width, height] = sizes[kind]
  return {
    id,
    kind,
    title: input.title ?? 'Drawing',
    color: kind === 'note' ? 'amber' : kind === 'drawing' ? 'slate' : 'blue',
    body: '',
    glyph: 'box',
    style: 'tile',
    width,
    height,
    x: 0,
    y: 0,
    ...input,
  }
}

// Both review and direct edits use the same graph semantics. Each caller
// validates its own allowed input fields before entering this shared pass.
export function editItems(
  boards: Design,
  activeBoardId: string,
  operations: ItemOperation[],
  workspace?: Workspace,
  deferred?: DeferredRoutes,
  images?: readonly ImageAsset[],
): Map<string, { original: Board; draft: Board }> {
  const drafts = new Map<
    string,
    {
      original: Board
      draft: Board
      touched: Set<string>
      removed: Set<string>
      automatic: Map<Block, BlockFields>
    }
  >()
  for (const { op, id, boardId = activeBoardId, block, edge } of operations) {
    if (!drafts.has(boardId)) {
      const original = lookup(boards, boardId)
      drafts.set(boardId, {
        original,
        // Edits replace individual items. Keep untouched cards and potentially
        // large strokes shared with the immutable snapshot.
        draft: { ...original, blocks: [...original.blocks], edges: [...original.edges] },
        touched: new Set(),
        removed: new Set(),
        automatic: new Map(),
      })
    }
    const { draft, touched, removed, automatic } = drafts.get(boardId)!
    if (touched.has(id)) throw new Error(`Use only one operation on “${id}” per canvas.`)
    touched.add(id)
    const isBlock = op.endsWith('_block')
    const patch = isBlock ? block : edge
    if ((isBlock ? edge : block) || (op.startsWith('remove') ? patch : !patch || !Object.keys(patch).length))
      throw new Error(
        `Unexpected or missing fields for ${op}. Use block for blocks, edge for edges, neither for removals.`,
      )

    const index = draft.blocks.findIndex((b) => b.id === id)
    const link = draft.edges.findIndex((e) => e.id === id)
    if (op.startsWith('add')) {
      if (index >= 0 || link >= 0) throw new Error(`Item “${id}” already exists.`)
    } else if ((isBlock ? index : link) < 0) throw new Error(`No such ${isBlock ? 'block' : 'edge'} “${id}”.`)

    if (block) {
      if (op === 'update_block' && block.kind && block.kind !== draft.blocks[index].kind)
        throw new Error('An update cannot change the block kind.')
      // An index is meaningful only during this request. Neither the ID nor
      // the metadata of a stored asset can be supplied by the model.
      const { attachment, ...fields } = block
      if (attachment !== undefined && (op !== 'add_block' || fields.kind !== 'image'))
        throw new Error('Use block.attachment only when adding an image.')
      const next =
        op === 'add_block'
          ? newBlock(id, fields, attachment !== undefined ? images?.[attachment - 1] : undefined)
          : { ...draft.blocks[index], ...fields }
      if (op === 'update_block' && next.image && (fields.width || fields.height))
        Object.assign(next, imageSize(next.image, fields))
      if (block.points && next.kind !== 'drawing') throw new Error('Only drawings can have points.')
      if (op === 'add_block' && next.kind === 'drawing' && !next.points)
        throw new Error('A new drawing needs at least two normalized points.')
      if (next.linkedBoardId === '') delete next.linkedBoardId
      if (op === 'add_block') {
        draft.blocks.push(next)
        if (fields.x === undefined || fields.y === undefined) automatic.set(next, fields)
      } else draft.blocks[index] = next
    } else if (edge) {
      const { fromPart, toPart, ...fields } = edge
      const prior = draft.edges[link]
      if (!prior && (!fields.from || !fields.to)) throw new Error('add_edge needs from and to block IDs.')
      const next: Edge = { ...(prior ?? { id, label: '', from: fields.from!, to: fields.to! }), ...fields }
      const reversed = prior && prior.from === next.to && prior.to === next.from
      for (const end of ['from', 'to'] as const) {
        const key = `${end}Part` as const
        const path = end === 'from' ? fromPart : toPart
        if (path === undefined && prior?.[end] === next[end]) continue
        delete next[key]
        if (path?.length) {
          const pending = deferred?.get(boardId + '/' + next[end])
          if (pending) pending.push({ edgeId: id, end, path })
          else
            next[key] = resolveRoute(
              workspace,
              draft.blocks.find((b) => b.id === next[end]),
              path,
            )
        } else if (path === undefined && reversed) {
          const other = prior[end === 'from' ? 'toPart' : 'fromPart']
          if (other) next[key] = other
        }
      }
      if (prior) draft.edges[link] = next
      else draft.edges.push(next)
    } else if (isBlock) {
      draft.blocks.splice(index, 1)
      removed.add(id)
    } else draft.edges.splice(link, 1)
  }
  for (const { draft, touched, removed, automatic } of drafts.values()) {
    // Cascade only unchanged edges. An explicit rewire survives a removal in either order.
    draft.edges = draft.edges.filter((e) => touched.has(e.id) || (!removed.has(e.from) && !removed.has(e.to)))
    // A first sketch can use the complete graph. An existing drawing or
    // any explicit axis is a constraint, so keep the user's layout intact.
    if (
      automatic.size === draft.blocks.length &&
      automatic.size > 1 &&
      [...automatic.values()].every(
        (f) => f.x === undefined && f.y === undefined && f.kind !== 'group' && f.kind !== 'drawing',
      )
    ) {
      const layout = arrange(draft.blocks, draft.edges, 'flow')
      for (const n of draft.blocks) Object.assign(n, layout.get(n.id))
      continue
    }
    // Reserve explicit positions first, even for blocks added later in the batch.
    const occupied = draft.blocks.filter((b) => !automatic.has(b))
    for (const [block, fields] of automatic) {
      Object.assign(block, position(occupied, fields, block.width, block.height))
      occupied.push(block)
    }
  }
  return drafts
}

function makeProposal(
  boards: Design,
  activeBoardId: string,
  input: z.infer<typeof propose>,
  workspace?: Workspace,
  images?: readonly ImageAsset[],
): Proposal {
  const drafts = editItems(boards, activeBoardId, input.operations, workspace, undefined, images)
  const changes = [...drafts.values()].flatMap(({ original, draft }) => boardChanges(original, draft))
  if (!changes.length) throw new Error('The operations do not change the design.')
  if (changes.length > 500 || JSON.stringify(changes).length > 1_000_000)
    throw new Error('This proposal is too large. Split it into smaller edits.')
  applyChanges(boards, changes)
  return proposalSchema.parse({ title: input.title, reason: input.reason, status: 'pending', changes })
}

export function tool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  run: (value: z.infer<T>) => unknown,
) {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    // T3 rejects regular expressions in provider schemas. Local parsing
    // still enforces the full ID constraints before accepting any action.
    override: ({ jsonSchema }) => {
      delete jsonSchema.pattern
    },
  })
  return {
    name,
    description,
    inputSchema,
    async call(input: unknown) {
      const result = schema.safeParse(input)
      if (!result.success) {
        const issue = result.error.issues[0]
        throw new Error(`Invalid ${issue.path.join('.') || 'arguments'}. ${issue.message}`)
      }
      return JSON.stringify(run(result.data))
    },
  }
}

export function readTool(snapshot: Design, activeBoardId: string, workspace?: Workspace) {
  return tool(
    'read_design',
    'Read the turn-start design. Defaults to the active canvas with a board index. Set overview=true for the full index, boardId to inspect a canvas, itemId for a full item body or itemId and parts=true for pinned flow paths. Supply returned nextOffset as offset for more. Drawing points omitted.',
    read,
    (args) => readDesign(snapshot, activeBoardId, args, workspace),
  )
}

export function designTools(
  boards: Design,
  activeBoardId: string,
  onProposal: (proposal: Proposal) => void,
  workspace?: Workspace,
  images?: readonly ImageAsset[],
) {
  const snapshot = structuredClone(boards)
  return [
    readTool(snapshot, activeBoardId, workspace),
    tool(
      'propose_changes',
      'Submit one pending design proposal for user review. Replaces this turn’s last valid proposal, always based on the original snapshot. Each operation has an id (unique per canvas, choose new IDs for additions), optional boardId, and block OR edge fields for add/update. Blocks need title on add. Edges need from and to block IDs. Omit coordinates for automatic placement. Removing a block removes attached edges. Use one operation per item.',
      propose,
      (args) => {
        const proposal = makeProposal(snapshot, activeBoardId, args, workspace, images)
        onProposal(proposal)
        return { status: 'pending', changes: proposal.changes.length }
      },
    ),
  ]
}
