import { z } from 'zod'
import { id, type Workspace, type Project } from './model.ts'
import { componentAt, type ComponentLocation } from './component-projects.ts'

const step = z.object({
  projectId: id,
  boardId: id,
  blockId: id,
  childId: id,
  pinnedId: id.optional(),
  threadId: id.optional(),
  versionId: id.optional(),
  compare: id.nullish(),
  history: z.boolean().optional(),
  left: z.boolean().optional(),
  layout: z.enum(['canvas', 'split']).optional(),
})
export type ProjectStep = z.infer<typeof step>
const pathSchema = z.object({
  format: z.literal(2).optional(),
  id,
  versionId: id.optional(),
  trail: z.array(step),
})
const storageKey = 'strata.projectPath'

// A missing baseline means a clean snapshot. Only an explicit null compares
// against the working copy. A removed baseline must never select it implicitly.
export function comparisonSource(project: Project, versionId?: string, compare?: string | null) {
  if (!versionId || compare === undefined || compare === versionId) return
  if (compare === null || project.versions.some((v) => v.id === compare)) return compare
}

export function projectStepSource(parent: Project, frame: ProjectStep) {
  const boards = frame.versionId
    ? parent.versions.find((v) => v.id === frame.versionId)?.boards
    : parent.boards
  if (!boards) return
  return componentAt(boards, frame)
}

// A shared project can have several parents. Keep the path chosen in this
// tab separate from the global last-open project and from the design itself.
export function rememberPath(projectId: string, versionId: string | undefined, trail: ProjectStep[]) {
  try {
    if (trail.length)
      sessionStorage.setItem(storageKey, JSON.stringify({ format: 2, id: projectId, versionId, trail }))
    else sessionStorage.removeItem(storageKey)
  } catch {
    // Navigation still works when tab storage is disabled.
  }
}

export function initialPath(workspace: Workspace, project: Project) {
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (raw) {
      const saved = pathSchema.parse(JSON.parse(raw))
      if (saved.id === project.id && saved.trail.length <= workspace.projects.length) {
        const byId = new Map(workspace.projects.map((p) => [p.id, p]))
        let childId = project.id
        for (const frame of saved.trail.toReversed()) {
          const source = byId.get(frame.projectId)
          if (
            !source ||
            frame.childId !== childId ||
            projectStepSource(source, frame)?.projectLink?.projectId !== childId
          )
            throw new Error('The project path has changed.')
          // Legacy tabs stored the working copy as "draft", a valid saved ID.
          if (!saved.format && frame.compare === 'draft' && !source.versions.some((v) => v.id === 'draft'))
            frame.compare = null
          if (comparisonSource(source, frame.versionId, frame.compare) === undefined) delete frame.compare
          childId = source.id
        }
        return {
          projectTrail: saved.trail,
          versionId: project.versions.find((v) => v.id === saved.versionId)?.id,
        }
      }
    }
  } catch {
    /* The selected route may have been removed in another window. */
  }
  return { projectTrail: defaultPath(workspace, project.id) }
}

export function workingPath(workspace: Workspace, path: ComponentLocation[]) {
  const byId = new Map(workspace.projects.map((p) => [p.id, p]))
  return path.map((part, i) => {
    const parent = byId.get(part.projectId)
    const link = parent && componentAt(parent.boards, part)?.projectLink
    const id = link?.projectId
    if (!id || !byId.has(id) || (path[i + 1] && path[i + 1].projectId !== id))
      throw new Error('The subproject moved. Open the project menu again.')
    return { ...part, childId: id, pinnedId: link.versionId }
  })
}

// Search and the first visit after a reload may enter a project outside
// the switcher. Pick a deterministic live parent rather than a saved snapshot.
export function defaultPath(workspace: Workspace, childId: string): ProjectStep[] {
  if (workspace.projects.length < 2) return []
  const parents = new Map<string, ProjectStep>()
  for (const p of workspace.projects)
    for (const b of p.boards)
      for (const block of b.blocks) {
        const child = block.projectLink?.projectId
        if (child && !parents.has(child))
          parents.set(child, {
            projectId: p.id,
            boardId: b.id,
            blockId: block.id,
            childId: child,
            pinnedId: block.projectLink?.versionId,
          })
      }
  const trail: ProjectStep[] = []
  let parent = parents.get(childId)
  while (parent && trail.length < workspace.projects.length) {
    trail.push(parent)
    parent = parents.get(parent.projectId)
  }
  return trail.reverse()
}

// Remote edits can remove a link while a child is open, or turn a top-level
// project into a child. Keep the selected branch if it still exists. Preserve
// its original pinnedId so a change in another tab needs an explicit review.
export function reconcilePath(workspace: Workspace, projectId: string, trail: ProjectStep[]) {
  const byId = new Map(workspace.projects.map((p) => [p.id, p]))
  let childId = projectId
  let keepFrom = trail.length
  while (keepFrom > 0) {
    const frame = trail[keepFrom - 1]
    const parent = byId.get(frame.projectId)
    if (
      !parent ||
      frame.childId !== childId ||
      projectStepSource(parent, frame)?.projectLink?.projectId !== childId
    )
      break
    keepFrom--
    childId = frame.projectId
  }
  const ancestors = defaultPath(workspace, childId)
  return !keepFrom && !ancestors.length ? trail : ancestors.concat(trail.slice(keepFrom))
}
