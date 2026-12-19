import { arrange } from './arrange.ts'
import { bounds, center, clamp, contains } from './geometry.ts'
import type { Block, Board, Point } from './model.ts'

// Preserve the center of the selection, and never separate a frame from its
// contents. An arrangement is a single move. It doesn't rewire any edges.
export function tidyPositions(board: Board, selection: readonly Block[], mode: 'flow' | 'grid') {
  const frames = board.blocks.filter((n) => n.kind === 'group')
  if (selection.some((b) => b.kind === 'group' || b.kind === 'drawing'))
    throw Error('Choose the components inside a frame to arrange them.')
  const common = frames
    .filter((f) => selection.every((n) => contains(f, n)))
    .sort((a, b) => a.width * a.height - b.width * b.height)[0]
  if (
    frames.some(
      (f) => f !== common && selection.some((n) => contains(f, n)) && !selection.every((n) => contains(f, n)),
    )
  )
    throw Error('Choose items in the same frame to arrange them together.')
  const layout = arrange(selection, board.edges, mode)
  const placed = selection.map((n) => ({ ...n, ...layout.get(n.id) }))
  const size = bounds(placed)
  const middle = center(bounds(selection))
  let dx = Math.round(middle.x - size.width / 2),
    dy = Math.round(middle.y - size.height / 2)
  if (common) {
    if (common.width < size.width + 20 || common.height < size.height + 44)
      throw Error('Make the frame larger to fit this arrangement.')
    dx = clamp(dx, common.x + 10, common.x + common.width - size.width - 10)
    dy = clamp(dy, common.y + 34, common.y + common.height - size.height - 10)
  }
  const result = new Map<string, Point>()
  const others = board.blocks.filter((n) => !layout.has(n.id) && n.kind !== 'group' && n.kind !== 'drawing')
  for (const n of placed) {
    const x = n.x + dx,
      y = n.y + dy
    if (Math.abs(x) > 1e6 || Math.abs(y) > 1e6)
      throw Error('This arrangement would extend past the canvas limit.')
    if (
      others.some((b) => x < b.x + b.width && x + n.width > b.x && y < b.y + b.height && y + n.height > b.y)
    )
      throw Error('This layout would cover another item. Include that item or make more room.')
    result.set(n.id, { x, y })
  }
  return result
}
