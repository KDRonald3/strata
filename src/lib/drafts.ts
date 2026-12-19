import { z } from 'zod'
import {
  citationsSchema,
  imageAssetsSchema,
  imageCount,
  id,
  maxPromptImages,
  comparisonSchema,
  referenceSchema,
  type Workspace,
} from './model'
import { targetSchema } from './remote'
import { orderedCitations } from './citation-text'
import type { WorkspaceData } from './startup'

// The send policy and subjects must travel with the text. In particular, a
// locally authored decision must never reopen in a mode that runs an agent.
const schema = z
  .object({
    text: z.string().max(100000),
    mode: z.enum(['design', 'ask', 'decision', 'delegate']),
    refs: z.array(referenceSchema),
    citations: citationsSchema.optional(),
    images: imageAssetsSchema.optional(),
    canvasAccess: z.boolean().optional(),
    comparison: comparisonSchema.optional(),
    // An edited queue item can outlive its original tab or canvas.
    queuedBoardId: id.optional(),
    // A linked computer belongs to the T3 installation that supplied it.
    // The environment on the target itself can be empty for a local launch.
    destination: z
      .object({
        via: z.string().min(1).optional(),
        threadId: z.string().min(1).optional(),
        target: targetSchema,
      })
      .optional(),
    submitting: z.string().optional(),
  })
  .refine((draft) => imageCount(draft) <= maxPromptImages)
export type Draft = z.infer<typeof schema>
export type Drafts = Record<string, Draft>
export type Mode = Draft['mode']
export const emptyDraft: Draft = { text: '', mode: 'design', refs: [] }
const prefix = 'strata.compose/'
export function hasDraft(draft?: Draft) {
  return !!(
    draft?.text ||
    draft?.refs.length ||
    draft?.citations?.length ||
    draft?.images?.length ||
    draft?.comparison
  )
}

// A local save can finish before the T3 launch is accepted. Keep the
// selected workspace available for a retry even after clearing the text.
export function clearedDraft(destination?: Draft['destination']): Draft {
  return destination && !destination.threadId ? { ...emptyDraft, destination } : emptyDraft
}

function afterCommit(key: string, draft: Draft) {
  // The submitted thread has its own retry destination as soon as it exists.
  return key.includes('/canvas/') ? emptyDraft : clearedDraft(draft.destination)
}

type LiveMessages = Pick<WorkspaceData, 'jobs' | 'queue'>

// A follow-up can move from the host's queue or running job into the
// transcript before the browser receives its HTTP response. Match its ID
// in that discussion only. A new canvas prompt creates its own discussion.
export function submissionStatus(workspace: Workspace, key: string, id: string, live?: LiveMessages) {
  const [projectId, threadId, canvasId] = key.split('/')
  const project = workspace.projects.find((p) => p.id === projectId)
  const newDiscussion = threadId === 'canvas' && !!canvasId
  if (
    project?.threads.some((t) => (newDiscussion || t.id === threadId) && t.messages.some((m) => m.id === id))
  )
    return 'sent'
  if (newDiscussion) return
  const matches = (item: { projectId: string; threadId: string }) =>
    item.projectId === projectId && item.threadId === threadId
  if (live?.jobs.some((job) => matches(job) && job.steers?.some((m) => m.id === id))) return 'sent'
  if (live?.queue?.some((item) => matches(item) && item.id === id)) return 'queued'
}

export function loadDrafts(workspace: Workspace, storage: Storage, live?: LiveMessages): Drafts {
  const result: Drafts = {}
  const keys = Object.keys(storage).filter((key) => key.startsWith(prefix))
  for (const key of keys) {
    const address = key.slice(prefix.length)
    const project = workspace.projects.find((p) => address.startsWith(p.id + '/'))
    if (!project) continue
    try {
      const data = schema.parse(JSON.parse(storage.getItem(key) ?? 'null'))
      // A crash can happen on either side of a database commit. Only recover
      // the input when the sent message is genuinely missing from the project.
      if (data.submitting && submissionStatus(workspace, address, data.submitting, live)) {
        const cleared = afterCommit(address, data)
        if (cleared.destination) result[address] = cleared
        storeDraft(address, cleared, storage)
        continue
      }
      if (data.citations) data.citations = orderedCitations(data.text, data.citations)
      delete data.submitting
      result[address] = data
    } catch {
      /* An unreadable record must not block the other drafts. */
    }
  }
  return result
}

// Write only the edited key. Other tabs may hold a newer draft for any of
// the other threads, even when their saved project revision is identical.
export function storeDraft(key: string, draft: Draft | undefined, storage: Storage) {
  if (draft && (hasDraft(draft) || draft.mode !== 'design' || draft.destination || draft.canvasAccess))
    storage.setItem(prefix + key, JSON.stringify(draft))
  else storage.removeItem(prefix + key)
}

export function confirmDraft(key: string, id: string, storage: Storage, replacement?: Draft) {
  const value = storage.getItem(prefix + key)
  if (!value) return
  const draft = schema.parse(JSON.parse(value))
  if (draft.submitting === id) storeDraft(key, replacement ?? afterCommit(key, draft), storage)
}
