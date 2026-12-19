import type { Citation, ImageAsset, Reference, VersionComparison } from './model.ts'

// A pending message lives on the Strata host, separate from the versioned
// design. Only the host keeps the original destination and edit grant.
export type QueuedMessage = {
  id: string
  projectId: string
  threadId: string
  boardId: string
  text: string
  refs: Reference[]
  images?: ImageAsset[]
  citations?: Citation[]
  comparison?: VersionComparison
  mode: 'ask' | 'design' | 'delegate' | 'edit'
  delegate?: boolean
  createdAt: number
  paused?: string
}
