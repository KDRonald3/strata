import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { blankProject } from '../src/lib/example.ts'
import type { ActivityMark } from '../src/lib/context.ts'
import type { Block, Board, Edge } from '../src/lib/model.ts'

// Render the same SVG tree used by the editor and its image exporter. With
// no canvas in Node the scene uses its fallback font measurements.
let Scene: typeof import('../src/components/Scene.tsx').Scene
const globals = {
  innerWidth: 1440,
  window: new EventTarget(),
  document: Object.assign(new EventTarget(), {
    fonts: new EventTarget(),
    createElement: () => ({ getContext: () => null }),
  }),
  localStorage: { getItem: () => null },
}
const saved = new Map(
  Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
)
before(async () => {
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { value, configurable: true })
  Scene = (await import('../src/components/Scene.tsx')).Scene
})
after(() => {
  for (const [key, old] of saved)
    if (old) Object.defineProperty(globalThis, key, old)
    else Reflect.deleteProperty(globalThis, key)
})

function node(id: string, title: string, x: number): Block {
  return {
    id,
    title,
    kind: 'component',
    x,
    y: 0,
    width: 200,
    height: 90,
    color: 'mint',
    glyph: 'chip',
    body: '',
  }
}
function board(edge: Partial<Edge>): Board {
  return {
    id: 'main',
    title: 'OS',
    blocks: [node('io', 'I/O devices', 0), node('kernel', 'Microkernel', 540)],
    edges: [{ id: 'flow', from: 'io', to: 'kernel', label: '', ...edge }],
  }
}
const step = (title: string) => ({ boardId: 'inside', blockId: 'part', title })
const toPart = [step('Interrupts & I/O'), step('Vector table')]
function render(canvas: Board, props = {}) {
  return renderToStaticMarkup(createElement('svg', null, createElement(Scene, { board: canvas, ...props })))
}

test('a flow without a label has a visible destination and the full breadcrumb in SVG and accessibility text', () => {
  const svg = render(board({ toPart }))
  assert.match(svg, /<text [^>]+>To Vector table<\/text>/)
  const trail = 'I/O devices → Microkernel › Interrupts &amp; I/O › Vector table'
  assert.ok(svg.includes('aria-label="' + trail + '"'))
  assert.ok(svg.includes('<title>' + trail + '</title>'))
  assert.equal(svg.match(/marker-end=/g)?.length, 1)
})

test('a user label survives alongside the inner source and target for every arrow style', () => {
  for (const [arrow, symbol] of [
    ['both', '↔'],
    ['end', '→'],
    ['none', '·'],
  ] as const) {
    const svg = render(board({ label: 'Interrupt', fromPart: [step('DMA')], toPart, arrow }))
    assert.ok(svg.includes('>Interrupt</text>'))
    assert.ok(svg.includes('>DMA ' + symbol + ' Vector table</text>'))
  }
  const svg = render(board({ fromPart: [step('DMA')] }))
  assert.ok(svg.includes('>From DMA</text>'))
})

test('both long names are visible as clipped text with full names retained on hover', () => {
  const source = 'Driver ' + 's'.repeat(134)
  const target = 'Handler ' + 't'.repeat(131)
  const svg = render(board({ fromPart: [step(source)], toPart: [step(target)] }))
  assert.match(svg, /<text [^>]+>Driver [s]+… → Handler [t]+…<\/text>/)
  assert.ok(svg.includes('› ' + source + ' → Microkernel › ' + target))
})

test('ordinary connections keep their original labels and no extra visible text', () => {
  const plain = render(board({}))
  assert.ok(plain.includes('aria-label="Connection from I/O devices to Microkernel"'))
  assert.equal(plain.match(/data-edge="flow"/g)?.length, 1)
  const labeled = render(board({ label: 'Interrupt' }))
  assert.ok(labeled.includes('aria-label="Interrupt"'))
  assert.equal(labeled.match(/>Interrupt<\/text>/g)?.length, 1)
})

test('dragging a linked component moves the routed line and its caption together', () => {
  const canvas = board({ toPart })
  const staticView = render(canvas)
  const preview = new Map([['kernel', { ...canvas.blocks[1], x: 700 }]])
  const moving = render(canvas, { preview })
  assert.ok(staticView.includes('data-edge="flow" transform="translate(370 45)"'))
  assert.ok(moving.includes('data-edge="flow" transform="translate(450 45)"'))
  assert.ok(moving.includes('L700 45'))
  assert.equal(render(canvas), staticView)
})

test('the discussion button clears a routed label even at overview zoom', async () => {
  const canvas = board({ toPart })
  const project = blankProject('OS')
  project.boards = [canvas]
  const { set } = await import('../src/state.ts')
  set({ workspace: { schema: 1, projects: [project] }, projectId: project.id, boardId: canvas.id })
  const discussion: ActivityMark = {
    kind: 'discussion',
    passage: {
      thread: project.threads[0],
      message: { id: 'reply', role: 'user', text: 'Why?', createdAt: 1 },
      refs: [],
    },
    count: 1,
  }
  const svg = render(canvas, { k: 0.5, marks: new Map([['flow', discussion]]) })
  const label = svg.slice(svg.lastIndexOf('data-edge="flow"'))
  const w = Number(label.match(/<rect [^>]*width="([\d.]+)"/)?.[1])
  const x = Number(label.match(/data-context="flow"[^>]+transform="translate\(([\d.]+) 0\)/)?.[1])
  assert.ok(x > w / 2 + 12 * 2)
})
