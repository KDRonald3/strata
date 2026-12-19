import type { ComponentLocation } from './component-projects.ts'
import type { Project } from './model.ts'

type Branch = { child: ProjectNode; location: ComponentLocation; versions: Set<number> }
type ProjectNode = {
  project: Project
  children: Map<string, Branch>
  parents: Set<string>
  duplicateName: boolean
}

export type ProjectRow = {
  key: string
  node: ProjectNode
  parent?: ProjectRow
  branch?: Branch
  depth: number
  current: boolean
  expanded: boolean
}

// The switcher represents working copies. Historical pins still resolve from
// their snapshots, but don't keep a detached project nested in the switcher.
export function projectTree(projects: Project[]) {
  const nodes = new Map<string, ProjectNode>()
  const names = new Map<string, ProjectNode>()
  for (const project of projects) {
    const name = project.name.toLowerCase()
    const previous = names.get(name)
    if (previous) previous.duplicateName = true
    const node: ProjectNode = { project, children: new Map(), parents: new Set(), duplicateName: !!previous }
    nodes.set(project.id, node)
    names.set(name, node)
  }
  for (const parent of nodes.values()) {
    for (const board of parent.project.boards) {
      for (const block of board.blocks) {
        const link = block.projectLink
        if (!link) continue
        const child = nodes.get(link.projectId)
        if (!child) continue
        let branch = parent.children.get(link.projectId)
        if (!branch) {
          branch = {
            child,
            location: { projectId: parent.project.id, boardId: board.id, blockId: block.id },
            versions: new Set(),
          }
          parent.children.set(link.projectId, branch)
          child.parents.add(parent.project.id)
        }
        branch.versions.add(link.versionNumber)
      }
    }
  }
  return { nodes, roots: [...nodes.values()].filter((node) => !node.parents.size) }
}

type Trail = { projectId: string; childId: string }[]

// A shared project appears under every parent, but only expands in one place
// at a time. This bounds the rows by the number of links, even in a diamond
// of shared projects. The active trail wins until the user opens another row.
export function projectRows(
  tree: ReturnType<typeof projectTree>,
  activeId: string,
  trail: Trail,
  expandedUnder = new Map<string, string | null>(),
) {
  const preferred = new Map<string, string>()
  for (const { projectId, childId } of trail) {
    if (tree.nodes.get(childId)?.parents.has(projectId)) preferred.set(childId, projectId)
  }
  const rows: ProjectRow[] = []
  const pending: { node: ProjectNode; branch?: Branch; parent?: ProjectRow }[] = tree.roots
    .map((node) => ({ node }))
    .reverse()
  while (pending.length) {
    const { node, branch, parent } = pending.pop()!
    const id = node.project.id
    const parentId = parent?.node.project.id ?? ''
    if (!preferred.has(id)) preferred.set(id, parentId)
    const expanded = expandedUnder.has(id) ? expandedUnder.get(id) : preferred.get(id)
    const row: ProjectRow = {
      key: parentId + '/' + id,
      node,
      parent,
      branch,
      depth: parent ? parent.depth + 1 : 0,
      current: id === activeId && preferred.get(id) === parentId,
      expanded: node.children.size > 0 && expanded === parentId,
    }
    rows.push(row)
    if (row.expanded) {
      for (const branch of [...node.children.values()].reverse()) {
        pending.push({ node: branch.child, branch, parent: row })
      }
    }
  }
  return rows
}

// Construct the trail only for the chosen item, not once per rendered row.
export function projectPath(row: ProjectRow) {
  const path: ComponentLocation[] = []
  for (let item: ProjectRow | undefined = row; item?.branch; item = item.parent)
    path.push(item.branch.location)
  return path.reverse()
}
