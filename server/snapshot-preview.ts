import { applyCanvasEdit } from '../src/lib/canvas-edit.ts'
import { applyChanges } from '../src/lib/changes.ts'
import { id, type Board, type ImageAsset, type Workspace } from '../src/lib/model.ts'
import { assertProjectLinks } from '../src/lib/project-integrity.ts'
import { designTools } from './design-tools.ts'
import { directTools } from './direct-tools.ts'
import { SnapshotError } from './snapshot-mcp.ts'

export type SnapshotScope = {
  workspace: Workspace
  projectId: string
  boardId: string
  mode: 'ask' | 'design' | 'delegate' | 'edit'
  allowedProjects?: ReadonlySet<string>
  images?: readonly ImageAsset[]
}

// Lower-level diagnostics can contain project names, labels and arbitrary
// input. Return a field path or a short hint through the model-facing tool.
function invalidPreview(error: unknown) {
  const reason = error instanceof Error ? error.message : ''
  const path = /^Invalid (operations(?:\.(?:\d+|[a-zA-Z]+))*)\. /.exec(reason)?.[1]
  if (path) return new SnapshotError('Check the fields and values at ' + path + ' for this mode.')
  if (/attachment|attached to this request/.test(reason))
    return new SnapshotError('Choose an image attached to this request, numbered from 1.')
  if (/project|pinned version|flow part/i.test(reason))
    return new SnapshotError('Check the allowed project, saved version and internal flow targets.')
  if (/too large|exceed/.test(reason))
    return new SnapshotError('This preview exceeds a design limit. Try a smaller batch.')
  return new SnapshotError('Check the operation types, canvas IDs, item IDs and connections in this preview.')
}

// Each preview starts with its own turn's immutable snapshot. The canvas to
// render may be created by the batch. Unqualified operations still target the
// original active canvas, just as they will on submission.
export async function previewBoard(
  scope: SnapshotScope,
  boardId = scope.boardId,
  operations?: unknown[],
): Promise<Board> {
  const { workspace, projectId, boardId: active, mode, images } = scope
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project?.boards.some((b) => b.id === active) || !id.safeParse(boardId).success)
    throw new SnapshotError('Choose a valid canvas in this project.')

  let boards = project.boards
  if (operations !== undefined) {
    if (mode === 'ask') throw new SnapshotError('Ask can inspect existing canvases only. Omit operations.')
    if (!Array.isArray(operations) || !operations.length || operations.length > 100)
      throw new SnapshotError('Supply 1–100 operations, or omit them to inspect the existing canvas.')
    // These callbacks are deliberately separate from the run's submission
    // callbacks. Even a save_version operation lives only in this local copy.
    const tools =
      mode === 'edit'
        ? directTools(
            workspace,
            projectId,
            active,
            (edit) => {
              const result = applyCanvasEdit(workspace, projectId, edit, Date.now())
              boards = result.workspace.projects.find((p) => p.id === projectId)!.boards
            },
            scope.allowedProjects ?? new Set(),
            images,
          )
        : designTools(
            project.boards,
            active,
            (proposal) => {
              boards = applyChanges(project.boards, proposal.changes)
              const projects = workspace.projects.map((p) => (p === project ? { ...p, boards } : p))
              assertProjectLinks({ ...workspace, projects }, workspace)
            },
            workspace,
            images,
          )
    const preview = tools.find((tool) => tool.name === 'propose_changes')
    if (!preview) throw new SnapshotError('This discussion cannot preview changes.')
    try {
      await preview.call({ title: 'Preview', reason: 'Inspect the result before submitting.', operations })
    } catch (error) {
      throw invalidPreview(error)
    }
  }
  const board = boards.find((b) => b.id === boardId)
  if (!board) throw new SnapshotError('The requested canvas is missing from this project’s preview.')
  // A renderer must never receive a mutable reference into the live workspace.
  return structuredClone(board)
}
