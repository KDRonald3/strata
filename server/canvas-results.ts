import { linkedComponents } from '../src/lib/component-projects.ts'
import { applyCanvasEdit, type CanvasEdit } from '../src/lib/canvas-edit.ts'
import { assertWorkspaceFits } from '../src/lib/portable.ts'
import { projectAncestors, same } from '../src/lib/project-integrity.ts'
import { applyJobResult } from '../src/lib/thread-save.ts'
import {
  canvasReceiptSchema,
  type Block,
  type Change,
  type Edge,
  type Job,
  type Project,
  type Reference,
  type Thread,
  type Workspace,
} from '../src/lib/model.ts'
import { publicJob, type RunRecord } from './runs.ts'

// Supply the agent only with saved targets already used by the current
// design or named in this thread by its owner. Thread contents and other
// projects' diagrams never belong in this catalog.
export function linkCatalog(workspace: Workspace, current: Project, thread: Thread) {
  const pinned = new Set(linkedComponents(current.boards).map(({ link }) => link.projectId))
  const normalize = (s: string) =>
    ' ' +
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim() +
    ' '
  const recent = thread.messages.filter((m) => m.role === 'user' && !m.local && !m.consultation).slice(-8)
  // Neither a quote nor a consultation can authorize a future canvas edit
  // to discover another project, even if it contains a project name or ID.
  const requests = recent.flatMap((m) => [m.text, ...(m.citations ?? []).flatMap((c) => c.comment ?? [])])
  const names = requests.map(normalize)
  const ids = new Set(requests.flatMap((text) => text.match(/[\p{L}\p{N}_-]+/gu) ?? []))
  const blocked = projectAncestors(workspace, current.id)
  return workspace.projects
    .filter((p) => {
      if (p.id === current.id || !p.versions.length || blocked.has(p.id)) return false
      if (pinned.has(p.id)) return true
      const name = normalize(p.name)
      return (name.length > 2 && names.some((text) => text.includes(name))) || ids.has(p.id)
    })
    .map(({ id, name, versions }) => ({
      id,
      name,
      versions: versions.map((v, i) => ({ name: v.name, number: i + 1 })),
    }))
}

// Keep the original passage discoverable from each edited item, including
// components the agent added to a new canvas without a user selection.
function editContext(thread: Thread, edit: CanvasEdit) {
  const refs: Reference[] = []
  function add(boardId: string, item: Block | Edge) {
    if ('title' in item) refs.push({ boardId, blockId: item.id, title: item.title })
    else
      refs.push({
        boardId,
        edgeId: item.id,
        title: item.label.trim().slice(0, 150).trimEnd() || 'Connection',
      })
  }
  for (const board of edit.added) {
    refs.push({ boardId: board.id, title: board.title })
    for (const item of board.blocks) add(board.id, item)
    for (const item of board.edges) add(board.id, item)
  }
  const key = (c: Change) => c.boardId + '/' + (c.after ?? c.before)?.id
  const changed = new Map<string, Change>()
  for (const board of edit.boards) {
    if (board.title) refs.push({ boardId: board.id, title: board.title.after })
    for (const change of board.changes) {
      add(board.id, (change.after ?? change.before)!)
      changed.set(key(change), change)
    }
  }
  // Only close proposals whose full delta was actually committed in this
  // turn. A similar title, partial overlap or a different thread is unrelated.
  const applied = thread.messages.flatMap(({ id, proposal }) =>
    proposal?.status === 'pending' && proposal.changes.every((c) => same(changed.get(key(c)), c)) ? [id] : [],
  )
  return { refs, applied }
}

// Complete both halves of the turn in one revision. This runs on the
// workspace host even if the initiating tab is closed or has gone offline.
export function finishTurn(
  workspace: Workspace,
  record: RunRecord,
  finishedAt: number,
): { workspace: Workspace; job: Job } {
  const job = publicJob(record)
  const write = record.canvasWrite
  if (!write || job.state !== 'completed')
    return { workspace: applyJobResult(workspace, job, finishedAt), job }
  const project = workspace.projects.find((p) => p.id === job.projectId)
  const thread = project?.threads.find((t) => t.id === job.threadId)
  const index = thread?.messages.findLastIndex((m) => m.runId === job.id && m.role === 'assistant') ?? -1
  const reply = thread?.messages[index]
  // A crash between the SQLite commit and removal of the journal replays
  // the terminal record. Its existing receipt is the idempotency boundary.
  if (!thread || !reply || reply.finishedAt !== undefined) return { workspace, job }
  try {
    const request = thread.messages[index - 1]
    if (
      !write.grant ||
      thread.canvasAccess !== write.grant ||
      thread.archived ||
      request?.role !== 'user' ||
      request.mode !== 'edit'
    )
      throw new Error('Full canvas access changed before the agent finished. No changes were applied.')
    const result = applyCanvasEdit(workspace, job.projectId, write.edit, finishedAt)
    job.edit = canvasReceiptSchema.parse(result.receipt)
    const { refs, applied } = editContext(thread, write.edit)
    if (applied.length) job.edit.appliedProposals = applied
    const next = applyJobResult(result.workspace, job, finishedAt, refs)
    assertWorkspaceFits(next, 'Applying this canvas edit')
    return { workspace: next, job }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'The canvas changed while the agent was working.'
    job.edit = {
      title: write.edit.title,
      reason: write.edit.reason,
      status: 'conflict',
      changes: [],
      error: reason,
    }
    return { workspace: applyJobResult(workspace, job, finishedAt), job }
  }
}
