import type { Block, Board, Edge, PartPath, Project, ProjectLink, Version, Workspace } from './model.ts'

export function flowEndpoint(title: string, path?: PartPath) {
  return path ? [title, ...path.map((step) => step.title)].join(' › ') : title
}

const ends = ['from', 'to'] as const
const hasPart = (edge: Edge) => edge.fromPart || edge.toPart

// Build indexes only for snapshots actually visited by this operation. A
// second flow into the same kernel reuses the first lookup, even in history.
export function flowResolver(projects: ReadonlyMap<string, Project>, stopAtProject?: string) {
  const boards = new Map<Version, Map<string, Board>>()
  const blocks = new Map<Board, Map<string, Block>>()
  function lookup(link: ProjectLink, step: PartPath[number]) {
    const version = projects.get(link.projectId)?.versions[link.versionNumber - 1]
    if (version?.id !== link.versionId || version.name !== link.versionName) return
    let canvases = boards.get(version)
    if (!canvases) boards.set(version, (canvases = new Map(version.boards.map((b) => [b.id, b]))))
    const board = canvases.get(step.boardId)
    if (!board) return
    let parts = blocks.get(board)
    if (!parts) blocks.set(board, (parts = new Map(board.blocks.map((b) => [b.id, b]))))
    const block = parts.get(step.blockId)
    if (block?.kind === 'component') return block
  }

  // A different project may reuse every canvas and component ID in the
  // original. Compare both chains of pins before carrying a flow forward.
  return (link: ProjectLink | undefined, path: PartPath, previous?: ProjectLink) => {
    if (!path.length) return
    let result = path
    for (const [index, step] of path.entries()) {
      if (!link) return
      // On deletion keep the path up to the last surviving component.
      if (link.projectId === stopAtProject) return index ? result.slice(0, index) : undefined
      const part = lookup(link, step)
      if (!part) return
      if (previous) {
        if (previous.projectId !== link.projectId) return
        const old = lookup(previous, step)
        if (!old) return
        previous = old.projectLink
        if (index + 1 < path.length && !previous) return
      }
      if (step.title !== part.title) {
        if (result === path) result = path.slice()
        result[index] = { ...step, title: part.title }
      }
      link = part.projectLink
    }
    return result
  }
}

export function resolvePartPath(workspace: Workspace, link: ProjectLink | undefined, path: PartPath) {
  return flowResolver(new Map(workspace.projects.map((p) => [p.id, p])))(link, path)
}

export function flowValidator(projects: ReadonlyMap<string, Project>) {
  const resolve = flowResolver(projects)
  return (board: Board) => {
    if (!board.edges.some(hasPart)) return
    const blocks = new Map(board.blocks.map((b) => [b.id, b]))
    for (const edge of board.edges) {
      for (const end of ends) {
        const path = edge[`${end}Part`]
        if (!path) continue
        const block = blocks.get(edge[end])
        if (block?.kind !== 'component' || resolve(block.projectLink, path) !== path) {
          const name = flowEndpoint(block?.title ?? edge[end], path)
          throw new Error(
            `The flow to “${name}” on “${board.title}” needs a matching part in the pinned project version.`,
          )
        }
      }
    }
  }
}

export function countFlowResets(
  workspace: Workspace,
  board: Board,
  blockId: string,
  link?: ProjectLink,
  onReset?: (path: PartPath) => void,
) {
  const prior = board.blocks.find((b) => b.id === blockId)?.projectLink
  if (!prior || !board.edges.some(hasPart)) return 0
  const resolve = flowResolver(new Map(workspace.projects.map((p) => [p.id, p])))
  let count = 0
  for (const edge of board.edges) {
    for (const end of ends) {
      const path = edge[`${end}Part`]
      if (edge[end] !== blockId || !path || resolve(link, path, prior)) continue
      onReset?.(path)
      count++
      break
    }
  }
  return count
}

// Only reconcile inherited paths. A newly chosen endpoint is validated
// against the resulting design, even when the same edit also changes a pin.
export function reconcileFlowParts(workspace: Workspace, previous: Board, next: Board): Board {
  if (!next.edges.some(hasPart)) return next
  const resolve = flowResolver(new Map(workspace.projects.map((p) => [p.id, p])))
  const prior = new Map(previous.blocks.map((b) => [b.id, b.projectLink]))
  const pins = new Map(next.blocks.map((b) => [b.id, b.projectLink]))
  const oldEdges = new Map(previous.edges.map((e) => [e.id, e]))
  let edges = next.edges
  for (const [i, edge] of next.edges.entries()) {
    const old = oldEdges.get(edge.id)
    if (!old) continue
    for (const end of ends) {
      const key = `${end}Part` as const
      const path = edge[key]
      const before = old[key]
      if (!path || !before || old[end] !== edge[end]) continue
      const previousPin = prior.get(edge[end])
      const pin = pins.get(edge[end])
      if (!previousPin || previousPin === pin) continue
      if (
        path !== before &&
        (path.length !== before.length ||
          path.some((part, at) => part.boardId !== before[at].boardId || part.blockId !== before[at].blockId))
      )
        continue
      const result = resolve(pin, path, previousPin)
      if (result === path) continue
      if (edges === next.edges) edges = next.edges.slice()
      if (edges[i] === edge) edges[i] = { ...edge }
      if (result) edges[i][key] = result
      else delete edges[i][key]
    }
  }
  return edges === next.edges ? next : { ...next, edges }
}
