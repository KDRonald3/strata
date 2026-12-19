import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, openWorkspace, saved, test } from './support/workspace'

async function inspect(request: APIRequestContext, route: 'state' | 't3/status') {
  const response = await request.post('/api/' + route, { headers: { 'x-strata': '1' }, data: {} })
  expect(response.ok()).toBeTruthy()
  return response.json()
}

test.beforeEach(async ({ page, request }) => {
  expect(await inspect(request, 't3/status')).toMatchObject({ connected: true, environmentId: 'demo-laptop' })
  await openWorkspace(page)
})

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', {
    name,
    exact: !['Switch project', 'Canvas menu', 'Switch thread', 'Agent mode', 'View version history'].includes(
      name,
    ),
  })

async function selectProject(dialog: Locator) {
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
}

test('parallel agents on two computers finish with the tab closed and a proposed edit awaits review', async ({
  page,
  context,
  request,
}) => {
  const driver = 'Test a driver crash and restart'
  const memory = 'Propose safer shared memory permissions'
  await button(page, 'Memory manager').click()
  await button(page, 'Agents').click()
  await button(page, 'Run agents').click()
  const form = page.getByRole('dialog', { name: 'Run agents in parallel' })
  await form.getByRole('textbox', { name: 'Agent 1 task' }).fill(driver)
  await button(form, 'Detach Memory manager from agent 1').click()
  await button(form, 'Agent 1 output · Can propose').click()
  await page.getByRole('menuitem', { name: /Text only/ }).click()
  await form.getByRole('textbox', { name: 'Agent 2 task' }).fill(memory)
  await button(form, 'Choose a T3 workspace').click()
  const workspace = page.getByRole('dialog', { name: 'T3 Code' })
  await selectProject(workspace)
  await button(workspace, 'Use workspace').click()

  await expect(form.getByRole('textbox', { name: 'Agent 1 task' })).toHaveValue(driver)
  await expect(button(form, 'Agent 1 output · Text only')).toHaveText('Text only')
  await expect(button(form, 'Detach Memory manager from agent 2')).toBeVisible()
  await button(form, 'Choose a different workspace').nth(1).click()
  await form.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await expect(button(form, 'Run 2 agents')).toBeDisabled()
  await selectProject(form)
  await form.getByRole('checkbox', { name: 'Use a separate Git worktree' }).check()
  await button(form, 'Run 2 agents').click()
  const panel = page.getByRole('dialog', { name: 'Agents', exact: true })
  await expect(panel.getByText('2 running')).toBeVisible()
  await expect(panel.getByRole('button', { name: /Test a driver crash/ })).toContainText('Demo Laptop')
  await expect(panel.getByRole('button', { name: /Propose safer/ })).toContainText('Demo Workstation')
  await expect.poll(async () => (await inspect(request, 'state')).jobs.length).toBe(2)
  await page.close()
  await expect.poll(async () => (await inspect(request, 'state')).jobs.length, { timeout: 15_000 }).toBe(0)

  const reopened = await context.newPage()
  await openWorkspace(reopened)
  await expect(button(reopened, 'Memory manager')).toBeVisible()
  await expect(button(reopened, 'Page isolation')).toHaveCount(0)
  await button(reopened, 'Agents').click()
  const history = reopened.getByRole('dialog', { name: 'Agents', exact: true })
  await expect(history.getByRole('button', { name: /Test a driver crash/ })).toContainText('kernel stays up')
  await history.getByRole('button', { name: /Propose safer/ }).click()
  const source = reopened.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('Keep page tables private.')
  await reopened.getByRole('button', { name: /^Demo Workstation · Orbit OS/ }).click()
  const binding = reopened.getByRole('dialog', { name: 'T3 Code' })
  await expect(binding).toContainText('Supervised · Separate worktree')
  await button(binding, 'Close').click()
  await button(source, 'Review 1 change · Guard shared memory').click()
  const review = reopened.getByRole('region', { name: 'Review changes' })
  await expect(review.getByText(/^1 (?:proposed )?change$/)).toBeVisible()
  const sample = review.getByRole('button', { name: /^Page isolation One page table/ })
  await expect(sample).toBeVisible()
  await button(review, 'Before').click()
  await expect(review.getByRole('button', { name: /^Memory manager Map physical frames/ })).toBeVisible()
  await button(review, 'Proposed').click()
  await sample.click()
  await expect(review.locator('del', { hasText: 'Memory manager' })).toBeVisible()
  await expect(review.locator('ins', { hasText: 'Page isolation' })).toBeVisible()
  await button(review, 'View whole canvas').click()
  await expect(button(reopened, 'Page isolation')).toBeVisible()
  await button(review, 'Before').click()
  await expect(button(reopened, 'Memory manager')).toBeVisible()
  await button(review, 'Proposed').click()
  await review.getByRole('button', { name: /^Show change details/ }).click()
  await button(review, 'Apply changes').click()
  await expect(review).toHaveCount(0)
  await saved(reopened)
  await reopened.reload()
  await expect(button(reopened, 'Page isolation')).toBeVisible()
  await expect(button(reopened, 'Memory manager')).toHaveCount(0)
})

test('reconnecting to T3 and stopping a running task preserves the prompt for retry', async ({ page }) => {
  await button(page, 'T3 Code').click()
  const dialog = page.getByRole('dialog')
  await button(dialog, 'Access').click()
  await button(dialog, 'Disconnect').click()
  await expect(dialog).toHaveCount(0)
  await button(page, 'T3 Code').click()
  await dialog.getByRole('combobox', { name: 'Access level' }).selectOption({ label: 'Auto' })
  await button(dialog, 'Connect T3 Code').click()
  await selectProject(dialog)
  await button(dialog, 'Use workspace').click()
  const prompt = 'Test memory permissions with two processes'
  const input = page.getByRole('textbox', { name: 'Design instruction' })
  await input.fill(prompt)
  await button(page, 'Send message').click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source.getByText('1 running')).toBeVisible()
  await button(source, 'Stop this agent').click()
  await expect(source).toContainText('This run stopped.')
  await button(source, 'Edit and retry').click()
  await expect(input).toHaveValue(prompt)
  await expect(button(page, 'Memory manager')).toBeVisible()
})

test('an imported thread continues in T3 and shows both subagent and terminal activity', async ({ page }) => {
  await button(page, 'Discussions').click()
  await button(page, 'Open from T3 Code').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Find a T3 thread' }).fill('Boot handoff')
  await dialog.getByRole('button', { name: /Boot handoff · demo/ }).click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('versioned handoff')
  await button(page, 'Agent mode').click()
  await page.getByRole('menuitem', { name: /Delegate/ }).click()
  await page.getByRole('textbox', { name: 'Design instruction' }).fill('Simulate a driver restart')
  await button(page, 'Send message').click()
  await expect(source).toContainText('kernel stays up')
  await source.getByText('2 actions').click()
  await source.locator('details details summary').first().click()
  await source.locator('details details summary').last().click()
  await expect(source.getByText(/Simulated subagent/)).toBeVisible()
  await expect(source.getByText(/cargo test driver_restart/)).toBeVisible()
  await button(source, 'Full discussion').click()
  await expect(dialog).toHaveAccessibleName('Boot handoff · demo')
  await expect(dialog).toContainText('4 messages')
  await expect(dialog).toContainText('What does the bootloader pass to the kernel?')
  await expect(dialog).toContainText('kernel stays up')
})

test('read-only access permits importing but keeps a follow-up unsent until explicitly authorized', async ({
  page,
  request,
}) => {
  const dispatches: string[] = []
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/run') dispatches.push(req.url())
  })
  await button(page, 'T3 Code').click()
  const dialog = page.getByRole('dialog')
  await button(dialog, 'Access').click()
  const access = dialog.getByRole('combobox', { name: 'Access level' })
  await access.selectOption({ label: 'Read only' })
  await button(dialog, 'Update access').click()
  await dialog.getByRole('button', { name: /Boot handoff · demo/ }).click()
  await expect(page.getByRole('region', { name: 'Design context' })).toContainText('versioned handoff')
  const input = page.getByRole('textbox', { name: 'Design instruction' })
  const prompt = 'Check the bootloader memory map.'
  await input.fill(prompt)
  await button(page, 'Send message').click()
  await expect(access).toHaveValue('read-only')
  await button(dialog, 'Cancel').click()
  await expect(input).toHaveValue(prompt)
  expect((await inspect(request, 't3/status')).access).toBe('read-only')
  expect(dispatches).toEqual([])
})

test('a manual edit made while an agent runs survives a conflicting proposal', async ({ page }) => {
  const launches: string[] = []
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/run') launches.push(req.url())
  })
  await button(page, 'T3 Code').click()
  const dialog = page.getByRole('dialog')
  await selectProject(dialog)
  await button(dialog, 'Use workspace').click()
  await button(page, 'Memory manager').click()
  await page.getByRole('textbox', { name: 'Design instruction' }).fill('Protect shared memory')
  await button(page, 'Send message').click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source.getByText('1 running')).toBeVisible()
  await button(source, 'Close context').click()
  await button(page, 'Memory manager').dblclick()
  const title = dialog.getByRole('textbox', { name: 'Name' })
  await title.fill('Process address spaces')
  await title.press('Enter')
  await saved(page)

  await button(page, 'Agents').click()
  await dialog.getByRole('button', { name: /Protect shared memory/ }).click()
  await button(source, 'Review 1 change · Guard shared memory').click()
  await expect(page.getByRole('status').filter({ hasText: 'Ask for an updated proposal' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Review changes' })).toHaveCount(0)
  await expect(dialog).toHaveAccessibleName('Proposal conflict')
  await expect(dialog).toContainText('Guard shared memory')
  await expect(dialog).toContainText('A shared buffer needs explicit access rights')
  const names = dialog.getByRole('group', { name: 'Name', exact: true })
  await expect(names.getByRole('term')).toHaveText(['Original', 'Current', 'Proposed'])
  await expect(names.getByRole('definition')).toHaveText([
    'Memory manager',
    'Process address spaces',
    'Page isolation',
  ])
  await expect(dialog.getByRole('group', { name: 'Description' })).toContainText('One page table per process')
  await expect(button(dialog, 'Apply changes')).toHaveCount(0)
  const { AxeBuilder } = await import('@axe-core/playwright')
  const { violations } = await new AxeBuilder({ page }).analyze()
  expect.soft(violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])])).toEqual([])
  await page.keyboard.press('Escape')
  const show = button(source, 'Review 1 change · Guard shared memory')
  await expect(show).toBeFocused()
  await show.click()
  await page.setViewportSize({ width: 320, height: 680 })
  const revise = button(dialog, 'Draft a revision request')
  await expect(revise).toBeInViewport()
  await expect
    .poll(() =>
      dialog.evaluate((d) =>
        Array.from(d.querySelectorAll('.modal-body, .modal-footer, dl')).every(
          (n) => n.scrollWidth <= n.clientWidth,
        ),
      ),
    )
    .toBe(true)
  await expect(names.getByRole('definition').last()).toBeInViewport()
  await revise.click()
  const composer = page.getByRole('textbox', { name: 'Design instruction' })
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue(/Revise “Guard shared memory”/)
  await expect(source).toContainText('Keep page tables private.')
  await page.setViewportSize({ width: 1440, height: 900 })
  const unsent = 'My own pending change to the scheduler'
  await composer.fill(unsent)
  await show.click()
  await button(dialog, 'Continue draft').click()
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue(unsent)
  expect(launches).toHaveLength(1)
  await page.reload()
  await expect(composer).toHaveValue(unsent)
  const drawing = page.getByRole('region', { name: 'Architecture editor' })
  await expect(button(drawing, 'Process address spaces')).toBeVisible()
  await expect(button(drawing, 'Page isolation')).toHaveCount(0)
})

test('an open question shows its text and the exact linked T3 thread, and can be stopped', async ({
  page,
  request,
}) => {
  await button(page, 'T3 Code').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await selectProject(dialog)
  await button(dialog, 'Use workspace').click()
  await page
    .getByRole('textbox', { name: 'Design instruction' })
    .fill('Pause for a test question before the driver check')
  await button(page, 'Send message').click()
  const source = page.getByRole('region', { name: 'Design context' })
  const question = 'Which driver should the experiment restart?'
  await expect(source.getByText(question)).toBeVisible()
  await expect(source).not.toContainText('options')
  const { workspace, connections } = await inspect(request, 'state')
  const p = workspace.projects[0],
    binding = connections[p.id].bindings[p.threads[0].id]
  expect(binding.environmentId).toBe('demo-studio')
  await expect(source.getByRole('link', { name: 'Open in T3 Code' })).toHaveAttribute(
    'href',
    'https://t3.example.invalid/linked/demo-laptop/demo-studio/' + binding.threadId,
  )
  await button(source, 'Close context').click()
  await button(page, 'Agents').click()
  await expect(dialog.getByRole('button', { name: /Pause for a test question/ })).toContainText(question)
  await dialog.getByRole('button', { name: /Pause for a test question/ }).click()
  await button(source, 'Stop this agent').click()
  await expect(source).toContainText('This run stopped.')
  await expect(source.getByText(question)).toHaveCount(0)
})

test('one completed command opens directly to its output from the component', async ({ page }) => {
  await button(page, 'T3 Code').click()
  const dialog = page.getByRole('dialog')
  await selectProject(dialog)
  await button(dialog, 'Use workspace').click()
  await button(page, 'System services').click()
  await page.getByRole('textbox', { name: 'Design instruction' }).fill('Simulate a driver restart')
  await button(page, 'Send message').click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('kernel stays up')
  const result = source.getByText(/1 passed, 0 failed/)
  await expect(result).toBeHidden()
  await source.locator('summary').filter({ hasText: 'Simulate a driver crash and restart' }).click()
  await expect(result).toBeVisible()
})
