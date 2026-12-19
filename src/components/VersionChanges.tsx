import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowSquareOutIcon, CaretDownIcon, CaretRightIcon } from '@phosphor-icons/react'
import { pinLabel, type ChangeSummary } from '../lib/changes'
import type { Board, Change, Design, Version } from '../lib/model'
import { same } from '../lib/project-integrity'
import { reviewFields } from '../lib/review'
import {
  currentBoard,
  currentProject,
  inlineNavigation,
  openComponentProject,
  selectBoard,
  useApp,
  versionLabel,
} from '../state'
import { Button } from './ui'

type Action = ChangeSummary['action']
type Subject = Pick<ChangeSummary, 'boardId' | 'id'>
type Navigation = {
  diff: ChangeSummary[]
  filter?: Action
  selected?: Subject
  removedBoard?: string
}

// A deleted canvas cannot become the editable board in the workspace. Keep
// all comparison-only navigation here, including targets that no longer exist.
export function useComparisonNavigation(diff: ChangeSummary[], version?: Version) {
  const board = useApp(currentBoard)
  const [saved, update] = useState<Navigation>({ diff })
  const nav = saved.diff === diff ? saved : { diff }
  const { filter, selected, removedBoard } = nav
  const rows = useMemo(() => (filter ? diff.filter((d) => d.action === filter) : diff), [diff, filter])
  // New and removed canvases each have one summary row for all their parts.
  const includes = (d: ChangeSummary, boardId: string, id: string) =>
    d.boardId === boardId && (d.id === id || (d.id === boardId && d.action !== 'edited'))
  const index = selected ? rows.findIndex((d) => includes(d, selected.boardId, selected.id)) : -1
  function show(boardId: string, id?: string) {
    const exists = version?.boards.some((b) => b.id === boardId)
    const change = id && diff.find((d) => includes(d, boardId, id))
    update({
      diff,
      selected: id ? { boardId, id } : undefined,
      removedBoard: exists ? undefined : boardId,
      filter: change && change.action !== filter ? undefined : filter,
    })
    if (boardId !== board.id || !inlineNavigation()) selectBoard(exists ? boardId : board.id)
  }
  function step(delta: number) {
    if (!rows.length) return
    const start = index < 0 && delta < 0 ? 0 : index
    const row = rows[(start + delta + rows.length) % rows.length]
    show(row.boardId, row.id)
  }
  return {
    boardId: removedBoard ?? board.id,
    rows,
    filter,
    selected,
    index,
    show,
    step,
    choose: (action?: Action) => update({ diff, filter: action === filter ? undefined : action }),
    fit: () => update({ ...nav, selected: undefined }),
  }
}
export type ComparisonNavigation = ReturnType<typeof useComparisonNavigation>

function fieldValues(row: ChangeSummary, before: Design, after: Design) {
  const { boardId, id } = row
  const previous = before.find((b) => b.id === boardId)
  const selected = after.find((b) => b.id === boardId)
  if (id === boardId)
    return { values: [{ label: 'Canvas name', before: previous?.title, after: selected?.title }] }
  const block = (board?: Board) => board?.blocks.find((n) => n.id === id) ?? null
  const edge = (board?: Board) => board?.edges.find((e) => e.id === id) ?? null
  const oldBlock = block(previous),
    newBlock = block(selected)
  const change: Change =
    oldBlock || newBlock
      ? { kind: 'block', boardId, before: oldBlock, after: newBlock }
      : { kind: 'edge', boardId, before: edge(previous), after: edge(selected) }
  return {
    values: reviewFields(change, before, after),
    pin: same(oldBlock?.projectLink, newBlock?.projectLink) ? undefined : newBlock?.projectLink,
  }
}

/** Inspect the exact policy or connection that changed without leaving history. */
export function VersionChanges({
  diff,
  version,
  compare,
  navigation,
}: {
  diff: ChangeSummary[]
  version: Version
  compare: string | null
  navigation: ComparisonNavigation
}) {
  const p = useApp(currentProject)
  const source = p.versions.find((v) => v.id === compare)
  const [expanded, expand] = useState<string>()
  const { selected, rows, filter, choose, show } = navigation
  const row = rows[navigation.index]
  const active = row && row.boardId + '/' + row.id
  const counts = useMemo(() => {
    const result = { added: 0, edited: 0, removed: 0 }
    for (const d of diff) result[d.action]++
    return result
  }, [diff])
  const target = useRef<HTMLDivElement>(null)
  const current = useRef<HTMLDivElement>(null)
  const { values, pin } = useMemo(() => {
    const row = expanded && diff.find((d) => d.boardId + '/' + d.id === expanded)
    return row ? fieldValues(row, source?.boards ?? p.boards, version.boards) : { values: [] }
  }, [diff, expanded, p.boards, source, version])
  useLayoutEffect(() => {
    expand(undefined)
  }, [filter])
  useLayoutEffect(() => {
    if (inlineNavigation()) expand(active)
    if (active) current.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  useLayoutEffect(() => {
    const el = target.current
    if (!el || !expanded) return
    const panel = el.closest('.history-details')
    if (panel) el.scrollIntoView({ block: el.clientHeight > panel.clientHeight ? 'start' : 'nearest' })
  }, [expanded])
  return (
    <>
      {diff.length > 0 && (
        <div role="group" aria-label="Filter changes" className="change-filters">
          {(['added', 'edited', 'removed'] as const).map((action) => {
            const label = action[0].toUpperCase() + action.slice(1)
            return (
              <button
                key={action}
                className={action}
                aria-pressed={filter === action}
                title={filter === action ? 'Show all changes' : 'Show ' + action + ' items'}
                disabled={!counts[action]}
                onClick={() => choose(action)}
              >
                {label} <b>{counts[action]}</b>
              </button>
            )
          })}
        </div>
      )}
      {rows.map((d, i) => {
        const key = d.boardId + '/' + d.id
        const inspect = d.id !== d.boardId || d.action === 'edited'
        const open = inspect && expanded === key
        const toggle = () => expand(open ? undefined : key)
        return (
          <div
            key={key}
            className={'history-change' + (open ? ' expanded' : '') + (active === key ? ' current' : '')}
            ref={(el) => {
              if (open) target.current = el
              if (active === key) current.current = el
            }}
          >
            <div className="inline">
              <button
                className="diff-row"
                aria-current={active === key ? 'true' : undefined}
                onClick={() => show(d.boardId, d.id)}
              >
                <span className={'diff-mark ' + d.action} aria-hidden="true">
                  {d.action === 'added' ? '+' : d.action === 'removed' ? '−' : '~'}
                </span>
                <span id={'history-item-' + i}>
                  <span className="sr-only">{d.action} </span>
                  {d.label}
                  <small>{d.detail}</small>
                </span>
              </button>
              {inspect && (
                <Button
                  icon={open ? CaretDownIcon : CaretRightIcon}
                  label={open ? 'Hide changed fields' : 'Show changed fields'}
                  aria-describedby={'history-item-' + i}
                  aria-expanded={open}
                  onClick={toggle}
                />
              )}
            </div>
            {open && (
              <div role="group" aria-label={'Changes to ' + d.label} className="history-fields">
                {values.map((field) => (
                  <div key={field.label}>
                    <strong>{field.label}</strong>
                    {field.before !== undefined && (
                      <div className="old">
                        <span>{source ? versionLabel(p, source.id) : 'Working copy'}</span>
                        {field.before}
                      </div>
                    )}
                    {field.after !== undefined && (
                      <div className="new">
                        <span>{versionLabel(p, version.id)}</span>
                        {field.after}
                      </div>
                    )}
                  </div>
                ))}
                {pin && (
                  <button
                    className="version-origin text-link"
                    onClick={() => openComponentProject(d.id, 'pinned', d.boardId)}
                  >
                    <ArrowSquareOutIcon size={14} />
                    Open {pinLabel(pin)}
                  </button>
                )}
                {!values.length && <small>{d.detail}</small>}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
