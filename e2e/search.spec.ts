import { expect, openWorkspace, test } from './support/workspace'
import type { Workspace } from '../src/lib/model'

const phrase = 'granular kernel architecture'

test('one word finds the diagram and the reason saved on it, with either local search mode', async ({
  page,
}) => {
  await openWorkspace(page)
  await page.keyboard.press('Control+k')
  const input = page.getByRole('combobox', { name: 'Search this workspace' })
  await input.fill('kernel')
  const options = page.getByRole('option')
  const label = 'Decision · Microkernel'
  const decision = options.filter({ hasText: label })
  await expect(decision).toBeInViewport()
  await expect(decision).toContainText('independent processes')
  const first = await options.evaluateAll((items) => items.slice(0, 2).map((el) => el.textContent))
  expect(first.some((entry) => entry?.includes(label))).toBe(true)
  expect(first.some((entry) => entry?.includes('A shared kernel runs all trusted services'))).toBe(true)
  await expect(options.nth(2)).toContainText('Microkernel')
  await expect(options.nth(2)).toContainText('Kernel in v2')
  await options.nth(2).click()
  const diagram = page.getByRole('region', { name: 'Architecture editor' })
  await expect(diagram.getByRole('button', { name: 'Microkernel', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toBeVisible()
  await page.keyboard.press('Control+k')
  await input.fill('Why is the kernel shaped that way?')
  await input.press('Enter')
  await expect(page.getByRole('region', { name: 'Design context' })).toContainText('independent processes')
})

test('cold search opens the intended decision and reuses one worker with a large history', async ({
  page,
}) => {
  let workers = 0
  page.on('worker', (worker) => {
    if (worker.url().includes('search.worker')) workers++
  })
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch()
    const data: { workspace: Workspace } = await response.json()
    data.workspace.projects[0].threads.push({
      id: 'long-thread',
      title: 'Long archive',
      archived: true,
      createdAt: 1,
      updatedAt: 12000,
      messages: Array.from({ length: 12000 }, (_, i) => ({
        id: 'old' + i,
        role: 'assistant',
        createdAt: i,
        text:
          'Record' +
          i +
          ' ' +
          'Trace kernel boot time, wakeups, memory page allocations and scheduler priorities. '.repeat(4),
      })),
    })
    await route.fulfill({ response, json: data })
  })
  await openWorkspace(page)
  const search = page.getByRole('combobox', { name: 'Search this workspace' })
  await page.keyboard.press('Control+k')
  await search.fill('Record10463')
  await search.fill(phrase)
  // Enter may arrive before the first build finishes. It must use only this query.
  await search.press('Enter')
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('independent processes')
  await source.getByRole('button', { name: 'Back to search' }).click()
  await expect(search).toHaveValue(phrase)
  await expect(page.getByRole('option').first()).toContainText('Service boundaries')
  await search.fill('Record10463')
  await expect(page.getByRole('option').first()).toContainText('Record10463')
  expect(workers).toBe(1)
})

test('search still works when the browser blocks dedicated workers', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined }))
  await openWorkspace(page)
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: 'Search this workspace' }).fill(phrase)
  await expect(page.getByRole('option').first()).toContainText('independent processes')
})

test('early Enter waits for ranking, ignores stale queries and respects explicit navigation', async ({
  page,
}) => {
  const status = { available: true, ready: true, total: 2, indexed: 2 }
  let projectId = ''
  let preferred = ''
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    const p = data.workspace.projects[0]
    projectId = p.id
    const thread = p.threads[0]
    thread.messages.push(
      {
        id: 'older',
        role: 'user',
        local: true,
        pinned: true,
        createdAt: 20,
        text: 'Quartz messages should stay within the display server.',
      },
      {
        id: 'newer',
        role: 'user',
        local: true,
        pinned: true,
        createdAt: 30,
        text: 'Quartz messages should stay within the network server.',
      },
    )
    preferred = p.id + '/m/' + thread.id + '/older#0'
    await route.fulfill({ response, json: { ...data, search: status } })
  })
  const requests: unknown[] = []
  let unblock = () => {}
  await page.route('**/api/search', async (route) => {
    const data = route.request().postDataJSON()
    requests.push(data)
    await new Promise<void>((resolve) => {
      unblock = resolve
    })
    await route.fulfill({ json: { hits: [{ id: preferred, score: 0.94 }], status } })
  })
  await openWorkspace(page)
  await page.keyboard.press('Control+k')
  const input = page.getByRole('combobox', { name: 'Search this workspace' })
  const first = page.getByRole('option').first()
  await page.getByRole('button', { name: 'Pinned', exact: true }).click()
  await input.fill('quartz')
  await expect(first).toContainText('network server')
  await input.press('Enter')
  await expect.poll(() => requests).toEqual([{ query: 'quartz', projectId, filter: 'Pinned' }])
  await expect(input).toBeVisible()
  unblock()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('display server')
  await source.getByRole('button', { name: 'Back to search' }).click()
  // Start a fresh selection. The completed ranking should be available
  // immediately, even though another request would block on the network.
  await input.clear()
  await input.fill('quartz')
  await expect(first).toContainText('display server')
  await input.press('Enter')
  await expect(source).toContainText('display server')
  expect(requests).toHaveLength(1)
  await source.getByRole('button', { name: 'Back to search' }).click()
  await input.fill('quartz messages')
  await input.press('Enter')
  await expect.poll(() => requests.some((r: any) => r.query === 'quartz messages')).toBe(true)
  await input.fill('"independent"')
  unblock()
  await expect(first).toContainText('independent processes')
  await input.fill('quartz server')
  await expect(first).toContainText('network server')
  await input.press('Enter')
  await input.press('ArrowDown')
  await expect.poll(() => requests.some((r: any) => r.query === 'quartz server')).toBe(true)
  unblock()
  await expect(first).toContainText('display server')
  await expect(input).toBeFocused()
  await input.press('Enter')
  await expect(source).toContainText('display server')
})

test('failed local inference falls back for the current query and recovers on the next', async ({ page }) => {
  const status = { available: true, ready: true, total: 1, indexed: 1 }
  await page.route('**/api/state', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), search: status } })
  })
  await page.route('**/api/search', (route) =>
    route.request().postDataJSON().query === phrase
      ? route.abort()
      : route.fulfill({ json: { hits: [], status } }),
  )
  await openWorkspace(page, 'split')
  await page.keyboard.press('Control+k')
  const input = page.getByRole('combobox', { name: 'Search this workspace' })
  await input.fill(phrase)
  await input.press('Enter')
  const sidebar = page.getByRole('complementary', { name: 'Chat sidebar' })
  await expect(sidebar).toContainText('independent processes')
  await sidebar.getByRole('button', { name: /Back to results/ }).click()
  await expect(page.getByText('Local text search', { exact: true })).toBeVisible()
  await input.fill('bootloader')
  await expect(page.getByText('Local semantic search', { exact: true })).toBeVisible()
  await expect(page.getByRole('option').first()).toContainText(/bootloader/i)
})
