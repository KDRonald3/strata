import { z } from 'zod'
import { id, type Board, type Workspace } from '../src/lib/model.ts'
import { indexProjects } from '../src/lib/project-integrity.ts'
import type { CanvasKey } from '../src/lib/remote.ts'
import { SnapshotError } from './snapshot-error.ts'
import { imageContext, projectLinkContext } from './version-context.ts'

export const canvasRead = z.strictObject({
  projectId: id
    .optional()
    .describe('Omit to list accessible projects. Supply to list canvases and versions.'),
  versionId: id.optional().describe('Saved version in that project. Defaults to the working copy.'),
  boardId: id.optional().describe('Canvas to inspect in that project and version.'),
  offset: z.int().nonnegative().optional().describe('Continue with nextOffset from the previous page.'),
  image: z.boolean().optional().describe('Return a canvas image instead of structured design data.'),
  region: z
    .strictObject({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional()
    .describe('Request an image cropped to these canvas coordinates, measured from the top left.'),
})

// Recompute the scope from working links on every read. A historical pin
// remains visible on its drawing but cannot keep a detached project readable.
function accessible(workspace: Workspace, key: CanvasKey) {
  const projects = indexProjects(workspace)
  const source = projects.get(key.projectId)
  if (!source) throw new SnapshotError('The canvas read key is unavailable.')
  if (key.scope === 'all') return projects
  const allowed = new Map([[source.id, source]])
  if (key.scope === 'tree')
    for (const project of allowed.values())
      for (const board of project.boards)
        for (const { projectLink } of board.blocks) {
          const child = projectLink && projects.get(projectLink.projectId)
          if (child) allowed.set(child.id, child)
        }
  return allowed
}

// Split long notes and deep routes before paging, even when JSON escaping
// costs six characters per code unit. Drawing strokes stay in the image view.
function* blocks(board: Board, allowed: ReturnType<typeof accessible>) {
  for (const { image, points, body, projectLink, ...block } of board.blocks) {
    const split = body.length > 12000 || (body.length > 2000 && JSON.stringify(body).length > 12002)
    let start = 0
    do {
      let end = split ? Math.min(start + 2000, body.length) : body.length
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--
      yield {
        ...block,
        image: imageContext(image),
        projectLink:
          projectLink && allowed.has(projectLink.projectId) ? projectLink : projectLinkContext(projectLink),
        body: body.slice(start, end),
        ...(split && { bodyOffset: start, bodyLength: body.length }),
      }
      start = end
    } while (start < body.length)
  }
}

function* edges(board: Board) {
  for (const edge of board.edges) {
    const { fromPart, toPart } = edge
    const depth = Math.max(fromPart?.length ?? 0, toPart?.length ?? 0, 1)
    if (depth <= 5 || (depth <= 100 && JSON.stringify(edge).length <= 12000)) {
      yield edge
      continue
    }
    for (let i = 0; i < depth; i += 5)
      yield {
        ...edge,
        fromPart: fromPart?.slice(i, i + 5),
        toPart: toPart?.slice(i, i + 5),
        partOffset: i,
      }
  }
}

function page(header: object, sections: Record<string, Iterable<object>>, offset: number) {
  const rows: Record<string, object[]> = Object.fromEntries(Object.keys(sections).map((name) => [name, []]))
  let space = 18500 - JSON.stringify(header).length
  let i = 0
  for (const [section, items] of Object.entries(sections)) {
    for (const item of items) {
      const index = i++
      if (index < offset) continue
      space -= JSON.stringify(item).length + 1
      if (space < 0 && index > offset)
        return { text: JSON.stringify({ ...header, ...rows, nextOffset: index }) }
      rows[section].push(item)
    }
  }
  return { text: JSON.stringify({ ...header, ...rows }) }
}

export function readCanvas(
  workspace: Workspace,
  key: CanvasKey,
  { projectId, boardId, versionId, offset = 0, image, region }: z.infer<typeof canvasRead>,
): { text: string; board?: Board } {
  if ((image || region) && (!boardId || offset))
    throw new SnapshotError('Choose a canvas without a page offset to request an image.')
  const allowed = accessible(workspace, key)
  if (!projectId) {
    if (boardId || versionId) throw new SnapshotError('Include the projectId for that canvas or version.')
    const projects = [...allowed.values()].map(({ id, name }) => ({ projectId: id, name }))
    return page({ originProjectId: key.projectId }, { projects }, offset)
  }
  const project = allowed.get(projectId)
  if (!project)
    throw new SnapshotError('Project unavailable. Call read_canvas without arguments to list projects.')
  const version = versionId ? project.versions.find((v) => v.id === versionId) : undefined
  if (versionId && !version) throw new SnapshotError('That saved version is unavailable in this project.')
  const design = version?.boards ?? project.boards
  const header = { projectId, name: project.name, versionId, versionName: version?.name }
  if (!boardId) {
    const boards = design.map(({ id, title, blocks, edges }) => ({
      boardId: id,
      title,
      blocks: blocks.length,
      edges: edges.length,
    }))
    const versions = version
      ? []
      : project.versions.map(({ id, name }, i) => ({ versionId: id, name, number: i + 1 }))
    return page(header, { boards, versions }, offset)
  }
  const board = design.find((b) => b.id === boardId)
  if (!board) throw new SnapshotError('That canvas is unavailable in the selected design.')
  const canvas = { ...header, boardId, title: board.title }
  if (image || region) return { text: JSON.stringify({ ...canvas, region }), board }
  return page(canvas, { blocks: blocks(board, allowed), edges: edges(board) }, offset)
}
