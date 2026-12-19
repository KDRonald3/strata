import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type PointerEvent,
} from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CornersInIcon,
  CornersOutIcon,
  FrameCornersIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  HighlighterIcon,
  ListBulletsIcon,
  MinusIcon,
  PlusIcon,
  XIcon,
} from '@phosphor-icons/react'
import { currentProject, openComponentProject, set, useApp, versionLabel } from '../state'
import type { Design, Point, Version } from '../lib/model'
import type { ChangeSummary } from '../lib/changes'
import { clamp, sceneWindow } from '../lib/geometry'
import {
  comparisonBounds,
  comparisonCamera,
  comparisonFrame,
  initialView,
  moveView,
  type ComparisonFrame,
  type ComparisonView,
} from '../lib/compare-view'
import type { ComparisonNavigation } from './VersionChanges'
import { Scene, SceneDefs } from './Scene'
import { Button } from './ui'
import '../version-compare.css'

type Side = 'before' | 'after'
type Mode = Side | 'both'
type Move = Dispatch<SetStateAction<ComparisonView>>

function useSize() {
  const ref = useRef<HTMLDivElement>(null)
  const [size, resize] = useState({ w: 1, h: 1 })
  useLayoutEffect(() => {
    const el = ref.current!
    const measure = () => resize({ w: el.clientWidth, h: el.clientHeight })
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return { ref, size }
}

function subject(target: EventTarget) {
  if (!(target instanceof Element)) return
  const item = target.closest('[data-node], [data-edge]')
  return item?.getAttribute('data-node') ?? item?.getAttribute('data-edge') ?? undefined
}

function relativeToCentre(el: Element, x: number, y: number) {
  const rect = el.getBoundingClientRect()
  return { x: x - rect.left - rect.width / 2, y: y - rect.top - rect.height / 2 }
}

function Diagram({
  side,
  frame,
  peer,
  selected,
  changes,
  view,
  move,
  inspect,
  targetLabel,
}: {
  side: Side
  targetLabel: string
  frame: ComparisonFrame
  peer: ComparisonFrame
  selected?: string
  changes?: ChangeSummary[]
  view: ComparisonView
  move: Move
  inspect: (id: string) => void
}) {
  const { ref, size } = useSize()
  const svg = useRef<SVGSVGElement>(null)
  const pointers = useRef(new Map<number, Point>())
  const tap = useRef<{ id?: string; start: Point } | null>(null)
  const { board, scene } = frame
  const [grabbing, grab] = useState(false)
  const focus = useMemo(() => (selected ? [selected] : undefined), [selected])
  const box = useMemo(() => comparisonBounds(frame, peer), [frame, peer])
  const camera = box ? comparisonCamera(box, size, view, !!frame.subject) : { x: 0, y: 0, k: 1 }
  const { left, top, right, bottom } = sceneWindow(camera, size)
  const viewport = useMemo(() => ({ left, top, right, bottom }), [left, top, right, bottom])
  useEffect(() => {
    const el = svg.current
    if (!el) return
    function wheel(e: WheelEvent) {
      e.preventDefault()
      if (!e.ctrlKey && (e.shiftKey || e.deltaX)) {
        move((v) => moveView(v, -(e.deltaX || e.deltaY), e.shiftKey ? 0 : -e.deltaY))
        return
      }
      const anchor = relativeToCentre(el!, e.clientX, e.clientY)
      const factor = Math.exp(-clamp(e.deltaY, -200, 200) * (e.ctrlKey ? 0.008 : 0.0019))
      move((v) => moveView(v, 0, 0, factor, anchor))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [move, !!scene])

  function down(e: PointerEvent<SVGSVGElement>) {
    if (e.button !== 0 && e.button !== 1) return
    const point = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, point)
    tap.current =
      e.button === 0 && pointers.current.size === 1 ? { id: subject(e.target), start: point } : null
  }
  function drag(e: PointerEvent<SVGSVGElement>) {
    const points = pointers.current
    const from = points.get(e.pointerId)
    if (!from) return
    const next = { x: e.clientX, y: e.clientY }
    const start = tap.current?.start
    if (start && Math.hypot(next.x - start.x, next.y - start.y) < 4) return
    tap.current = null
    grab(true)
    points.set(e.pointerId, next)
    const dx = next.x - from.x,
      dy = next.y - from.y
    if (points.size === 1) {
      move((v) => moveView(v, dx, dy))
      return
    }
    const other = [...points.values()].find((p) => p !== next)!
    const distance = (p: Point) => Math.max(1, Math.hypot(other.x - p.x, other.y - p.y))
    const zoom = distance(next) / distance(from)
    const anchor = relativeToCentre(e.currentTarget, (other.x + from.x) / 2, (other.y + from.y) / 2)
    move((v) => moveView(v, dx / 2, dy / 2, zoom, anchor))
  }
  function end(e: PointerEvent<SVGSVGElement>) {
    if (!pointers.current.delete(e.pointerId)) return
    if (!pointers.current.size) grab(false)
    if (e.type === 'pointerup' && tap.current?.id) inspect(tap.current.id)
    tap.current = null
  }

  return (
    <div ref={ref} className="compare-diagram">
      {!board || !scene ? (
        <div className="compare-empty">
          <FrameCornersIcon size={24} />
          {board
            ? 'Empty canvas'
            : (side === 'before' ? 'Canvas added in ' : 'Canvas removed in ') + targetLabel}
        </div>
      ) : (
        <svg
          ref={svg}
          role="group"
          tabIndex={0}
          aria-label={board.title + (side === 'before' ? ' · Before' : ' · After')}
          className={'stage compare-stage' + (grabbing ? ' tool-grabbed' : '')}
          onPointerDown={down}
          onPointerMove={drag}
          onPointerCancel={end}
          onPointerUp={end}
          onLostPointerCapture={end}
          onClick={(e) => {
            const id = subject(e.target)
            if (e.detail === 0 && id) inspect(id)
          }}
          onFocus={(e) => {
            if (e.target === e.currentTarget || !e.target.matches(':focus-visible')) return
            const id = subject(e.target)
            const rect = e.target.getBoundingClientRect(),
              area = e.currentTarget.getBoundingClientRect()
            if (
              id &&
              (!rect.width ||
                rect.right < area.left ||
                rect.bottom < area.top ||
                rect.left > area.right ||
                rect.top > area.bottom)
            )
              inspect(id)
          }}
          onKeyDown={(e) => {
            if (e.altKey || e.metaKey || e.ctrlKey) return
            const id = subject(e.target)
            if ((e.key === 'Enter' || e.key === ' ') && id) {
              e.preventDefault()
              if (!e.repeat) inspect(id)
            }
            if (e.key.startsWith('Arrow')) {
              e.preventDefault()
              const dx = e.key === 'ArrowLeft' ? 48 : e.key === 'ArrowRight' ? -48 : 0
              const dy = e.key === 'ArrowUp' ? 48 : e.key === 'ArrowDown' ? -48 : 0
              move((v) => moveView(v, dx, dy))
            }
          }}
        >
          <g transform={'translate(' + camera.x + ' ' + camera.y + ') scale(' + camera.k + ')'}>
            <Scene
              board={board}
              comparison={side}
              k={camera.k}
              selected={focus}
              viewport={viewport}
              changes={changes}
              onProjectPin={side === 'after' ? openComponentProject : undefined}
            />
          </g>
        </svg>
      )}
    </div>
  )
}

const capitalized = { added: 'Added', edited: 'Edited', removed: 'Removed' } as const

export function VersionCompare({
  version,
  source,
  diff,
  navigation,
}: {
  version: Version
  source: Design
  diff: ChangeSummary[]
  navigation: ComparisonNavigation
}) {
  const project = useApp(currentProject)
  const expanded = useApp((s) => s.quiet)
  const baseline = useApp((s) => s.compare)
  const previous = project.versions.find((v) => v.id === baseline)
  const { selected, rows, filter, index, boardId, fit, step, show } = navigation
  const id = selected?.id
  const current = rows[index]
  const before = useMemo(
    () =>
      comparisonFrame(
        source.find((b) => b.id === boardId),
        id,
      ),
    [source, boardId, id],
  )
  const after = useMemo(
    () =>
      comparisonFrame(
        version.boards.find((b) => b.id === boardId),
        id,
      ),
    [version, boardId, id],
  )
  const { ref, size } = useSize()
  const [mode, choose] = useState<Mode>()
  // Sparse changes benefit from a quiet outline. On a replacement design
  // drawing a border around every item would just obscure both diagrams.
  const [mark, highlight] = useState(() => diff.length > 0 && diff.length <= 8)
  const [view, move] = useState(initialView)
  const inspect = useCallback((id: string) => show(boardId, id), [boardId, show])
  const single = size.w < 520 || size.h < 300
  const showBefore = !after.board || current?.action === 'removed'
  const layout = mode ?? (single ? (showBefore ? 'before' : 'after') : 'both')
  // Consider the drawings as well as the available space. Two wide diagrams
  // usually read better stacked, even on a desktop with an open chat panel.
  const shape = Math.max(...[before, after].map((f) => (f.scene ? f.scene.width / f.scene.height : 0)))
  const stacked = layout === 'both' && size.w / size.h < clamp(shape, 1.05, 1.58)
  const from = previous ? versionLabel(project, previous.id) : 'Working copy'
  const to = versionLabel(project, version.id)
  const changes = useMemo(
    () => (mark ? diff.filter((d) => d.boardId === boardId && (!filter || d.action === filter)) : undefined),
    [mark, diff, boardId, filter],
  )
  const focusLabel = after.title ?? before.title ?? current?.label
  const total = rows.length + (filter ? ' ' + filter : '') + (rows.length === 1 ? ' change' : ' changes')
  const zoom = (amount: number) => move((v) => moveView(v, 0, 0, amount))
  function reset() {
    fit()
    move(initialView)
  }
  useLayoutEffect(() => {
    move(initialView)
    if (!selected) return
    if (layout === 'after' && showBefore) choose('before')
    if (layout === 'before' && (!before.board || current?.action === 'added')) choose('after')
  }, [selected, boardId])
  function pane(side: Side, frame: ComparisonFrame, peer: ComparisonFrame) {
    if (layout !== 'both' && layout !== side) return null
    const before = side === 'before'
    const label = before ? 'Before' : 'After'
    const number = before ? from : to
    const title = before ? previous?.name : version.name
    const unavailable = id && id !== boardId && !frame.subject
    const note = unavailable
      ? before
        ? 'Not yet added'
        : 'Removed'
      : (frame.title ?? (frame.board?.title !== peer.board?.title ? frame.board?.title : undefined))
    return (
      <div
        key={side}
        data-compare-pane={side}
        className="compare-pane"
        role="group"
        aria-label={label + ' · ' + number + (title ? ' · ' + title : '')}
      >
        <div className="compare-caption">
          <span className="compare-side">{label}</span>
          <span className="compare-number">{number}</span>
          {title && (
            <strong className="truncate" title={title}>
              {title}
            </strong>
          )}
          {note && (
            <span className="compare-subject truncate" title={note}>
              {note}
            </span>
          )}
          <Button
            icon={layout === 'both' ? CornersOutIcon : CornersInIcon}
            label={layout === 'both' ? 'Expand ' + number : 'Show both versions'}
            onClick={() => choose(layout === 'both' ? side : 'both')}
          />
        </div>
        <Diagram
          frame={frame}
          peer={peer}
          side={side}
          selected={id}
          targetLabel={to}
          view={view}
          move={move}
          changes={changes}
          inspect={inspect}
        />
      </div>
    )
  }
  return (
    <section
      className="canvas version-compare"
      aria-label="Architecture editor"
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return
        switch (e.key) {
          case '+':
          case '=':
            zoom(1.25)
            break
          case '-':
            zoom(0.8)
            break
          case '0':
            reset()
            break
          case '[':
            step(-1)
            break
          case ']':
            step(1)
            break
          default:
            return
        }
        e.preventDefault()
      }}
    >
      <svg className="compare-defs" width={0} height={0} aria-hidden="true">
        <SceneDefs />
      </svg>
      <div className="compare-tools">
        <div className="compare-modes" role="group" aria-label="Comparison layout">
          {(['before', 'both', 'after'] as const).map((value) => (
            <button key={value} aria-pressed={layout === value} onClick={() => choose(value)}>
              {value === 'before' ? 'Before' : value === 'after' ? 'After' : 'Both'}
            </button>
          ))}
        </div>
        <div className="fill" />
        <button
          className="compare-highlight"
          aria-label="Highlight changes"
          title="Highlight changes"
          aria-pressed={mark}
          onClick={() => highlight(!mark)}
          disabled={!diff.length}
        >
          <HighlighterIcon size={16} weight={mark ? 'fill' : 'regular'} />
          <span>Highlight changes</span>
        </button>
        <Button
          label={expanded ? 'Restore panels' : 'Expand comparison'}
          icon={expanded ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon}
          onClick={() => set({ quiet: !expanded })}
        />
        <span className="bar" />
        <button
          className="compare-exit"
          aria-label="Exit comparison"
          title={'Exit comparison and view ' + to}
          onClick={() => set({ compare: undefined, quiet: false })}
        >
          <XIcon size={15} />
          <span>Exit comparison</span>
        </button>
      </div>
      <div className={'compare-views' + (stacked ? ' stacked' : '')} ref={ref}>
        {pane('before', before, after)}
        {pane('after', after, before)}
      </div>
      <div className="compare-footer">
        <div className="compare-nav" role="group" aria-label="Navigate changes">
          <Button
            label="Previous change"
            short="["
            icon={ArrowLeftIcon}
            disabled={!rows.length}
            onClick={() => step(-1)}
          />
          <Button
            label="Next change"
            short="]"
            icon={ArrowRightIcon}
            disabled={!rows.length}
            onClick={() => step(1)}
          />
        </div>
        <button
          className="compare-status"
          title={focusLabel ? focusLabel + ' · ' + (current?.detail ?? 'Unchanged') : 'Show changes'}
          onClick={() => set({ left: true, quiet: false, history: true })}
        >
          <span className="sr-only">Show changes · </span>
          {!focusLabel && <ListBulletsIcon size={16} />}
          <span aria-live="polite" aria-atomic="true" className="truncate">
            {focusLabel ? (
              <>
                {current && (
                  <span className="compare-position">
                    {index + 1} / {rows.length}
                  </span>
                )}
                <span className={'compare-action ' + (current?.action ?? '')}>
                  {current ? capitalized[current.action] : 'Unchanged'}
                </span>{' '}
                {focusLabel}
              </>
            ) : rows.length ? (
              total
            ) : (
              'No changes'
            )}
          </span>
        </button>
        <div className="compare-zoom" role="group" aria-label="Comparison zoom">
          <Button
            label="Zoom out"
            short="−"
            icon={MinusIcon}
            onClick={() => zoom(0.8)}
            disabled={view.zoom <= 0.2}
          />
          <span title="Zoom relative to fit">{Math.round(view.zoom * 100)}%</span>
          <Button
            label="Zoom in"
            short="+"
            icon={PlusIcon}
            onClick={() => zoom(1.25)}
            disabled={view.zoom >= 32}
          />
          <span className="bar" />
          <Button
            label={layout === 'both' ? 'Fit both' : 'Fit diagram'}
            short="0"
            icon={FrameCornersIcon}
            onClick={reset}
          />
        </div>
      </div>
    </section>
  )
}
