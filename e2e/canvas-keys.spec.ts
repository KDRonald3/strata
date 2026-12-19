import { AxeBuilder } from '@axe-core/playwright'
import type { Locator, Page } from '@playwright/test'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const access = 'Canvas read access'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const row = (root: Page | Locator, title: string) =>
  button(root, access).and(root.locator(`[aria-description="${title}"]`))
const dialog = (page: Page) => page.getByRole('dialog', { name: access })
const chatOption = async (page: Page, name: string) => {
  await button(page, 'Chat options').click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}

async function state(page: Page) {
  const response = await page.request.post('/api/state', { headers: { 'X-Strata': '1' }, data: {} })
  await expect(response).toBeOK()
  const { workspace, connections } = (await response.json()) as WorkspaceData
  const project = workspace.projects[0]
  return { project, keys: connections[project.id].canvasKeys ?? {} }
}

test('only the selected existing agent gets a read key, independently of canvas edits', async ({ page }) => {
  await openWorkspace(page)
  await button(page, 'Agents').click()
  await button(page, 'Run agents').click()
  const agents = page.getByRole('dialog', { name: 'Agents', exact: true })
  const form = page.getByRole('dialog', { name: 'Run agents in parallel' })
  const first = 'Check driver startup'
  const second = 'Check driver restart'
  await form.getByRole('textbox', { name: 'Agent 1 task' }).fill(first)
  await form.getByRole('textbox', { name: 'Agent 2 task' }).fill(second)
  await button(form, 'Choose a T3 workspace').click()
  await page.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await page.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await button(page, 'Use workspace').click()
  await button(form, 'Run 2 agents').click()
  await expect(agents.getByText('kernel stays up')).toHaveCount(2, { timeout: 15_000 })
  const before = await state(page)
  expect(before.keys).toEqual({})
  const threadId = before.project.threads.find((t) => t.title === first)!.id
  await row(agents, first).click()
  const key = dialog(page)
  await expect(key.getByRole('radio', { name: 'This project' })).toBeChecked()
  await key.getByRole('radio', { name: 'Project and subprojects' }).check()
  await button(key, 'Issue read key').click()
  await expect(button(key, 'Revoke key')).toBeVisible()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  const issued = await state(page)
  expect(issued.project).toEqual(before.project)
  expect(issued.keys).toEqual({ [threadId]: expect.objectContaining({ scope: 'tree' }) })
  await button(key, 'Done').click()
  await expect(row(agents, first)).toHaveText('Project and subprojects')
  await row(agents, second).click()
  await expect(button(key, 'Issue read key')).toBeEnabled()
  await page.keyboard.press('Escape')
  await agents.getByRole('button', { name: new RegExp(first) }).click()
  await button(page, 'Show chat').click()
  await page.reload()
  await expect(page.getByRole('switch', { name: 'Full canvas access' })).not.toBeChecked()
  await chatOption(page, access)
  await expect(key.getByRole('radio', { name: 'Project and subprojects' })).toBeChecked()
  const observer = await page.context().newPage()
  await openWorkspace(observer, 'split')
  await button(observer, 'Agents').click()
  await expect(row(observer, first)).toHaveText('Project and subprojects')
  await key.getByRole('radio', { name: 'All projects' }).check()
  await button(key, 'Save changes').click()
  await expect(row(observer, first)).toHaveText('All projects')
  await button(key, 'Revoke key').click()
  await expect(button(key, 'Issue read key')).toBeEnabled()
  await expect(row(observer, first)).toHaveText('Read access')
  expect(await state(page)).toEqual(before)
})

test('archiving an imported discussion revokes its key and restoring it requires a new grant', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  await chatOption(page, 'Open from T3 Code')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Boot handoff · demo/ })
    .click()
  await chatOption(page, access)
  await button(dialog(page), 'Issue read key').click()
  await expect(button(dialog(page), 'Revoke key')).toBeVisible()
  await button(dialog(page), 'Done').click()
  await chatOption(page, 'Archive thread')
  await saved(page)
  expect((await state(page)).keys).toEqual({})
  await chatOption(page, 'Archived discussions')
  await button(page.getByRole('dialog'), 'Restore').click()
  await saved(page)
  await chatOption(page, access)
  await expect(button(dialog(page), 'Issue read key')).toBeEnabled()
})
