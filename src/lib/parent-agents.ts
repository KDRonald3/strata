import type { Project, Workspace } from './model.ts'
import { projectTree } from './project-tree.ts'
import type { ProjectConnection, RemoteBinding } from './remote.ts'
import { sameTarget } from './target.ts'

export type ParentLink = {
  boardId: string
  boardTitle: string
  blockId: string
  title: string
  versionId: string
  versionNumber: number
}

type Location = {
  relation: 'same' | 'parent' | 'child' | 'ancestor' | 'descendant' | 'sibling' | 'related'
  distance: number
  links: ParentLink[]
}
export type ParentAgent = Location & {
  projectId: string
  projectName: string
  threadId: string
  title: string
  updatedAt: number
  binding: RemoteBinding
}

export function sameThread(a: RemoteBinding, b: RemoteBinding) {
  return a.threadId === b.threadId && a.environmentId === b.environmentId
}

// Use the same live links as the switcher. Iterative breadth-first walks
// handle deep projects and shared branches without enumerating every path.
export function linkedProjects(workspace: Workspace, source: string) {
  const { nodes } = projectTree(workspace.projects)
  const start = nodes.get(source)
  if (!start) return []
  function distances(direction?: 'up' | 'down') {
    const seen = new Map([[source, 0]])
    for (const [id, distance] of seen) {
      const node = nodes.get(id)!
      const visit = (next: string) => {
        if (!seen.has(next)) seen.set(next, distance + 1)
      }
      if (direction !== 'down') node.parents.forEach(visit)
      if (direction !== 'up') node.children.forEach((_, id) => visit(id))
    }
    return seen
  }
  const up = distances('up'),
    down = distances('down')
  const result: (Location & { project: Project })[] = []
  for (const [id, hops] of distances()) {
    if (id === source) continue
    const { project, parents } = nodes.get(id)!
    const distance = up.get(id) ?? down.get(id) ?? hops
    const relation = up.has(id)
      ? distance === 1
        ? 'parent'
        : 'ancestor'
      : down.has(id)
        ? distance === 1
          ? 'child'
          : 'descendant'
        : [...parents].some((p) => start.parents.has(p))
          ? 'sibling'
          : 'related'
    // Only the recipient's own components can be references in its canvas.
    const links: ParentLink[] = []
    if (up.has(id))
      for (const board of project.boards) {
        for (const block of board.blocks) {
          const pin = block.projectLink
          if (block.kind !== 'component' || !pin || up.get(pin.projectId) !== distance - 1) continue
          links.push({
            boardId: board.id,
            boardTitle: board.title,
            blockId: block.id,
            title: block.title,
            versionId: pin.versionId,
            versionNumber: pin.versionNumber,
          })
        }
      }
    result.push({ project, relation, distance, links })
  }
  result.push({ project: start.project, relation: 'same', distance: 0, links: [] })
  return result
}

export function currentParents(workspace: Workspace, childId: string) {
  return linkedProjects(workspace, childId).filter((p) => p.relation === 'parent')
}

// A discussion is one destination even when several components reference it.
export function parentAgents(
  projects: ReturnType<typeof linkedProjects>,
  connections: Record<string, ProjectConnection>,
  source?: RemoteBinding,
) {
  const agents: ParentAgent[] = []
  for (const { project, ...location } of projects) {
    const config = connections[project.id]
    if (!config) continue
    for (const thread of project.threads) {
      const binding = config.bindings[thread.id]
      if (thread.archived || !binding || binding.readOnly || (source && sameThread(source, binding))) continue
      agents.push({
        projectId: project.id,
        projectName: project.name,
        threadId: thread.id,
        title: thread.title,
        updatedAt: thread.updatedAt,
        binding,
        ...location,
      })
    }
  }
  return agents.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function sameParentAgent(a: ParentAgent, b: Pick<ParentAgent, 'projectId' | 'threadId' | 'binding'>) {
  return (
    a.projectId === b.projectId &&
    a.threadId === b.threadId &&
    sameThread(a.binding, b.binding) &&
    sameTarget(a.binding, b.binding) &&
    a.binding.worktreePath === b.binding.worktreePath
  )
}
