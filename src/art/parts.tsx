import type { ReactNode } from 'react'
import type { Color, Glyph } from '../lib/model'

export const paint = {
  slate: {
    ink: '#444957',
    deep: '#696e80',
    mid: '#9ea5b6',
    pale: '#d9dee8',
    light: '#f0f2f6',
    bg: '#f5f6f8',
  },
  blue: { ink: '#254e97', deep: '#3b6cd2', mid: '#77a3ff', pale: '#b8d5ff', light: '#e0edff', bg: '#eff5ff' },
  sky: { ink: '#156286', deep: '#288fbf', mid: '#62c7e8', pale: '#a4e4fb', light: '#daf4ff', bg: '#effaff' },
  mint: { ink: '#196550', deep: '#269678', mid: '#5cc7ac', pale: '#a4ebcc', light: '#d2f8e4', bg: '#ecfaf3' },
  amber: {
    ink: '#914d16',
    deep: '#de8029',
    mid: '#ffaf4f',
    pale: '#ffda90',
    light: '#fff0cc',
    bg: '#fff8e9',
  },
  rose: { ink: '#9e3851', deep: '#cc546f', mid: '#f58b9e', pale: '#ffbfca', light: '#ffe0e6', bg: '#fff0f3' },
  violet: {
    ink: '#47358c',
    deep: '#7658d4',
    mid: '#a28aec',
    pale: '#cabdff',
    light: '#e7dfff',
    bg: '#f4f1ff',
  },
}
type Paint = (typeof paint)[Color]

export const glyphNames: Record<Glyph, string> = {
  terminal: 'Terminal',
  apps: 'Application',
  files: 'Folder',
  cpu: 'Processor',
  memory: 'Memory',
  clock: 'Clock',
  network: 'Network',
  drive: 'Disk',
  services: 'Services',
  database: 'Database',
  chip: 'Kernel',
  layers: 'Layers',
  security: 'Shield',
  display: 'Screen',
  server: 'Server',
  box: 'Package',
  message: 'Message',
  code: 'Code',
  chipset: 'RAM',
}
const seq = (n: number) => Array.from({ length: n }, (_, i) => i)

// All parts share a 2:1 projection. Drawing the three faces individually
// keeps the same silhouette in the editor, on the minimap and in vector exports.
function Plate({
  y,
  w = 42,
  h = 9,
  top,
  left,
  right,
  stroke,
  children,
  sw = 1.8,
}: {
  y: number
  w?: number
  h?: number
  top: string
  left: string
  right: string
  stroke: string
  sw?: number
  children?: ReactNode
}) {
  const r = w / 2
  return (
    <g
      transform={'translate(50 ' + y + ')'}
      stroke={stroke}
      strokeWidth={sw}
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path
        d={`M${-w} 0 v${h} q0 1.6 2.5 2.85 L-3 ${r + h - 0.15} Q0 ${r + h + 1.25} 3 ${r + h - 0.15} L${w - 2.5} ${h + 2.85} Q${w} ${h + 1.6} ${w} ${h} V0 Z`}
        fill={right}
      />
      <path d={`M${-w + 1} 0v${h}q0 .8 2 1.9L0 ${r + h - 0.3}V${r - 2}Z`} stroke="none" fill={left} />
      <path
        d={`M-3 ${-r + 0.15}Q0 ${-r - 1.25} 3 ${-r + 0.15}L${w - 2.5} -2.85Q${w + 2.45} 0 ${w - 2.5} 2.85L3 ${r - 0.15}Q0 ${r + 1.25} -3 ${r - 0.15}L${-w + 2.5} 2.85Q${-w - 2.45} 0 ${-w + 2.5} -2.85Z`}
        fill={top}
      />
      <path d={`M0 ${r + 1}v${h - 2}`} strokeWidth={sw * 0.82} opacity=".75" />
      {children}
    </g>
  )
}
function Chip({ p, hero = false }: { p: Paint; hero?: boolean }) {
  const base = hero ? 61 : 49,
    ink = hero ? '#453479' : p.ink
  return (
    <g strokeLinejoin="round" strokeLinecap="round">
      {[-1, 1].map((i) => (
        <g key={i} transform={'translate(50 ' + (base + 6) + ') scale(' + i + ' 1)'}>
          {seq(7).map((k) => (
            <path
              key={k}
              transform={'translate(' + (k * 5 + 4) + ' ' + (24 - k * 2.5) + ')'}
              d="M-6 -6 4 -1V4L8 6 5 7.5 0 5V0L-9 -4"
              fill="#fbfcff"
              stroke={ink}
              strokeWidth="1.25"
            />
          ))}
          {seq(6).map((k) => (
            <path
              key={k}
              transform={'translate(' + (k * 5.3 + 7) + ' ' + (-30 + k * 2.65) + ')'}
              d="M0 0 5 -3 9 -1 3 3"
              fill="#eaedf8"
              stroke={ink}
              strokeWidth="1.25"
            />
          ))}
        </g>
      ))}
      <Plate y={base} w={40} h={9} stroke={ink} top={p.pale} left={p.deep} right={p.ink} sw={1.45}>
        <path d="M-35 0 0-18 35 0 0 18Z" fill={p.mid} stroke={ink} strokeWidth={1} />
        {seq(5).map((k) => (
          <path key={k} d={`M${-33 + k * 5.5} ${7 + k * 2.75}v3`} stroke="#fff" strokeWidth={1.2} />
        ))}
      </Plate>
      {hero && (
        <>
          <Plate y={48} w={34} h={6} stroke={ink} left="#8671ea" right="#6046be" top="#aa95fd" sw={1.4} />
          <Plate y={37} w={36} h={6} stroke={ink} left="#ae9efa" right="#7d64df" top="#e0d7ff" sw={1.4}>
            <path d="M-24 5l10 5m29 .5 9-4.5" stroke="#fff" strokeWidth={1.2} />
          </Plate>
        </>
      )}
      <Plate
        y={hero ? 23 : 39}
        w={hero ? 36 : 29}
        h={hero ? 8 : 10}
        stroke={ink}
        top={hero ? '#9376ee' : p.light}
        left={hero ? '#7857d8' : p.mid}
        right={hero ? '#573abb' : p.deep}
        sw={hero ? 1.45 : 1.8}
      >
        <path
          d={hero ? 'M-32 0 0 -16 32 0' : 'M-25 0 0 -12 25 0'}
          stroke="#fff"
          opacity=".72"
          strokeWidth="1.25"
          fill="none"
        />
        {hero ? (
          <g fill="#fff" stroke="none">
            <path d="M-14 0 0-7 14 0 0 7Z" />
            <path d="M-14 4l3-1.5L0 8l11-5.5L14 4 0 11Z" opacity=".83" />
            <path d="M-14-4l3-1.5L0-11l11 5.5L14-4l-3 1.5L0-8l-11 5.5Z" opacity=".83" />
          </g>
        ) : (
          <g fill="none" stroke={p.deep} strokeWidth="2.5">
            <path d="M-12 0 0-6 12 0 0 6Z" />
            <path d="M-5 0 0-2.5 5 0 0 2.5Z" fill={p.mid} />
          </g>
        )}
        <circle r="1.55" cx={hero ? -25 : -21} fill={p.ink} stroke="none" />
      </Plate>
    </g>
  )
}

function WindowPart({ p, kind }: { p: Paint; kind: Glyph }) {
  const dark = kind === 'terminal' || kind === 'code'
  function pane(x: number, y: number, back = false) {
    return (
      <g transform={`matrix(1 .38 0 1 ${x} ${y})`} stroke={p.ink} strokeWidth={2.45} strokeLinejoin="round">
        <path d="M2 2 8-3Q10-5 13-5H65Q70-5 70 1V46Q70 50 67 53L61 58" fill={p.mid} />
        <path d="M2 2 8-3Q10-5 13-5H65Q68-5 69-3L63 4Z" fill={p.light} strokeWidth="1.5" />
        <rect x={0} y={0} width="64" height="58" rx="6" fill={dark ? '#3b365b' : back ? p.pale : '#fcfdff'} />
        <path d="M0 13V6Q0 0 6 0H58Q64 0 64 6V13Z" fill={p.mid} />
        {seq(3).map((i) => (
          <circle key={i} fill={p.ink} stroke="none" r={1.85} cx={8 + 6 * i} cy={6.5} />
        ))}
        {!back &&
          (dark ? (
            <path
              d={kind === 'terminal' ? 'M13 25l9 8-9 8m15-1h14' : 'M21 26l-9 9 9 9m21-18 9 9-9 9m-7-21-6 24'}
              stroke="#f5f1ff"
              strokeWidth={4}
              strokeLinecap="round"
              fill="none"
            />
          ) : (
            <g stroke={p.deep} strokeWidth={2}>
              <rect x="8" y="21" width="20" height="28" rx="3" fill={p.pale} />
              <path d="M35 23H55M35 30H51M35 37H54M35 44H45" strokeLinecap="round" strokeWidth="3" />
            </g>
          ))}
      </g>
    )
  }
  return (
    <>
      {kind === 'apps' && pane(22, 8, true)}
      {pane(8, kind === 'apps' ? 14 : 10)}
    </>
  )
}
function Drives({ p, stack }: { p: Paint; stack: number }) {
  return (
    <>
      {seq(stack).map((i) => (
        <Plate
          key={i}
          w={40}
          y={stack === 1 ? 39 : 63 - i * 19}
          h={stack === 1 ? 18 : 13}
          stroke={p.ink}
          left={p.mid}
          right={p.deep}
          top={i === stack - 1 ? p.light : p.pale}
          sw={2.25}
        >
          <path d="M-32 0 0 -16 32 0 0 16Z" fill={p.pale} stroke={p.mid} strokeWidth="1.5" />
          {stack === 1 ? (
            <>
              <ellipse cy="-1" rx="17" ry="8.5" fill="#fff" stroke={p.ink} />
              <ellipse cy="-1" rx="6" ry="3" fill={p.mid} stroke={p.deep} />
              <path d="m4 1 16 0-2 6Z" fill="#fff" />
            </>
          ) : i === stack - 1 ? (
            <path d="M-15 0 0-7.6 15 0 0 7.6Z" fill={p.mid} stroke={p.deep} />
          ) : null}
          <path d="M-32 12l14 7" stroke={p.ink} strokeWidth="3.5" />
          <path d="m17 18 2-1m5-2 2-1m5-2 2-1" stroke="#fff" strokeWidth="2.5" />
        </Plate>
      ))}
    </>
  )
}
function Memory({ p, ram }: { p: Paint; ram: boolean }) {
  if (!ram)
    return (
      <>
        {[0, 1, 2].map((i) => (
          <g
            key={i}
            transform={`matrix(1 -.48 0 1 ${11 + i * 10} ${50 + i * 9})`}
            stroke={p.ink}
            strokeWidth={2.2}
            strokeLinejoin="round"
          >
            <rect x="4" y="-1" width="55" height="30" rx="3" fill={p.pale} />
            <rect y="-4" width="55" height="30" rx="3" fill={i === 2 ? p.mid : p.light} />
            <path d="M7 4H45M7 11H37" stroke={p.deep} strokeWidth="3" strokeLinecap="round" />
            <path d="M9 20H12M18 20H21M27 20H30M36 20H39M45 20H48" stroke="#fff" strokeWidth="4" />
          </g>
        ))}
      </>
    )
  return (
    <g transform="matrix(1 .43 0 1 7 11)" stroke={p.ink} strokeWidth={2.3} strokeLinejoin="round">
      <path d="M0 3 6-3H84V35L78 41Z" fill={p.light} />
      <path d="M0 3H78V38H43V33H38V38H0Z" fill={p.mid} />
      {seq(4).map((i) => (
        <rect key={i} x={6 + 17 * i} y="9" width="12" height="17" rx="1" fill={p.ink} />
      ))}
      {seq(12).map((i) => (
        <path key={i} d={`M${5 + 5.75 * i + (i > 5 ? 5 : 0)} 31v7`} stroke="#ffd076" strokeWidth="3.4" />
      ))}
      <path d="M78 3 84-3" />
    </g>
  )
}
function Timer({ p }: { p: Paint }) {
  return (
    <g stroke={p.ink} strokeWidth="2.4" strokeLinejoin="round">
      <path d="M22 23 35 14C47 5 64 10 77 27S91 67 76 77L62 86Z" fill={p.mid} />
      <g transform="matrix(1 .36 0 1 44 52)">
        <ellipse rx="32" ry="36" fill={p.pale} />
        <ellipse rx="25" ry="28.5" fill="#fffaf1" strokeWidth="2" />
        <g strokeLinecap="round">
          {seq(12).map((i) => (
            <path
              key={i}
              d="M0-20v2.5"
              transform={`scale(1 1.13) rotate(${i * 30})`}
              strokeWidth={i % 3 ? 1.45 : 2.4}
            />
          ))}
          <path d="M0-14V0L12 5" fill="none" strokeWidth="4" />
          <circle r="3" fill={p.mid} />
        </g>
      </g>
    </g>
  )
}
function Accessories({ p, kind }: { p: Paint; kind: Glyph }) {
  if (kind === 'database')
    return (
      <g stroke={p.ink} strokeWidth={2.4}>
        {[0, 1, 2].map((i) => (
          <g key={i} transform={`translate(0,${62 - 19 * i})`}>
            <path d="M16 0v15a34 14 0 0 0 68 0V0" fill={p.mid} />
            <ellipse cx="50" rx="34" ry="14" fill={p.light} />
            <path d="m25 15 7 3" stroke="#fff" strokeLinecap="round" strokeWidth="3" />
          </g>
        ))}
      </g>
    )
  if (kind === 'files')
    return (
      <g stroke={p.ink} strokeWidth="2.3" strokeLinejoin="round" transform="matrix(1 .4 0 1 7 6)">
        <path d="M4 5h27l6 8h43v46H4Z" fill={p.mid} />
        <path d="M12 16h58v36H12Z" fill="white" />
        <path d="M4 59 0 25h32l8-7h36l4 41Z" fill={p.pale} />
      </g>
    )
  if (kind === 'security')
    return (
      <g stroke={p.ink} strokeLinejoin="round" strokeWidth="2.3">
        <path d="m49 9 38 15v27q0 27-32 40L24 59 15 30Z" fill={p.deep} />
        <path d="M15 30 39 14 76 30V55Q76 80 55 91 15 73 15 42Z" fill={p.pale} />
        <path d="M32 48 43 61 60 41" stroke={p.ink} fill="none" strokeLinecap="round" strokeWidth="6" />
      </g>
    )
  if (kind === 'display')
    return (
      <>
        <Plate y={77} w={23} h={4} stroke={p.ink} left={p.mid} right={p.deep} top={p.pale} />
        <path d="M50 69v8" stroke={p.ink} strokeWidth="9" />
        <g transform="matrix(1 .3 0 1 10 8)" stroke={p.ink} strokeWidth={2.4}>
          <rect width="80" height="52" rx="6" fill={p.deep} />
          <rect x="5" y="5" width="70" height="42" rx="2" fill={p.light} />
          <path d="m10 37 16-15 11 12 9-7 23 14H10" stroke="none" fill={p.mid} />
        </g>
      </>
    )
  if (kind === 'message')
    return (
      <g stroke={p.ink} strokeWidth={2.5} strokeLinejoin="round" transform="matrix(1 -.35 0 1 11 35)">
        <path d="M8 0H68Q76 0 76 8V42Q76 50 68 50H33L12 65V50H8Q0 50 0 42V8Q0 0 8 0Z" fill={p.pale} />
        <path d="M17 16H59M17 26H50M17 36H36" strokeWidth={4} strokeLinecap="round" />
      </g>
    )
  if (kind === 'network')
    return (
      <>
        <path d="M50 27 15 66 50 83 85 66ZM15 66H85" fill="none" stroke={p.ink} strokeWidth="4" />
        {[
          [50, 26],
          [19, 60],
          [81, 60],
          [50, 77],
        ].map(([x, y]) => (
          <g transform={`translate(${x - 50} ${y})`} key={y + x}>
            <Plate w={16} y={-8} h={12} top={p.light} left={p.mid} right={p.deep} stroke={p.ink} />
          </g>
        ))}
      </>
    )
  return (
    <>
      {seq(kind === 'layers' ? 3 : 1).map((i) => (
        <Plate
          key={i}
          y={kind === 'layers' ? 65 - i * 20 : 31}
          w={38}
          h={kind === 'layers' ? 7 : 40}
          sw={2.4}
          stroke={p.ink}
          left={p.mid}
          right={p.deep}
          top={p.light}
        >
          {kind === 'box' && <path d="M-22 9 16-10 25-6-14 14V28L-22 24Z" fill={p.pale} />}
        </Plate>
      ))}
    </>
  )
}

export function Part({
  glyph,
  color,
  x = 0,
  y = 0,
  size = 64,
}: {
  glyph: Glyph
  color: Color
  x?: number
  y?: number
  size?: number
}) {
  const p = paint[color]
  const art =
    glyph === 'cpu' || glyph === 'chip' ? (
      <Chip p={p} hero={glyph === 'chip'} />
    ) : glyph === 'apps' || glyph === 'terminal' || glyph === 'code' ? (
      <WindowPart p={p} kind={glyph} />
    ) : glyph === 'drive' || glyph === 'services' || glyph === 'server' ? (
      <Drives p={p} stack={glyph === 'drive' ? 1 : glyph === 'server' ? 2 : 3} />
    ) : glyph === 'clock' ? (
      <Timer p={p} />
    ) : glyph === 'memory' || glyph === 'chipset' ? (
      <Memory p={p} ram={glyph === 'chipset'} />
    ) : (
      <Accessories p={p} kind={glyph} />
    )
  return (
    <svg x={x} y={y} width={size} height={size} viewBox="0 0 100 100" overflow="visible" aria-hidden="true">
      {art}
    </svg>
  )
}
