import { useMemo, useState } from 'react'
import {
  CaretRightIcon,
  ChatCircleDotsIcon,
  PencilSimpleIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import { labels, readable } from '../lib/review'
import { same } from '../lib/project-integrity'
import { reference } from '../lib/context'
import { hasDraft } from '../lib/drafts'
import type { Block, Change, Design, Edge } from '../lib/model'
import {
  currentConnection,
  currentDraft,
  currentProject,
  draftKey,
  focusComposer,
  open,
  selectThread,
  setDraft,
  setMode,
  useApp,
} from '../state'
import { Modal } from './ui'
import '../proposal-conflict.css'

type Conflict = { kind: 'proposalConflict'; threadId: string; messageId: string; reason: string }
type Item = Block | Edge
type Field = { label: string; values: string[]; conflicting: boolean }
const headings = ['Original', 'Current', 'Proposed']
const nameOf = (item?: Item | null) => item && ('title' in item ? item.title : item.label || 'Connection')

// Compare the three snapshots directly. Applying the patch to reconstruct its
// proposal would overwrite the evidence of a conflict or fail on a removed item.
function compare(boards: Design, changes: Change[]) {
  const byBoard = new Map(boards.map((b) => [b.id, b]))
  const current = new Map<string, Item>()
  const affected = new Set(changes.map((change) => change.boardId))
  for (const board of boards) {
    if (!affected.has(board.id)) continue
    for (const item of [...board.blocks, ...board.edges]) current.set(board.id + '/' + item.id, item)
  }
  const names = [new Map<string, Item>(), current, new Map<string, Item>()]
  for (const { before, after, boardId } of changes) {
    if (before) names[0].set(boardId + '/' + before.id, before)
    if (after) names[2].set(boardId + '/' + after.id, after)
  }

  return changes
    .map(({ before, after, boardId }) => {
      const board = byBoard.get(boardId)
      const id = (before ?? after)?.id
      const now = current.get(boardId + '/' + id)
      const snapshots = [before, now, after]
      const keys = new Set(snapshots.flatMap((item) => Object.keys(item ?? {})))
      const fields: Field[] = []
      const unavailable = !board || (!now && !!before)
      const collision = !!now && !before
      for (const key of keys) {
        if (key === 'id') continue
        const values = snapshots.map((item) => (item ? Reflect.get(item, key) : undefined))
        const [old, live, next] = values
        // An unrelated edit, such as a drag during a rename, is preserved by
        // the regular three-way merge. Only the proposed fields are in question.
        if (before && after && same(old, next)) continue
        const conflicting = !unavailable && !same(old, live) && (!after || !same(next, live))
        const display = values.map((value, index) => {
          if (!snapshots[index]) return 'Absent'
          if (value && (key === 'from' || key === 'to')) {
            const ref = boardId + '/' + value
            return nameOf(names[index].get(ref) ?? current.get(ref)) || 'Unavailable component'
          }
          return readable(key, value, boards, boardId)
        })
        fields.push({
          label: labels[key] ?? key[0].toUpperCase() + key.slice(1),
          values: display,
          conflicting,
        })
      }
      fields.sort((a, b) => Number(b.conflicting) - Number(a.conflicting))
      const issue = !board
        ? 'Canvas removed'
        : unavailable
          ? 'Item removed'
          : collision
            ? 'ID already in use'
            : fields.some((f) => f.conflicting)
              ? 'Conflict'
              : ''
      const action = !before ? 'Add' : !after ? 'Remove' : 'Edit'
      return { board, id, name: nameOf(before ?? after) ?? 'Unavailable item', action, issue, fields }
    })
    .sort((a, b) => Number(!!b.issue) - Number(!!a.issue))
}

function FieldComparison({ field }: { field: Field }) {
  const [expanded, toggle] = useState(false)
  const lengthy = field.values.some((v) => v.length > 350)
  return (
    <div className="conflict-field" role="group" aria-label={field.label}>
      <div className="conflict-label">
        {field.label}
        {field.conflicting && <span>Both changed</span>}
      </div>
      <dl>
        {field.values.map((value, i) => (
          <div key={i}>
            <dt>{headings[i]}</dt>
            <dd>
              {!expanded && value.length > 350
                ? value.slice(0, 350).replace(/[\uD800-\uDBFF]$/, '') + '…'
                : value}
            </dd>
          </div>
        ))}
      </dl>
      {lengthy && (
        <button className="text-link" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
          {expanded ? 'Show less' : 'Show full values'}
        </button>
      )}
    </div>
  )
}

function ChangeSection({ change, first }: { change: ReturnType<typeof compare>[number]; first: boolean }) {
  // A proposal may contain hundreds of changes. Mount the comparison grids
  // only for the items the user has opened.
  const [expanded, expand] = useState(first)
  return (
    <details open={expanded} onToggle={(event) => expand(event.currentTarget.open)}>
      <summary>
        <CaretRightIcon size={14} />
        <span className="fill">
          {change.name}
          <small>
            {change.board?.title ?? 'Unavailable canvas'} · {change.action}
          </small>
        </span>
        {change.issue && (!expanded || change.issue !== 'Conflict') && (
          <span className="conflict-badge">{change.issue}</span>
        )}
      </summary>
      {expanded && change.fields.map((f) => <FieldComparison key={f.label} field={f} />)}
    </details>
  )
}

export function ProposalConflict({ d }: { d: Conflict }) {
  const p = useApp(currentProject)
  const thread = p.threads.find((t) => t.id === d.threadId)
  const proposal = thread?.messages.find((m) => m.id === d.messageId)?.proposal
  const binding = useApp(currentConnection).bindings[d.threadId]
  const draft = useApp((s) => s.drafts[p.id + '/' + d.threadId])
  const changes = useMemo(() => (proposal ? compare(p.boards, proposal.changes) : []), [p.boards, proposal])
  const close = () => open()
  if (!thread || proposal?.status !== 'pending')
    return (
      <Modal title="Proposal updated" onClose={close}>
        <div className="modal-body">
          <p role="status">This proposal is no longer pending.</p>
        </div>
      </Modal>
    )

  const readOnly = thread.archived || binding?.readOnly
  function revise() {
    if (!proposal) return
    const target = changes.find((c) => c.board && c.id && reference(c.board, c.id))
    const board = target?.board ?? changes.find((c) => c.board)?.board ?? p.boards[0]
    // Use a board-only focus after a deletion. Following the old component
    // reference could otherwise take the author to a read-only snapshot.
    const itemId = hasDraft(draft) ? '' : (target?.id ?? '')
    selectThread(d.threadId, d.messageId, { boardId: board.id, itemId })
    if (readOnly) return
    if (!hasDraft(currentDraft())) {
      const prompt =
        'Revise “' +
        proposal.title +
        '” against the current design. Preserve my edits and explain how the updated proposal resolves the conflict.'
      setMode('design')
      setDraft(draftKey(), prompt, [reference(board, itemId)!])
    }
    focusComposer()
  }

  return (
    <Modal title="Proposal conflict" className="proposal-conflict" onClose={close}>
      <div className="modal-body">
        <div className="conflict-notice" role="status">
          <WarningCircleIcon size={18} />
          <span>{d.reason}</span>
        </div>
        <div className="conflict-intro">
          <h3>{proposal.title}</h3>
          <p>{proposal.reason}</p>
        </div>
        <div className="conflict-changes">
          {changes.map((change, i) => (
            <ChangeSection
              key={change.board?.id + '/' + change.id + '/' + i}
              change={change}
              first={i === 0}
            />
          ))}
        </div>
      </div>
      <footer className="modal-footer">
        <button className="btn ghost" onClick={close}>
          Cancel
        </button>
        <button className="btn primary" onClick={revise}>
          {readOnly ? (
            <>
              <ChatCircleDotsIcon />
              View discussion
            </>
          ) : (
            <>
              <PencilSimpleIcon />
              {hasDraft(draft) ? 'Continue draft' : 'Draft a revision request'}
            </>
          )}
        </button>
      </footer>
    </Modal>
  )
}
