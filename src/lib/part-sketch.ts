import { arrange } from './arrange.ts'
import type { Block, Board } from './model.ts'

const palette = ['blue', 'violet', 'mint', 'amber', 'sky', 'slate', 'rose'] as const

// Keep dimensions identical on the server and in the browser. Give long
// names room to wrap without letting a single label dominate the layout.
function tileWidth(name: string) {
  let width = 104
  for (const char of name) width += char.codePointAt(0)! >= 0x2e80 ? 18 : 9
  return Math.max(234, Math.min(440, width))
}

/** Each line or comma starts a new path. Repeating a name joins two paths
 * at the same editable component. Keep IDs local and independent of names. */
export function partSketch(text: string, homeId: string): Board {
  if (text.length > 6000) throw new Error('Keep the starting sketch within 6,000 characters.')
  const board: Board = { id: homeId, title: 'Internals', blocks: [], edges: [] }
  if (!text.trim()) return board
  const parts = new Map<string, Block>()
  const connections = new Set<string>()
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    for (const path of line.split(',')) {
      if (!path.trim()) continue
      let previous: Block | undefined
      for (const token of path.split(/→|->/)) {
        const title = token.trim()
        if (!title) throw new Error(`Add a part on each side of the arrow on line ${index + 1}.`)
        if (title.length > 150)
          throw new Error(`Shorten the part name on line ${index + 1} to 150 characters.`)
        const key = title.normalize()
        let part = parts.get(key)
        if (!part) {
          if (parts.size >= 40) throw new Error('Start with up to 40 parts. Add more on the canvas.')
          part = {
            id: 'part-' + (parts.size + 1),
            title,
            kind: 'component',
            body: '',
            glyph: 'box',
            color: palette[parts.size % palette.length],
            style: 'tile',
            width: tileWidth(title),
            height: 92,
            x: 0,
            y: 0,
          }
          parts.set(key, part)
          board.blocks.push(part)
        }
        if (previous) {
          if (previous === part) throw new Error(`Connect two different parts on line ${index + 1}.`)
          const id = previous.id + '-to-' + part.id
          if (!connections.has(id)) {
            if (connections.size >= 80)
              throw new Error('Start with up to 80 connections. Add more on the canvas.')
            connections.add(id)
            board.edges.push({ id, from: previous.id, to: part.id, label: '' })
          }
        }
        previous = part
      }
    }
  }
  if (!parts.size) throw new Error('Enter a part name or leave the sketch empty.')
  const positions = arrange(board.blocks, board.edges, 'flow')
  for (const part of board.blocks) Object.assign(part, positions.get(part.id))
  // Keep opposite arrows independently selectable. Take the return path
  // around aligned tiles or curve it through the gap between branches.
  const placed = new Map(board.blocks.map((part) => [part.id, part]))
  for (const edge of board.edges) {
    if (!connections.has(edge.to + '-to-' + edge.from)) continue
    const a = placed.get(edge.from)!
    const b = placed.get(edge.to)!
    if (a.y === b.y && a.x > b.x) edge.fromSide = edge.toSide = 'top'
    else if (a.y > b.y) {
      if (Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < 1) edge.fromSide = edge.toSide = 'right'
      else edge.path = 'curve'
    }
  }
  return board
}
