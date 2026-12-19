import { z } from 'zod'
import { connectionPath, edgeTitle } from './context.ts'
import { archiveImages, designImages, uniqueImages } from './image-references.ts'
import { maxRequestBytes, maxRequestMiB } from './limits.ts'
import { assertProjectLinks, projectReferences } from './project-integrity.ts'
import {
  blockSchema,
  colors,
  designSchema,
  edgeSchema,
  id,
  imageAssetSchema,
  maxImageBytes,
  projectSchema,
  side,
  uid,
  type Block,
  type Board,
  type Color,
  type Consultation,
  type Design,
  type Edge,
  type ImageAsset,
  type Project,
  type Workspace,
} from './model.ts'

function checkIds(values: { id: string }[], kind: string) {
  const ids = new Set<string>()
  for (const item of values) {
    if (ids.has(item.id)) throw new Error(`Duplicate ${kind} ID.`)
    ids.add(item.id)
  }
  return ids
}

/** Check references on a parsed design. An individual .canvas file can refer to other boards. */
export function checkGraph(boards: Design, allowExternal = false) {
  const boardIds = checkIds(boards, 'canvas')
  for (const board of boards) {
    const nodes = checkIds(board.blocks, 'block')
    checkIds(board.edges, 'connection')
    for (const edge of board.edges) {
      if (nodes.has(edge.id)) throw new Error('A block and connection share an ID.')
      if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
        throw new Error(`A connection on “${board.title}” points to a missing block.`)
      }
    }
    for (const { linkedBoardId: link } of board.blocks) {
      if (link && !allowExternal && !boardIds.has(link)) {
        throw new Error(`A block on “${board.title}” links to a missing canvas.`)
      }
    }
  }
}

export function assertValidDesign(boards: Design): void {
  checkGraph(designSchema.parse(boards))
}

function readJson<T>(text: string, schema: z.ZodType<T>, kind: string): T {
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error(`This ${kind} file is not valid JSON.`)
  }
  const result = schema.safeParse(raw)
  if (!result.success) {
    const path = result.error.issues[0].path.join('.')
    throw new Error(`Invalid ${kind}${path ? ` at ${path}` : ''}. Check the file and try again.`)
  }
  return result.data
}

const embeddedImages = z.record(imageAssetSchema.shape.id, z.string().max(Math.ceil(maxImageBytes / 3) * 4))
export type EmbeddedImages = z.infer<typeof embeddedImages>

// Never resolve an imported reference against private files on this host.
// The archive must supply precisely the files used by its contents.
function imageEntries(references: Iterable<ImageAsset>, images: EmbeddedImages = {}) {
  const entries = new Map<ImageAsset, string>()
  for (const image of uniqueImages(references).values()) {
    const data = images[image.id]
    if (!data || data.length !== Math.ceil(image.sizeBytes / 3) * 4)
      throw new Error(`Missing or incomplete image “${image.name}”.`)
    entries.set(image, data)
  }
  if (Object.keys(images).length !== entries.size) throw new Error('The file contains an unrelated image.')
  return entries
}

const singleBackup = z.object({
  format: z.literal('strata-project'),
  schema: z.literal(1),
  project: projectSchema,
})
// Old readers must reject a bundle rather than silently drop its dependencies.
const backupSchema = z.discriminatedUnion('schema', [
  singleBackup,
  singleBackup.extend({ schema: z.literal(2), dependencies: z.array(projectSchema).min(1) }),
  // Readers that predate internal routes would silently strip the endpoint
  // paths and redirect each such connection to the whole component.
  singleBackup.extend({ schema: z.literal(3), dependencies: z.array(projectSchema) }),
  // Older readers would drop the quotation and its source from the reply.
  singleBackup.extend({ schema: z.literal(4), dependencies: z.array(projectSchema) }),
  // A quote-only reader would silently discard the user's reply to each quote.
  singleBackup.extend({ schema: z.literal(5), dependencies: z.array(projectSchema) }),
  // Image references require the matching bytes, even for prompt-only images.
  singleBackup.extend({ schema: z.literal(6), dependencies: z.array(projectSchema), images: embeddedImages }),
  // Older readers would treat a consultation as an ordinary local turn.
  singleBackup.extend({
    schema: z.literal(7),
    dependencies: z.array(projectSchema),
    images: embeddedImages.optional(),
  }),
  // A reader that discards steering pairs the reply with the last piece
  // of guidance instead of the original request.
  singleBackup.extend({
    schema: z.literal(8),
    dependencies: z.array(projectSchema),
    images: embeddedImages.optional(),
  }),
])

function hasRoutes(project: Project) {
  const routed = (e: Edge | null) => e?.fromPart || e?.toPart
  const design = (boards: Board[]) => boards.some((b) => b.edges.some(routed))
  return (
    design(project.boards) ||
    project.versions.some((v) => design(v.boards)) ||
    project.threads.some((t) =>
      t.messages.some((m) =>
        m.proposal?.changes.some(
          (c) => c.kind === 'edge' && (c.fromPin || c.toPin || routed(c.before) || routed(c.after)),
        ),
      ),
    )
  )
}

// A guard records what an old proposal expected. It cannot pull a detached
// project into an export or authorize a rewire to an existing local project.
function* flowGuards(project: Project) {
  for (const thread of project.threads)
    for (const message of thread.messages)
      for (const change of message.proposal?.changes ?? []) {
        if (change.kind !== 'edge') continue
        if (change.fromPin) yield change.fromPin
        if (change.toPin) yield change.toPin
      }
}

function* projectPins(project: Project) {
  for (const { block, link } of projectReferences(project)) yield { block, link, proposal: false }
  for (const thread of project.threads)
    for (const message of thread.messages)
      for (const change of message.proposal?.changes ?? []) {
        if (change.kind !== 'block') continue
        for (const block of [change.before, change.after])
          if (block?.projectLink) yield { block, link: block.projectLink, proposal: true }
      }
}

// A saved design can use projects no longer in its working copy. Include
// those projects in full, once each, without recursive calls on deep graphs.
function collectProjects(
  root: Project,
  workspace: Workspace | undefined,
  mode: 'preview' | 'export' | 'import',
) {
  const available = new Map(workspace?.projects.map((project) => [project.id, project]))
  available.set(root.id, root)
  const collected = new Map<string, Project>()
  function include(project: Project) {
    if (!collected.has(project.id))
      collected.set(project.id, mode === 'export' ? portableProject(projectSchema.parse(project)) : project)
  }
  include(root)
  for (const project of collected.values())
    for (const { block, link, proposal } of projectPins(project)) {
      const target = available.get(link.projectId)
      const version = target?.versions[link.versionNumber - 1]
      if (
        !target ||
        version?.id !== link.versionId ||
        version.name !== link.versionName ||
        target.id === project.id ||
        block.kind !== 'component'
      ) {
        // A historical proposal can outlive an unlinked, deleted project.
        // Strip its stale pin from the exported copy without touching the source.
        if (proposal && mode !== 'import') {
          if (mode === 'export') delete block.projectLink
          continue
        }
        throw new Error(`Missing or invalid project link on “${block.title}” in “${project.name}”.`)
      }
      include(target)
    }
  return [...collected.values()]
}

export function backupDependencies(project: Project, workspace?: Workspace): Project[] {
  return collectProjects(project, workspace, 'preview').slice(1)
}

// Only persist project content. Local folder grants and live job handles belong to this installation.
function portableProject(project: Project) {
  checkGraph(project.boards)
  // The order defines the displayed version numbers, so never reorder an invalid file.
  const versions = new Set<string>()
  for (const version of project.versions) {
    if (versions.has(version.id)) throw new Error('Duplicate version ID.')
    if (version.parentId === version.id) throw new Error('Version history contains a cycle.')
    if (version.parentId && !versions.has(version.parentId)) {
      throw new Error(`Missing or out-of-order parent version for “${version.name}”.`)
    }
    versions.add(version.id)
    checkGraph(version.boards)
  }
  if (project.baseVersionId && !versions.has(project.baseVersionId)) throw new Error('Missing base version.')
  checkIds(project.threads, 'thread')
  for (const thread of project.threads) {
    delete thread.canvasAccess
    checkIds(thread.messages, 'message')
    for (const message of thread.messages) {
      if (
        message.runId &&
        message.role === 'assistant' &&
        !message.text &&
        !message.proposal &&
        !message.edit &&
        !message.error
      ) {
        message.stopped = true
      }
      delete message.runId
      for (const activity of message.activities ?? []) {
        if (activity.state === 'running') {
          activity.state = 'failed'
          message.stopped = true
        }
      }
      for (const { before, after } of message.proposal?.changes ?? []) {
        if ((!before && !after) || (before && after && before.id !== after.id))
          throw new Error('Invalid change in a proposal.')
      }
    }
  }
  return project
}

function backupVersion(projects: Project[], hasImages: boolean) {
  let version = hasImages ? 6 : 0
  for (const project of projects)
    for (const thread of project.threads)
      for (const { citations, consultation, activities, steering } of thread.messages) {
        if (steering) return 8
        if (consultation || activities?.some((a) => a.consultation)) version = 7
        if (version >= 5 || !citations?.length) continue
        version = citations.some((c) => c.comment !== undefined || c.position !== undefined) ? 5 : 4
      }
  return version || (projects.some(hasRoutes) ? 3 : projects.length > 1 ? 2 : 1)
}

export function backup(project: Project, workspace?: Workspace, images?: EmbeddedImages): string {
  const projects = collectProjects(project, workspace, 'export')
  assertProjectLinks({ schema: 1, projects })
  const [root, ...dependencies] = projects
  const hasImages = imageEntries(archiveImages(projects), images).size > 0
  const schema = backupVersion(projects, hasImages)
  // Indentation adds dozens of bytes to each pen point in every snapshot.
  return JSON.stringify({
    format: 'strata-project',
    schema,
    project: root,
    dependencies: schema > 1 ? dependencies : undefined,
    images: hasImages ? images : undefined,
  })
}

function resetThreads(project: Project) {
  const ids = new Map<string, string>()
  for (const thread of project.threads) {
    const fresh = uid()
    ids.set(thread.id, fresh)
    thread.id = fresh
  }
  // Resolve after the complete map exists. A reply can cite another thread
  // in this project, including an archived one later in the file.
  for (const thread of project.threads)
    for (const message of thread.messages)
      for (const citation of message.citations ?? []) citation.threadId = ids.get(citation.threadId) ?? uid()
  for (const version of project.versions) {
    const source = version.proposalSource
    if (!source) continue
    const threadId = ids.get(source.threadId)
    if (threadId) source.threadId = threadId
    else delete version.proposalSource
  }
  return ids
}

export function readProjectArchive(text: string) {
  const data = readJson(text, backupSchema, 'Strata project')
  const contents = data.schema === 1 ? [data.project] : [data.project, ...data.dependencies]
  checkIds(contents, 'project')
  for (const project of contents) portableProject(project)
  // Resolve exclusively inside the file before assigning any new IDs.
  const projects = collectProjects(data.project, { schema: 1, projects: contents }, 'import')
  if (projects.length !== contents.length) throw new Error('The backup contains an unrelated project.')
  assertProjectLinks({ schema: 1, projects })
  const images = imageEntries(archiveImages(projects), 'images' in data ? data.images : undefined)
  const ids = new Map(projects.map((project) => [project.id, uid()]))
  const threads = new Map(projects.map((project) => [project.id, resetThreads(project)]))
  // A child-only backup must not pull in its parent's private history or
  // reopen a live discussion on restore. Keep its historical labels and
  // give omitted targets consistent, unresolvable IDs within this copy.
  const replacements = new Map<string, string>()
  function replacement(key: string) {
    const fresh = replacements.get(key) ?? uid()
    replacements.set(key, fresh)
    return fresh
  }
  function remap(link: Consultation) {
    const { projectId, threadId, exchangeId } = link
    link.projectId = ids.get(projectId) ?? replacement('p/' + projectId)
    link.threadId = threads.get(projectId)?.get(threadId) ?? replacement('t/' + projectId + '/' + threadId)
    link.exchangeId = replacement('e/' + exchangeId)
  }
  for (const project of projects) {
    project.id = ids.get(project.id)!
    for (const thread of project.threads)
      for (const message of thread.messages) {
        if (message.consultation) remap(message.consultation)
        for (const activity of message.activities ?? [])
          if (activity.consultation) remap(activity.consultation)
      }
    for (const { link } of projectPins(project)) link.projectId = ids.get(link.projectId)!
    for (const guard of flowGuards(project)) guard.projectId = ids.get(guard.projectId) ?? uid()
  }
  return { projects, images }
}

export function restoreProjects(text: string): Project[] {
  const { projects, images } = readProjectArchive(text)
  if (images.size) throw new Error('Restore this backup with its embedded images.')
  return projects
}

export function restoreBackup(text: string): Project {
  const projects = restoreProjects(text)
  if (projects.length !== 1) throw new Error('Restore this backup with its linked projects.')
  return projects[0]
}

/** Validate the prospective save before adding an import to the working copy.
 * The raw file can be much smaller than its converted graph, and a restored
 * project occupies space alongside the original. */
export function assertImportFits(
  workspace: Workspace,
  item: Project | Project[] | { projectId: string; board: Board },
) {
  const projects = Array.isArray(item) ? item.concat(workspace.projects) : [...workspace.projects]
  if ('board' in item) {
    const index = projects.findIndex((p) => p.id === item.projectId)
    if (index < 0) throw new Error('The destination project is no longer available.')
    const project = projects[index]
    const boards = [...project.boards, item.board]
    if (!designSchema.safeParse(boards).success)
      throw new Error('This project would exceed the canvas limit. Import the canvas into another project.')
    projects[index] = { ...project, boards }
  } else if (!Array.isArray(item)) projects.unshift(item)

  assertWorkspaceFits({ ...workspace, projects }, 'Importing this file')
}

// Count UTF-8 bytes with the same envelope as /api/save, allowing for
// revision growth before the next save. No changes have been committed yet.
export function assertWorkspaceFits(workspace: Workspace, action: string) {
  const request = { workspace, revision: Number.MAX_SAFE_INTEGER, client: uid() }
  if (new Blob([JSON.stringify(request)]).size > maxRequestBytes)
    throw new Error(
      `${action} would exceed the ${maxRequestMiB} MiB workspace limit. Export large projects before removing them to make room.`,
    )
}

// JSON Canvas 1.0 supports six presets plus arbitrary hex colors.
const palette: Record<Color, string> = {
  slate: '#64748b',
  blue: '#3b82f6',
  violet: '#8b5cf6',
  mint: '#22c55e',
  amber: '#f59e0b',
  rose: '#f43f5e',
  sky: '#06b6d4',
}
const presets: Color[] = ['rose', 'amber', 'amber', 'mint', 'sky', 'violet']
const wireColor = z
  .string()
  .regex(/^(?:[1-6]|#[\da-f]{6})$/i)
  .optional()

function readColor(hex?: string): Color {
  if (!hex) return 'slate'
  if (hex.length === 1) return presets[Number(hex) - 1]
  const channel = (value: string, i: number) => parseInt(value.slice(i, i + 2), 16)
  const distance = (c: Color) =>
    [1, 3, 5].reduce((d, i) => d + (channel(hex, i) - channel(palette[c], i)) ** 2, 0)
  return colors.reduce((best, c) => (distance(c) < distance(best) ? c : best))
}

const box = blockSchema.pick({ x: true, y: true, width: true, height: true })
const node = z.object({
  id: z.string().min(1),
  color: wireColor,
  x: z.int(),
  y: z.int(),
  width: z.int().positive(),
  height: z.int().positive(),
  strata: blockSchema
    .pick({
      glyph: true,
      style: true,
      points: true,
      linkedBoardId: true,
      body: true,
      title: true,
      image: true,
    })
    .partial()
    .extend({
      kind: z.enum(['component', 'note', 'text', 'drawing', 'image']).optional(),
      precision: box.optional(),
    })
    .optional(),
})
const end = z.enum(['none', 'arrow']).optional()
const canvas = z
  .looseObject({
    strata: z.object({ id, title: blockSchema.shape.title, images: embeddedImages.optional() }).optional(),
    nodes: z
      .array(
        z.discriminatedUnion('type', [
          node.extend({ type: z.literal('text'), text: z.string() }),
          node.extend({ type: z.literal('group'), label: z.string().optional() }),
          node.extend({ type: z.literal('file'), file: z.string(), subpath: z.string().optional() }),
          node.extend({ type: z.literal('link'), url: z.string() }),
        ]),
      )
      .max(5000)
      .optional(),
    edges: z
      .array(
        z.object({
          id: z.string().min(1),
          fromNode: z.string(),
          toNode: z.string(),
          label: z.string().optional(),
          fromSide: side.optional(),
          toSide: side.optional(),
          fromEnd: end,
          toEnd: end,
          color: wireColor,
          strata: edgeSchema.pick({ path: true, dashed: true }).optional(),
        }),
      )
      .max(10000)
      .optional(),
  })
  .refine((data) => data.nodes || data.edges || !Object.keys(data).length)

export function toCanvas(board: Board, images?: EmbeddedImages): string {
  checkGraph(designSchema.parse([board]), true)
  const hasImages = imageEntries(designImages([board]), images).size > 0
  const nodes = board.blocks.map((block) => {
    const { id, x, y, width, height, title, body, glyph, style, kind, points, linkedBoardId } = block
    const group = kind === 'group'
    const precision = [x, y, width, height].every(Number.isInteger) ? undefined : { x, y, width, height }
    return {
      id,
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      color: palette[block.color],
      ...(group
        ? { type: 'group', label: title }
        : { type: 'text', text: `# ${title}${body ? '\n\n' + body : ''}` }),
      strata: {
        kind: group ? undefined : kind,
        glyph,
        style,
        points,
        image: block.image,
        linkedBoardId,
        precision,
        body: group ? body : undefined,
        title: /[\r\n]/.test(title) ? title : undefined,
      },
    }
  })
  // A single .canvas file has no project dependencies. Keep the readable
  // destination in the label instead of exporting an unresolvable live pin.
  let names: Map<string, string> | undefined
  const edges = board.edges.map((edge) => {
    const { id, from, to, fromSide, toSide, arrow, color, path, dashed } = edge
    let label = edge.label
    if (edge.fromPart || edge.toPart) {
      names ??= new Map(board.blocks.map((b) => [b.id, b.title]))
      label = edgeTitle(edge, names.get(from), names.get(to), 200)
    }
    return {
      id,
      fromNode: from,
      toNode: to,
      fromSide,
      toSide,
      fromEnd: arrow === 'both' ? 'arrow' : undefined,
      toEnd: arrow && (arrow === 'none' ? 'none' : 'arrow'),
      label,
      color: color && palette[color],
      strata: path || dashed !== undefined ? { path, dashed } : undefined,
    }
  })
  return JSON.stringify({
    nodes,
    edges,
    strata: { id: board.id, title: board.title, images: hasImages ? images : undefined },
  })
}

type CanvasNode = NonNullable<z.infer<typeof canvas>['nodes']>[number]
function nodeText(n: CanvasNode): Pick<Block, 'title' | 'body' | 'kind' | 'glyph'> {
  // External links and file paths are inert data, never fetched or opened on import.
  if (n.type === 'file')
    return {
      kind: 'note',
      glyph: 'files',
      title: (n.file.split(/[\\/]/).pop()?.trim() || 'File').slice(0, 150),
      body: n.file + (n.subpath ?? ''),
    }
  if (n.type === 'link') {
    const url = URL.parse(n.url)
    return { kind: 'note', glyph: 'network', title: (url?.hostname || 'Link').slice(0, 150), body: n.url }
  }
  if (n.type === 'group')
    return {
      kind: 'group',
      glyph: n.strata?.glyph ?? 'layers',
      title: n.label?.trim() || 'Group',
      body: n.strata?.body ?? '',
    }
  const stored = n.strata?.title
  const first = stored && n.text.startsWith('# ' + stored) ? '# ' + stored : n.text.split(/\r?\n/, 1)[0]
  const heading = first.replace(/^#{1,6}\s+/, '').trim()
  const truncated = !heading || heading.length > 150
  return {
    kind: n.strata?.kind ?? 'note',
    glyph: n.strata?.glyph ?? 'box',
    title: heading.slice(0, 150) || 'Text',
    body: truncated ? n.text : n.text.slice(first.length).replace(/^(?:\r?\n){1,2}/, ''),
  }
}

function omitEmpty<T extends object>(value: T): T {
  for (const key in value) if (value[key] === undefined) delete value[key]
  return value
}

export function readCanvasArchive(text: string, name: string, destination?: Design) {
  const input = readJson(text, canvas, 'JSON Canvas')
  const boardId = uid()
  const existing = destination && new Set(destination.map((b) => b.id))
  const ids = new Map<string, string>()
  function convertId(raw: string) {
    if (ids.has(raw)) throw new Error('Duplicate ID in JSON Canvas.')
    const value = id.safeParse(raw).success ? raw : uid()
    ids.set(raw, value)
    return value
  }
  const blocks = (input.nodes ?? []).map((n) => {
    const { precision, style, points, linkedBoardId } = n.strata ?? {}
    // Preserve subpixel detail until an external editor moves or resizes the block.
    const value = (k: keyof z.infer<typeof box>) =>
      precision && Math.round(precision[k]) === n[k] ? precision[k] : n[k]
    let target = linkedBoardId
    if (target && target === input.strata?.id) target = boardId
    else if (target && existing && !existing.has(target)) target = undefined
    return omitEmpty({
      id: convertId(n.id),
      ...nodeText(n),
      x: value('x'),
      y: value('y'),
      width: value('width'),
      height: value('height'),
      color: readColor(n.color),
      style,
      points,
      image: n.strata?.image,
      linkedBoardId: target,
    })
  })
  const edges = (input.edges ?? []).map((e): Edge => {
    let from = ids.get(e.fromNode),
      to = ids.get(e.toNode)
    let { fromSide, toSide } = e
    if (!from || !to) throw new Error('A connection in JSON Canvas points to a missing node.')
    if (e.fromEnd === 'arrow' && e.toEnd === 'none') {
      ;[from, to] = [to, from]
      ;[fromSide, toSide] = [toSide, fromSide]
    }
    let arrow: Edge['arrow']
    if (e.fromEnd === 'arrow') arrow = e.toEnd === 'none' ? 'end' : 'both'
    else if (e.toEnd) arrow = e.toEnd === 'none' ? 'none' : 'end'
    return omitEmpty<Edge>({
      id: convertId(e.id),
      from,
      to,
      fromSide,
      toSide,
      arrow,
      label: e.label ?? '',
      color: e.color ? readColor(e.color) : undefined,
      ...e.strata,
    })
  })
  const board = {
    id: boardId,
    title: (name.replace(/\.canvas$/i, '').trim() || input.strata?.title || 'Imported canvas').slice(0, 150),
    blocks,
    edges,
  }
  const result = designSchema.safeParse([board])
  if (!result.success)
    throw new Error(
      `This canvas exceeds the supported limits at ${result.error.issues[0].path.slice(1).join('.')}.`,
    )
  checkGraph(result.data, true)
  const images = imageEntries(designImages(result.data), input.strata?.images)
  return { board: result.data[0], images }
}

export function fromCanvas(text: string, name: string, destination?: Design): Board {
  const { board, images } = readCanvasArchive(text, name, destination)
  if (images.size) throw new Error('Restore this canvas with its embedded images.')
  return board
}

// A readable snapshot for sharing without conversations, commands or previous revisions.
export function toMarkdown(project: Project, images?: EmbeddedImages): string {
  const clean = (text: string) => text.replace(/[\\`*_\[\]<>#|~]/g, '\\$&').replace(/\r?\n/g, '  \n')
  const out = ['# ' + clean(project.name)]
  const embedded = imageEntries(designImages(project.boards), images)
  const links = new Map(project.boards.map((b) => [b.id, clean(b.title)]))
  for (const board of project.boards) {
    out.push('## ' + clean(board.title))
    const names = new Map(board.blocks.map((b) => [b.id, b.title]))
    for (const block of board.blocks) {
      out.push('### ' + clean(block.title))
      if (block.image) out.push(`![${clean(block.title)}][strata-${block.image.id}]`)
      if (block.body) out.push(clean(block.body))
      const linked = block.linkedBoardId && links.get(block.linkedBoardId)
      if (linked) out.push('See **' + linked + '**')
      const pin = block.projectLink
      if (pin)
        out.push(
          `Component project **${clean(pin.projectName)}** · v${pin.versionNumber} · ${clean(pin.versionName)}`,
        )
    }
    if (board.edges.length)
      out.push(
        '### Connections',
        board.edges
          .map((e) => {
            const path = connectionPath(e, names.get(e.from) ?? 'Component', names.get(e.to) ?? 'Component')
            return `- ${clean(path)}${e.label ? ' — ' + clean(e.label) : ''}`
          })
          .join('\n'),
      )
  }
  for (const [image, data] of embedded)
    out.push(`[strata-${image.id}]: data:${image.mimeType};base64,${data}`)
  return out.join('\n\n') + '\n'
}
