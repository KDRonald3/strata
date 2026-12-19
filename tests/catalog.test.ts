import assert from 'node:assert/strict'
import test from 'node:test'
import { Catalog } from '../server/catalog.ts'
import { threadSchema } from '../src/lib/model.ts'
import { allowedModes, targetSchema, threadRestriction, type RemoteCatalog } from '../src/lib/remote.ts'

type Args = Record<string, unknown>
function catalog(reply: (name: string, args: Args) => unknown) {
  return new Catalog({
    async call<T>(name: string, args: Args) {
      return reply(name, args) as T
    },
    async discover() {
      return { available: true, connected: true, access: 'approval-required' }
    },
  })
}
const updatedAt = '2026-01-05T03:02:01Z'
const thread = {
  threadId: 'external',
  projectId: 't3-project',
  title: '  Boot\n sequence ',
  updatedAt,
  createdAt: updatedAt,
  model: 'my-model',
  providerInstanceId: 'codex-main',
  status: 'completed',
  runtimeMode: 'full-access',
  link: '[Boot sequence](t3-thread://v2/peer/external)',
  worktreePath: '/opt/dev/sample',
  readOnly: true,
}
const row = (position: number, text: string, type = 'user_message') => ({
  itemId: 'message:--' + position,
  sourceThreadId: 'external',
  position,
  type,
  text,
  textTruncated: false,
  updatedAt,
})

test('local and linked machines use the access and availability reported by T3', async () => {
  const c = catalog((tool, args) => {
    assert.deepEqual(args, {})
    if (tool === 't3_environment_read') return { label: 'Desktop' }
    assert.equal(tool, 't3_environment_links')
    return {
      links: [
        {
          environmentId: 'remote',
          status: 'unreachable',
          label: 'Other',
          access: 'auto',
          lastError: 'private note',
        },
      ],
    }
  })
  assert.deepEqual(await c.machines(), [
    { label: 'Desktop', local: true, access: 'approval-required', status: 'reachable' },
    { id: 'remote', label: 'Other', access: 'auto', status: 'unreachable' },
  ])
})

test('catalog reads all pages, preserves per-project defaults, and lists only usable providers', async () => {
  const c = catalog((tool, args) => {
    assert.equal(args.environmentId, 'remote')
    if (tool === 'orchestrator_capabilities') {
      const p = {
        providerInstanceId: 'work',
        driverKind: 'codex',
        canRunChildTask: true,
        models: [{ id: 'a' }, { id: 'b', label: 'Custom B' }],
      }
      return {
        inheritedProviderInstanceId: 'work',
        inheritedModel: 'b',
        providers: [
          { ...p, driverKind: 'claudeAgent', providerInstanceId: 'lab' },
          p,
          { ...p, providerInstanceId: 'off', canRunChildTask: false },
        ],
      }
    }
    assert.equal(tool, 't3_project_list')
    const project = {
      id: 'system',
      title: 'System',
      workspaceRoot: '/code',
      defaultModelSelection: { model: 'slug', instanceId: 'work' },
    }
    if (args.cursor === 0)
      return { projects: [project, { ...project, id: 'gone', deletedAt: updatedAt }], nextCursor: 2 }
    assert.equal(args.cursor, 2)
    return {
      projects: [
        project,
        { ...project, id: 'hidden', archivedAt: updatedAt },
        { ...project, id: 'next', defaultModelSelection: { model: 'a', provider: 'lab' } },
      ],
      nextCursor: null,
    }
  })
  const result = await c.catalog('remote')
  assert.deepEqual(
    result.projects.map((p) => [p.id, p.defaultModel, p.defaultInstanceId]),
    [
      ['system', 'slug', 'work'],
      ['next', 'a', 'lab'],
    ],
  )
  assert.deepEqual(
    result.models.map((m) => [m.instanceId, m.model, m.label]),
    [
      ['work', 'b', 'Custom B'],
      ['work', 'a', 'a'],
      ['work', 'slug', 'slug'],
      ['lab', 'a', 'a'],
      ['lab', 'b', 'Custom B'],
    ],
  )
})

test('model search, project-scoped threads and T3-wide thread search use native parameters', async () => {
  const calls: Args[] = []
  const c = catalog((tool, args) => {
    if (tool === 't3_project_list') return { projects: [] }
    if (tool === 'orchestrator_capabilities') {
      assert.deepEqual(args, { search: 'fast' })
      return { providers: [] }
    }
    assert.equal(tool, 't3_thread_list')
    calls.push(args)
    return { threads: [thread] }
  })
  await c.catalog(undefined, ' fast ')
  assert.deepEqual((await c.threads('peer', 't3-project'))[0], {
    environmentId: 'peer',
    runtimeMode: 'full-access',
    id: 'external',
    title: 'Boot sequence',
    updatedAt,
    link: thread.link,
    model: 'my-model',
    status: 'completed',
    instanceId: 'codex-main',
    readOnly: true,
  })
  await c.threads(undefined, undefined, ' kernel ')
  assert.deepEqual(calls, [
    { environmentId: 'peer', projectId: 't3-project', limit: 100 },
    { allProjects: true, titleContains: 'kernel', limit: 100 },
  ])
})

test('exposes provider-specific modes and intersects them with all three T3 ceilings', async () => {
  const c = catalog((name) => {
    if (name === 't3_project_list') return { projects: [] }
    assert.equal(name, 'orchestrator_capabilities')
    return {
      runtimeMode: 'auto',
      providers: [
        {
          driverKind: 'codex',
          providerInstanceId: 'alpha',
          canRunChildTask: true,
          runtimeModes: ['full-access', 'approval-required', 'auto'],
          models: [{ id: 'm' }],
        },
        { driverKind: 'other', providerInstanceId: 'beta', canRunChildTask: true, models: [{ id: 'm' }] },
      ],
    }
  })
  const data = await c.catalog()
  assert.equal(data.runtimeMode, 'auto')
  const [a, b] = data.models
  assert.equal(a.driverKind, 'codex')
  assert.equal(b.driverKind, 'other')
  assert.deepEqual(a.runtimeModes, ['full-access', 'approval-required', 'auto'])
  assert.equal(b.runtimeModes, undefined)
  assert.deepEqual(allowedModes(a, data, 'full-access', 'full-access'), ['approval-required', 'auto'])
  assert.deepEqual(allowedModes(a, data, 'auto-accept-edits', 'full-access'), ['approval-required'])
  assert.deepEqual(allowedModes(b, data, 'full-access', 'auto-accept-edits'), [
    'approval-required',
    'auto-accept-edits',
  ])
  assert.deepEqual(allowedModes(b, data, 'full-access', 'read-only'), [])
  assert.deepEqual(allowedModes(a, { ...data, runtimeMode: 'approval-required' }, 'read-only'), [])
  assert.deepEqual(allowedModes(a, data, undefined), [])
})

test('thread continuation distinguishes T3 grants, unsupported modes, busy states and uncertain link ownership', () => {
  const catalog: RemoteCatalog = {
    projects: [],
    models: [
      {
        instanceId: 'c',
        driverKind: 'codex',
        model: 'a',
        label: 'A',
        runtimeModes: ['approval-required', 'auto'],
      },
    ],
  }
  const t = { instanceId: 'c', runtimeMode: 'auto' as const }
  assert.equal(threadRestriction(t, catalog, 'auto'), undefined)
  assert.equal(threadRestriction({ ...t, readOnly: true }, catalog, 'full-access'), 'read-only')
  assert.equal(threadRestriction(t, catalog, 'approval-required'), 'permissions')
  assert.equal(threadRestriction(t, { ...catalog, runtimeMode: 'auto-accept-edits' }, 'auto'), 'permissions')
  assert.equal(
    threadRestriction({ ...t, runtimeMode: 'auto-accept-edits' }, catalog, 'full-access'),
    'unsupported',
  )
  assert.equal(threadRestriction({ ...t, status: 'running' }, catalog, 'full-access'), 'busy')
  assert.equal(threadRestriction({ ...t, waitingForInput: true }, catalog, 'full-access'), 'busy')
  const linked = { ...t, environmentId: 'peer' }
  assert.equal(threadRestriction(linked, catalog, 'auto', 'full-access'), undefined)
  assert.equal(threadRestriction(linked, catalog, 'auto', 'read-only'), 'permissions')
  assert.equal(threadRestriction(linked, catalog, 'auto', 'auto'), 'linked')
})

test('follows thread cursors past 100, preserves filters, de-duplicates and rejects a stalled cursor', async () => {
  const calls: Args[] = []
  const c = catalog((tool, args) => {
    assert.equal(tool, 't3_thread_list')
    calls.push(args)
    const first = Number(args.cursor ?? 0)
    const total = 213
    const rows = Array.from({ length: Math.min(total - first, 100) }, (_, i) => ({
      ...thread,
      threadId: 'thread-' + (first + i),
      waitingForInput: i === 0,
    }))
    if (first) rows[0] = { ...rows[0], threadId: 'thread-' + (first - 1) }
    return { threads: rows, nextCursor: first + 100 < total ? first + 100 : null }
  })
  const threads = await c.threads('peer', 'p', 'boot')
  assert.equal(threads.length, 211)
  assert.equal(threads[0].waitingForInput, true)
  assert.equal(threads.at(-1)?.id, 'thread-212')
  const base = { environmentId: 'peer', projectId: 'p', titleContains: 'boot', limit: 100 }
  assert.deepEqual(calls, [base, { ...base, cursor: 100 }, { ...base, cursor: 200 }])
  const stalled = catalog(() => ({ threads: [], nextCursor: 1 }))
  await assert.rejects(stalled.threads(), /next threads/)
})

test('imports chronological, complete message text and native binding without tool logs or unsafe IDs', async () => {
  const text =
    'Request from Strata\n\nWhy use message passing?\n\n---\n\n<details>\n<summary>Strata design context</summary>\n\nprivate snapshot'
  const part = 'A'.repeat(20_000)
  const c = catalog((tool, args) => {
    assert.equal(args.environmentId, 'peer')
    if (tool === 't3_project_read') return { title: 'Code' }
    if (tool === 't3_environment_read') return { label: 'Desktop' }
    assert.equal(tool, 't3_thread_read')
    assert.equal(args.threadId, 'external')
    assert.equal(args.maxCharsPerItem, 20_000)
    const same = { ...row(3, part, 'assistant_message'), itemId: '__proto__' }
    if (args.afterPosition === -1)
      return {
        thread,
        items: [
          { ...same, textTruncated: true, nextTextOffset: part.length },
          row(2, 'hidden', 'command_execution'),
          row(1, text),
        ],
        hasMore: true,
        nextPosition: 3,
      }
    if (args.itemId === '__proto__') {
      assert.equal(args.textOffset, part.length)
      return { thread, items: [{ ...same, text: ' end' }], hasMore: false, nextPosition: 3 }
    }
    assert.equal(args.afterPosition, 3)
    return {
      thread,
      items: [same, { ...row(4, 'Isolated drivers'), itemId: 'prototype' }],
      hasMore: false,
      nextPosition: 4,
    }
  })
  const result = await c.transcript('peer', 'external')
  threadSchema.parse(result.thread)
  targetSchema.parse(result.binding)
  assert.equal(result.readOnly, true)
  assert.equal(result.thread.title, 'Boot sequence')
  assert.deepEqual(
    result.thread.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Why use message passing?'],
      ['assistant', part + ' end'],
      ['user', 'Isolated drivers'],
    ],
  )
  const next = await c.transcript('peer', 'external')
  assert.notEqual(next.thread.id, result.thread.id)
  assert.deepEqual(next.thread.messages, result.thread.messages)
  assert.deepEqual(result.binding, {
    threadId: 'external',
    link: thread.link,
    environmentId: 'peer',
    environmentLabel: 'Desktop',
    projectId: 't3-project',
    projectTitle: 'Code',
    instanceId: 'codex-main',
    model: 'my-model',
    runtimeMode: 'full-access',
    worktree: true,
    worktreePath: thread.worktreePath,
  })
})

test('rejects mismatched threads, stalled pagination and truncated messages safely', async () => {
  const base = { thread, items: [row(1, 'text')], nextPosition: 1, hasMore: false }
  const read = (page: unknown) => catalog(() => page).transcript(undefined, 'external')
  await assert.rejects(read({ ...base, thread: { ...thread, threadId: 'other' } }), /different thread/)
  await assert.rejects(read({ ...base, hasMore: true }), /next messages/)
  await assert.rejects(
    read({ ...base, items: [{ ...row(1, 'text'), textTruncated: true, nextTextOffset: 0 }] }),
    /long message/,
  )
  await assert.rejects(catalog(() => ({ projects: [], nextCursor: 0 })).catalog(), /next projects/)
})

test('local imports still work when project metadata is unavailable and text spans several pages', async () => {
  const parts = ['why can ', 'parts be ', 'replaced?']
  const offsets = [0, 8, 17]
  const c = catalog((tool, args) => {
    assert.ok(!('environmentId' in args))
    if (tool !== 't3_thread_read') throw new Error('Metadata unavailable')
    const i = offsets.indexOf(Number(args.textOffset ?? 0))
    assert.ok(i >= 0)
    return {
      thread: {
        ...thread,
        runtimeMode: 'approval-required',
        title: ' ',
        link: null,
        worktreePath: null,
        readOnly: null,
      },
      items: [{ ...row(4, parts[i]), textTruncated: i < 2, nextTextOffset: offsets[i + 1] }],
      hasMore: false,
      nextPosition: 4,
    }
  })
  const result = await c.transcript(undefined, 'external')
  assert.equal(result.thread.title, 'Untitled thread')
  assert.equal(result.thread.messages[0].text, parts.join(''))
  assert.equal(result.readOnly, false)
  assert.equal(result.binding.environmentLabel, 'This computer')
  assert.equal(result.binding.environmentId, undefined)
  assert.equal(result.binding.runtimeMode, 'approval-required')
  assert.equal(result.binding.worktreePath, null)
})

test('an archived T3 thread can be searched without enabling a reply', async () => {
  const c = catalog((tool) => {
    if (tool === 't3_thread_read')
      return {
        thread: { ...thread, archived: true, readOnly: false },
        items: [row(1, 'Original decision')],
        hasMore: false,
        nextPosition: 1,
      }
    return {}
  })
  const result = await c.transcript(undefined, 'external')
  assert.equal(result.readOnly, true)
  assert.equal(result.thread.messages[0].text, 'Original decision')
})

test('a long message edited during pagination cannot combine unrelated text chunks', async () => {
  const c = catalog((tool, args) => {
    assert.equal(tool, 't3_thread_read')
    const item = row(1, 'Start', 'assistant_message')
    const chunk = args.itemId
      ? { ...item, text: 'new ending', updatedAt: '2026-01-05T03:02:02Z' }
      : { ...item, textTruncated: true, nextTextOffset: 5 }
    return { thread, items: [chunk], hasMore: false, nextPosition: 1 }
  })
  await assert.rejects(c.transcript(undefined, 'external'), /changed during import/)
})
