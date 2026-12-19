import { AxeBuilder } from '@axe-core/playwright'
import type { Locator, Page, Route } from '@playwright/test'
import type { Thread } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })
const input = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const queue = (page: Page) => page.getByRole('group', { name: 'Queued messages' })
const access = (page: Page) => page.getByRole('switch', { name: 'Full canvas access' })
const editQueued = (page: Page) => button(queue(page), 'Edit queued message')
const article = (page: Page, hasText: string) => page.getByRole('article').filter({ hasText })
const guidance = 'Keep the experiment on the original machine.'
const received = 'Guidance received during the same turn.'
const prompt = 'Wait for guidance before simulating a driver restart.'

async function state(page: Page) {
  const res = await page.request.post('/api/state', { headers, data: {} })
  await expect(res).toBeOK()
  const result = (await res.json()) as WorkspaceData
  return { ...result, queue: result.queue ?? [] }
}

async function start(page: Page, options: { linked?: boolean; canvas?: boolean; edit?: boolean } = {}) {
  const { linked, canvas, edit } = options
  const project = (await state(page)).workspace.projects[0]
  const target = {
    environmentLabel: linked ? 'Demo Workstation' : 'Demo Laptop',
    ...(linked && { environmentId: 'demo-studio' }),
    projectId: 'orbit',
    projectTitle: 'Orbit OS',
    runtimeMode: 'approval-required',
    model: 'codex-demo',
    instanceId: 'demo',
  }
  await expect(
    await page.request.post('/api/t3/target', { headers, data: { projectId: project.id, target } }),
  ).toBeOK()
  await openWorkspace(page, canvas ? 'canvas' : 'split')
  await expect(button(page, target.environmentLabel + ' · Orbit OS')).toBeVisible()
  if (edit) await access(page).click()
  return launch(page, edit ? 'Wait for guidance before fixing shared memory.' : prompt)
}

async function anotherTab(page: Page) {
  const peer = await page.context().newPage()
  await openWorkspace(peer, 'split')
  return peer
}

async function refresh(page: Page, thread: Thread) {
  const refreshed = page.waitForResponse('**/api/t3/attach')
  await button(page, 'Refresh from T3 Code').click()
  const { thread: imported }: { thread: Thread } = await (await refreshed).json()
  expect(imported.messages.map((m) => [m.id, m.steering])).toEqual(
    thread.messages.map((m) => [m.id, m.steering]),
  )
}

async function mode(page: Page, name: RegExp) {
  await button(page, /^Agent mode/).click()
  await page.getByRole('menuitem', { name }).click()
}

async function launch(page: Page, text = prompt) {
  await input(page).fill(text)
  const started = page.waitForResponse('**/api/run')
  await button(page, 'Send message').click()
  const res = await started
  expect(res.ok()).toBe(true)
  const { id, threadId } = res.request().postDataJSON() as { id: string; threadId: string }
  await expect(button(page, 'Stop agent')).toBeVisible()
  await expect(button(page, 'Steer')).toBeVisible()
  await expect(button(page, 'Queue')).toBeVisible()
  return { id, threadId }
}

async function submit(page: Page, action: 'steer' | 'queue', text?: string, shortcut = false) {
  const name = action === 'steer' ? 'Steer' : 'Queue'
  if (text !== undefined) await input(page).fill(text)
  await expect(button(page, name)).toBeEnabled()
  const sent = page.waitForResponse('**/api/follow-up')
  if (shortcut) await input(page).press(action === 'steer' ? 'Control+Enter' : 'Enter')
  else await button(page, name).click()
  const res = await sent
  expect(res.ok(), await res.text()).toBe(true)
  const body = res.request().postDataJSON()
  expect(body.action).toBe(action)
  if (text !== undefined) await expect(input(page)).toHaveValue('')
  return body
}

async function completed(page: Page, threadId: string) {
  await expect
    .poll(
      async () => {
        const { jobs, queue } = await state(page)
        return jobs.length + queue.filter((q) => !q.paused).length
      },
      { timeout: 20_000 },
    )
    .toBe(0)
  const data = await state(page)
  const thread = data.workspace.projects[0].threads.find((t) => t.id === threadId)!
  expect(thread.messages.at(-1)).toMatchObject({ role: 'assistant', finishedAt: expect.any(Number) })
  expect(thread.messages.at(-1)?.error).toBeUndefined()
  return { thread, data }
}

test('a linked steer keeps the run and drains the queue in order with the tab closed', async ({ page }) => {
  const { id, threadId } = await start(page, { linked: true })
  const first = 'Which driver restarted?'
  const second = 'Propose a shared memory policy.'
  await mode(page, /^Ask /)
  await submit(page, 'queue', first)
  await mode(page, /^Design /)
  await submit(page, 'queue', second, true)
  await expect(queue(page).getByRole('listitem')).toHaveCount(2)
  await expect
    .poll(async () => (await state(page)).jobs[0]?.activities.some((a) => a.kind === 'command'))
    .toBe(true)
  expect((await submit(page, 'steer', guidance)).runId).toBe(id)
  await expect(article(page, guidance)).toContainText('Steered')
  const pending = await state(page)
  expect(pending.queue.map((q) => q.text)).toEqual([first, second])
  expect(pending.jobs).toMatchObject([{ id, steers: [{ text: guidance, steering: true }] }])
  await page.close()
  const { thread, data } = await completed(page, threadId)
  expect(data.queue).toEqual([])
  const turns = thread.messages.slice(-7)
  expect(turns).toMatchObject([
    { role: 'user', text: prompt },
    { role: 'user', text: guidance, steering: true },
    { role: 'assistant', runId: id, text: expect.stringContaining(received) },
    { role: 'user', text: first, mode: 'ask' },
    { role: 'assistant', text: expect.stringContaining('kernel stays up') },
    { role: 'user', text: second, mode: 'design' },
    { role: 'assistant', proposal: { title: 'Guard shared memory' } },
  ])
  expect(turns[2].activities?.find((a) => a.kind === 'command')?.detail).toContain('1 passed, 0 failed')
  expect(new Set(turns.filter((m) => m.runId).map((m) => m.runId)).size).toBe(3)
  const reopened = await anotherTab(page)
  await expect(article(reopened, guidance)).toContainText('Steered')
  await refresh(reopened, thread)
  await expect(article(reopened, guidance)).toHaveCount(1)
})

test('windows share queue edits and recover paused work after Stop', async ({ page }) => {
  const { threadId } = await start(page)
  const first = 'Check the network driver.'
  const second = 'Check the disk driver.'
  await submit(page, 'queue', first)
  await submit(page, 'queue', second)
  const peer = await anotherTab(page)
  await expect(queue(peer)).toContainText(first)
  await button(queue(peer), 'Remove queued message').first().click()
  await expect(queue(page)).not.toContainText(first)
  await expect(queue(page)).toContainText(second)
  await editQueued(page).click()
  await expect(input(page)).toHaveValue(second)
  await expect(queue(peer)).toHaveCount(0)
  await input(page).press('End')
  await input(page).press('Shift+Enter')
  await page.keyboard.insertText('Report the timings.')
  const revised = second + '\nReport the timings.'
  await input(page).dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
  await expect(input(page)).toHaveValue(revised)
  await submit(page, 'queue', undefined, true)
  await expect(queue(peer)).toContainText('Report the timings.')
  await page.reload()
  await expect(queue(page)).toContainText('Report the timings.')
  await button(peer, 'Stop agent').click()
  await expect(button(page, 'Stop agent')).toHaveCount(0)
  await page.reload()
  await expect(queue(page)).toContainText('Queue paused')
  const { thread, data } = await completed(page, threadId)
  expect(data.queue).toMatchObject([{ text: revised, paused: expect.any(String) }])
  expect(thread.messages.at(-1)?.stopped).toBe(true)
  expect(thread.messages.at(-2)?.text).toBe(prompt)
  await button(page, /^Agents/).click()
  await expect(button(page, /^Kernel architecture/)).toContainText('1 paused')
  await button(page, /^Kernel architecture/).click()
  await editQueued(page).click()
  await expect(input(page)).toHaveValue(revised)
  await expect(queue(peer)).toHaveCount(0)
})

test('switching agents isolates their queues and steering', async ({ page }) => {
  const kernel = await start(page)
  const driverCheck = 'Verify the restarted driver.'
  await submit(page, 'queue', driverCheck)
  await button(page, /^Switch thread/).click()
  await page.getByRole('menuitem', { name: 'Memory isolation', exact: true }).click()
  await expect(queue(page)).toHaveCount(0)
  await mode(page, /^Ask /)
  const memory = await launch(page, 'Wait for guidance on page permissions.')
  const pageCheck = 'Explain the shared memory limits.'
  await submit(page, 'queue', pageCheck)
  const agents = [
    { name: /^Kernel architecture/, run: kernel, queued: driverCheck, steer: guidance },
    { name: /^Memory isolation/, run: memory, queued: pageCheck, steer: 'Keep the mapping read-only.' },
  ]
  expect((await state(page)).jobs).toHaveLength(2)
  for (const { name, run, queued, steer } of agents) {
    await button(page, /^Agents/).click()
    const card = button(page, name)
    await expect(card).toContainText('1 queued')
    await card.click()
    await expect(queue(page).getByRole('listitem')).toContainText(queued)
    expect((await submit(page, 'steer', steer)).runId).toBe(run.id)
  }
  const { data } = await completed(page, kernel.threadId)
  for (const { run, queued, steer } of agents) {
    const target = data.workspace.projects[0].threads.find((t) => t.id === run.threadId)!
    expect(target.messages.slice(-4)).toMatchObject([
      { text: steer, steering: true },
      { runId: run.id, text: expect.stringContaining(received) },
      { role: 'user', text: queued },
      { role: 'assistant', finishedAt: expect.any(Number) },
    ])
  }
})

test('the narrow canvas queues pasted images and steers by keyboard', async ({ page }) => {
  const { threadId } = await start(page, { canvas: true })
  await page.setViewportSize({ width: 390, height: 820 })
  const follow = 'Inspect this diagram after the driver check.'
  await input(page).fill(follow)
  await input(page).evaluate(async (el) => {
    const picture = document.createElement('canvas')
    picture.width = 72
    picture.height = 34
    picture.getContext('2d')!.fillRect(0, 0, 20, 20)
    const blob = await new Promise<Blob>((resolve) => picture.toBlob((image) => resolve(image!)))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([blob], 'flow.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  await expect(page.locator('.composer .image-thumb')).toHaveCount(1)
  await expect(button(page, 'Steer')).toBeDisabled()
  await expect(button(page, 'Queue')).toBeInViewport({ ratio: 0.99 })
  await submit(page, 'queue')
  await expect(queue(page)).toContainText(follow)
  await expect(page.locator('.composer .image-thumb')).toHaveCount(0)
  await input(page).fill(guidance)
  await expect(button(page, 'Steer')).toBeInViewport({ ratio: 0.99 })
  await expect(button(page, 'Stop agent')).toBeInViewport({ ratio: 0.99 })
  const violations = (await new AxeBuilder({ page }).include('.composer').analyze()).violations
  expect(violations.map((v) => [v.id, v.nodes.map((n) => n.failureSummary)])).toEqual([])
  await submit(page, 'steer', undefined, true)
  const { thread, data } = await completed(page, threadId)
  expect(data.queue).toEqual([])
  expect(thread.messages).toMatchObject([
    { role: 'user', text: prompt },
    { role: 'user', text: guidance, steering: true },
    { role: 'assistant', text: expect.stringContaining(received) },
    { role: 'user', text: follow, images: [{ name: 'flow.png', width: 72, height: 34 }] },
    { role: 'assistant', text: expect.stringContaining('kernel stays up') },
  ])
})

test('queued edits see previous changes and steering keeps the original mode', async ({ page }) => {
  const { id, threadId } = await start(page, { edit: true })
  const follow = 'Verify the updated shared memory layout.'
  await submit(page, 'queue', follow)
  await mode(page, /^Ask /)
  await submit(page, 'steer', guidance)
  const { thread } = await completed(page, threadId)
  const [first, steer, answer, queued, reply] = thread.messages.slice(-5)
  expect(first.mode).toBe('edit')
  expect(steer.steering).toBe(true)
  expect(answer).toMatchObject({ runId: id, edit: { status: 'applied' } })
  expect(queued).toMatchObject({ text: follow, mode: 'edit' })
  expect(reply.edit).toBeUndefined()
  expect(reply.proposal).toBeUndefined()
  await expect(button(page, 'Page isolation')).toBeVisible()
  await expect(queue(page)).toHaveCount(0)
})

test('revoked access pauses edits even when re-enabled', async ({ page }) => {
  const { threadId } = await start(page)
  await access(page).click()
  await saved(page)
  const follow = 'Add shared memory isolation.'
  await submit(page, 'queue', follow)
  await access(page).click()
  await saved(page)
  await access(page).click()
  await saved(page)
  await submit(page, 'steer', guidance)
  await expect(queue(page)).toContainText('Queue paused', { timeout: 12_000 })
  const { thread, data } = await completed(page, threadId)
  expect(data.queue).toMatchObject([{ text: follow, paused: expect.any(String) }])
  expect(thread.messages.some((m) => m.text === follow)).toBe(false)
  expect(thread.messages.at(-1)?.text).toContain(received)
  await expect(button(page, 'Memory manager')).toBeVisible()
})

test('cited guidance survives editing and T3 refresh', async ({ page }) => {
  const { threadId } = await start(page)
  await input(page).fill('@Shell')
  await input(page).press('Tab')
  const word = page.locator('.answer-copy > .md').first().getByText('Scheduling', { exact: true })
  await word.scrollIntoViewIfNeeded()
  await word.evaluate((el) => window.getSelection()!.selectAllChildren(el))
  await button(page, 'Cite').click()
  const comment = 'Keep scheduling independent from driver recovery.'
  const dialog = page.getByRole('dialog', { name: 'Citation comment', exact: true })
  await dialog.getByRole('textbox', { name: 'Citation comment' }).fill(comment)
  await button(dialog, 'Save').click()
  const chip = input(page).locator('.citation')
  await expect(chip).toContainText(comment)
  await submit(page, 'queue')
  await expect(chip).toHaveCount(0)
  await expect(input(page)).toBeFocused()
  await expect(queue(page)).toContainText(comment)
  await editQueued(page).click()
  await expect(chip).toContainText(comment)
  await expect(button(page, 'Remove Shell')).toBeVisible()
  await expect(queue(page)).toHaveCount(0)
  await submit(page, 'steer', undefined, true)
  const { thread } = await completed(page, threadId)
  const steered = thread.messages.filter((m) => m.steering)
  expect(steered).toMatchObject([
    { text: '', refs: [{ title: 'Shell' }], citations: [{ quote: 'Scheduling', comment }] },
  ])
  await refresh(page, thread)
  await expect(article(page, comment)).toHaveCount(1)
})

// Pause one real browser request. The test chooses whether the host saw it
// (fetch), the connection dropped (abort), or the user left (close/reload).
async function intercept(page: Page, action: 'Queue' | 'Steer' | 'Edit') {
  let capture!: (route: Route) => void
  const pending = new Promise<Route>((resolve) => {
    capture = resolve
  })
  const editing = action === 'Edit'
  await page.route(editing ? '**/api/queue/remove' : '**/api/follow-up', capture, { times: 1 })
  await (editing ? editQueued(page) : button(page, action)).click()
  return pending
}

for (const action of ['Steer', 'Queue'] as const) {
  for (const draft of ['', 'Inspect the display driver separately.']) {
    const result = draft ? 'keeps newer edits' : 'clears the delivered draft'
    test(`closing before a ${action} receipt ${result}`, async ({ page }) => {
      const { threadId } = await start(page)
      await input(page).fill(guidance)
      const route = await intercept(page, action)
      await expect(await route.fetch()).toBeOK()
      if (draft) await input(page).fill(draft)
      await page.close()
      const tab = await anotherTab(page)
      const copy = action === 'Queue' ? queue(tab).getByRole('listitem') : article(tab, guidance)
      await expect(copy).toContainText(guidance)
      await expect(input(tab)).toHaveValue(draft)
      if (action === 'Steer') {
        await completed(tab, threadId)
        await tab.reload()
        await expect(copy).toHaveCount(1)
        await expect(input(tab)).toHaveValue(draft)
      }
    })
  }
}

test('local decisions and rejected guidance stay unsent', async ({ page }) => {
  const { id, threadId } = await start(page)
  const calls: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/follow-up')) calls.push(r.postDataJSON().action)
  })
  await mode(page, /^Decision /)
  await input(page).fill(guidance)
  for (const [action, key] of [
    ['Steer', 'Control+Enter'],
    ['Queue', 'Enter'],
  ]) {
    await expect(button(page, action)).toBeDisabled()
    await input(page).press(key)
  }
  expect(calls).toEqual([])
  await mode(page, /^Design /)
  const rejected = await intercept(page, 'Steer')
  await rejected.fulfill({ status: 400, json: { error: 'Guidance declined.' } })
  await expect(page.getByText('Guidance declined.')).toBeVisible()
  await expect(input(page)).toHaveValue(guidance)
  await submit(page, 'steer')
  const { thread } = await completed(page, threadId)
  expect(thread.messages.filter((m) => m.steering)).toMatchObject([{ text: guidance }])
  expect(thread.messages.at(-1)?.runId).toBe(id)
  expect(calls).toEqual(['steer', 'steer'])
})

test('a lost queue receipt protects a newer draft from duplicate submits and edits', async ({ page }) => {
  const { threadId } = await start(page)
  const follow = 'Check the driver before restarting it.'
  await input(page).fill(follow)
  const receipt = await intercept(page, 'Queue')
  await expect(await receipt.fetch()).toBeOK()
  await expect(queue(page)).toContainText(follow)
  await input(page).fill(guidance)
  await expect(button(page, 'Queue')).toBeDisabled()
  await expect(button(page, 'Steer')).toBeDisabled()
  await input(page).press('Control+Enter')
  await receipt.abort()
  await expect(button(page, 'Steer')).toBeEnabled()
  await expect(page.getByText(/Delivery is unconfirmed/)).toHaveCount(0)
  await editQueued(page).click()
  await expect(page.getByText(/Finish or clear the current draft/)).toBeVisible()
  await expect(input(page)).toHaveValue(guidance)
  await submit(page, 'steer')
  const { thread } = await completed(page, threadId)
  expect(thread.messages.filter((m) => m.text === follow || m.text === guidance)).toMatchObject([
    { text: guidance, steering: true },
    { text: follow },
  ])
})

async function selectCanvas(page: Page, name: string) {
  await button(page, /^Canvas menu/).click()
  await page.getByRole('menuitem', { name, exact: true }).click()
  await expect(button(page, /^Canvas menu/)).toHaveText(name)
}

test('queue recovery preserves the original canvas through lost requests and replies', async ({ page }) => {
  await start(page)
  const follow = 'Check the access rights on this canvas.'
  const canvas = button(page, /^Canvas menu/)
  await selectCanvas(page, 'Memory model')
  await submit(page, 'queue', follow)
  await selectCanvas(page, 'System overview')

  // A failed removal leaves the request queued, with no editable duplicate.
  const missed = await intercept(page, 'Edit')
  await missed.abort()
  await expect(page.getByText(/still queued/i)).toBeVisible()
  await expect(input(page)).toHaveValue('')
  await expect(queue(page)).toContainText(follow)
  await expect(canvas).toHaveText('System overview')

  // A committed removal is recoverable even across a page reload.
  for (const retry of ['abort', 'reload']) {
    const removal = await intercept(page, 'Edit')
    await expect(await removal.fetch()).toBeOK()
    if (retry === 'reload') await page.reload()
    else await removal.abort()
    await expect(queue(page)).toHaveCount(0)
    await expect(input(page)).toHaveValue(follow)
    await expect(canvas).toHaveText('Memory model')
    expect((await submit(page, 'queue')).boardId).toBe('memory')
    if (retry === 'abort') await selectCanvas(page, 'System overview')
  }

  await canvas.click()
  await page.getByRole('menuitem', { name: 'Delete canvas' }).click()
  await button(page.getByRole('dialog'), 'Delete board').click()
  await saved(page)
  await editQueued(page).click()
  await expect(page.getByText(/original canvas/i)).toBeVisible()
  await expect(queue(page)).toContainText(follow)
  await expect(input(page)).toHaveValue('')
})

test('an edit racing delivery in another window cannot duplicate the prompt', async ({ page }) => {
  await start(page)
  const follow = 'Wait for guidance on the next test.'
  await submit(page, 'queue', follow)
  const peer = await anotherTab(page)
  await expect(queue(peer)).toContainText(follow)
  const removal = await intercept(page, 'Edit')
  await submit(peer, 'steer', guidance)
  await expect(article(peer, follow)).toHaveCount(1)
  await removal.abort()
  await expect(page.getByText(/already sent/i)).toBeVisible()
  await expect(input(page)).toHaveValue('')
  await expect(queue(page)).toHaveCount(0)
  await expect(article(page, follow)).toHaveCount(1)
})
