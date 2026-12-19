import { createRoot } from 'react-dom/client'
import { mountDrawing } from './lib/board-export'
import { snapshotSize } from './lib/snapshot-size'
import type { Board, Bounds } from './lib/model'
import './styles.css'

declare global {
  interface Window {
    strataSnapshot: typeof draw
  }
}

// One isolated page per render. The caller captures just the SVG rectangle,
// after every image has decoded. No chat, selection, or other project is mounted.
async function draw(board: Board, crop?: Bounds) {
  const host = document.getElementById('drawing')!
  await document.fonts.load('450 16px "Geist Variable"')
  const { svg, region } = mountDrawing(
    createRoot(host),
    host,
    board,
    crop ?? (board.blocks.length ? undefined : { x: 0, y: 0, width: 1024, height: 640 }),
  )
  const { width, height } = snapshotSize(region.width, region.height)
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  // Chromium exposes decode on SVG images as well as on HTML images.
  const images = svg.querySelectorAll<SVGImageElement & { decode(): Promise<void> }>('image')
  await Promise.all([...images].map((image) => image.decode()))
  await document.fonts.ready
  return { region, width, height }
}

window.strataSnapshot = draw
