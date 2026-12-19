import type { Job, Workspace } from './model'
import type { QueuedMessage } from './follow-ups'
import type { ProjectConnection, SearchStatus } from './remote'
import { post } from './api'

export type WorkspaceData = {
  workspace: Workspace
  tailnetUrl?: string
  revision: number
  jobs: Job[]
  queue?: QueuedMessage[]
  connections: Record<string, ProjectConnection>
  search: SearchStatus
}

// This small module also runs as an independent script in production. Fetch
// while React and the editor download, then consume the result exactly once.
// Handle an early failure here so it reaches the normal retry screen even if
// the rest of the application is still loading when the network fails.
const load = () => post<WorkspaceData>('state')
// The detached snapshot page reuses the drawing components without a workspace.
let pending: ReturnType<typeof load> | undefined =
  globalThis.location?.pathname === '/snapshot.html' ? undefined : load()
void pending?.catch(() => {})

export function readInitialState() {
  const request = pending
  pending = undefined
  return request ?? load()
}
