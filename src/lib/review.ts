import { glyphNames } from '../art/parts'
import { pinLabel } from './changes'
import type { Change, Design, Glyph, ImageAsset, PartPath, ProjectLink } from './model'
import { same } from './project-integrity'

export const labels: Record<string, string> = {
  body: 'Description',
  label: 'Label',
  title: 'Name',
  linkedBoardId: 'Linked canvas',
  projectLink: 'Linked project version',
  glyph: 'Symbol',
  from: 'Source',
  to: 'Destination',
  fromPart: 'Source part',
  toPart: 'Destination part',
  fromSide: 'Source port',
  toSide: 'Destination port',
  dashed: 'Dashed line',
  x: 'Horizontal position',
  y: 'Vertical position',
  points: 'Stroke',
}
export function readable(field: string, value: unknown, boards: Design, boardId: string) {
  if (field === 'fromPart' || field === 'toPart')
    return (value as PartPath | undefined)?.map((p) => p.title).join(' › ') || 'Whole component'
  if (value === undefined || value === null || value === '') return 'None'
  if (field === 'linkedBoardId') return boards.find((b) => b.id === value)?.title ?? 'Unavailable canvas'
  if (field === 'projectLink') {
    const pin = value as ProjectLink
    return pinLabel(pin) + ' · ' + pin.versionName
  }
  if (field === 'image') {
    const image = value as ImageAsset
    return image.name + ' · ' + image.width + ' × ' + image.height + ' px'
  }
  if (field === 'from' || field === 'to')
    return (
      boards.find((b) => b.id === boardId)?.blocks.find((n) => n.id === value)?.title ??
      'Unavailable component'
    )
  if (field === 'glyph') return glyphNames[value as Glyph]
  if (field === 'style' && value === 'tile') return 'Card'
  if (field === 'kind' && value === 'group') return 'Frame'
  if (field === 'arrow') return value === 'both' ? 'Both ends' : value === 'end' ? 'Destination' : 'None'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.length + ' points'
  if (typeof value === 'number') return Number(value.toFixed(2)) + ' px'
  return String(value)
}

export function reviewFields(change: Change, working: Design, proposed: Design) {
  const { boardId, before, after } = change
  const edited = before && after
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  const rows: { label: string; before?: string; after?: string }[] = []
  for (const field of keys) {
    if (field === 'id') continue
    if (!edited && ['x', 'y', 'height', 'width', 'title', 'style'].includes(field)) continue
    const a = before ? Reflect.get(before, field) : undefined
    const b = after ? Reflect.get(after, field) : undefined
    if (same(a, b) || (!edited && (a ?? b) === '')) continue
    const label = labels[field] ?? field[0].toUpperCase() + field.slice(1)
    const previous = before ? readable(field, a, working, boardId) : undefined
    let next = after ? readable(field, b, proposed, boardId) : undefined
    if (next === previous) {
      if (field === 'fromPart' || field === 'toPart') next += ' (different part)'
      if (field === 'image') next += ' (different image)'
    }
    rows.push({ label, before: previous, after: next })
  }
  return rows
}
