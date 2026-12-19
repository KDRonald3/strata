import { z } from 'zod'
import { blockSchema, boardSchema, id, type Board, type Workspace } from './model.ts'
import { checkGraph } from './portable.ts'
import { addsProjectLinks, assertProjectLinks, same } from './project-integrity.ts'

const position = blockSchema.pick({ id: true, x: true, y: true }).strict()
export const boardUpdateSchema = z.union([
  boardSchema.strict(),
  z.strictObject({ id, positions: z.array(position).min(1).max(5000) }),
])
export type BoardUpdate = z.infer<typeof boardUpdateSchema>

// Apply one validated update at its existing location, retaining every other
// reference. The server and a live viewer must reconstruct the same revision.
export function replaceBoard(
  workspace: Workspace,
  projectId: string,
  update: BoardUpdate,
  options?: { recovering: true },
) {
  const i = workspace.projects.findIndex((p) => p.id === projectId)
  const project = workspace.projects[i]
  if (!project) throw new Error('Project not found.')
  const j = project.boards.findIndex((b) => b.id === update.id)
  if (j < 0) throw new Error('Canvas not found.')
  const previous = project.boards[j]
  let board: Board
  if ('positions' in update) {
    const moves = new Map(update.positions.map((p) => [p.id, p]))
    if (moves.size !== update.positions.length) throw new Error('Duplicate move.')
    const blocks = previous.blocks.map((block) => {
      const move = moves.get(block.id)
      if (!move) return block
      moves.delete(block.id)
      return { ...block, x: move.x, y: move.y }
    })
    if (moves.size) throw new Error('Block not found.')
    board = { ...previous, blocks }
  } else board = update
  const boards = project.boards.with(j, board)
  // A move cannot add or remove nodes or change any links.
  if (!('positions' in update)) checkGraph(boards)
  const projects = workspace.projects.with(i, { ...project, boards })
  const next = { ...workspace, projects }
  if (!options?.recovering && !('positions' in update) && addsProjectLinks(previous, board))
    assertProjectLinks(next)
  return { workspace: next, board, previous }
}

export function sameExcept<T extends object>(before: T, after: T, ...fields: (keyof T)[]) {
  const keys = Object.keys({ ...before, ...after }) as (keyof T)[]
  return keys.every((key) => fields.includes(key) || before[key] === after[key])
}

// Keep the ordinary save for small diagrams. A dense graph, long note or pen
// stroke can otherwise make a single nudge upload hundreds of kilobytes.
function compactMove(before: Board, next: Board): BoardUpdate {
  if (
    !sameExcept(before, next, 'blocks') ||
    before.blocks.length !== next.blocks.length ||
    (before.blocks.length + before.edges.length < 32 &&
      before.blocks.every((b) => b.body.length < 4096 && (b.points?.length ?? 0) < 512))
  )
    return next
  const positions: z.infer<typeof position>[] = []
  for (const [i, block] of next.blocks.entries()) {
    const old = before.blocks[i]
    if (old === block) continue
    if (!sameExcept(old, block, 'x', 'y')) return next
    positions.push({ id: block.id, x: block.x, y: block.y })
  }
  return positions.length ? { id: next.id, positions } : next
}

// Immer retains references to everything a canvas edit left alone. A different
// history, chat, ordering, or second changed canvas requires a full save.
function changedBoard(saved: Workspace | undefined, next: Workspace) {
  if (!saved || !sameExcept(saved, next, 'projects') || saved.projects.length !== next.projects.length) return
  let edit: { projectId: string; before: Board; board: Board } | undefined
  for (const [i, project] of next.projects.entries()) {
    const old = saved.projects[i]
    if (old === project) continue
    if (!sameExcept(old, project, 'boards') || old.boards.length !== project.boards.length) return
    for (const [j, board] of project.boards.entries()) {
      const before = old.boards[j]
      if (before === board) continue
      if (edit || before.id !== board.id) return
      edit = { projectId: project.id, before, board }
    }
  }
  return edit
}

export function boardEdit(saved: Workspace | undefined, next: Workspace) {
  const edit = changedBoard(saved, next)
  if (edit) return { projectId: edit.projectId, board: edit.board }
}

export function boardSave(saved: Workspace | undefined, next: Workspace) {
  const edit = changedBoard(saved, next)
  if (edit) return { projectId: edit.projectId, board: compactMove(edit.before, edit.board) }
}

// Only these board fields contribute to projectEntries and embeddingDocuments.
// A move, resize or style change needn't rescan a long discussion history.
export function sameBoardSearchContent(before: Board, after: Board) {
  return (
    before.title === after.title &&
    before.blocks.length === after.blocks.length &&
    before.edges.length === after.edges.length &&
    before.blocks.every((a, i) => {
      const b = after.blocks[i]
      return (
        a.id === b.id &&
        a.kind === b.kind &&
        a.title === b.title &&
        a.body === b.body &&
        same(a.projectLink, b.projectLink)
      )
    }) &&
    before.edges.every((a, i) => {
      const b = after.edges[i]
      return (
        a.id === b.id &&
        a.from === b.from &&
        a.to === b.to &&
        a.label === b.label &&
        a.arrow === b.arrow &&
        same(a.fromPart, b.fromPart) &&
        same(a.toPart, b.toPart)
      )
    })
  )
}
