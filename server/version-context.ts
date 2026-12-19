import { boardChanges } from '../src/lib/changes.ts'
import { refKey } from '../src/lib/context.ts'
import type { Block, Board, Change, Edge, Reference, Version, VersionComparison } from '../src/lib/model.ts'
import { same } from '../src/lib/project-integrity.ts'

// The browser sends IDs on the question. Resolve both snapshots against the
// same local project revision before creating a job or touching a T3 thread.
export function resolveComparison(versions: Version[], pair: VersionComparison) {
  function saved(id: string) {
    const index = versions.findIndex((v) => v.id === id)
    if (index < 0) throw new Error('A saved version is missing. Select both versions again in this project.')
    return { label: 'v' + (index + 1), version: versions[index] }
  }
  if (pair.from === pair.to) throw new Error('Choose two different saved versions to compare.')
  return { from: saved(pair.from), to: saved(pair.to) }
}
export type SavedComparison = ReturnType<typeof resolveComparison>

// Count exactly what will be sent, including the escapes that keep an
// untrusted design inside the folded JSON block in T3.
export const referenceLine = (value: unknown) =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('`', '\\u0060')

// The saved labels describe the dependency at the time of this design.
// Never traverse into another project's working copy or discussions.
export function projectLinkContext(link: Block['projectLink']) {
  if (!link) return
  const { projectName, versionNumber, versionName } = link
  return { projectName, versionNumber, versionName }
}

// A board can describe an image without sending its storage address,
// original filename or pixels to the model. Attachments travel separately.
export function imageContext(image: Block['image']) {
  if (!image) return
  return { width: image.width, height: image.height }
}

function excerpt(value: string, limit: number, other?: string) {
  if (value.length <= limit) return value
  // An edit at the end of a long spec should show the changed sentence.
  let first = 0
  if (other !== undefined) while (first < value.length && value[first] === other[first]) first++
  const start = Math.max(0, Math.min(first - Math.floor(limit / 3), value.length - limit))
  const end = start + limit
  const text = value.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
  return (start ? '…' : '') + text + (end < value.length ? '…' : '')
}

function visualOnly(change: Change) {
  if (change.kind === 'block') {
    const { before, after } = change
    return (
      before &&
      after &&
      before.title === after.title &&
      before.body === after.body &&
      before.linkedBoardId === after.linkedBoardId &&
      before.image?.id === after.image?.id &&
      same(before.projectLink, after.projectLink) &&
      before.kind === after.kind
    )
  }
  const { before, after } = change
  return (
    before &&
    after &&
    before.from === after.from &&
    before.to === after.to &&
    same(before.fromPart, after.fromPart) &&
    same(before.toPart, after.toPart) &&
    before.label === after.label &&
    (before.arrow ?? 'end') === (after.arrow ?? 'end') &&
    !!before.dashed === !!after.dashed
  )
}

function names(board?: Board) {
  const blocks = new Map(board?.blocks.map((b) => [b.id, b.title]))
  return (edge: Edge | null) =>
    edge && {
      label: edge.label,
      from: edge.from,
      fromTitle: blocks.get(edge.from),
      fromPart: edge.fromPart?.map((part) => part.title),
      to: edge.to,
      toTitle: blocks.get(edge.to),
      toPart: edge.toPart?.map((part) => part.title),
      arrow: edge.arrow ?? 'end',
      dashed: !!edge.dashed,
    }
}

// boardChanges copies each changed item. Keep pen paths out of that copy and
// count redraws separately, including replacements with the same point count.
function changesFor(before: Board, after: Board) {
  const strip = (board: Board) => ({
    ...board,
    blocks: board.blocks.map((b) => (b.points ? { ...b, points: undefined } : b)),
  })
  const changes = boardChanges(strip(before), strip(after))
  const previous = new Map(before.blocks.map((b) => [b.id, b]))
  const edits = new Set(changes.map((c) => (c.before ?? c.after)!.id))
  let redraws = 0
  for (const b of after.blocks) {
    const item = previous.get(b.id)
    if (!item || edits.has(b.id) || item.points === b.points) continue
    const points = b.points ?? []
    const old = item.points ?? []
    if (points.length !== old.length || points.some(([x, y], i) => x !== old[i][0] || y !== old[i][1]))
      redraws++
  }
  return { changes, redraws }
}

// Keep the saved versions separate from the working canvas data used by the
// proposal tool. Record whole before/after pairs, even in a shortened prompt.
export function comparisonContext(pair: SavedComparison, active: string, refs: Reference[], limit: number) {
  const { from, to } = pair
  const selected = new Set(refs.map(refKey))
  const pinned = new Set(refs.map((r) => r.boardId))
  const changes: unknown[] = []
  function info({ label, version }: SavedComparison['from'], size: number) {
    return { label, id: version.id, name: version.name, note: excerpt(version.note, size) }
  }
  const summary = {
    from: info(from, 1200),
    to: info(to, 1200),
    changes,
    abbreviated: false,
    appearanceOnly: 0,
  }
  const row = { savedComparison: summary }
  const space = () => limit - referenceLine(row).length - 16
  if (space() < limit / 2) {
    summary.from = info(from, 80)
    summary.to = info(to, 80)
  }
  summary.abbreviated = summary.from.note !== from.version.note || summary.to.note !== to.version.note
  let remaining = space()
  if (remaining < 256) throw new Error('Shorten your request to include both saved versions.')
  let attempted = false
  function add(detail: unknown) {
    attempted = true
    const cost = referenceLine(detail).length + 1
    if (cost > remaining) return false
    changes.push(detail)
    remaining -= cost
    return true
  }
  const old = new Map(from.version.boards.map((b) => [b.id, b]))
  const next = new Map(to.version.boards.map((b) => [b.id, b]))
  const priority = (id: string) => Number(pinned.has(id)) * 2 + Number(id === active)
  const ids = [...new Set([...next.keys(), ...old.keys()])].sort((a, b) => priority(b) - priority(a))
  for (const boardId of ids) {
    if (remaining < 100) {
      summary.abbreviated = true
      break
    }
    const before = old.get(boardId),
      after = next.get(boardId)
    const canvas = after?.title ?? before!.title
    if (
      before?.title !== after?.title &&
      !add({ kind: 'canvas', boardId, before: before?.title ?? null, after: after?.title ?? null })
    )
      summary.abbreviated = true
    const blank = { id: boardId, title: canvas, blocks: [], edges: [] }
    const key = (c: Change) => boardId + '/' + (c.before ?? c.after)!.id
    const delta = changesFor(before ?? blank, after ?? blank)
    summary.appearanceOnly += delta.redraws
    const guide = delta.changes.sort((a, b) => Number(selected.has(key(b))) - Number(selected.has(key(a))))
    const source = names(before),
      destination = names(after)
    for (const change of guide) {
      if (remaining < 100) {
        summary.abbreviated = true
        break
      }
      if (visualOnly(change)) {
        summary.appearanceOnly++
        continue
      }
      const base = { kind: change.kind, boardId, canvas, id: (change.after ?? change.before)!.id }
      if (change.kind === 'edge') {
        const before = source(change.before)
        const after = destination(change.after)
        const sameName = (['fromPart', 'toPart'] as const).filter(
          (key) => !same(change.before?.[key], change.after?.[key]) && same(before?.[key], after?.[key]),
        )
        if (!add({ ...base, before, after, ...(sameName.length && { switchedParts: sameName }) }))
          summary.abbreviated = true
        continue
      }
      function block(item: Block | null, other: Block | null, size: number) {
        if (!item) return null
        if (item.body.length > size || item.kind === 'drawing') summary.abbreviated = true
        return {
          kind: item.kind,
          title: item.title,
          body: excerpt(item.body, size, other?.body),
          image: imageContext(item.image),
          linkedBoardId: item.linkedBoardId,
          projectLink: projectLinkContext(item.projectLink),
        }
      }
      const { before: prev, after: current } = change
      const value = (size: number) => ({
        ...base,
        ...(prev?.image && current?.image && prev.image.id !== current.image.id && { replacedImage: true }),
        ...(prev?.projectLink &&
          current?.projectLink &&
          prev.projectLink.projectId !== current.projectLink.projectId && { switchedProject: true }),
        before: block(prev, current, size),
        after: block(current, prev, size),
      })
      if (!add(value(1500)) && !add(value(140))) summary.abbreviated = true
    }
  }
  if (attempted && !changes.length) throw new Error('Shorten your request to include the changed items.')
  return row
}
