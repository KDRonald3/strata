import {
  designSchema,
  proposalSchema,
  type Block,
  type Board,
  type Change,
  type Design,
  type Edge,
  type ProjectLink,
} from './model.ts'
import { connectionPath } from './context.ts'
import { checkGraph } from './portable.ts'
import { same } from './project-integrity.ts'

export type ChangeSummary = {
  label: string
  action: 'added' | 'removed' | 'edited'
  detail: string
  boardId: string
  id: string
}

type Delta<T> = { before: T | null; after: T | null }

function fields<T extends object>(before: T, after: T) {
  if (before === after) return []
  const keys = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof T)[])
  return [...keys].filter((key) => !same(before[key], after[key]))
}

export function pinLabel(pin: ProjectLink) {
  return pin.projectName + ' v' + pin.versionNumber
}

function pinChange(before?: ProjectLink, after?: ProjectLink) {
  if (!before) return 'Linked ' + pinLabel(after!)
  if (!after) return 'Unlinked ' + pinLabel(before)
  if (before.projectId !== after.projectId)
    return 'Switched project · ' + pinLabel(before) + ' → ' + pinLabel(after)
  if (before.projectName !== after.projectName) return pinLabel(before) + ' → ' + pinLabel(after)
  return pinLabel(before) + ' → v' + after.versionNumber
}

function conflict(message: string): never {
  throw new Error(`${message} Ask for an updated proposal against the current design.`)
}

function mergeItem<T extends Block | Edge>(items: Map<string, T>, { before, after }: Delta<T>) {
  if (!before && after) {
    if (items.has(after.id)) conflict(`An item with ID “${after.id}” already exists.`)
    items.set(after.id, after)
    return
  }
  if (!before || (after && after.id !== before.id)) throw new Error('Invalid change to an item ID.')
  const current = items.get(before.id)
  const name = ('title' in before ? before.title : before.label) || before.id
  if (!current) conflict(`“${name}” was removed.`)
  if (!after) {
    if (fields(before, current).length) conflict(`“${name}” was edited after this removal was proposed.`)
    items.delete(before.id)
    return
  }

  // An outer component and its chosen internal part identify one endpoint.
  // Never combine a concurrent rewire with a path from a different component.
  if ('from' in before && 'from' in after && 'from' in current) {
    for (const side of ['from', 'to'] as const) {
      const path = `${side}Part` as const
      if (!before[path] && !after[path] && !current[path]) continue
      const matches = (a: Edge, b: Edge) => a[side] === b[side] && same(a[path], b[path])
      if (!matches(before, after) && !matches(current, before) && !matches(current, after))
        conflict(
          `The ${side === 'to' ? 'destination' : 'source'} of “${before.label || 'this flow'}” has changed.`,
        )
    }
  }

  // Merge fields independently, so e.g. a drag survives someone else's text edit.
  for (const key of fields(before, after)) {
    if (!same(current[key], before[key]) && !same(current[key], after[key])) {
      const label = String(key) === 'projectLink' ? 'linked project version' : String(key)
      conflict(`The ${label} of “${name}” has changed.`)
    }
    if (key in after) current[key] = after[key]
    else delete current[key]
  }
}

/** All-or-nothing three-way merge. Only private copies of the graph and proposal are modified. */
export function applyChanges(boards: Design, changes: Change[]): Design {
  const source = designSchema.safeParse(boards)
  if (!source.success) throw new Error('The current canvas data is invalid.')
  checkGraph(source.data)
  if (Array.isArray(changes) && !changes.length) return source.data
  const patch = proposalSchema.shape.changes.safeParse(changes)
  if (!patch.success) throw new Error('The proposed changes are invalid or too large.')
  const indexes = new Map(
    source.data.map((board) => [
      board.id,
      {
        blocks: new Map(board.blocks.map((b) => [b.id, b])),
        edges: new Map(board.edges.map((e) => [e.id, e])),
        touched: new Set<string>(),
      },
    ]),
  )
  for (const change of patch.data) {
    const index = indexes.get(change.boardId)
    if (!index) conflict('A canvas in this proposal was removed.')
    const target = change.before ?? change.after
    if (!target) throw new Error('A change has no item.')
    if (index.touched.has(target.id)) throw new Error('A proposal can only change an item once.')
    index.touched.add(target.id)
    if (change.kind === 'block') mergeItem(index.blocks, change)
    else mergeItem(index.edges, change)
  }
  // Allow the same patch to assign the component pin and wire a flow, in
  // either order. An old proposal must never land on an unrelated project.
  for (const change of patch.data) {
    if (change.kind !== 'edge' || !change.after) continue
    const blocks = indexes.get(change.boardId)!.blocks
    for (const side of ['from', 'to'] as const) {
      const expected = change[`${side}Pin`]
      if (expected && !same(blocks.get(change.after[side])?.projectLink, expected))
        conflict('The linked project version for this flow has changed.')
    }
  }
  for (const board of source.data) {
    const { blocks, edges } = indexes.get(board.id)!
    board.blocks = [...blocks.values()]
    board.edges = [...edges.values()]
  }
  checkGraph(source.data)
  const result = designSchema.safeParse(source.data)
  if (!result.success) throw new Error('This change would exceed the canvas size limit.')
  return result.data
}

function deltas<T extends { id: string }>(before: T[], after: T[]): Delta<T>[] {
  const previous = new Map(before.map((item) => [item.id, item]))
  const changes: Delta<T>[] = []
  for (const item of after) {
    const old = previous.get(item.id) ?? null
    if (!old || fields(old, item).length) changes.push({ before: old, after: item })
    previous.delete(item.id)
  }
  for (const item of previous.values()) changes.push({ before: item, after: null })
  return changes
}

export function boardChanges(before: Board, after: Board): Change[] {
  const boardId = before.id
  let blocks: Map<string, Block> | undefined
  const changes = [
    ...deltas(before.blocks, after.blocks).map((d) => ({ kind: 'block' as const, boardId, ...d })),
    ...deltas(before.edges, after.edges).map((d) => {
      const change: Extract<Change, { kind: 'edge' }> = { kind: 'edge', boardId, ...d }
      for (const side of ['from', 'to'] as const) {
        const path = `${side}Part` as const
        if (!d.after || (!d.after[path] && !d.before?.[path])) continue
        if (d.before?.[side] === d.after[side] && same(d.before[path], d.after[path])) continue
        blocks ??= new Map(after.blocks.map((b) => [b.id, b]))
        const pin = blocks.get(d.after[side])?.projectLink
        if (pin) change[`${side}Pin`] = pin
      }
      return change
    }),
  ]
  return structuredClone(changes)
}

function blockSummary(before: Block | null, after: Block | null) {
  const block = (after ?? before)!
  if (!before || !after) {
    const kind = {
      component: 'Component',
      group: 'Group',
      note: 'Note',
      text: 'Text',
      drawing: 'Drawing',
      image: 'Image',
    }[block.kind]
    const detail = block.projectLink ? kind + ' · ' + pinLabel(block.projectLink) : kind
    return { label: block.title, detail }
  }
  const keys = new Set(fields(before, after))
  const details: string[] = []
  if (keys.has('projectLink')) details.push(pinChange(before.projectLink, after.projectLink))
  if (keys.has('title')) details.push(`Renamed from “${before.title}”`)
  if (keys.has('body')) details.push('Updated text')
  if (keys.has('x') || keys.has('y'))
    details.push(`Moved to (${Math.round(after.x)}, ${Math.round(after.y)})`)
  if (keys.has('width') || keys.has('height'))
    details.push(`Resized to ${Math.round(after.width)} × ${Math.round(after.height)}`)
  if (keys.has('color')) details.push(`${before.color} → ${after.color}`)
  if (keys.has('glyph')) details.push(`Changed icon to ${after.glyph}`)
  if (keys.has('linkedBoardId'))
    details.push(after.linkedBoardId ? 'Updated canvas link' : 'Removed canvas link')
  if (keys.has('style') || keys.has('kind')) details.push('Changed appearance')
  if (keys.has('points')) details.push('Redrew stroke')
  if (keys.has('image')) details.push('Updated image')
  return { label: block.title, detail: details.join(' · ') || 'Updated item' }
}

export function describeChanges(boards: Design, changes: Change[]): ChangeSummary[] {
  const names = new Map<string, string>()
  const key = (board: string, id: string) => board + '/' + id
  for (const board of boards)
    for (const block of board.blocks) names.set(key(board.id, block.id), block.title)
  for (const change of changes) {
    if (change.kind !== 'block') continue
    const block = change.after ?? change.before
    if (block) names.set(key(change.boardId, block.id), block.title)
  }

  const summaries: ChangeSummary[] = []
  for (const change of changes) {
    const { boardId, before, after } = change
    const item = after ?? before
    if (!item) continue
    const action = !before ? 'added' : !after ? 'removed' : 'edited'
    const base = { id: item.id, boardId, action } as const
    if (change.kind === 'block') {
      summaries.push({ ...base, ...blockSummary(change.before, change.after) })
      continue
    }
    const edge = (change.after ?? change.before)!
    const name = (id: string) => names.get(key(boardId, id)) ?? id
    const ends = (e: Edge) => connectionPath(e, name(e.from), name(e.to), '–')
    const label = edge.label || ends(edge)
    const details = [edge.label ? ends(edge) : 'Connection']
    if (change.before && change.after) {
      const keys = new Set(fields(change.before, change.after))
      if (keys.has('label'))
        details.push(change.before.label ? `Previously “${change.before.label}”` : 'Added label')
      if (keys.has('from') || keys.has('to') || keys.has('fromPart') || keys.has('toPart')) {
        const previous = ends(change.before)
        details.push(previous === ends(edge) ? 'Switched endpoint' : `Previously ${previous}`)
      }
      if (keys.has('fromSide') || keys.has('toSide') || keys.has('path')) details.push('Rerouted')
      if (keys.has('arrow') || keys.has('dashed') || keys.has('color')) details.push('Updated style')
    }
    summaries.push({ ...base, label, detail: details.join(' · ') })
  }
  return summaries
}

export function designDiff(before: Design, after: Design): ChangeSummary[] {
  const old = new Map(before.map((board) => [board.id, board]))
  const summaries: ChangeSummary[] = []
  const items: Change[] = []
  function counts({ blocks, edges }: Board) {
    return ` · ${blocks.length} ${blocks.length === 1 ? 'item' : 'items'}, ${edges.length} ${edges.length === 1 ? 'connection' : 'connections'}`
  }
  function boardChange(board: Board, action: ChangeSummary['action'], detail: string) {
    summaries.push({ label: board.title, action, detail, boardId: board.id, id: board.id })
  }
  for (const board of after) {
    const previous = old.get(board.id)
    if (!previous) boardChange(board, 'added', 'New canvas' + counts(board))
    else {
      if (previous.title !== board.title)
        boardChange(board, 'edited', `Canvas renamed from “${previous.title}”`)
      items.push(...boardChanges(previous, board))
    }
    old.delete(board.id)
  }
  for (const board of old.values()) boardChange(board, 'removed', 'Removed canvas' + counts(board))
  return [...summaries, ...describeChanges(after, items)]
}
