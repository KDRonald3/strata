import { flowValidator } from './flow-parts.ts'
import type { Board, Project, Workspace } from './model.ts'

// Optional fields set to undefined disappear on a round trip through JSON.
// Object key order also differs between edited drafts and parsed server data.
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]))
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  return (
    Object.keys(left).every((key) => same(left[key], right[key])) &&
    Object.keys(right).every((key) => Object.hasOwn(left, key) || right[key] === undefined)
  )
}

// Only working and saved canvases establish links. A proposal may still
// remember a previously linked project after the owner has unlinked it.
export function* projectReferences(parent: Project) {
  for (let index = -1; index < parent.versions.length; index++) {
    const boards = index < 0 ? parent.boards : parent.versions[index].boards
    for (const board of boards)
      for (const block of board.blocks)
        if (block.projectLink) yield { board, block, link: block.projectLink, number: index + 1 }
  }
}

// A renamed target keeps its ID. Version numbers always describe a position
// in the target's own history, not its current base or its newest version.
export function indexProjects(workspace: Workspace) {
  const projects = new Map(workspace.projects.map((p) => [p.id, p]))
  if (projects.size !== workspace.projects.length) throw new Error('Every project needs a unique ID.')
  return projects
}

const selfLink = 'A component cannot link to its own project.'

export function projectLinkIssue(
  workspace: Workspace,
  sourceProjectId: string,
  targetProjectId: string,
): string | undefined {
  if (sourceProjectId === targetProjectId) return selfLink
  const projects = indexProjects(workspace)
  const source = projects.get(sourceProjectId)
  const target = projects.get(targetProjectId)
  if (!source || !target) return 'This project is no longer available.'
  const seen = new Set([target.id])
  const waiting = [target]
  while (waiting.length) {
    const next = waiting.pop()!
    for (const { link } of projectReferences(next)) {
      if (link.projectId === sourceProjectId)
        return `“${target.name}” already depends on “${source.name}”. Linking it here would create a cycle.`
      if (seen.has(link.projectId)) continue
      seen.add(link.projectId)
      const child = projects.get(link.projectId)
      if (child) waiting.push(child)
    }
  }
}

// Version references point to immutable snapshots, but project navigation
// also opens working copies. Keep dependencies acyclic across saved and live
// designs so restoring a version cannot create a cycle or lock two histories
// against deletion. Walk iteratively to support deeply nested imports.
export function assertProjectLinks(workspace: Workspace, previous?: Workspace): void {
  const projects = indexProjects(workspace)
  if (previous) {
    for (const old of previous.projects) {
      const current = projects.get(old.id)
      if (!current || current.versions === old.versions) continue
      for (const [index, version] of old.versions.entries()) {
        if (!same(version, current.versions[index]))
          throw new Error(
            `“${old.name}” v${index + 1} is a saved version. Save a new version instead of changing its history.`,
          )
      }
    }
  }

  const edges = new Map<string, Set<string>>()
  const incoming = new Map<string, number>()
  const validateFlows = flowValidator(projects)
  for (const parent of projects.values()) {
    const children = new Set<string>()
    for (const { block, link, number } of projectReferences(parent)) {
      if (block.kind !== 'component') throw new Error('Only a component can link to a project.')
      if (parent.id === link.projectId) throw new Error(selfLink)
      const child = projects.get(link.projectId)
      const version = child?.versions[link.versionNumber - 1]
      if (!version || version.id !== link.versionId || version.name !== link.versionName) {
        const location = number ? `v${number}` : 'working copy'
        throw new Error(
          `“${block.title}” in “${parent.name}” ${location} needs “${link.projectName}” v${link.versionNumber}. That project or version is missing or changed.`,
        )
      }
      if (children.has(link.projectId)) continue
      children.add(link.projectId)
      incoming.set(link.projectId, (incoming.get(link.projectId) ?? 0) + 1)
    }
    for (const board of parent.boards) validateFlows(board)
    for (const version of parent.versions) for (const board of version.boards) validateFlows(board)
    if (children.size) edges.set(parent.id, children)
  }
  if (!edges.size) return
  const ready = [...edges.keys()].filter((id) => !incoming.has(id))
  while (ready.length) {
    const next = ready.pop()!
    for (const child of edges.get(next) ?? []) {
      const count = incoming.get(child)! - 1
      if (count) incoming.set(child, count)
      else {
        incoming.delete(child)
        ready.push(child)
      }
    }
  }
  if (incoming.size) throw new Error('These component links would create a cycle. Choose another project.')
}

// A drag on a small canvas sends the full board. Checking only the links
// being introduced keeps moves independent of the size of version history.
export function addsProjectLinks(previous: Board, next: Board) {
  if (
    next.blocks.some((block, index) => {
      if (!block.projectLink) return false
      const old = previous.blocks[index]
      return block.kind !== 'component' || block.id !== old?.id || !same(block.projectLink, old.projectLink)
    })
  )
    return true
  let qualified = false
  for (const [i, edge] of next.edges.entries()) {
    if (!edge.fromPart && !edge.toPart) continue
    qualified = true
    const old = previous.edges[i]
    if (
      !old ||
      edge.from !== old.from ||
      edge.to !== old.to ||
      !same(edge.fromPart, old.fromPart) ||
      !same(edge.toPart, old.toPart)
    )
      return true
  }
  // Dropping a pin also needs a check when an edge still points inside it.
  return (
    qualified &&
    previous.blocks.some(
      (block, index) =>
        block.projectLink && (next.blocks[index]?.id !== block.id || !next.blocks[index].projectLink),
    )
  )
}

// Build the entire list once for the project picker. A shared dependency may
// have many paths back to the same parent, including through saved versions.
export function projectAncestors(workspace: Workspace, projectId: string) {
  const parents = new Map<string, Set<string>>()
  for (const parent of workspace.projects) {
    for (const { link } of projectReferences(parent)) {
      let group = parents.get(link.projectId)
      if (!group) parents.set(link.projectId, (group = new Set()))
      group.add(parent.id)
    }
  }
  const ancestors = new Set([projectId])
  for (const id of ancestors) for (const parent of parents.get(id) ?? []) ancestors.add(parent)
  ancestors.delete(projectId)
  return ancestors
}
