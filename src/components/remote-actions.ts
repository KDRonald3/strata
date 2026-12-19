import { get, selectThread, flush, refreshWorkspace } from '../state'
import { post } from '../lib/api'
import type { Thread } from '../lib/model'

export async function attachThread(externalId: string, environmentId?: string, select = false) {
  const { projectId, dialog, threadId, boardId, t3 } = get()
  await flush()
  const { thread, revision } = await post<{ thread: Thread; revision: number }>('t3/attach', {
    projectId,
    viaEnvironmentId: t3?.remoteComputer ? t3.environmentId : undefined,
    environmentId,
    externalId,
  })
  await refreshWorkspace(revision)
  // Refresh in place. A slow import should not move the user out of a
  // different conversation or any dialog they opened in the meantime.
  const s = get()
  if (
    select &&
    projectId === s.projectId &&
    dialog === s.dialog &&
    threadId === s.threadId &&
    boardId === s.boardId
  )
    selectThread(thread.id)
}
