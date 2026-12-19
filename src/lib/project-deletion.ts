import { flowResolver } from './flow-parts.ts'
import type { Board, Project, Workspace } from './model.ts'
import { indexProjects } from './project-integrity.ts'

type DeletionReference = {
  projectId: string
  name: string
  working: boolean
  saved: string[]
  flowEnds: number
}

// A workspace can contain many versions unrelated to this deletion. Only
// allocate replacement arrays along paths that actually change.
function mapChanged<T>(items: T[], visit: (item: T, index: number) => T): T[] {
  let result = items
  for (let i = 0; i < items.length; i++) {
    const next = visit(items[i], i)
    if (next === items[i]) continue
    if (result === items) result = items.slice()
    result[i] = next
  }
  return result
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

// Preview and commit use the same transformation. The caller supplies an
// empty replacement project when the owner deletes the last one.
export function planProjectDeletion(workspace: Workspace, projectId: string) {
  const original = indexProjects(workspace)
  if (!original.has(projectId)) throw new Error('This project is no longer available.')
  const keepPath = flowResolver(original, projectId)
  const projects: Project[] = []
  const references: DeletionReference[] = []
  for (const project of workspace.projects) {
    if (project.id === projectId) continue
    let flowEnds = 0
    function detach(design: Board[]) {
      return mapChanged(design, (board) => {
        const nextBlocks = mapChanged(board.blocks, (block) => {
          if (block.projectLink?.projectId !== projectId) return block
          const { projectLink, ...rest } = block
          return rest
        })
        if (!board.edges.some((e) => e.fromPart || e.toPart))
          return nextBlocks === board.blocks ? board : { ...board, blocks: nextBlocks }
        const pins = new Map(board.blocks.map((b) => [b.id, b.projectLink]))
        const edges = mapChanged(board.edges, (edge) => {
          if (!edge.fromPart && !edge.toPart) return edge
          let next = edge
          for (const end of ['from', 'to'] as const) {
            const key = `${end}Part` as const
            const path = edge[key]
            if (!path) continue
            const kept = keepPath(pins.get(edge[end]), path)
            if (kept === path) continue
            flowEnds++
            if (next === edge) next = { ...edge }
            if (kept) next[key] = kept
            else delete next[key]
          }
          return next
        })
        return nextBlocks === board.blocks && edges === board.edges
          ? board
          : { ...board, blocks: nextBlocks, edges }
      })
    }
    const boards = detach(project.boards)
    const saved: string[] = []
    const versions = mapChanged(project.versions, (version, i) => {
      const next = detach(version.boards)
      if (next === version.boards) return version
      saved.push('v' + (i + 1) + ' · ' + version.name)
      return { ...version, boards: next }
    })
    const working = boards !== project.boards
    if (working || saved.length) {
      projects.push({ ...project, boards, versions })
      references.push({ projectId: project.id, name: project.name, working, saved, flowEnds })
    } else projects.push(project)
  }
  references.sort((a, b) => compare(a.name, b.name) || compare(a.projectId, b.projectId))
  return { projects, references }
}
