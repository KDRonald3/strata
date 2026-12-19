import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { Workspace } from '../src/lib/model'
import { expect, openWorkspace, saved, test } from './support/workspace'

const first = 'Keep the clock service replaceable.'
const last = 'Restart the endpoint after revocation.'
const hidden = 'Reserve a watchdog interrupt for slow clients.'
const headers = { 'x-strata': '1' }
const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })
const context = (page: Page) => page.getByRole('region', { name: 'Design context' })

async function seed(request: APIRequestContext, separateSubjects = false) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  const { workspace, revision }: { workspace: Workspace; revision: number } = await response.json()
  const thread = workspace.projects[0].threads.find((t) => t.title === 'Kernel architecture')!
  const reply = thread.messages[1]
  const padding = Array.from(
    { length: 35 },
    (_, i) => 'Experiment ' + i + ' measured the time taken to recover a task.',
  ).join('\n\n')
  reply.text = [first, padding, 'Reserve a **watchdog interrupt** for slow clients.', padding, last].join(
    '\n\n',
  )
  const refs = [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }]
  reply.decisions = [first, last].map((quote, i) => ({
    quote,
    refs: separateSubjects && i ? [{ boardId: 'system', blockId: 'scheduler', title: 'Timer queue' }] : refs,
    createdAt: reply.createdAt + i,
    id: 'choice-' + i,
  }))
  reply.proposal = {
    ...thread.messages[3].proposal!,
    title: 'Isolate the timer',
    reason: 'A separate timer permits a clean restart.',
  }
  const saved = await request.post('/api/save', { headers, data: { workspace, revision, client: 'fixture' } })
  await expect(saved).toBeOK()
}

test('search opens the matching saved passage and its component when a reply records several decisions', async ({
  page,
  request,
}) => {
  await seed(request, true)
  await openWorkspace(page)
  const input = page.getByRole('combobox', { name: 'Search this workspace' })
  const card = context(page)
  await page.keyboard.press('Control+k')
  await button(page, 'Pinned').click()
  for (const query of ['"after revocation"', '"Timer queue"', '"Scheduler"', 'Why this scheduler?']) {
    await input.fill(query)
    const result = page.getByRole('option').filter({ hasText: 'Kernel architecture' }).first()
    await expect(result).toContainText(last)
    await result.click()
    await expect(card.getByRole('heading', { name: 'Scheduler' })).toBeVisible()
    await expect(card.locator('blockquote')).toHaveText(last)
    await button(card, 'View v3').click()
    await button(page, 'Close preview').click()
    await expect(card.locator('blockquote')).toHaveText(last)
    await button(card, 'Back to search').click()
    await expect(input).toHaveValue(query)
    await expect(button(page, 'Pinned')).toHaveAttribute('aria-pressed', 'true')
  }
  await input.fill('"clock service"')
  await input.press('Enter')
  await expect(card.getByRole('heading', { name: 'Microkernel' })).toBeVisible()
  await expect(card.locator('blockquote')).toHaveText(first)
})

test('saved passages and multiple proposals from a single thread reopen independently', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page)
  await page.keyboard.press('Control+j')
  const dialog = page.getByRole('dialog', { name: 'Discussions' })
  await button(dialog, 'Decisions').click()
  const filter = dialog.getByRole('searchbox', { name: 'Filter discussions' })
  await filter.fill('Microkernel')
  await expect(dialog.getByRole('button', { name: /Microkernel · Kernel architecture/ })).toHaveCount(2)
  await filter.fill('clock service')
  await dialog.getByText(first, { exact: true }).click()
  const card = context(page)
  await expect(card.locator('blockquote')).toHaveText(first)
  await expect(card).not.toContainText(last)
  await button(card, 'Read original passage').click()
  await expect(card).toContainText(hidden)
  await button(card, 'Show excerpt only').click()
  await button(card, /Saved passages/).click()
  await page.getByRole('menuitem', { name: /after revocation/ }).click()
  await expect(card.locator('blockquote')).toHaveText(last)
  await page.keyboard.press('Alt+j')
  const sidebar = page.getByRole('complementary', { name: 'Chat sidebar' })
  await expect(sidebar.getByText(last, { exact: true })).toBeInViewport()
  await page.keyboard.press('Alt+j')
  await expect(card.locator('blockquote')).toHaveText(last)
  await page.keyboard.press('Control+j')
  await button(dialog, 'Proposals').click()
  await expect(button(dialog, /Isolate the timer · pending/)).toBeVisible()
  await expect(button(dialog, /Isolate device drivers · pending/)).toBeVisible()
  await button(dialog, /Isolate the timer · pending/).click()
  await button(card, /Review 3 changes · Isolate the timer/).click()
  await expect(page.getByRole('region', { name: 'Review changes' })).toContainText('A separate timer')
})

test('return to a search fragment inside a long Markdown reply even when another quote was kept', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page, 'split')
  await page.keyboard.press('Control+k')
  const search = page.getByRole('combobox', { name: 'Search this workspace' })
  await button(page, 'Pinned').click()
  const query = '"watchdog interrupt"'
  await search.fill(query)
  const preview = page.getByRole('option', { selected: true })
  await expect(preview).toContainText(hidden)
  await expect(preview.locator('mark')).toHaveText(['watchdog', 'interrupt'])
  await search.press('Enter')
  const highlight = page.locator('article.result-focus strong').filter({ hasText: 'watchdog interrupt' })
  await expect(highlight).toBeInViewport()
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(CSS.highlights.get('strata-passage') ?? [], (r) => r.toString()).join(' '),
      ),
    )
    .toContain('watchdog interrupt')
  await button(page, 'Use canvas mode').click()
  await expect(context(page).getByText('watchdog interrupt', { exact: true })).toBeInViewport()
  await expect(context(page).locator('blockquote')).toHaveCount(0)
  await button(context(page), 'Back to search').click()
  await expect(search).toHaveValue(query)
  await expect(button(page, 'Pinned')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('option', { selected: true })).toContainText('watchdog interrupt')
})

test('New chat reuses a blank discussion and preserves a written draft', async ({ page, request }) => {
  await openWorkspace(page, 'split')
  for (let i = 0; i < 3; i++) await button(page, 'New chat').click()
  const note = 'Which services need a watchdog?'
  await page.getByRole('textbox', { name: 'Design instruction' }).fill(note)
  await button(page, 'New chat').click()
  await expect(page.getByRole('textbox', { name: 'Design instruction' })).toHaveValue('')
  await saved(page)
  const { workspace }: { workspace: Workspace } = await (
    await request.post('/api/state', { headers, data: {} })
  ).json()
  expect(workspace.projects[0].threads.filter((t) => !t.messages.length)).toHaveLength(2)
  await button(page, /Switch thread/).click()
  await page.getByRole('menuitem', { name: /Draft · Which services/ }).click()
  await expect(page.getByRole('textbox', { name: 'Design instruction' })).toHaveValue(note)
})

test('trace old passages and versions at a distance without changing the drawing camera', async ({
  page,
  request,
}) => {
  const response = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision }: { workspace: Workspace; revision: number } = await response.json()
  const thread = workspace.projects[0].threads.find((t) => t.title === 'Kernel architecture')!
  const refs = [{ boardId: 'system', blockId: 'kernel', title: 'Original name' }]
  const old = 'Each subsystem publishes a reset contract.'
  thread.messages.push(
    ...Array.from({ length: 129 }, (_, i) => ({
      id: 'experiment-' + i,
      role: 'user' as const,
      refs,
      createdAt: Date.now() + i,
      text: i === 0 ? old : 'Result for timing measurement ' + i,
    })),
  )
  await expect(
    await request.post('/api/save', { headers, data: { workspace, revision, client: 'fixture' } }),
  ).toBeOK()
  await openWorkspace(page)
  const zoom = button(page, /Zoom level/)
  for (let i = 0; i < 5; i++) await button(page, 'Zoom out').click()
  const from = await zoom.textContent()
  expect(parseInt(from!)).toBeLessThan(55)
  await button(page, 'Microkernel').click()
  await page.keyboard.press('i')
  const card = context(page)
  await button(card, 'v2').click()
  await expect(card.getByRole('heading', { name: 'Kernel', exact: true })).toBeVisible()
  await button(card, 'Today').click()
  await expect(card.getByText(old)).toHaveCount(0)
  await button(card, 'Show older passages').click()
  await button(card, 'Show older passages').click()
  await expect(card.getByText(old)).toBeVisible()
  await card.getByRole('searchbox', { name: 'Filter this history' }).fill('reset contract')
  await card.getByText(old).click()
  await expect(card).toContainText(old)
  await button(card, 'Close context').click()
  await expect(zoom).toHaveText(from!)
  await button(page, 'Why? Decision on Microkernel').click()
  await expect(card).toContainText('independent')
  await button(card, 'Close context').click()
  await expect(zoom).toHaveText(from!)
})

for (const layout of ['canvas', 'split'] as const) {
  test(`following a reply back to its question preserves pan and zoom in ${layout} mode`, async ({
    page,
  }) => {
    await openWorkspace(page, layout)
    const diagram = page.locator('svg.stage > g[transform]')
    const camera = () => diagram.getAttribute('transform')
    const card = context(page)
    const kernel = button(diagram, 'Microkernel')
    const prompt = 'What belongs in the kernel if we want replaceable services?'
    for (let i = 0; i < 6; i++) await button(page, 'Zoom out').click()
    await page.mouse.move(280, 285)
    await page.mouse.down({ button: 'middle' })
    await page.mouse.move(198, 346)
    await page.mouse.up({ button: 'middle' })
    const initial = await camera()
    await kernel.click({ position: { x: 12, y: 10 } })
    await page.keyboard.press('i')
    await card.getByText(/I’d keep three things/).click()
    if (layout === 'split') {
      const reply = page.locator('article.result-focus')
      await reply.hover()
      await button(reply, 'Show on canvas').click()
    }
    await button(card, prompt).click()
    await expect(card.locator('.source-text')).toHaveText(prompt)
    await button(card, 'Close context').click()
    await expect.poll(camera).toBe(initial)
    await button(page, 'Why? Decision on Microkernel').click()
    const sidebar = page.locator('article.result-focus')
    await expect(layout === 'split' ? sidebar : card).toContainText('independent processes')
    await page.keyboard.press('Alt+j')
    await expect(layout === 'split' ? card : sidebar).toContainText('independent processes')
    await page.keyboard.press('Alt+j')
    await expect(layout === 'split' ? sidebar : card).toContainText('independent processes')
    if (layout === 'canvas') await button(card, 'Close context').click()
    await expect.poll(camera).toBe(initial)
    // A search result outside the current view still needs to be revealed.
    await page.mouse.move(700, 325)
    await page.mouse.wheel(1300, 0)
    await expect(kernel).not.toBeInViewport()
    await page.keyboard.press('Control+k')
    const search = page.getByRole('combobox', { name: 'Search this workspace' })
    await search.fill('"independent processes"')
    await search.press('Enter')
    if (layout === 'canvas') await button(card, 'Close context').click()
    await expect(kernel).toBeInViewport()
  })
}
