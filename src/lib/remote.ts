import { z } from 'zod'
import { title } from './model.ts'

const key = z.string().min(1).max(500)
export const accessSchema = z.enum([
  'read-only',
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
])
export type Access = z.infer<typeof accessSchema>
const runtimeMode = accessSchema.exclude(['read-only'])
export type RuntimeMode = z.infer<typeof runtimeMode>
export const targetSchema = z.object({
  environmentId: key.optional(),
  environmentLabel: title,
  projectId: key.optional(),
  projectTitle: title.optional(),
  runtimeMode,
  instanceId: key,
  model: key,
  worktree: z.boolean().optional(),
})
export type T3Target = z.infer<typeof targetSchema>
export type RemoteBinding = T3Target & {
  threadId: string
  link?: string
  // T3 reports null for the project root. Older bindings and worktrees still
  // being prepared do not have a confirmed path yet.
  worktreePath?: string | null
}
export type T3Status = {
  savedSession?: boolean
  origin?: string
  webOrigin?: string
  environmentId?: string
  /** Name of the primary T3 computer when it runs separately from Strata. */
  remoteComputer?: string
  available: boolean
  connected: boolean
  access?: string
  expiresAt?: number
  error?: string
}
export type Machine = { id?: string; label: string; status: string; access: string; local?: boolean }
export type RemoteProject = {
  id: string
  title: string
  path: string
  defaultModel?: string
  defaultInstanceId?: string
}
export type RemoteModel = {
  instanceId: string
  driverKind: string
  model: string
  label: string
  runtimeModes?: RuntimeMode[]
}
export type RemoteCatalog = { projects: RemoteProject[]; models: RemoteModel[]; runtimeMode?: RuntimeMode }
export type RemoteThread = {
  id: string
  title: string
  status: string
  model: string
  instanceId: string
  link?: string
  updatedAt: string
  readOnly?: boolean
  environmentId?: string
  runtimeMode?: RuntimeMode
  waitingForInput?: boolean
}
export const canvasScope = z.enum(['project', 'tree', 'all'])
export type CanvasScope = z.infer<typeof canvasScope>
// This ID identifies a permission revision for concurrent tabs. It is never a credential.
export type CanvasKey = { id: string; projectId: string; scope: CanvasScope; createdAt: number }
export type ProjectConnection = {
  target?: T3Target
  bindings: Record<string, RemoteBinding & { readOnly?: boolean }>
  canvasKeys?: Record<string, CanvasKey>
  canvasReaders?: string[]
}
export type SearchStatus = {
  available: boolean
  ready: boolean
  indexed: number
  total: number
  error?: string
}

// T3 reports "approval-required" as the runtime ceiling even for a read-only
// client. Check the grants separately, including a linked machine's own cap.
const rank = (access?: string) => accessSchema.options.findIndex((level) => level === access)
export function allowedModes(
  model: RemoteModel | undefined,
  catalog: RemoteCatalog | undefined,
  clientAccess: string | undefined,
  machineAccess?: string,
): RuntimeMode[] {
  const max = Math.min(
    rank(clientAccess),
    rank(machineAccess ?? clientAccess),
    rank(catalog?.runtimeMode ?? clientAccess),
  )
  return runtimeMode.options.filter(
    (mode) => rank(mode) <= max && (!model?.runtimeModes || model.runtimeModes.includes(mode)),
  )
}

type ThreadAccess = Pick<
  RemoteThread,
  'readOnly' | 'runtimeMode' | 'instanceId' | 'environmentId' | 'waitingForInput'
> & { status?: string }
export function threadRestriction(
  thread: ThreadAccess,
  catalog: RemoteCatalog | undefined,
  clientAccess: string | undefined,
  machineAccess?: string,
) {
  if (thread.readOnly) return 'read-only'
  const allowed = allowedModes(undefined, catalog, clientAccess, machineAccess)
  if (!allowed.length || (thread.runtimeMode && !allowed.includes(thread.runtimeMode))) return 'permissions'
  const provider = catalog?.models.find((m) => m.instanceId === thread.instanceId)
  if (thread.runtimeMode && provider?.runtimeModes && !provider.runtimeModes.includes(thread.runtimeMode))
    return 'unsupported'
  if (
    thread.waitingForInput ||
    ['queued', 'preparing', 'starting', 'running', 'waiting'].includes(thread.status ?? '')
  )
    return 'busy'
  // A restricted peer can continue its own work. T3 does not expose linkOrigin
  // in list/read, so this is a warning only. T3 verifies ownership on send.
  if (thread.environmentId && machineAccess && machineAccess !== 'full-access') return 'linked'
}
