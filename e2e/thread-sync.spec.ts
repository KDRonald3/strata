import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { Job, Workspace } from '../src/lib/model'
import type { ProjectConnection } from '../src/lib/remote'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', { name, exact: typeof name === 'string' })
const article = (page: Page, text: string) => page.getByRole('article').filter({ hasText: text })
const composer = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
async function snapshot(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  return (await response.json()) as {
    workspace: Workspace
    revision: number
    connections: Record<string, ProjectConnection>
    jobs: Job[]
  }
}

async function watch(page: Page, layout: 'split' | 'canvas' = 'split') {
  const stream = await page.context().newCDPSession(page)
  await stream.send('Network.enable')
  const events: { type: string; thread?: { kind: string }; job?: Job; finishedAt?: number }[] = []
  stream.on('Network.eventSourceMessageReceived', ({ data }) => events.push(JSON.parse(data)))
  await openWorkspace(page, layout)
  await expect.poll(() => events.some((e) => e.type === 'sync')).toBe(true)
  let reads = 0
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/state') reads++
  })
  return {
    reads: () => reads,
    edits: () => events.filter((e) => e.thread).map((e) => e.thread!.kind),
    completed: () => events.filter((e) => e.type === 'job' && e.finishedAt !== undefined),
  }
}

test('a peer receives a pin and local decision without losing a draft, selection or drawing undo', async ({
  page,
  request,
}) => {
  const observer = await watch(page)
  const peer = await page.context().newPage()
  const author = await watch(peer)
  const shell = button(page.getByRole('region', { name: 'Architecture editor' }), 'Shell')
  const position = () => shell.evaluate((el) => el.getBoundingClientRect().x)
  const initial = await position()
  const draft = 'Explain the scheduler deadline.'
  await composer(page).fill(draft)
  await shell.click()
  await page.keyboard.press('ArrowRight')
  await saved(page)
  await expect.poll(position).toBeGreaterThan(initial)
  const reply = article(peer, 'three things')
  await reply.hover()
  const pin = peer.waitForRequest('**/api/save')
  await button(reply, 'Pin message').click()
  const body = (await pin).postDataJSON()
  expect(body.thread).toMatchObject({ kind: 'pin', pinned: true })
  expect(body.workspace).toBeUndefined()
  await saved(peer)
  await expect(button(article(page, 'three things'), 'Unpin message')).toHaveCount(1)
  await button(peer, /^Agent mode/).click()
  await peer.getByRole('menuitem', { name: /^Decision / }).click()
  const note = 'Replace the service without revoking every device.'
  await composer(peer).fill(note)
  await button(peer, 'Save decision').click()
  await saved(peer)
  await expect(article(page, note)).toBeVisible()
  await expect(composer(page)).toHaveValue(draft)
  await expect(shell).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Control+z')
  await saved(page)
  await expect.poll(position).toBe(initial)
  const current = (await snapshot(request)).workspace.projects[0].threads[0]
  expect(current.messages[1].pinned).toBe(true)
  expect(current.messages.at(-1)?.decisions?.[0].quote).toBe(note)
  expect(observer.edits()).toEqual(['pin', 'append'])
  expect(observer.reads()).toBe(0)
  expect(author.reads()).toBe(0)
})

test('a request, concurrent pin and terminal reply with a proposal arrive without a new snapshot', async ({
  page,
  request,
}) => {
  const project = (await snapshot(request)).workspace.projects[0]
  const target = {
    environmentLabel: 'Demo Laptop',
    projectId: 'orbit',
    projectTitle: 'Orbit OS',
    runtimeMode: 'approval-required',
    model: 'codex-demo',
    instanceId: 'demo',
  }
  const set = await request.post('/api/t3/target', { headers, data: { projectId: project.id, target } })
  await expect(set).toBeOK()
  const author = await watch(page)
  const peer = await page.context().newPage()
  const observer = await watch(peer)
  const question = 'Explain shared memory permissions and add a safer mapping.'
  await composer(page).fill(question)
  const sent = page.waitForRequest('**/api/save')
  await button(page, 'Send message').click()
  const body = (await sent).postDataJSON()
  expect(body.workspace).toBeUndefined()
  expect(body.thread.kind).toBe('append')
  expect(body.thread.messages).toHaveLength(2)
  expect(body.thread.messages[0].text).toBe(question)
  await expect(button(peer, 'Stop agent')).toBeVisible()
  const prompt = article(peer, question)
  await prompt.hover()
  await button(prompt, 'Pin message').click()
  await saved(peer)
  await expect(button(article(page, question), 'Unpin message')).toHaveCount(1)
  for (const p of [page, peer]) {
    await expect(article(p, 'Keep page tables private.')).toHaveCount(1)
    await expect(article(p, 'Guard shared memory')).toBeVisible()
    await expect(button(p, 'Stop agent')).toHaveCount(0)
  }
  const final = await snapshot(request)
  const t = final.workspace.projects[0].threads[0]
  expect(t.messages.at(-2)?.pinned).toBe(true)
  expect(t.messages.at(-1)?.proposal?.status).toBe('pending')
  expect(t.messages.at(-1)?.activities?.length).toBeGreaterThan(0)
  expect(final.jobs).toHaveLength(0)
  expect(final.connections[project.id].bindings[t.id].threadId).toBeTruthy()
  expect(final.connections[project.id].target).toEqual(target)
  for (const window of [observer, author]) {
    expect(window.reads()).toBe(0)
    expect(window.completed()).toHaveLength(1)
    expect(window.completed()[0].finishedAt).toBe(t.messages.at(-1)?.finishedAt)
  }
  expect(author.edits()).toEqual(['pin'])
  expect(observer.edits()).toEqual(['append'])
})

test('the first decision in canvas mode creates a discussion without uploading other threads', async ({
  page,
  request,
}) => {
  await watch(page, 'canvas')
  await button(page, 'Scheduler').click()
  await page.keyboard.press('i')
  await button(page, 'Record decision').click()
  const note = 'Keep one clock per core.'
  await composer(page).fill(note)
  const sent = page.waitForRequest('**/api/save')
  await composer(page).press('Enter')
  const body = (await sent).postDataJSON()
  expect(body.workspace).toBeUndefined()
  expect(body.thread).toMatchObject({
    kind: 'create',
    thread: { title: note, messages: [{ text: note, local: true }] },
  })
  await saved(page)
  const final = await snapshot(request)
  expect(final.workspace.projects[0].threads[0].messages[0].text).toBe(note)
  expect(final.jobs).toHaveLength(0)
})

test('a missing or malformed event falls back to a snapshot and subsequent decisions resume incrementally', async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    let count = 0
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener('message', (event) => {
          if (event.data === '{') return
          const info = JSON.parse(event.data)
          if (!info.thread) return
          count++
          if (count === 1) event.stopImmediatePropagation()
          if (count === 3) {
            event.stopImmediatePropagation()
            info.thread.messageId = 'missing'
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(info) }))
          }
          if (count === 6) {
            event.stopImmediatePropagation()
            this.dispatchEvent(new MessageEvent('message', { data: '{' }))
          }
        })
      }
    }
  })
  const observer = await watch(page)
  const project = (await snapshot(request)).workspace.projects[0]
  const thread = project.threads[0]
  const target = { id: thread.id, messageId: thread.messages[1].id }
  const decision = {
    id: 'saved',
    quote: 'Keep the core small.',
    createdAt: 20,
    refs: [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }],
  }
  async function change(edit: object) {
    const { revision } = await snapshot(request)
    const response = await request.post('/api/save', {
      headers,
      data: { revision, projectId: project.id, client: 'peer', thread: { ...target, ...edit } },
    })
    await expect(response).toBeOK()
  }
  const answer = article(page, 'three things')
  await change({ kind: 'pin', pinned: true })
  await change({ kind: 'keep', decision })
  await expect(button(answer, 'Unpin message')).toHaveCount(1)
  await expect(button(answer, 'Decision · Microkernel')).toBeVisible()
  expect(observer.reads()).toBe(1)
  await change({ kind: 'pin', pinned: false })
  await expect(button(answer, 'Pin message')).toHaveCount(1)
  expect(observer.reads()).toBe(2)
  await change({ kind: 'remove', decisionId: decision.id })
  await expect(button(answer, 'Decision · Microkernel')).toHaveCount(0)
  expect(observer.reads()).toBe(2)
  await change({ kind: 'pin', pinned: true })
  await expect(button(answer, 'Unpin message')).toHaveCount(1)
  expect(observer.reads()).toBe(3)
  await change({ kind: 'keep', decision })
  await expect(button(answer, 'Decision · Microkernel')).toBeVisible()
  await expect.poll(observer.reads).toBe(3)
  await change({ kind: 'keep', decision: { ...decision, id: 'large', quote: '界'.repeat(90_000) } })
  await expect.poll(observer.reads).toBe(4)
})

test('strict thread edits reject mixed payloads, stale tails, duplicate runs, grants and rewritten replies', async ({
  request,
}) => {
  const initial = await snapshot(request)
  const project = initial.workspace.projects[0]
  const t = project.threads[0]
  const pin = { kind: 'pin', id: t.id, messageId: t.messages[1].id, pinned: true }
  const prompt = { id: 'question', role: 'user', text: 'Check the driver.', createdAt: 1 }
  const pending = { id: 'answer', role: 'assistant', runId: 'run', text: '', createdAt: 2 }
  const append = {
    kind: 'append',
    id: t.id,
    title: t.title,
    after: t.messages.at(-1)!.id,
    updatedAt: t.updatedAt + 1,
    messages: [prompt, pending],
  }
  const send = (thread: object, extra: object = {}) =>
    request.post('/api/save', {
      headers,
      data: { thread, projectId: project.id, revision: initial.revision, client: 'peer', ...extra },
    })
  for (const extra of [
    { workspace: initial.workspace },
    { board: project.boards[0] },
    { bindings: {} },
    { target: {} },
    { projectId: 'absent' },
  ])
    expect((await send(pin, extra)).status()).toBe(400)
  for (const invalid of [
    { ...pin, id: 'absent' },
    { ...pin, messageId: 'absent' },
    { ...pin, text: 'Changed' },
    { ...pin, pinned: undefined },
    { ...pin, finishedAt: 3 },
    { ...pin, archived: true },
    { ...append, after: 'wrong' },
    { ...append, title: 'Other' },
    { ...append, messages: [pending] },
    { ...append, messages: [prompt, { ...pending, text: 'Replaced' }] },
    { ...append, messages: [prompt, { ...pending, id: prompt.id }] },
    { ...append, messages: [prompt, { ...pending, id: t.messages[0].id }] },
    { kind: 'create', thread: { ...t, messages: [] } },
  ])
    expect((await send(invalid)).status()).toBe(400)
  expect((await snapshot(request)).workspace).toEqual(initial.workspace)
  expect((await send(append)).status()).toBe(200)
  expect((await send(pin)).status()).toBe(409)
  const current = await snapshot(request)
  const duplicate = {
    ...append,
    after: pending.id,
    messages: [
      { ...prompt, id: 'other' },
      { ...pending, id: 'duplicate' },
    ],
  }
  expect((await send(duplicate, { revision: current.revision })).status()).toBe(400)
  const final = await snapshot(request)
  expect(final.workspace).toEqual(current.workspace)
  expect(final.connections).toEqual(initial.connections)
  expect(final.revision).toBe(initial.revision + 1)
})
