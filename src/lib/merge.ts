import type { Board, Decision, Edge, Message, Project, ProjectLink, Thread, Workspace } from './model.ts'
import { assertValidDesign } from './portable.ts'
import { assertProjectLinks, same } from './project-integrity.ts'

type Merge<T> = (base: T, local: T, remote: T) => T
type Fields<T> = { [K in keyof T]?: Merge<T[K]> }

function conflict(reason: string): never {
  throw new Error(reason + ' Back up your changes before you reload the saved workspace.')
}

// Local edits and a server response can represent the same drawing with
// different key ordering. Keep that distinction out of undo and version history.
export function sameDesign(a: Board[] | undefined, b: Board[] | undefined) {
  return same(a, b)
}

/** The active project can change before an autosave fails. Compare the entire
 * workspace with its last successful save, including projects pending removal. */
export function recoveryProjects(saved: Workspace | undefined, current: Workspace) {
  const prior = new Map(saved?.projects.map((project) => [project.id, project]))
  const rows = current.projects.map((project) => {
    const changed = !same(prior.get(project.id), project)
    prior.delete(project.id)
    return { project, changed, removed: false }
  })
  for (const project of prior.values()) rows.push({ project, changed: true, removed: true })
  return rows.sort((a, b) => Number(b.changed) - Number(a.changed))
}

// Only explicitly named collections are merged. A proposal, stroke, list of
// references or activity log is one value, never a set of unrelated positions.
function fields<T extends object>(kind: string, nested: Fields<T> = {}): Merge<T> {
  return (base, local, remote) => {
    const result = { ...local }
    const keys = Object.keys({ ...base, ...local, ...remote }) as (keyof T)[]
    for (const key of keys) {
      const old = base[key],
        mine = local[key],
        theirs = remote[key]
      if (same(mine, theirs) || same(old, theirs)) continue
      if (same(old, mine)) {
        if (Object.hasOwn(remote, key)) result[key] = theirs
        else delete result[key]
        continue
      }
      const merge = nested[key]
      if (!merge) {
        const field = String(key).replace(/[A-Z]/g, (letter) => ' ' + letter.toLowerCase())
        conflict(`The same ${kind} ${field} changed in two places.`)
      }
      result[key] = merge(old, mine, theirs)
    }
    return result
  }
}

// Retain both insertion sequences in their original gaps. In a shared gap put
// incoming additions first, so a locally queued user/assistant pair stays last.
function order(kind: string, base: string[], local: string[], remote: string[]) {
  if (same(local, remote) || same(base, remote)) return local
  if (same(base, local)) return remote
  const left = new Set(local),
    right = new Set(remote)
  const shared = local.filter((id) => right.has(id))
  if (
    !same(
      shared,
      remote.filter((id) => left.has(id)),
    )
  )
    conflict(`The ${kind} order changed incompatibly in two windows.`)
  const result: string[] = []
  let l = 0,
    r = 0
  for (const id of shared) {
    while (remote[r] !== id) result.push(remote[r++])
    while (local[l] !== id) result.push(local[l++])
    result.push(id)
    l++
    r++
  }
  return result.concat(remote.slice(r), local.slice(l))
}

function byId<T extends { id: string }>(kind: string, merge = fields<T>(kind)): Merge<T[]> {
  function index(items: T[]) {
    const map = new Map(items.map((item) => [item.id, item]))
    if (map.size !== items.length) conflict(`Two ${kind} entries share an ID.`)
    return map
  }
  return (base, local, remote) => {
    const old = index(base),
      left = index(local),
      right = index(remote)
    const merged = new Map<string, T>()
    for (const id of new Set([...left.keys(), ...right.keys()])) {
      const original = old.get(id),
        mine = left.get(id),
        theirs = right.get(id)
      let value: T | undefined
      if (same(mine, theirs) || same(original, theirs)) value = mine
      else if (same(original, mine)) value = theirs
      else if (!original) conflict(`Two windows added different ${kind} entries with the same ID.`)
      else if (!mine || !theirs) conflict(`A ${kind} was deleted in one window and edited in another.`)
      else value = merge(original, mine, theirs)
      if (value) merged.set(id, value)
    }
    const kept = (items: T[]) => items.map((item) => item.id).filter((id) => merged.has(id))
    return order(kind, kept(base), kept(local), kept(remote)).map((id) => merged.get(id)!)
  }
}

function flowEnds(board: Board) {
  const edges = new Map(board.edges.map((edge) => [edge.id, edge]))
  const pins = new Map(board.blocks.map((block) => [block.id, block.projectLink]))
  return (edge: Edge, end: 'from' | 'to', pin?: ProjectLink) => {
    const prior = edges.get(edge.id)
    const key = `${end}Part` as const
    return prior?.[end] === edge[end] && same(prior[key], edge[key]) && same(pins.get(edge[end]), pin)
  }
}

const mergeBoard = fields<Board>('canvas', {
  blocks: byId('block'),
  edges: byId('connection'),
})
const boards = byId<Board>('canvas', (base, local, remote) => {
  const board = mergeBoard(base, local, remote)
  if (!board.edges.some((edge) => edge.fromPart || edge.toPart)) return board
  // A new path and a changed pin can separately look valid, even when the
  // projects reuse every ID and title. One window must have chosen the pair.
  const left = flowEnds(local)
  const right = flowEnds(remote)
  const pins = new Map(board.blocks.map((block) => [block.id, block.projectLink]))
  for (const edge of board.edges) {
    for (const end of ['from', 'to'] as const) {
      if (!edge[`${end}Part`]) continue
      const pin = pins.get(edge[end])
      if (!left(edge, end, pin) && !right(edge, end, pin))
        conflict('A flow was routed while its component or pinned version was changing.')
    }
  }
  return board
})
const decisions = byId<Decision>('decision')
const messages = byId<Message>(
  'message',
  fields<Message>('message', {
    decisions: (base, local, remote) => decisions(base ?? [], local ?? [], remote ?? []),
  }),
)
const threads = byId<Thread>(
  'thread',
  fields<Thread>('thread', {
    messages,
    updatedAt: (_, local, remote) => Math.max(local, remote),
  }),
)
const project = fields<Project>('project', { boards, threads })

function sameHistory(a: Project, b: Project) {
  return a.baseVersionId === b.baseVersionId && same(a.versions, b.versions)
}

const projects = byId<Project>('project', (base, local, remote) => {
  // A saved version and its base identify a specific design. Never silently
  // move edits onto a different branch or give concurrent saves the same number.
  const localSave = !sameHistory(base, local)
  const remoteSave = !sameHistory(base, remote)
  if (
    (localSave && remoteSave && !sameHistory(local, remote)) ||
    (!same(local.boards, remote.boards) &&
      ((localSave && !same(base.boards, remote.boards)) || (remoteSave && !same(base.boards, local.boards))))
  )
    conflict(`A version of “${base.name}” was saved or restored while its design was changing.`)
  let merged: Project
  try {
    merged = project(base, local, remote)
  } catch (error) {
    if (error instanceof Error) throw new Error(`Could not save “${local.name}”. ${error.message}`)
    throw error
  }
  if (merged.boards !== local.boards && merged.boards !== remote.boards) {
    try {
      assertValidDesign(merged.boards)
    } catch {
      conflict(
        `Combining these edits would leave “${merged.name}” with an invalid canvas or broken connection.`,
      )
    }
  }
  return merged
})

/** Rebase two valid workspace snapshots against their last common saved state.
 * A result equal to the server copy always returns that exact reference, so the
 * caller can skip a redundant save. Treat all shared records as immutable.
 */
export function mergeWorkspace(base: Workspace, local: Workspace, remote: Workspace): Workspace {
  if (same(base, local) || same(local, remote)) return remote
  if (same(base, remote)) return local
  const result = projects(base.projects, local.projects, remote.projects)
  if (!result.length) conflict('Combining these deletions would remove every project.')
  // Two valid windows can link and delete the same project, or introduce
  // opposite dependencies. Never accept the combined edits in that case.
  try {
    assertProjectLinks({ schema: 1, projects: result }, base)
  } catch (error) {
    conflict(error instanceof Error ? error.message : 'Combining these edits would break a project link.')
  }
  if (same(result, remote.projects)) return remote
  if (same(result, local.projects)) return local
  return { schema: 1, projects: result }
}
