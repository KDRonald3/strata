import { useMemo, useState } from 'react'
import {
  ArrowSquareOutIcon,
  CaretDownIcon,
  CrosshairIcon,
  FlowArrowIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
} from '@phosphor-icons/react'
import { currentBoard, currentBoards, followFlow, get, locked, open, selectBoard, useApp } from '../state'
import { uid, type Block, type Board, type Edge, type ProjectLink, type PartPath } from '../lib/model'
import { flowEndpoint } from '../lib/flow-parts'
import { Button, Modal } from './ui'
import '../flows.css'

// Only enumerate the next pinned version. A shared project may have many
// different paths down to it, and a newer working draft is independent.
export function PartPicker({
  end,
  block,
  path,
  onChange,
}: {
  end: 'From' | 'To'
  block?: Block
  path?: PartPath
  onChange: (path?: PartPath) => void
}) {
  const projects = useApp((s) => s.workspace.projects)
  if (!block?.projectLink) return null
  const rows = []
  let current: Block | undefined = block
  for (let depth = 0; current?.projectLink && depth <= projects.length; depth++) {
    const link: ProjectLink = current.projectLink
    const version = projects.find((p) => p.id === link.projectId)?.versions[link.versionNumber - 1]
    if (!version || version.id !== link.versionId) break
    const groups = version.boards
      .map((b) => ({ board: b, parts: b.blocks.filter((n) => n.kind === 'component') }))
      .filter((g) => g.parts.length)
    const chosen = path?.[depth]
    const name = end + ' inside ' + current.title
    const prior = path?.slice(0, depth) ?? []
    rows.push(
      <div className="flow-select" key={depth}>
        <label className="field">
          <span className="flow-select-name">
            <FlowArrowIcon size={16} />
            <span>{name}</span>
            <small>v{link.versionNumber}</small>
          </span>
          <span className="select-wrap">
            <select
              aria-label={name}
              disabled={!groups.length}
              value={chosen ? chosen.boardId + ':' + chosen.blockId : ''}
              onChange={(event) => {
                const [boardId, blockId] = event.target.value.split(':')
                const part = groups.find((g) => g.board.id === boardId)?.parts.find((n) => n.id === blockId)
                onChange(
                  part
                    ? [...prior, { boardId, blockId, title: part.title }]
                    : prior.length
                      ? prior
                      : undefined,
                )
              }}
            >
              <option value="">Whole component</option>
              {groups.map(({ board, parts }) => (
                <optgroup key={board.id} label={board.title}>
                  {parts.map((p) => (
                    <option key={p.id} value={board.id + ':' + p.id}>
                      {p.title}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <CaretDownIcon size={15} />
          </span>
        </label>
        {!groups.length && <p>Save a version with internal components and use it here to choose a part.</p>}
      </div>,
    )
    if (!chosen) break
    current = groups.find((g) => g.board.id === chosen.boardId)?.parts.find((n) => n.id === chosen.blockId)
  }
  return <div className="flow-selects">{rows}</div>
}

function startFlow(board: Board) {
  const nodes = board.blocks.filter((b) => b.kind !== 'drawing')
  const first =
    nodes.find((n) => get().selection.includes(n.id)) ?? nodes.find((n) => n.kind === 'component') ?? nodes[0]
  const other =
    nodes.find((n) => n !== first && n.projectLink) ??
    nodes.find((n) => n !== first && n.kind === 'component') ??
    nodes.find((n) => n !== first)
  if (!first || !other) return
  const id = uid()
  open({ kind: 'editItem', id, newFlow: { id, from: first.id, to: other.id, label: '' } })
}

type Row = { board: Board; edge: Edge; from: string; to: string }
function FlowRow({ item: { board, edge, from, to }, readOnly }: { item: Row; readOnly: boolean }) {
  const arrow = edge.arrow === 'both' ? ' ↔ ' : edge.arrow === 'none' ? ' — ' : ' → '
  const route = from + arrow + to
  const locate = () => selectBoard(board.id, edge.id)
  const edit = () => {
    locate()
    open({ kind: 'editItem', id: edge.id })
  }
  return (
    <div className="flow-entry">
      <div className="flow-main">
        <button
          className="flow-title"
          title={route}
          aria-label={
            (readOnly ? 'View' : 'Edit') + ' flow · ' + route + (edge.label ? ' ' + edge.label : '')
          }
          onClick={edit}
        >
          <span className="flow-names">
            <span>{from}</span>
            <span className="flow-direction">{arrow}</span>
            <span>{to}</span>
          </span>
          {edge.label && <small>{edge.label}</small>}
        </button>
        <Button icon={CrosshairIcon} label={'Show on canvas · ' + route} onClick={locate} />
        {!readOnly && <Button icon={PencilSimpleIcon} label={'Edit connection · ' + route} onClick={edit} />}
      </div>
      {(edge.fromPart || edge.toPart) && (
        <div className="flow-follow">
          {(['from', 'to'] as const).map((end) => {
            const path = edge[end === 'from' ? 'fromPart' : 'toPart']
            if (!path) return null
            const target = path.at(-1)!.title
            return (
              <button
                key={end}
                className="flow-jump"
                title={end === 'from' ? from : to}
                onClick={() => followFlow(board.id, edge.id, end)}
              >
                <ArrowSquareOutIcon size={14} />
                <span>Open {target}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function Flows() {
  const boards = useApp(currentBoards)
  const active = useApp(currentBoard)
  const readOnly = useApp(locked)
  const [query, search] = useState('')
  const [limit, show] = useState(80)
  const all = useMemo(() => {
    const rows: Row[] = []
    for (const board of [active, ...boards.filter((b) => b !== active)]) {
      const names = new Map(board.blocks.map((n) => [n.id, n.title]))
      for (const edge of board.edges)
        rows.push({
          board,
          edge,
          from: flowEndpoint(names.get(edge.from) ?? edge.from, edge.fromPart),
          to: flowEndpoint(names.get(edge.to) ?? edge.to, edge.toPart),
        })
    }
    return rows
  }, [boards, active])
  const words = query.trim().toLowerCase().split(/\s+/)
  const rows = query.trim()
    ? all.filter((item) => {
        const text = [item.board.title, item.edge.label, item.from, item.to].join(' ').toLowerCase()
        return words.every((word) => text.includes(word))
      })
    : all
  const canAdd = active.blocks.filter((n) => n.kind !== 'drawing').length > 1
  return (
    <Modal title="Flows" className="flows" onClose={() => open()}>
      <div className="flow-controls">
        <label>
          <MagnifyingGlassIcon size={17} />
          <input
            type="search"
            aria-label="Find a flow"
            placeholder="Find a component, part or connection"
            value={query}
            onChange={(e) => {
              search(e.target.value)
              show(80)
            }}
          />
        </label>
        {!readOnly && (
          <button
            className="btn primary"
            disabled={!canAdd}
            title={canAdd ? 'Add a flow on ' + active.title : 'Add two items on this canvas first'}
            onClick={() => startFlow(active)}
          >
            <PlusIcon size={16} />
            New flow
          </button>
        )}
      </div>
      <div className="flow-list" key={query}>
        {!rows.length && (
          <p className="flow-empty">
            {query.trim()
              ? 'No flows match this search.'
              : canAdd
                ? 'Use New flow to connect two parts of this design.'
                : 'Add two components on the same canvas to start a flow.'}
          </p>
        )}
        {rows.slice(0, limit).map((item, i) => (
          <div key={item.board.id + ':' + item.edge.id}>
            {rows[i - 1]?.board !== item.board && (
              <h3>
                <FlowArrowIcon size={16} />
                {item.board.title}
              </h3>
            )}
            <FlowRow item={item} readOnly={readOnly} />
          </div>
        ))}
        {rows.length > limit && (
          <button className="btn" onClick={() => show(limit + 80)}>
            Show more flows
          </button>
        )}
      </div>
      <footer>
        {readOnly
          ? 'Inspect the flows in this saved version.'
          : 'Choose a flow to edit either end. Linked components can connect through their internal parts.'}
      </footer>
    </Modal>
  )
}
