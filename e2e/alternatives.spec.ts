import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import { expect, openWorkspace, saved, test } from './support/workspace'
import type { Workspace } from '../src/lib/model'

const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })
const headers = { 'x-strata': '1' }
const alternate = 'Share one driver service'
async function state(request: APIRequestContext): Promise<{ workspace: Workspace; revision: number }> {
  const response = await request.post('/api/state', { headers, data: {} })
  expect(response.ok()).toBe(true)
  return response.json()
}
async function exampleWithAlternatives(page: Page) {
  await button(page, /^Switch project/).click()
  await page.getByRole('menuitem', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog', { name: 'New project' })
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Driver experiments')
  await dialog.getByRole('checkbox', { name: 'Start with Orbit OS and two driver proposals' }).check()
  await button(dialog, 'Create project').click()
  await saved(page)
}
const review = (page: Page) => page.getByRole('region', { name: 'Review changes' })

test('compare proposals on the diagram and keep a separate version with a path to its source', async ({
  page,
  request,
}) => {
  await openWorkspace(page, 'split')
  await exampleWithAlternatives(page)
  const drawing = page.getByRole('region', { name: 'Architecture editor' })
  await button(drawing, 'Shell').dblclick()
  await page.getByRole('textbox', { name: 'Name' }).fill('Edited shell')
  await page.getByRole('textbox', { name: 'Name' }).press('Enter')
  await saved(page)
  const panel = page.getByRole('complementary', { name: 'Chat sidebar' })
  await button(panel, 'Review changes').click()
  const card = review(page)
  await expect(card.getByRole('heading')).toHaveText(alternate)
  await button(card, 'Previous proposal').click()
  await expect(card.getByRole('heading')).toHaveText('Isolate device drivers')
  await expect(panel).toContainText('Give each driver its own process')
  await button(card, /^.*Driver host$/)
    .first()
    .click()
  await expect(card).toContainText('Start each driver in an isolated process')
  await button(card, 'Next proposal').click()
  await expect(card).toContainText('Run related drivers as a group')
  await expect(panel).toContainText('Could several drivers share a process?')
  await button(card, 'View whole canvas').click()
  const before = await button(drawing, 'Scheduler').boundingBox()
  await expect(button(drawing, 'Driver pool')).toBeVisible()
  await button(card, 'Previous proposal').click()
  await expect(button(drawing, 'Driver host')).toBeVisible()
  expect(await button(drawing, 'Scheduler').boundingBox()).toEqual(before)
  await button(card, 'Before').click()
  await expect(button(drawing, 'System services')).toBeVisible()
  await button(card, /Compare proposals/).click()
  await page.getByRole('menuitem', { name: /Share one driver service/ }).click()
  await expect(button(drawing, 'Driver pool')).toBeVisible()
  await button(card, 'More review options').click()
  await page.getByRole('menuitem', { name: /Save proposal as version/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Save proposal as version' })
  await expect(dialog.getByRole('textbox', { name: 'Version name' })).toHaveValue(alternate)
  await expect(dialog).toContainText('and your unversioned edits')
  await button(dialog, 'Save v4').click()
  await saved(page)
  const p = (await state(request)).workspace.projects[0]
  const v = p.versions[3]
  const thread = p.threads.find((t) => t.title === 'Driver resource budget')!
  expect(v.proposalSource).toEqual({ threadId: thread.id, messageId: thread.messages[1].id })
  expect(v.boards[0].blocks.find((b) => b.id === 'services')?.title).toBe('Driver pool')
  expect(v.boards[0].blocks.find((b) => b.id === 'shell')?.title).toBe('Edited shell')
  expect(p.boards[0].blocks.find((b) => b.id === 'services')?.title).toBe('System services')
  expect(v.parentId).toBe('v3')
  expect(p.baseVersionId).toBe('v3')
  expect(thread.messages[1].proposal?.status).toBe('pending')
  await button(page, 'Close preview').click()
  await expect(button(drawing, 'Edited shell')).toBeVisible()
  await page.keyboard.press('Control+z')
  await expect(button(drawing, 'Shell')).toBeVisible()
  await saved(page)
  await page.reload()
  await button(page, /View version history/).click()
  await button(page, /v4 Share one driver service/).click()
  const comparison = page.getByRole('region', { name: 'Version comparison' })
  await comparison.getByRole('combobox').selectOption('v3')
  await expect(button(drawing, 'Driver pool')).toBeVisible()
  await button(comparison, /^.*Driver pool/)
    .first()
    .click()
  const fields = comparison.getByRole('group', { name: 'Changes to Driver pool' })
  await expect(fields).toContainText('Services own names')
  await expect(fields).toContainText('Run related drivers as a group.')
  await expect(fields.getByText('v3', { exact: true }).first()).toBeVisible()
  await expect(fields.getByText('v4', { exact: true }).first()).toBeVisible()
  expect((await new AxeBuilder({ page }).include('aside.left').analyze()).violations).toEqual([])
  await button(comparison, 'View original proposal').click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('A fault now restarts the whole group')
  await expect(button(source, /Review 3 changes/)).toBeVisible()
})

test('phone comparison lets the reader inspect the changed policy and return to the drawing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 720 })
  await openWorkspace(page)
  await button(page, 'Show navigation').click()
  await button(page, 'Version history').click()
  await button(page, /v3 Microkernel architecture/).click()
  const changes = page.getByRole('region', { name: 'Version comparison' })
  await changes.getByRole('combobox').selectOption('v2')
  await button(page, /^Show changes/).click()
  const row = changes.locator('.history-change').filter({ hasText: 'Microkernel' }).first()
  await button(row, 'Show changed fields').click()
  const fields = changes.getByRole('group', { name: 'Changes to Microkernel' })
  await expect(fields).toContainText('in a shared address space')
  await expect(fields).toContainText('Policy stays in user space')
  await expect(fields).toBeInViewport()
  await button(row, 'Hide changed fields').click()
  await expect(fields).toHaveCount(0)
  await button(row, /Microkernel/).click()
  await expect(changes).toHaveCount(0)
  await expect(button(page, 'Microkernel')).toBeInViewport()
})

test('only the reviewed working copy can be captured as an alternative', async ({ page, request }) => {
  await openWorkspace(page)
  await button(page, /Preview Isolate device drivers/).click()
  await page.keyboard.press('Control+s')
  const dialog = page.getByRole('dialog', { name: 'Save proposal as version' })
  await expect(dialog).toBeVisible()
  const data = await state(request)
  data.workspace.projects[0].boards[0].blocks.find((b) => b.id === 'shell')!.title = 'Another window'
  await request.post('/api/save', { headers, data: { ...data, client: 'different-window' } })
  await expect(dialog.getByRole('alert')).toContainText('Review it again')
  await expect(button(dialog, 'Save v4')).toBeDisabled()
  await button(dialog, 'Cancel').click()
  await page.keyboard.press('Control+s')
  await button(dialog, 'Save v4').click()
  await saved(page)
  await button(review(page), 'View v4').click()
  await expect(button(page, 'Another window')).toBeVisible()
  await expect(button(page, 'Driver host')).toBeVisible()
})

test('the chooser and comparison remain usable at phone width', async ({ page }) => {
  await openWorkspace(page)
  await exampleWithAlternatives(page)
  await page.setViewportSize({ width: 320, height: 684 })
  await button(page, /Preview Share one driver service/).click()
  const card = review(page)
  for (const mode of ['detail', 'overview']) {
    if (mode === 'overview') await button(card, 'View whole canvas').click()
    await expect(button(card, 'Next proposal')).toBeInViewport({ ratio: 0.98 })
    await expect(button(card, 'Apply changes')).toBeInViewport({ ratio: 0.98 })
    const clipped = await card.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    expect(clipped).toBe(false)
    await button(card, 'Next proposal').click()
    await expect(card).toContainText(mode === 'detail' ? 'Isolate device drivers' : alternate)
    expect(
      (await new AxeBuilder({ page }).include('[aria-label="Review changes"]').analyze()).violations,
    ).toEqual([])
  }
})
