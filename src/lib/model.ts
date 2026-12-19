import { z } from 'zod'
import { imageCount } from './image-references.ts'
export { promptImages, imageCount } from './image-references.ts'

// The local app deliberately disallows runtime code generation in the browser.
if (typeof window !== 'undefined') z.config({ jitless: true })

export const colors = ['slate', 'blue', 'violet', 'mint', 'amber', 'rose', 'sky'] as const
export type Color = (typeof colors)[number]
export const glyphs = [
  'terminal',
  'apps',
  'files',
  'cpu',
  'memory',
  'clock',
  'network',
  'drive',
  'services',
  'database',
  'chip',
  'layers',
  'security',
  'display',
  'server',
  'box',
  'message',
  'code',
  'chipset',
] as const
export type Glyph = (typeof glyphs)[number]
export const id = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,100}$/)
  .refine((value) => value !== 'prototype' && !Object.hasOwn(Object.prototype, value))
export const title = z.string().trim().min(1).max(150)
const coord = z.number().min(-1e6).max(1e6)
export const side = z.enum(['top', 'bottom', 'left', 'right'])
export type Side = z.infer<typeof side>
// A component always points at a saved design. The names capture how it
// appeared when chosen, even if the other project is later renamed.
export const projectLinkSchema = z.object({
  projectId: id,
  versionId: id,
  projectName: title,
  versionName: title,
  versionNumber: z.int().positive(),
})
export type ProjectLink = z.infer<typeof projectLinkSchema>
// The workspace, versions and browser drafts keep only small references.
// Image bytes are immutable and shared by content hash on the Strata host.
export const maxImageBytes = 10 * 1024 * 1024
export const maxImageDimension = 8192
export const maxImagePixels = 24_000_000
export const maxPromptImages = 8
export const linkedImageError =
  'T3 Code can only receive images on its primary computer. Choose that computer for a new discussion or remove the images.'
export const imageAssetSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    name: title.refine((v) => !/[\/\\\x00-\x1f\x7f]/.test(v), 'Use a plain image name.'),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    sizeBytes: z.int().positive().max(maxImageBytes),
    width: z.int().positive().max(maxImageDimension),
    height: z.int().positive().max(maxImageDimension),
  })
  .refine((v) => v.width * v.height <= maxImagePixels, 'Image dimensions are too large.')
export type ImageAsset = z.infer<typeof imageAssetSchema>
export const imageAssetsSchema = z.array(imageAssetSchema).max(maxPromptImages)
export const blockSchema = z.object({
  id,
  kind: z.enum(['component', 'group', 'note', 'text', 'drawing', 'image']),
  image: imageAssetSchema.optional(),
  x: coord,
  y: coord,
  width: z.number().min(1).max(10000),
  height: z.number().min(1).max(10000),
  title,
  body: z.string().max(100000),
  glyph: z.enum(glyphs),
  color: z.enum(colors),
  style: z.enum(['tile', 'icon', 'compact']).optional(),
  points: z
    .array(z.tuple([coord, coord]))
    .max(30000)
    .optional(),
  linkedBoardId: id.optional(),
  projectLink: projectLinkSchema.optional(),
})
const validBlockSchema = blockSchema.refine(
  (block) => (block.kind === 'image') === !!block.image,
  'Only image blocks can reference an image and every image block needs one.',
)
export type Block = z.infer<typeof blockSchema>
// Each step is relative to the preceding component's pinned snapshot. The
// outer block stays the anchor for moving, copying and drawing the connection.
export const partPathSchema = z.array(z.object({ boardId: id, blockId: id, title })).min(1)
export type PartPath = z.infer<typeof partPathSchema>
export const edgeSchema = z.object({
  id,
  from: id,
  to: id,
  fromPart: partPathSchema.optional(),
  toPart: partPathSchema.optional(),
  label: z.string().max(200),
  fromSide: side.optional(),
  toSide: side.optional(),
  path: z.enum(['elbow', 'straight', 'curve']).optional(),
  arrow: z.enum(['end', 'both', 'none']).optional(),
  dashed: z.boolean().optional(),
  color: z.enum(colors).optional(),
})
export type Edge = z.infer<typeof edgeSchema>
export const boardSchema = z.object({
  id,
  title,
  blocks: z.array(validBlockSchema).max(5000),
  edges: z.array(edgeSchema).max(10000),
})
export type Board = z.infer<typeof boardSchema>
export const designSchema = z.array(boardSchema).min(1).max(250)
export type Design = z.infer<typeof designSchema>
export const versionSchema = z.object({
  id,
  name: title,
  note: z.string().max(8000),
  createdAt: z.number(),
  parentId: id.nullable(),
  boards: designSchema,
  proposalSource: z.object({ threadId: id, messageId: id }).optional(),
})
export type Version = z.infer<typeof versionSchema>
export const proposalSchema = z.object({
  title,
  reason: z.string().max(10000),
  status: z.enum(['pending', 'applied', 'dismissed']),
  changes: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('block'),
          boardId: id,
          before: validBlockSchema.nullable(),
          after: validBlockSchema.nullable(),
        }),
        z.object({
          kind: z.literal('edge'),
          boardId: id,
          before: edgeSchema.nullable(),
          after: edgeSchema.nullable(),
          // Guard a proposed internal destination against concurrent repins.
          fromPin: projectLinkSchema.optional(),
          toPin: projectLinkSchema.optional(),
        }),
      ]),
    )
    .min(1)
    .max(500),
})
export type Proposal = z.infer<typeof proposalSchema>
export type Change = Proposal['changes'][number]
export const referenceSchema = z.object({ boardId: id, blockId: id.optional(), edgeId: id.optional(), title })
export type Reference = z.infer<typeof referenceSchema>
export const decisionSchema = z.object({
  id,
  quote: z.string().min(1).max(100000),
  refs: z.array(referenceSchema).min(1),
  createdAt: z.number(),
})
export type Decision = z.infer<typeof decisionSchema>
// The visible excerpt survives a transcript refresh. Offsets distinguish
// repeated text in the rendered reply and never determine what is sent.
export const maxCitationLength = 8000
export const maxCitationComment = 8000
export const maxCitationCount = 12
export const maxCitationTotal = 16000
export const citationSchema = z.object({
  threadId: id,
  messageId: id,
  quote: z
    .string()
    .min(1)
    .max(maxCitationLength)
    .refine((text) => !!text.trim()),
  start: z.int().nonnegative().optional(),
  end: z.int().nonnegative().optional(),
  // User-authored text belongs to this passage. Position is the insertion
  // point in the surrounding draft, independent of the source range above.
  comment: z.string().max(maxCitationComment).optional(),
  images: imageAssetsSchema.optional(),
  position: z.int().nonnegative().optional(),
})
export type Citation = z.infer<typeof citationSchema>
export const citationsSchema = z
  .array(citationSchema)
  .max(maxCitationCount)
  .refine((items) => items.reduce((total, item) => total + item.quote.length, 0) <= maxCitationTotal)
// Historical labels and a local link to the other side of a consultation.
// These fields never grant permission to send or identify a native T3 thread.
export const consultationSchema = z.object({
  direction: z.enum(['toParent', 'fromChild']),
  exchangeId: id,
  projectId: id,
  projectName: title,
  threadId: id,
  threadTitle: title,
})
export type Consultation = z.infer<typeof consultationSchema>
export const activitySchema = z.object({
  id: z.string(),
  kind: z.enum(['command', 'agent', 'file', 'tool', 'status']),
  title: z.string(),
  detail: z.string().optional(),
  consultation: consultationSchema.optional(),
  state: z.enum(['running', 'completed', 'failed']),
})
export type Activity = z.infer<typeof activitySchema>
// A comparison always refers to two saved designs in the same project.
export const comparisonSchema = z.object({ from: id, to: id }).refine((pair) => pair.from !== pair.to)
export type VersionComparison = z.infer<typeof comparisonSchema>
// A receipt describes an already validated edit. Never deserialize a
// model-supplied patch or a permission grant from a conversation or backup.
export const canvasReceiptSchema = z.object({
  title,
  reason: z.string().max(10000),
  status: z.enum(['applied', 'conflict', 'undone']),
  error: z.string().optional(),
  versionId: id.optional(),
  appliedProposals: z.array(id).optional(),
  changes: z.array(
    z.object({
      label: z.string(),
      action: z.enum(['added', 'removed', 'edited']),
      detail: z.string(),
      boardId: id,
      id,
    }),
  ),
})
export type CanvasReceipt = z.infer<typeof canvasReceiptSchema>
export const messageSchema = z
  .object({
    id,
    role: z.enum(['user', 'assistant']),
    text: z.string().max(2000000),
    createdAt: z.number(),
    mode: z.enum(['design', 'ask', 'decision', 'delegate', 'edit']).optional(),
    // Guidance delivered during this turn. Never a new request or an edit grant.
    steering: z.boolean().optional(),
    refs: z.array(referenceSchema).optional(),
    citations: citationsSchema.optional(),
    images: imageAssetsSchema.optional(),
    consultation: consultationSchema.optional(),
    comparison: comparisonSchema.optional(),
    boardId: id.optional(),
    versionId: id.optional(),
    fromDraft: z.boolean().optional(),
    decisions: z.array(decisionSchema).optional(),
    local: z.boolean().optional(),
    remoteId: id.optional(),
    runId: id.optional(),
    finishedAt: z.number().optional(),
    error: z.string().optional(),
    stopped: z.boolean().optional(),
    model: z.string().optional(),
    activities: z.array(activitySchema).optional(),
    proposal: proposalSchema.optional(),
    edit: canvasReceiptSchema.optional(),
    pinned: z.boolean().optional(),
  })
  .refine((message) => imageCount(message) <= maxPromptImages, 'Attach at most eight images per message.')
  .refine(
    (m) =>
      !m.steering ||
      (m.role === 'user' &&
        !m.mode &&
        !m.local &&
        !m.runId &&
        !m.consultation &&
        !m.comparison &&
        !m.proposal &&
        !m.edit &&
        !imageCount(m)),
    'Steering is user guidance for an existing turn.',
  )
export type Message = z.infer<typeof messageSchema>
export const threadSchema = z.object({
  id,
  title,
  boardId: id.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  messages: z.array(messageSchema),
  archived: z.boolean().optional(),
  agent: z.boolean().optional(),
  // Each activation gets a fresh ID so a revoked run cannot resume editing.
  canvasAccess: id.optional(),
})
export type Thread = z.infer<typeof threadSchema>
// A snapshot of the component's responsibility at creation time. It is
// context for the independent design, never a live reference into a parent.
const interiorSchema = z.object({
  title,
  body: blockSchema.shape.body,
  example: z.literal(true).optional(),
  parts: z.string().max(6000).optional(),
})
export const projectSchema = z.object({
  id,
  name: title,
  color: z.enum(colors),
  boards: designSchema,
  baseVersionId: id.nullable(),
  versions: z.array(versionSchema),
  threads: z.array(threadSchema),
  createdAt: z.number(),
  sample: z.boolean().optional(),
  interior: interiorSchema.optional(),
})
export type Project = z.infer<typeof projectSchema>
export const workspaceSchema = z.object({
  schema: z.literal(1),
  projects: z.array(projectSchema).min(1),
})
export type Workspace = z.infer<typeof workspaceSchema>
export type Point = { x: number; y: number }
export type Bounds = Point & { width: number; height: number }
export const uid = () => crypto.randomUUID()

export type Job = {
  id: string
  projectId: string
  threadId: string
  createdAt: number
  endedAt?: number
  state: 'running' | 'completed' | 'stopped' | 'failed'
  text: string
  model?: string
  error?: string
  activities: Activity[]
  steers?: Message[]
  proposal?: Proposal
  edit?: CanvasReceipt
}
