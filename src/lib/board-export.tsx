import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { Scene, SceneDefs } from '../components/Scene'
import { download, downloadText } from './api'
import { bounds } from './geometry'
import { embedImages } from './image-archive'
import { designImages } from './image-references'
import { imageURL } from './images'
import { snapshotSize } from './snapshot-size'
import { maxImageBytes, type Board, type Bounds } from './model'
import type { EmbeddedImages } from './portable'

const svgType = 'image/svg+xml'
const svgNS = 'http://www.w3.org/2000/svg'
const margin = 48

// A reusable symbol keeps copied screenshots from multiplying the SVG size.
// Each occurrence retains its own title, description and fitted frame.
function embedArtwork(svg: SVGSVGElement, board: Board, images: EmbeddedImages) {
  const instances = svg.querySelectorAll('image')
  const defs = svg.querySelector('defs')!
  const sources = new Map<string, string>()
  for (const image of designImages([board])) {
    const url = imageURL(image)
    if (sources.has(url)) continue
    const symbol = document.createElementNS(svgNS, 'symbol')
    symbol.id = 'image-' + image.id
    symbol.setAttribute('viewBox', `0 0 ${image.width} ${image.height}`)
    const content = document.createElementNS(svgNS, 'image')
    content.setAttribute('width', String(image.width))
    content.setAttribute('height', String(image.height))
    content.setAttribute('href', `data:${image.mimeType};base64,${images[image.id]}`)
    symbol.append(content)
    defs.append(symbol)
    sources.set(url, '#' + symbol.id)
  }
  for (const element of instances) {
    const source = sources.get(element.getAttribute('href') ?? '')
    if (!source) throw new Error('A canvas image could not be embedded.')
    const use = document.createElementNS(svgNS, 'use')
    use.setAttribute('href', source)
    use.setAttribute('width', element.getAttribute('width')!)
    use.setAttribute('height', element.getAttribute('height')!)
    use.append(...element.childNodes)
    element.replaceWith(use)
  }
}

function stripEditor(svg: SVGSVGElement) {
  svg
    .querySelectorAll('[data-handle], [stroke="transparent"], [fill="transparent"]')
    .forEach((n) => n.remove())
  for (const el of svg.querySelectorAll('[data-node], [data-edge], .scene')) {
    for (const name of [
      'data-node',
      'data-edge',
      'class',
      'role',
      'tabindex',
      'aria-description',
      'aria-pressed',
      'aria-label',
    ]) {
      el.removeAttribute(name)
    }
  }
  svg.querySelectorAll('[aria-hidden]').forEach((el) => el.removeAttribute('aria-hidden'))
  const arrows = new Set<string>()
  for (const path of svg.querySelectorAll('[marker-start],[marker-end]')) {
    arrows.add(path.getAttribute('marker-start') ?? '')
    arrows.add(path.getAttribute('marker-end') ?? '')
  }
  for (const marker of svg.querySelectorAll('marker')) {
    if (!arrows.has('url(#' + marker.id + ')')) marker.remove()
  }
}

// Share the actual paint and camera bounds between downloads and the agent’s
// isolated snapshot page. An optional crop is expressed in canvas coordinates.
export function mountDrawing(root: Root, host: ParentNode, board: Board, region?: Bounds) {
  const viewport = region && {
    left: region.x,
    top: region.y,
    right: region.x + region.width,
    bottom: region.y + region.height,
  }
  flushSync(() =>
    root.render(
      <svg role="img" letterSpacing="0">
        <title>{board.title}</title>
        <SceneDefs />
        <Scene board={board} viewport={viewport} />
      </svg>,
    ),
  )
  const svg = host.querySelector('svg')!
  const scene = svg.querySelector<SVGGElement>('.scene')!
  stripEditor(svg)
  if (!region) {
    // Include routed connections and labels outside the nominal block frames.
    const frame = bounds([...board.blocks, scene.getBBox()])
    const x = Math.floor(frame.x) - margin
    const y = Math.floor(frame.y) - margin
    region = {
      x,
      y,
      width: Math.ceil(frame.x + frame.width) + margin - x,
      height: Math.ceil(frame.y + frame.height) + margin - y,
    }
  }
  svg.setAttribute('viewBox', [region.x, region.y, region.width, region.height].join(' '))
  return { svg, region }
}

// Render a fresh scene from the model. A source card can displace neighbours
// on screen, and selected nodes and previews have extra paint.
async function renderBoard(board: Board, mode: 'svg' | 'png' | 'attachment') {
  if (!board.blocks.length) throw new Error('Add something to this canvas before exporting an image.')
  const [{ default: font }, images] = await Promise.all([
    import('@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?inline'),
    embedImages(designImages([board])),
    document.fonts.load('450 16px "Geist Variable"'),
  ])
  // Isolate SVG marker IDs, styles, and the temporary focusable elements.
  const host = document.createElement('div')
  host.inert = true
  host.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;contain:strict;opacity:0'
  const shadow = host.attachShadow({ mode: 'closed' })
  const root = createRoot(shadow)
  document.body.append(host)
  try {
    const {
      svg,
      region: { width: w, height: h },
    } = mountDrawing(root, shadow, board)
    // Limit bitmap memory before decoding, including for very wide diagrams.
    const scale = mode === 'svg' ? 1 : Math.min(3, 8192 / w, 8192 / h, Math.sqrt(16_000_000 / (w * h)))
    const { width, height } =
      mode === 'attachment'
        ? snapshotSize(w, h)
        : { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))

    // Embed binary resources only in the detached, standalone document.
    host.remove()
    embedArtwork(svg, board, images)
    const style = document.createElementNS(svgNS, 'style')
    style.textContent = `@font-face{font-family:"Geist Variable";font-weight:100 900;src:url("${font}") format("woff2")}`
    svg.querySelector('defs')!.prepend(style)
    // XML 1.0 forbids control characters that can occur in pasted text.
    const text = new XMLSerializer()
      .serializeToString(svg)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD')
    return { text, width, height }
  } finally {
    host.remove()
    root.unmount()
  }
}

export function boardSVG(board: Board) {
  return renderBoard(board, 'svg')
}

async function raster(board: Board, mode: 'png' | 'attachment'): Promise<Blob> {
  const { text, width, height } = await renderBoard(board, mode)
  const url = URL.createObjectURL(new Blob([text], { type: svgType }))
  const canvas = document.createElement('canvas')
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not create the PNG. Export as SVG instead.')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, width, height)
    context.drawImage(image, 0, 0, width, height)
    const encode = (type: string) => new Promise<Blob | null>((done) => canvas.toBlob(done, type, 0.9))
    const png = await encode('image/png')
    if (png && (mode === 'png' || png.size <= maxImageBytes)) return png
    if (mode === 'attachment') {
      const photo = await encode('image/jpeg')
      if (photo && photo.size <= maxImageBytes) return photo
    }
    throw new Error('The canvas is too large for an image. Export it as SVG.')
  } finally {
    URL.revokeObjectURL(url)
    canvas.width = canvas.height = 0
  }
}

export function boardPNG(board: Board) {
  return raster(board, 'png')
}

export async function boardAttachment(board: Board) {
  const image = await raster(board, 'attachment')
  const name = board.title.slice(0, 140) + (image.type === 'image/jpeg' ? '.jpg' : '.png')
  return new File([image], name, { type: image.type })
}

export async function exportDrawing(board: Board, mode: 'svg' | 'png') {
  if (mode === 'svg') downloadText((await boardSVG(board)).text, board.title + '.svg', svgType)
  else download(await boardPNG(board), board.title + '.png')
}
