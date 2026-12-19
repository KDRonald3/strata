import { createHash } from 'node:crypto'
import { z } from 'zod'
import { uid, type Message, type Thread } from '../src/lib/model.ts'
import {
  targetSchema,
  type Machine,
  type RemoteBinding,
  type RemoteCatalog,
  type RemoteProject,
  type RemoteThread,
} from '../src/lib/remote.ts'
import type { T3Mcp } from './t3-mcp.ts'
import { matchesParentReply } from './parent-reply.ts'
import { imageHandoff, imageReceipt, strataRequest } from './t3-runner.ts'

type Client = Pick<T3Mcp, 'call'> & Partial<Pick<T3Mcp, 'discover'>>
const key = z.string().min(1).max(500)
const label = (s: string, fallback: string) =>
  s
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 150)
    .replace(/[\uD800-\uDBFF]$/, '') || fallback
const env = (environmentId?: string) => (environmentId ? { environmentId } : {})

const projects = z.object({
  projects: z.array(
    z.object({
      id: key,
      title: z.string(),
      workspaceRoot: z.string(),
      archivedAt: z.string().nullish(),
      deletedAt: z.string().nullish(),
      defaultModelSelection: z
        .object({
          instanceId: z.unknown().optional(),
          provider: z.unknown().optional(),
          model: z.unknown(),
        })
        .nullish(),
    }),
  ),
  nextCursor: z.int().nonnegative().nullish(),
})
const capabilities = z.object({
  runtimeMode: targetSchema.shape.runtimeMode.nullish(),
  inheritedProviderInstanceId: key.nullish(),
  inheritedModel: key.nullish(),
  providers: z.array(
    z.object({
      providerInstanceId: key,
      driverKind: z.string(),
      canRunChildTask: z.boolean(),
      runtimeModes: z.array(targetSchema.shape.runtimeMode).nullish(),
      models: z.array(z.object({ id: key, label: z.string().nullish() })),
    }),
  ),
})
const remoteThread = z.object({
  threadId: key,
  title: z.string(),
  status: z.string(),
  model: key,
  providerInstanceId: key,
  runtimeMode: targetSchema.shape.runtimeMode.nullish(),
  waitingForInput: z.boolean().nullish(),
  link: z.string().nullish(),
  readOnly: z.boolean().nullish(),
  updatedAt: z.string(),
})
const threadList = z.object({
  threads: z.array(remoteThread),
  nextCursor: z.int().nonnegative().nullish(),
})
const item = z.object({
  position: z.int(),
  itemId: z.string(),
  sourceThreadId: z.string(),
  runId: z.string().nullish(),
  text: z.string().nullable(),
  type: z.string(),
  status: z.string().nullish(),
  updatedAt: z.string(),
  textTruncated: z.boolean(),
  nextTextOffset: z.int().nullish(),
})
const page = z.object({
  thread: remoteThread.extend({
    createdAt: z.string(),
    runtimeMode: targetSchema.shape.runtimeMode,
    projectId: key,
    archived: z.boolean().optional(),
    worktreePath: z.string().nullish(),
  }),
  items: z.array(item),
  hasMore: z.boolean(),
  nextPosition: z.int().nullable(),
})
const timestamp = (s: string) => {
  const time = Date.parse(s)
  if (!Number.isFinite(time)) throw new Error('T3 Code returned an invalid conversation date.')
  return time
}

export class Catalog {
  constructor(private readonly mcp: Client) {}

  async machines(): Promise<Machine[]> {
    const [local, peers, status] = await Promise.all([
      this.mcp.call<{ label: string }>('t3_environment_read', {}),
      this.mcp.call<{ links: { environmentId: string; label: string; status: string; access: string }[] }>(
        't3_environment_links',
        {},
      ),
      this.mcp.discover?.(),
    ])
    return [
      {
        local: true,
        label: label(local.label, 'This computer'),
        status: 'reachable',
        access: status?.access ?? 'local',
      },
      ...peers.links.map((p) => ({
        id: p.environmentId,
        label: label(p.label, p.environmentId),
        status: p.status,
        access: p.access,
      })),
    ]
  }

  private async projects(environmentId?: string) {
    const result = new Map<string, RemoteProject>()
    let cursor = 0
    while (true) {
      const response = projects.parse(
        await this.mcp.call('t3_project_list', {
          ...env(environmentId),
          cursor,
          limit: 100,
        }),
      )
      for (const p of response.projects) {
        if (p.archivedAt || p.deletedAt) continue
        const model = p.defaultModelSelection?.model
        const instance = p.defaultModelSelection?.instanceId ?? p.defaultModelSelection?.provider
        result.set(p.id, {
          id: p.id,
          title: label(p.title, 'Untitled project'),
          path: p.workspaceRoot,
          ...(typeof model === 'string' && { defaultModel: model }),
          ...(typeof instance === 'string' && { defaultInstanceId: instance }),
        })
      }
      if (response.nextCursor == null) return [...result.values()]
      if (response.nextCursor <= cursor) throw new Error('T3 Code could not load the next projects.')
      cursor = response.nextCursor
    }
  }

  async catalog(environmentId?: string, query?: string): Promise<RemoteCatalog> {
    const search = query?.trim().slice(0, 200)
    const [list, raw] = await Promise.all([
      this.projects(environmentId),
      this.mcp.call('orchestrator_capabilities', { ...env(environmentId), ...(search && { search }) }),
    ])
    const cap = capabilities.parse(raw)
    // T3 preserves the owner's order within a provider. Keep separately configured
    // instances even when they advertise the same model.
    const providers = cap.providers
      .filter((p) => p.canRunChildTask)
      .sort((a, b) => Number(b.driverKind === 'codex') - Number(a.driverKind === 'codex'))
    const models = providers.flatMap((p) => {
      const instanceId = p.providerInstanceId
      const names = new Map(p.models.map((m) => [m.id, m.label || m.id]))
      if (!search) {
        // Large catalogs omit some entries. Preserve the actual project defaults.
        for (const d of list) {
          if (d.defaultInstanceId === instanceId && d.defaultModel && !names.has(d.defaultModel))
            names.set(d.defaultModel, d.defaultModel)
        }
      }
      const first = cap.inheritedProviderInstanceId === instanceId ? cap.inheritedModel : undefined
      return [...names]
        .map(([model, label]) => ({
          instanceId,
          driverKind: p.driverKind,
          model,
          label,
          ...(p.runtimeModes && { runtimeModes: p.runtimeModes }),
        }))
        .sort((a, b) => Number(b.model === first) - Number(a.model === first))
    })
    return { projects: list, models, ...(cap.runtimeMode && { runtimeMode: cap.runtimeMode }) }
  }

  async threads(environmentId?: string, projectId?: string, query?: string): Promise<RemoteThread[]> {
    const titleContains = query?.trim().slice(0, 256)
    const args = {
      ...env(environmentId),
      ...(projectId ? { projectId } : { allProjects: true }),
      ...(titleContains && { titleContains }),
      limit: 100,
    }
    const result = new Map<string, RemoteThread>()
    let cursor = 0
    while (true) {
      const response = threadList.parse(
        await this.mcp.call('t3_thread_list', { ...args, ...(cursor && { cursor }) }),
      )
      for (const t of response.threads) {
        // New activity can shift a T3 thread onto the next page while reading.
        if (result.has(t.threadId)) continue
        result.set(t.threadId, {
          ...env(environmentId),
          id: t.threadId,
          title: label(t.title, 'Untitled thread'),
          status: t.status,
          model: t.model,
          instanceId: t.providerInstanceId,
          updatedAt: t.updatedAt,
          ...(t.runtimeMode && { runtimeMode: t.runtimeMode }),
          ...(t.waitingForInput && { waitingForInput: true }),
          ...(t.link && { link: t.link }),
          ...(t.readOnly && { readOnly: true }),
        })
      }
      if (response.nextCursor == null) return [...result.values()]
      if (response.nextCursor <= cursor) throw new Error('T3 Code could not load the next threads.')
      cursor = response.nextCursor
    }
  }

  async transcript(
    environmentId: string | undefined,
    threadId: string,
  ): Promise<{
    thread: Thread
    binding: RemoteBinding
    readOnly: boolean
    citationRows: Map<string, string>
  }> {
    const read = async (args: Record<string, unknown>) => {
      const data = page.parse(
        await this.mcp.call('t3_thread_read', {
          ...env(environmentId),
          threadId,
          view: 'messages',
          limit: 100,
          maxCharsPerItem: 20000,
          ...args,
        }),
      )
      if (data.thread.threadId !== threadId) throw new Error('T3 Code returned a different thread.')
      return data
    }
    let cursor = -1
    const messages: Message[] = []
    const citationRows = new Map<string, string>()
    const seen = new Set<string>()
    let announcementSource: string | undefined
    let lastRequest: { sourceThreadId: string; runId: string } | undefined
    let result: z.infer<typeof page>
    do {
      result = await read({ afterPosition: cursor })
      for (const row of result.items.toSorted((a, b) => a.position - b.position)) {
        if (row.type !== 'user_message' && row.type !== 'assistant_message') {
          announcementSource = undefined
          continue
        }
        // Raw item IDs include punctuation. Source thread distinguishes inherited messages.
        const id = createHash('sha256')
          .update(JSON.stringify([environmentId, threadId, row.sourceThreadId, row.itemId]))
          .digest('hex')
        if (seen.has(id)) continue
        seen.add(id)
        let text = row.text ?? ''
        let chunk = row
        while (chunk.textTruncated) {
          const offset = chunk.nextTextOffset
          if (offset !== text.length || offset === 0 || offset >= 2_000_000)
            throw new Error('T3 Code could not load the rest of a long message.')
          const more = await read({ itemId: row.itemId, textOffset: offset })
          const next = more.items.find(
            (i) => i.itemId === row.itemId && i.sourceThreadId === row.sourceThreadId,
          )
          // An active turn can change while we retrieve its remaining text.
          // Never splice chunks from different revisions into a saved passage.
          if (!next?.text || next.updatedAt !== row.updatedAt || next.type !== row.type)
            throw new Error('A message changed during import. Try again.')
          text += next.text
          chunk = next
        }
        if (text.length > 2_000_000) throw new Error('A message exceeds the two-million-character limit.')
        const role = row.type === 'user_message' ? 'user' : 'assistant'
        // Match the raw native pair before unwrapping ordinary Strata
        // requests. Page boundaries preserve adjacency, hidden rows do not.
        const previous = messages.at(-1)
        const complete = row.status == null || row.status === 'completed'
        const handoff =
          role === 'user' &&
          complete &&
          announcementSource === row.sourceThreadId &&
          previous?.role === 'assistant' &&
          matchesParentReply(previous.text, text)
        announcementSource = undefined
        if (handoff) {
          messages.pop()
          continue
        }
        let steering = false
        if (role === 'user') {
          text = strataRequest(text, (rows) => citationRows.set(id, rows))
          // Only the native run can confirm that two prompts were part of
          // the same turn. A pasted wrapper in a new run stays a new prompt.
          const marker = citationRows.get(id)?.split('\n').at(-1)
          steering = !!(
            row.runId &&
            lastRequest?.runId === row.runId &&
            lastRequest.sourceThreadId === row.sourceThreadId &&
            marker &&
            /^\{"steeringKey":"[a-f0-9]{24}"\}$/.test(marker)
          )
          lastRequest = row.runId ? { sourceThreadId: row.sourceThreadId, runId: row.runId } : undefined
        }
        // Collapse only the exact, adjacent, matching native handoff pair.
        // Preserve any other reply (including an interrupted handoff).
        const token = role === 'assistant' && /^Received Strata images ([0-9a-f]{32})$/.exec(text.trim())?.[1]
        if (
          token &&
          text.trim() === imageReceipt(token) &&
          previous?.role === 'user' &&
          previous.text === imageHandoff(token)
        ) {
          messages.pop()
        } else if (text.trim()) {
          messages.push({
            id,
            role,
            text,
            createdAt: timestamp(row.updatedAt),
            ...(steering && { steering }),
          })
          if (role === 'assistant' && complete) announcementSource = row.sourceThreadId
        }
      }
      if (!result.hasMore) break
      if (result.nextPosition == null || result.nextPosition <= cursor)
        throw new Error('T3 Code could not load the next messages.')
      cursor = result.nextPosition
    } while (true)
    const current = result.thread
    const [machine, project] = await Promise.all([
      this.mcp.call<{ label: string }>('t3_environment_read', env(environmentId)).catch(() => undefined),
      this.mcp
        .call<{ title: string }>('t3_project_read', { ...env(environmentId), projectId: current.projectId })
        .catch(() => undefined),
    ])
    return {
      thread: {
        id: uid(),
        title: label(current.title, 'Untitled thread'),
        messages,
        createdAt: timestamp(current.createdAt),
        updatedAt: timestamp(current.updatedAt),
      },
      binding: {
        ...env(environmentId),
        environmentLabel: label(machine?.label ?? '', environmentId ? 'Linked machine' : 'This computer'),
        projectId: current.projectId,
        ...(project?.title && { projectTitle: label(project.title, 'Untitled project') }),
        runtimeMode: current.runtimeMode,
        instanceId: current.providerInstanceId,
        model: current.model,
        threadId,
        ...(current.link && { link: current.link }),
        worktreePath: current.worktreePath,
        ...(current.worktreePath && { worktree: true }),
      },
      readOnly: !!(current.readOnly || current.archived),
      citationRows,
    }
  }
}
