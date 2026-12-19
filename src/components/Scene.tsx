import { memo, useCallback, useMemo } from 'react'
import { Part, paint } from '../art/parts'
import type { Block, Board, Edge, Side } from '../lib/model'
import { imageURL } from '../lib/images'
import { clamp, directions, inScene, port, route, smooth, type SceneWindow } from '../lib/geometry'
import type { ChangeSummary } from '../lib/changes'
import {
  currentBoard,
  currentProject,
  versionLabel,
  previewProposal,
  selectThread,
  highlightMessage,
} from '../state'
import {
  ArrowUpRightIcon,
  CaretDownIcon,
  CheckCircleIcon,
  SpinnerGapIcon,
  GitDiffIcon,
  ChatCircleDotsIcon,
} from '@phosphor-icons/react'
import { connectionName, reference, type ActivityMark } from '../lib/context'

const accent = '#6a57d2'
const ink = '#232630'
const styles = { added: '#208c68', removed: '#d35658', edited: '#27816b' }
const accentLight = '#f1edff'
const overviewZoom = 0.35
const detailZoom = 0.72
const sides = Object.keys(directions) as Side[]
let ctx: CanvasRenderingContext2D | null
// Text can remount when it enters the viewport or moves to the drag surface.
// Bound memory even during continuous zoom, and discard fallback-font metrics.
const widths = new Map<string, number>()
function width(text: string, size: number, weight = 500) {
  if (ctx === undefined) {
    ctx = document.createElement('canvas').getContext('2d')
    document.fonts.addEventListener('loadingdone', () => widths.clear())
  }
  if (!ctx) return text.length * size * 0.52
  const key = text.length <= 256 ? weight + '/' + size + '/' + text : undefined
  const saved = key && widths.get(key)
  if (typeof saved === 'number') return saved
  ctx.font = weight + ' ' + size + 'px "Geist Variable", sans-serif'
  const measured = ctx.measureText(text).width
  if (key) {
    if (widths.size >= 4096) widths.clear()
    widths.set(key, measured)
  }
  return measured
}
function short(text: string, w: number, font: number, weight: number = 500) {
  if (w <= 0) return ''
  if (width(text, font, weight) <= w) return text
  let lo = 0,
    hi = Math.min(text.length, Math.ceil(w) * 2)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (width(text.slice(0, mid) + '…', font, weight) <= w) lo = mid
    else hi = mid - 1
  }
  return lo ? text.slice(0, lo) + '…' : ''
}
function wrap(text: string, w: number, size: number, weight = 450, count = 2) {
  if (count <= 0 || w <= 0) return []
  const lines: string[] = []
  const words = text.split(/(\s+|\n)/)
  let current = ''
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word.includes('\n') || (width(current + word, size, weight) > w && current.trim())) {
      if (lines.length === count - 1) {
        lines.push(short(current.trimEnd() + '…', w, size, weight))
        return lines
      }
      lines.push(short(current.trimEnd(), w, size, weight))
      current = ''
    }
    current += current ? word : word.trimStart()
  }
  if (current.trim()) lines.push(short(current.trim(), w, size, weight))
  return lines
}

export const SceneDefs = memo(function SceneDefs() {
  return (
    <defs>
      <filter id="tile-shadow" x="-20%" y="-35%" width="140%" height="185%" colorInterpolationFilters="sRGB">
        <feDropShadow dx="0" dy="1" stdDeviation="1.1" floodColor="#242237" floodOpacity=".055" />
        <feDropShadow dx="0" dy="3.5" stdDeviation="4" floodColor="#242237" floodOpacity=".038" />
      </filter>
      {['#9195a3', accent, ...Object.values(paint).map((p) => p.deep), ...Object.values(styles)].map((c) => (
        <marker
          key={c}
          id={'arrow-' + c.slice(1)}
          orient="auto-start-reverse"
          markerWidth="6.5"
          markerHeight="6.5"
          refX="5.7"
          refY="3.5"
        >
          <path
            d="M1 1 5.7 3.5 1 6"
            stroke={c}
            strokeWidth="1.25"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </marker>
      ))}
    </defs>
  )
})

function Group({ n, k }: { n: Block; k: number }) {
  const font = clamp(10 / k, 14.5, 23)
  const neutral = n.color === 'slate',
    p = paint[n.color]
  return (
    <>
      <rect
        width={n.width}
        height={n.height}
        fill={neutral ? '#f3f4f6' : p.bg}
        fillOpacity={neutral ? 0.56 : 0.79}
        stroke={neutral ? '#c6c9d1' : p.mid}
        strokeDasharray="4 4"
        strokeWidth={1.2}
        rx="18"
      />
      <g transform="translate(20 13)" fill={neutral ? '#646872' : p.ink}>
        <rect x="0" y="4.8" width="7.5" height="7.5" rx="2.1" fill={neutral ? '#9096a4' : p.deep} />
        <text x="15" y={8 + font * 0.37} fontSize={font} fontWeight="570" letterSpacing="-.16">
          {short(n.title, n.width - 53, font, 570)}
        </text>
      </g>
    </>
  )
}
// At overview scales give the one available action a legible strip, while
// leaving at least half of a standard tile for the component name.
function railHeight(height: number, k: number) {
  return k < 0.7 ? clamp(21 / k, 30, height * 0.45) : 30
}
function Tile({ n, mark, rail, k }: { n: Block; mark?: ActivityMark; rail: boolean; k: number }) {
  const w = n.width,
    h = n.height
  if (n.style === 'icon') {
    const size = Math.max(6, Math.min(h - 34, w - 12))
    return (
      <>
        <rect width={w} height={h} fill="transparent" />
        <Part glyph={n.glyph} color={n.color} x={(w - size) / 2} y={0} size={size} />
        <text
          x={w / 2}
          y={h - 12}
          textAnchor="middle"
          fill={ink}
          fontWeight="620"
          letterSpacing="-.35"
          fontSize="18"
        >
          {short(n.title, w - 6, 18, 620)}
        </text>
      </>
    )
  }
  const compact = n.style === 'compact'
  const featured = w >= 305 && h >= 122 && !compact
  const strip = railHeight(h, k)
  const contentHeight = rail && !featured ? h - strip : h
  const small = k < detailZoom
  const size = Math.max(
    0,
    Math.min(
      compact ? 32 : featured ? (small ? 87 : 110) : small ? 41 : w >= 242 ? 56 : 52,
      contentHeight - 14,
      w * 0.32,
    ),
  )
  const left = compact || small ? 10 : featured ? 15 : w >= 242 ? 18 : 13
  const pad = size + left + (compact ? 8 : featured ? 12 : w >= 242 ? 12 : 9)
  const available = w - pad - left + 2
  const titleSize = small ? clamp(11.3 / k, 18.8, 24.5) : 16.4
  const font = featured
    ? small
      ? Math.max(titleSize, 22)
      : 19.5
    : clamp(Math.min(titleSize, h * 0.3, w * 0.12), 11.5, 24.5)
  const natural = width(n.title, font, 575)
  const minFont = font * (rail && small ? 0.835 : 0.91)
  let f = natural > available ? Math.max(minFont, (font * (available - 2.5)) / natural) : font
  // Fractional advances round differently across browser font renderers.
  // Measure the actual smaller face before wrapping a near-fit title.
  if (f > minFont && f < font && width(n.title, f, 575) > available) f = Math.max(minFont, f - 0.75)
  const lines = wrap(n.title, available, f, 575, contentHeight > 55 ? 2 : 1)
  const l = f * 1.2
  const description = n.body.split('\n', 1)[0]
  const subtitle =
    (!small || (featured && k >= 0.57)) &&
    contentHeight >= 88 &&
    w >= 220 &&
    !compact &&
    lines.length === 1 &&
    !!description
      ? wrap(description, available, featured ? 14 : 13, 445, featured ? 2 : 1)
      : []
  const lineHeight = featured ? 19 : 17
  const infoHeight = subtitle.length ? subtitle.length * lineHeight + 5 : 0
  const mid = (contentHeight - (featured && rail ? strip - 4 : 0) - infoHeight) / 2
  const border = rail ? (mark?.kind === 'running' ? '#a6c5ec' : '#b6a7ed') : '#d1d4df'
  return (
    <>
      <rect
        x=".5"
        y=".5"
        width={Math.max(0, w - 1)}
        height={Math.max(0, h - 1)}
        rx={compact ? 8 : featured ? 15 : 12}
        fill="#fff"
        stroke={border}
        strokeWidth={featured ? 1.4 : 1.15}
        // Skip the two blur passes at overview scales. Exports render at k = 1.
        filter={k > overviewZoom ? 'url(#tile-shadow)' : undefined}
      />
      <Part glyph={n.glyph} color={n.color} x={left} y={(contentHeight - size) / 2} size={size} />
      <text
        x={pad}
        fill={ink}
        fontSize={f}
        fontWeight={featured ? 625 : 575}
        letterSpacing={featured ? -0.55 : -0.28}
      >
        {lines.map((line, i) => (
          <tspan key={i} x={pad} y={mid + 0.34 * f + (i - (lines.length - 1) * 0.5) * l}>
            {line}
          </tspan>
        ))}
      </text>
      {!!subtitle.length && (
        <text
          x={pad}
          fill={featured ? '#484c5c' : '#636978'}
          fontWeight="440"
          fontSize={featured ? 14 : 13}
          letterSpacing="-.09"
        >
          {subtitle.map((line, i) => (
            <tspan key={i} x={pad} y={mid + 0.68 * f + lineHeight * (i + 1)}>
              {line}
            </tspan>
          ))}
        </text>
      )}
    </>
  )
}

type OpenPin = (id: string) => void

const activityScale = (k: number) => clamp(1 / k, 0.72, 2.6)

// Leave the frame heading above the left edge unobstructed. Fit the badge
// between the top connector and whichever action occupies the right corner.
function ProjectPin({ n, k, corner, open }: { n: Block; k: number; corner: number; open?: OpenPin }) {
  const link = n.projectLink!
  const version = 'v' + link.versionNumber
  const title = link.projectName + ' ' + version
  const inset = Math.max(corner, Math.min(14, n.width * 0.1))
  const room = n.width / 2 - inset - 8
  if (room < 8) return null
  const text = Math.ceil(width(version, 12.5, 620))
  const layers = room * k >= text + 31
  const w = text + (layers ? 31 : 14)
  const scale = Math.min(1 / k, 1.9, room / w)
  const x = n.width - inset - w * scale
  const y = Math.min(10 * scale, n.style === 'icon' ? 0 : n.height * 0.1) - 22 * scale
  return (
    <g
      transform={`translate(${x} ${y}) scale(${scale})`}
      data-project-pin={open && n.id}
      className={open && 'context-link'}
      role={open && 'button'}
      tabIndex={open && 0}
      aria-label={open && 'Open pinned version · ' + title}
      aria-description={open && link.versionName}
      onKeyDown={
        open &&
        ((e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) open(n.id)
        })
      }
      onPointerDown={
        open &&
        ((e) => {
          if (e.button === 0) e.stopPropagation()
        })
      }
      onDoubleClick={open && ((e) => e.stopPropagation())}
      onClick={
        open &&
        ((e) => {
          e.stopPropagation()
          open(n.id)
        })
      }
    >
      <title>{title + ' · ' + link.versionName}</title>
      {open && <path d={`M0 -2H${w}V24H0Z`} fill="transparent" />}
      <rect className={open && 'rail-bg'} width={w} height="22" rx="7" fill="#f4f1ff" stroke="#cabff0" />
      {layers && (
        <path
          d="M7 8.7 13 5.5 19 8.7 13 12Z M7 11.2 13 14.5 19 11.2 M7 13.7 13 17 19 13.7"
          fill="none"
          stroke="#6751bc"
          strokeWidth="1.35"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      <text x={layers ? 24 : 7} y="15.3" fontSize="12.5" fontWeight="620" fill="#523e9b">
        {version}
      </text>
    </g>
  )
}

function ContextButton({ n, mark, rail, k }: { n: Block; mark: ActivityMark; rail: boolean; k: number }) {
  const { kind, passage } = mark
  const w = n.width,
    h = n.height
  const featured = w >= 305 && h >= 122 && rail
  const decision = kind === 'decision'
  const running = kind === 'running'
  const label = decision
    ? 'Decision'
    : running
      ? 'Agent running'
      : kind === 'proposal'
        ? passage.message.proposal!.title
        : 'Discussion'
  const Icon = decision
    ? CheckCircleIcon
    : running
      ? SpinnerGapIcon
      : kind === 'proposal'
        ? GitDiffIcon
        : ChatCircleDotsIcon
  const color = decision ? '#1f8267' : running ? '#2d68ac' : kind === 'proposal' ? '#6041c7' : '#52576a'
  const open = () =>
    kind === 'proposal'
      ? previewProposal(passage.message.id, passage.thread.id)
      : selectThread(passage.thread.id, passage.message.id, {
          boardId: currentBoard().id,
          itemId: n.id,
          inPlace: true,
          decisionId: passage.decision?.id,
        })
  const scale = activityScale(k)
  const condensed = k < 0.7
  const strip = railHeight(h, k)
  const x = featured ? (k < detailZoom ? 109 : 137) : 0
  const y = h - strip - (featured ? 13 : 0)
  const space = w - x - (featured ? 14 : 0)
  const count = passage.message.proposal?.changes.length ?? 0
  const compact = decision ? 'Why?' : running ? 'Running' : count === 1 ? '1 change' : count + ' changes'
  const name =
    label +
    (decision && passage.message.versionId
      ? ' · ' + versionLabel(currentProject(), passage.message.versionId)
      : '')
  const font = condensed ? Math.min(12.2 / k, strip * 0.63, 29) : featured ? 12.7 : 13
  const icon = condensed ? font * 1.2 : 16
  const left = featured ? 0 : 13
  const textX = left + icon + (condensed ? 8 : 6)
  const trail = decision && !condensed ? 69 : 30
  const Arrow = decision ? CaretDownIcon : ArrowUpRightIcon
  const showArrow = !condensed || space * k > 102
  const available = space - textX - (showArrow ? trail : 10)
  const colorText = featured ? '#5c48ad' : color
  const line = condensed ? compact : name
  const hitHeight = condensed ? Math.min(24 / k, strip + 12) : strip
  return (
    <g
      data-handle="context"
      data-context={n.id}
      className={'context-link ' + kind}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          open()
        }
      }}
      onPointerEnter={() => highlightMessage(passage.message)}
      onPointerLeave={() => highlightMessage()}
      onPointerDown={(e) => {
        e.stopPropagation()
      }}
      onClick={(e) => {
        e.stopPropagation()
        open()
      }}
    >
      <title>
        {kind === 'proposal'
          ? 'Preview ' + label
          : running
            ? 'View progress'
            : 'See the history of ' + n.title}
      </title>
      <g aria-hidden="true">
        {rail ? (
          <g transform={`translate(${x} ${y})`}>
            {featured ? (
              <rect width={space} height={strip} rx="6" fill="transparent" />
            ) : (
              <>
                <path
                  className="rail-bg"
                  d={`M1 0H${w - 1}V${strip - 13}q0 12-12 12H13Q1 ${strip - 1} 1 ${strip - 13}Z`}
                  fill={decision ? '#eef9f5' : '#f4f1ff'}
                />
                <path d={'M1 0H' + (w - 1)} stroke={decision ? '#d3ebe2' : '#e3ddf7'} />
              </>
            )}
            <g color={color} transform={`translate(${left} ${(strip - icon) / 2})`}>
              <Icon
                size={icon}
                weight={decision ? 'fill' : 'regular'}
                className={running ? 'spin' : undefined}
              />
            </g>
            <text x={textX} y={strip / 2 + font * 0.35} fontSize={font} fill={colorText} fontWeight="535">
              {short(line, available, font, 535)}
            </text>
            {decision && !condensed && (
              <text
                x={space - (featured ? 21 : 32)}
                y={strip / 2 + 4.5}
                fontWeight="550"
                textAnchor="end"
                fill={colorText}
                fontSize="13"
              >
                Why?
              </text>
            )}
            {showArrow && (
              <g transform={`translate(${space - (featured ? 17 : 25)} ${strip / 2 - 7})`} color={colorText}>
                <Arrow size={14} />
              </g>
            )}
          </g>
        ) : (
          <g transform={`translate(${w - 6} 5) scale(${scale})`}>
            <circle
              r="12.5"
              stroke={kind === 'discussion' ? '#d1d3df' : '#fff'}
              strokeWidth="1.5"
              fill={kind === 'discussion' ? '#fff' : color}
            />
            <g transform="translate(-7.5 -7.5)" color={kind === 'discussion' ? color : 'white'}>
              <Icon
                size={15}
                weight={decision ? 'fill' : 'regular'}
                className={running ? 'spin' : undefined}
              />
            </g>
          </g>
        )}
      </g>
      <rect
        className="context-hit"
        role="button"
        tabIndex={0}
        aria-label={(kind === 'proposal' ? 'Preview ' : decision ? 'Why? ' : '') + label + ' on ' + n.title}
        aria-description={
          decision && passage.message.versionId
            ? 'Decision from ' + versionLabel(currentProject(), passage.message.versionId)
            : undefined
        }
        fill="transparent"
        x={rail ? x : w - 6 - 13 * scale}
        y={rail ? y - (hitHeight - strip) / 2 : 5 - 13 * scale}
        width={rail ? space : 26 * scale}
        height={rail ? hitHeight : 26 * scale}
        rx={rail ? 6 : 13 * scale}
      />
    </g>
  )
}

function Annotation({ n }: { n: Block }) {
  const w = n.width,
    h = n.height,
    p = paint[n.color],
    note = n.kind === 'note'
  if (n.kind === 'image' && n.image) {
    return (
      <image
        href={imageURL(n.image)}
        width={w}
        height={h}
        preserveAspectRatio="xMidYMid meet"
        pointerEvents="none"
      >
        <title>{n.title}</title>
        {n.body && <desc>{n.body}</desc>}
      </image>
    )
  }
  if (n.kind === 'drawing') {
    const pts = n.points ?? []
    const d = smooth(pts.map(([x, y]) => [x * w, y * h]))
    return (
      <g strokeLinecap="round" fill="none" strokeLinejoin="round">
        <path d={d} stroke="transparent" strokeWidth="15" />
        <path d={d} stroke={n.color === 'slate' ? ink : p.deep} strokeWidth="2.5" />
      </g>
    )
  }
  const titleSize = note ? 16 : 22
  const left = note ? 16 : 0
  const lines = wrap(n.title, w - left * 2, titleSize, 580, Math.max(1, Math.floor((h - left) / 26)))
  const start = lines.length * titleSize * 1.28 + left
  const body = wrap(n.body, w - 2 * left, 14.5, 435, Math.floor((h - start - 7) / 20))
  return (
    <>
      <rect
        width={w}
        height={h}
        fill={note ? (n.color === 'amber' ? '#fff4c9' : p.light) : 'transparent'}
        rx={note ? 6 : 0}
        filter={note ? 'url(#tile-shadow)' : undefined}
      />
      {note && <path d={`M${w - 15} ${h}l15-15v10q0 5-5 5Z`} fill={p.mid} opacity=".36" />}
      <text
        fontSize={titleSize}
        fontWeight="580"
        letterSpacing="-.35"
        fill={note || n.color === 'slate' ? ink : p.ink}
      >
        {lines.map((line, i) => (
          <tspan x={left} key={i} y={left + titleSize * (0.83 + 1.28 * i)}>
            {line}
          </tspan>
        ))}
      </text>
      <text fontSize="14.5" fontWeight="435" fill={ink}>
        {body.map((line, i) =>
          start + i * 20 + 23 < h - 3 ? (
            <tspan key={i} x={left} y={start + i * 20 + 19}>
              {line}
            </tspan>
          ) : null,
        )}
      </text>
    </>
  )
}

const NodePart = memo(function NodePart({
  node: n,
  visible,
  selected,
  diff,
  connect,
  over,
  editable,
  comparison,
  mark,
  k,
  related,
  onProjectPin,
}: {
  onProjectPin?: OpenPin
  related?: boolean
  mark?: ActivityMark
  k: number
  node: Block
  visible: boolean
  selected: boolean
  diff?: ChangeSummary['action']
  connect: boolean
  over: boolean
  editable: boolean
  comparison?: 'before' | 'after'
}) {
  const w = n.width,
    h = n.height
  const rail =
    !!mark &&
    mark.kind !== 'discussion' &&
    n.kind === 'component' &&
    n.style !== 'icon' &&
    w >= 188 &&
    h >= 90
  const ports = visible && editable && n.kind !== 'drawing' && (selected || connect || over)
  return (
    <>
      <g
        data-node={n.id}
        className={'scene-node type-' + n.kind}
        data-change={comparison && diff}
        opacity={diff === 'removed' && !comparison ? 0.62 : 1}
      >
        {visible && (
          <g aria-hidden="true">
            {n.kind === 'group' ? (
              <Group n={n} k={k} />
            ) : n.kind === 'component' ? (
              <Tile n={n} mark={mark} rail={rail} k={k} />
            ) : (
              <Annotation n={n} />
            )}
          </g>
        )}
        {/* Offscreen targets retain their address and tab order without a
            transformed, painted group for every invisible component. */}
        <rect
          data-handle="select"
          className="tile-hit"
          x={visible ? undefined : n.x}
          y={visible ? undefined : n.y}
          width={w}
          height={h}
          rx={n.kind === 'group' ? 18 : n.kind === 'image' ? 0 : 10}
          fill={visible ? 'transparent' : 'none'}
          pointerEvents={!visible || n.kind === 'drawing' ? 'none' : undefined}
          role="button"
          tabIndex={0}
          aria-label={comparison === 'before' ? n.title + ' · Before' : n.title}
          aria-description={
            n.projectLink
              ? [n.body.split('\n', 1)[0], n.projectLink.projectName + ' v' + n.projectLink.versionNumber]
                  .filter(Boolean)
                  .join(' · ')
              : n.body.split('\n', 1)[0] || undefined
          }
          aria-pressed={selected}
        />
        {visible && (
          <rect
            className="outline"
            data-handle="focus"
            x="-4"
            y="-4"
            width={w + 8}
            height={h + 8}
            fill="none"
            pointerEvents="none"
            stroke={selected || (connect && over) || related ? accent : diff ? styles[diff] : 'transparent'}
            strokeWidth={1.75}
            rx={n.kind === 'group' ? 19 : n.style === 'tile' ? 14 : 6}
          />
        )}
        {visible && diff && !comparison && (
          <g pointerEvents="none" data-handle="diff">
            <rect x={w - 21} y={-13} width="24" height="21" rx="6" fill={styles[diff]} />
            <text textAnchor="middle" fontSize="15" fontWeight="650" fill="white" x={w - 9} y="2">
              {diff === 'added' ? '+' : diff === 'removed' ? '−' : '~'}
            </text>
          </g>
        )}

        {ports &&
          sides.map((s) => {
            const pt = port({ x: 0, y: 0, width: w, height: h }, s)
            return (
              <g data-handle="port" key={s} data-port={s} className="port">
                <circle {...{ cx: pt.x, cy: pt.y }} r={clamp(11 / k, 7, 30)} fill="transparent" />
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={4}
                  fill="white"
                  stroke={accent}
                  strokeWidth="1.6"
                  pointerEvents="none"
                />
              </g>
            )
          })}
        {visible &&
          selected &&
          editable &&
          (
            [
              [0, 0, 'nw'],
              [w, 0, 'ne'],
              [0, h, 'sw'],
              [w, h, 'se'],
            ] as const
          ).map(([x, y, side]) => (
            <g
              data-handle="resize"
              data-resize={side}
              key={side}
              transform={`translate(${x} ${y})`}
              style={{ cursor: side + '-resize' }}
            >
              <rect
                x={-clamp(10 / k, 7, 26)}
                y={-clamp(10 / k, 7, 26)}
                width={clamp(20 / k, 14, 52)}
                height={clamp(20 / k, 14, 52)}
                fill="transparent"
              />
              <rect
                x="-4"
                y="-4"
                width="8"
                height="8"
                fill="white"
                stroke={accent}
                strokeWidth="1.6"
                rx="1.5"
                pointerEvents="none"
              />
            </g>
          ))}
        {visible && n.projectLink && (
          <ProjectPin
            n={n}
            k={k}
            corner={Math.max(diff ? 25 : 0, mark && !rail ? 10 + 13 * activityScale(k) : 0)}
            open={onProjectPin}
          />
        )}
      </g>
      {mark && !selected && <ContextButton n={n} mark={mark} rail={rail} k={k} />}
    </>
  )
})

type EdgeProps = {
  edge: Edge
  from: Block
  to: Block
  active: boolean
  visible: boolean
  diff?: ChangeSummary['action']
  flow?: string
}

// A routed flow always has both an underlay and a caption. Share their
// geometry without calculating offscreen paths or retaining deleted edges.
const flowRoutes = new WeakMap<Edge, { from: Block; to: Block; path: ReturnType<typeof route> }>()
function edgeRoute(edge: Edge, from: Block, to: Block) {
  if (!edge.fromPart && !edge.toPart) return route(edge, from, to)
  const previous = flowRoutes.get(edge)
  if (previous?.from === from && previous.to === to) return previous.path
  const path = route(edge, from, to)
  flowRoutes.set(edge, { from, to, path })
  return path
}

// The full route is available on hover and to screen readers. Keep the
// visible line short enough to scan, even for deeply nested subprojects.
function flowCaption(edge: Edge, size: number) {
  const source = edge.fromPart?.at(-1)?.title
  const target = edge.toPart?.at(-1)?.title
  const fit = (value: string, room = 220) => short(value, room, size, 590)
  if (source && target) {
    const separator = edge.arrow === 'both' ? ' ↔ ' : edge.arrow === 'none' ? ' · ' : ' → '
    const room = 220 - width(separator, size, 590)
    const sourceRoom = Math.max(room / 2, room - width(target, size, 590))
    const first = fit(source, sourceRoom)
    return first + separator + fit(target, room - width(first, size, 590))
  }
  if (!source && !target) return ''
  const prefix = edge.arrow === 'both' || edge.arrow === 'none' ? 'At ' : source ? 'From ' : 'To '
  return fit(prefix + (source || target))
}

// Lines sit behind the tiles and labels above them. Both layers only rerender
// the connections touching a moved block, even on dense diagrams.
const EdgeLine = memo(function EdgeLine({ edge: e, from, to, active, diff, visible, flow }: EdgeProps) {
  const path = visible ? edgeRoute(e, from, to) : undefined
  const stroke = active
    ? accent
    : diff
      ? styles[diff]
      : e.color && e.color !== 'slate'
        ? paint[e.color].deep
        : '#9195a3'
  const marker = 'url(#arrow-' + stroke.slice(1) + ')'
  return (
    <g
      data-edge={e.id}
      className="scene-edge"
      role="button"
      aria-label={flow || e.label || 'Connection from ' + from.title + ' to ' + to.title}
      tabIndex={0}
      fill="none"
    >
      {path && (
        <>
          {flow && <title>{flow}</title>}
          <path d={path.d} stroke="transparent" strokeWidth="16" />
          <path
            d={path.d}
            stroke={stroke}
            strokeDasharray={e.dashed ? '6 5' : undefined}
            strokeWidth={active ? 2.3 : 1.65}
            strokeLinecap="round"
            markerStart={e.arrow === 'both' ? marker : undefined}
            markerEnd={e.arrow === 'none' ? undefined : marker}
          />
          {e.arrow !== 'both' && active && (
            <circle cx={path.p.x} cy={path.p.y} r="3.5" fill="#fff" stroke={stroke} strokeWidth="1.6" />
          )}
          {active && (
            <circle cx={path.q.x} cy={path.q.y} r="4" fill="#fff" stroke={stroke} strokeWidth="1.6" />
          )}
        </>
      )}
    </g>
  )
})

const EdgeLabel = memo(function EdgeLabel({
  edge: e,
  from,
  to,
  active,
  diff,
  flow,
  k,
  mark,
}: EdgeProps & { k: number; mark?: ActivityMark }) {
  const { label } = edgeRoute(e, from, to)
  const font = clamp(9 / k, 13.5, 22)
  const partSize = font - 0.5
  const { text, part, w } = useMemo(() => {
    const text = short(e.label, 220, font, 500)
    const part = flow ? flowCaption(e, partSize) : ''
    const content = Math.max(width(text, font), part ? width(part, partSize, 590) : 0)
    return { text, part, w: Math.round(content + 22) }
  }, [e, font, flow, partSize])
  const offset = part && text ? (font + 3) / 2 : 0
  const height = font + 12.5 + 2 * offset
  return (
    <g data-edge={e.id} transform={`translate(${label.x} ${label.y})`} className="scene-edge">
      {flow && <title>{flow}</title>}
      {(e.label || part) && (
        <>
          <rect
            x={-w / 2}
            y={-height / 2}
            height={height}
            width={w}
            rx="7"
            fill={active ? accentLight : diff ? '#eef9f6' : part ? '#f8f6ff' : '#fff'}
            stroke={active ? accent : diff ? '#8dcbb6' : part ? '#cabff0' : '#dadde3'}
          />
          {e.label && (
            <text
              y={font * 0.35 - offset}
              fill={active ? accent : '#585e6a'}
              fontSize={font}
              fontWeight="500"
              textAnchor="middle"
            >
              {text}
            </text>
          )}
          {part && (
            <text
              y={partSize * 0.35 + offset}
              fill="#523e9b"
              fontSize={partSize}
              fontWeight="590"
              textAnchor="middle"
            >
              {part}
            </text>
          )}
        </>
      )}
      {mark && !active && (
        <EdgeContext
          edge={e}
          mark={mark}
          x={part ? w / 2 + 15 * activityScale(k) : e.label ? w / 2 + 15 : 0}
          k={k}
        />
      )}
    </g>
  )
})

type SceneProps = {
  board: Board
  onProjectPin?: OpenPin
  endpoints?: Map<string, Block>
  viewport?: SceneWindow
  preview?: Map<string, Block> | null
  related?: string[]
  marks?: Map<string, ActivityMark>
  expanded?: string
  k?: number
  selected?: string[]
  over?: string
  connect?: boolean
  editable?: boolean
  changes?: ChangeSummary[]
  comparison?: 'before' | 'after'
}
// Keep the same React elements for every untouched block and connection
// throughout a drag. The preview only changes the geometry of its own items.
function useLayer<T extends Block | Edge, R>(
  items: T[],
  draw: (item: T, preview?: Map<string, Block>) => R,
  preview: SceneProps['preview'],
) {
  const resting = useMemo(() => items.map((item) => draw(item)), [items, draw])
  if (!preview) return resting
  return items.map((item, i) => {
    const moving = 'from' in item ? preview.has(item.from) || preview.has(item.to) : preview.has(item.id)
    return moving ? draw(item, preview) : resting[i]
  })
}

export const Scene = memo(function Scene({
  board,
  onProjectPin,
  endpoints,
  viewport,
  preview,
  marks,
  expanded,
  related,
  k = 1,
  selected,
  over,
  connect = false,
  editable = false,
  changes,
  comparison,
}: SceneProps) {
  const nodes = useMemo(
    () => endpoints ?? new Map(board.blocks.map((n) => [n.id, n])),
    [board.blocks, endpoints],
  )
  const selectedIds = useMemo(() => new Set(selected), [selected])
  const relatedIds = useMemo(() => new Set(related), [related])
  const details = useMemo(
    () => new Map(changes?.filter((c) => c.boardId === board.id).map((c) => [c.id, c.action])),
    [changes, board.id],
  )
  // Outside this interval text and tile styles are constant. Ports, resize
  // handles and discussion markers still need the true zoom for hit targets.
  const staticZoom = clamp(k, overviewZoom, detailZoom)
  const draw = useCallback(
    (base: Block, preview?: Map<string, Block>) => {
      const n = preview?.get(base.id) ?? base
      if (n.id === expanded) return null
      const selected = selectedIds.has(n.id)
      const mark = marks?.get(n.id)
      const interactive = editable && (selected || over === n.id || connect)
      const visible = !viewport || !!mark || n.kind === 'drawing' || inScene(viewport, n)
      return (
        <g key={n.id} transform={visible ? `translate(${n.x} ${n.y})` : undefined}>
          <NodePart
            visible={visible}
            related={relatedIds.has(n.id)}
            mark={mark}
            k={!visible ? detailZoom : mark || interactive || n.projectLink ? k : staticZoom}
            onProjectPin={n.projectLink && onProjectPin}
            node={visible && n.width === base.width && n.height === base.height ? base : n}
            selected={selected}
            over={over === n.id}
            diff={details.get(n.id)}
            connect={connect && n.kind !== 'group'}
            editable={editable}
            comparison={comparison}
          />
        </g>
      )
    },
    [
      expanded,
      selectedIds,
      marks,
      editable,
      comparison,
      over,
      connect,
      viewport,
      relatedIds,
      k,
      staticZoom,
      details,
      onProjectPin,
    ],
  )
  const drawEdge = useCallback(
    (edge: Edge, preview?: Map<string, Block>) => {
      const from = preview?.get(edge.from) ?? nodes.get(edge.from),
        to = preview?.get(edge.to) ?? nodes.get(edge.to)
      if (!from || !to) return
      const mark = marks?.get(edge.id)
      const flow = edge.fromPart || edge.toPart ? connectionName(edge, from.title, to.title) : undefined
      const path = {
        edge,
        flow,
        visible: !viewport || !!mark || inScene(viewport, from, to),
        from,
        to,
        active: selectedIds.has(edge.id) || relatedIds.has(edge.id),
        diff: details.get(edge.id),
      }
      return {
        line: <EdgeLine key={edge.id} {...path} />,
        label:
          path.visible && (edge.label || flow || (mark && !path.active)) ? (
            <EdgeLabel key={edge.id} {...path} k={mark ? k : staticZoom} mark={mark} />
          ) : null,
      }
    },
    [nodes, marks, viewport, selectedIds, relatedIds, details, k, staticZoom],
  )
  const groups = useMemo(() => board.blocks.filter((n) => n.kind === 'group'), [board.blocks])
  const tiles = useMemo(() => board.blocks.filter((n) => n.kind !== 'group'), [board.blocks])
  const frames = useLayer(groups, draw, preview)
  const blocks = useLayer(tiles, draw, preview)
  const paths = useLayer(board.edges, drawEdge, preview)
  return (
    <g className="scene" fontFamily="Geist Variable, Arial, sans-serif" fontWeight="450">
      {frames}
      {paths.map((path) => path?.line)}
      {/* Labels belong with their paths. Pasted pictures cover both, and
          later annotations can still sit above the picture. */}
      {paths.map((path) => path?.label)}
      {blocks}
    </g>
  )
})

function EdgeContext({ edge, mark, x, k }: { edge: Edge; mark: ActivityMark; x: number; k: number }) {
  const { kind, passage } = mark
  const proposal = kind === 'proposal'
  const Icon =
    kind === 'running'
      ? SpinnerGapIcon
      : kind === 'decision'
        ? CheckCircleIcon
        : proposal
          ? GitDiffIcon
          : ChatCircleDotsIcon
  const name = reference(currentBoard(), edge.id)?.title ?? 'connection'
  const open = () =>
    proposal
      ? previewProposal(passage.message.id, passage.thread.id)
      : selectThread(passage.thread.id, passage.message.id, {
          boardId: currentBoard().id,
          itemId: edge.id,
          inPlace: true,
          decisionId: passage.decision?.id,
        })
  return (
    <g
      className={'context-link ' + kind}
      role="button"
      tabIndex={0}
      data-handle="context"
      data-context={edge.id}
      aria-label={
        (proposal ? 'Preview changes on ' : kind === 'decision' ? 'Why? Decision on ' : 'Discussion on ') +
        name
      }
      transform={`translate(${x} 0) scale(${activityScale(k)})`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          open()
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        open()
      }}
    >
      <circle r="12" stroke="#fff" strokeWidth={1.5} fill={kind === 'decision' ? '#20795e' : '#614cc2'} />
      <g transform="translate(-7.5 -7.5)" color="white">
        <Icon size={15} weight={kind === 'decision' ? 'fill' : 'regular'} />
      </g>
    </g>
  )
}
