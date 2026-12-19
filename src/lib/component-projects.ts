import { produce } from 'immer'
import { blankProject, exampleGate } from './example.ts'
import { exampleInterior } from './example-interiors.ts'
import { reconcileFlowParts } from './flow-parts.ts'
import { partSketch } from './part-sketch.ts'
import {
  uid,
  type Block,
  type Design,
  type Project,
  type ProjectLink,
  type Version,
  type Workspace,
} from './model.ts'
import { assertProjectLinks, same } from './project-integrity.ts'

export type ComponentLocation = { projectId: string; boardId: string; blockId: string }
export type ProjectChoice =
  | { kind: 'create'; name: string; includeCanvas: boolean; parts?: string; useExample?: boolean }
  | { kind: 'existing'; projectId: string; versionId?: string; firstVersionName?: string }
  | { kind: 'unlink' }

export function projectPin(project: Project, versionId: string): ProjectLink {
  const index = project.versions.findIndex((v) => v.id === versionId)
  const version = project.versions[index]
  if (!version) throw new Error('That version is no longer available. Choose a saved version.')
  return {
    projectId: project.id,
    versionId,
    projectName: project.name,
    versionName: version.name,
    versionNumber: index + 1,
  }
}

export function componentAt(boards: Design, location: Pick<ComponentLocation, 'boardId' | 'blockId'>) {
  return boards
    .find((b) => b.id === location.boardId)
    ?.blocks.find((b) => b.id === location.blockId && b.kind === 'component')
}

export function linkedComponents(boards: Design) {
  const list: { boardId: string; boardTitle: string; block: Block; link: ProjectLink }[] = []
  for (const board of boards)
    for (const block of board.blocks)
      if (block.projectLink)
        list.push({ boardId: board.id, boardTitle: board.title, block, link: block.projectLink })
  return list
}

function firstVersion(project: Project, name: string, note: string): Project {
  if (project.versions.length) throw new Error('A version was just saved. Choose it from the version list.')
  if (!name.trim() || name.trim().length > 150) throw new Error('Enter a name for v1.')
  const version: Version = {
    id: uid(),
    parentId: null,
    createdAt: Date.now(),
    name: name.trim(),
    note,
    boards: project.boards,
  }
  return { ...project, baseVersionId: version.id, versions: [version] }
}

// A linked canvas can already be the implementation. A view that shows
// the enclosing component among its peers stays a separate reference.
export function startingDesign(
  source: Project,
  boardId: string,
  block: Block,
  homeId: string,
  detailId?: string,
) {
  const example = exampleInterior(source, boardId, block, homeId, detailId)
  if (example) return { kind: 'example' as const, board: example }
  const linked = detailId && source.boards.find((b) => b.id === detailId && b.id !== boardId)
  if (
    linked &&
    linked.blocks.length &&
    !linked.blocks.some(
      (part) => part.kind === 'component' && part.title.toLowerCase() === block.title.toLowerCase(),
    )
  )
    return { kind: 'linked' as const, board: linked }
}

// The component belongs to the outer drawing. Inside, its name identifies
// the project and its description provides context for a fresh discussion.
// Passing an explicit empty parts list also opts out of the example design.
export function internalDesign(
  source: Project,
  boardId: string,
  block: Block,
  homeId: string,
  includeCanvas: boolean,
  parts?: string,
  useExample = false,
) {
  const detailId = includeCanvas && block.linkedBoardId !== boardId ? block.linkedBoardId : undefined
  const requested = useExample && exampleInterior(source, boardId, block, homeId, detailId, true)
  if (useExample && (!requested || parts !== undefined))
    throw new Error('Choose a matching Orbit example or supply your own internal parts.')
  const start = requested
    ? { kind: 'example', board: requested }
    : parts === undefined
      ? startingDesign(source, boardId, block, homeId, detailId)
      : undefined
  // When the linked drawing is the entry point the first copy below is
  // already home. Keep its IDs, title and outgoing links, without a wrapper.
  const home = start?.kind === 'linked' ? undefined : (start?.board ?? partSketch(parts ?? '', homeId))
  const interior: Project['interior'] = {
    title: block.title,
    body: block.body,
    ...(start?.kind === 'example' && { example: true }),
    ...(parts !== undefined && { parts: parts.trim() }),
  }
  return { home, interior, detailId }
}

// In the stock example, the external gate on the IPC detail represents the
// dispatcher inside the kernel. Leave every user-edited card and pin intact.
export function internalDetail(
  item: Block,
  id: string,
  boardId: string,
  interior: Project['interior'],
): Block {
  if (interior?.example && interior.title === 'Microkernel' && id === 'ipc' && same(item, exampleGate()))
    return { ...item, title: 'IPC dispatcher' }
  if (item.linkedBoardId !== boardId) return item
  const { linkedBoardId, ...rest } = item
  return rest
}

function fromComponent(
  source: Project,
  boardId: string,
  block: Block,
  choice: Extract<ProjectChoice, { kind: 'create' }>,
) {
  const { name, includeCanvas, parts } = choice
  if (!name.trim() || name.trim().length > 150) throw new Error('Enter a project name.')
  const child = blankProject(name.trim(), block.color)
  const { home, interior, detailId } = internalDesign(
    source,
    boardId,
    block,
    child.boards[0].id,
    includeCanvas,
    parts,
    choice.useExample,
  )
  child.interior = interior
  child.boards = home ? [home] : []
  // Only bring over requested detail diagrams. Never follow a link back
  // out to the parent's own drawing, or carry over workspace permissions.
  if (detailId) {
    const pending = new Set([detailId])
    const boards = new Map(source.boards.map((b) => [b.id, b]))
    for (const id of pending) {
      const board = boards.get(id)
      if (!board) throw new Error('The linked canvas is no longer available.')
      const copy = structuredClone(board)
      copy.blocks = copy.blocks.map((item) => {
        const part = internalDetail(item, id, boardId, interior)
        if (part.linkedBoardId) pending.add(part.linkedBoardId)
        return part
      })
      child.boards.push(copy)
    }
  }
  child.threads[0].boardId = child.boards[0].id
  return firstVersion(child, 'Initial design', 'Created from “' + block.title + '” in ' + source.name + '.')
}

export function samePin(a?: ProjectLink, b?: ProjectLink) {
  return a?.projectId === b?.projectId && a?.versionId === b?.versionId
}

// Creating the independent project (or its first version) and placing the
// reference must be a single workspace revision, including during a rebase.
export function changeProjectLink(
  workspace: Workspace,
  location: ComponentLocation,
  expected: ProjectLink | undefined,
  choice: ProjectChoice,
) {
  const source = workspace.projects.find((p) => p.id === location.projectId)
  const block = source && componentAt(source.boards, location)
  if (!source || !block) throw new Error('The original component is no longer on this canvas.')
  if (!samePin(block.projectLink, expected))
    throw new Error('The project link changed in another window. Reopen the component to review it.')
  let created: Project | undefined
  let initialized: Project | undefined
  let link: ProjectLink | undefined
  if (choice.kind === 'create') {
    created = fromComponent(source, location.boardId, block, choice)
    link = projectPin(created, created.versions[0].id)
  } else if (choice.kind === 'existing') {
    const target = workspace.projects.find((p) => p.id === choice.projectId)
    if (!target || target === source) throw new Error('Choose a different project.')
    if (choice.versionId) link = projectPin(target, choice.versionId)
    else {
      initialized = firstVersion(
        target,
        choice.firstVersionName ?? '',
        'First saved design for ' + target.name + '.',
      )
      link = projectPin(initialized, initialized.versions[0].id)
    }
  }
  if (samePin(block.projectLink, link)) return { workspace, link }
  const index = source.boards.findIndex((board) => board.id === location.boardId)
  const board = source.boards[index]
  const updated = produce(board, (draft) => {
    const item = draft.blocks.find((b) => b.id === block.id)!
    if (link) item.projectLink = link
    else delete item.projectLink
  })
  const reconciled = reconcileFlowParts(workspace, board, updated)
  const result = produce(workspace, (draft) => {
    const parent = draft.projects.find((p) => p.id === source.id)!
    parent.boards[index] = reconciled
    if (created) draft.projects.unshift(created)
    if (initialized) draft.projects[draft.projects.findIndex((p) => p.id === initialized!.id)] = initialized
  })
  assertProjectLinks(result)
  return { workspace: result, link }
}
