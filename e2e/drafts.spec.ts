import type { Page } from '@playwright/test'
import { expect, openWorkspace, saved, test } from './support/workspace'

const button = (page: Page, name: string | RegExp) =>
  page.getByRole('button', { name, exact: typeof name === 'string' })
const composer = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const mode = async (page: Page, name: string) => {
  await button(page, /^Agent mode/).click()
  await page.getByRole('menuitem', { name: new RegExp('^' + name + ' ') }).click()
}
async function thread(page: Page, name: string | RegExp) {
  await button(page, /^Switch thread/).click()
  await page.getByRole('menuitem', { name, exact: typeof name === 'string' }).click()
}

test('separate windows keep text, send policy, and attached components for different drafts', async ({
  page,
  context,
}) => {
  await openWorkspace(page, 'split')
  const peer = await context.newPage()
  await openWorkspace(peer, 'split')
  const note = 'Keep kernel work interruptible.'
  const other = 'What makes a buffer shareable?'
  await button(page, 'Scheduler').click()
  await mode(page, 'Decision')
  await composer(page).fill(note)
  await thread(peer, 'Memory isolation')
  await mode(peer, 'Ask')
  await composer(peer).fill(other)
  await page.reload()
  // The most recently visited thread can be from either tab.
  await thread(page, 'Kernel architecture')
  await expect(composer(page)).toHaveValue(note)
  await expect(button(page, 'Remove Scheduler')).toBeVisible()
  await expect(button(page, 'Save decision')).toBeVisible()
  const launches: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/run')) launches.push(req.url())
  })
  await composer(page).press('Enter')
  await saved(page)
  await expect(button(page, 'Decision · Scheduler')).toBeVisible()
  expect(launches).toHaveLength(0)
  await page.reload()
  await thread(page, 'Memory isolation')
  await expect(composer(page)).toHaveValue(other)
  await expect(button(page, 'Agent mode · Ask')).toBeVisible()
  await thread(page, 'Kernel architecture')
  await expect(composer(page)).toHaveValue('')
})

test('starting a local decision leaves an existing question in its original thread', async ({ page }) => {
  await openWorkspace(page, 'split')
  await mode(page, 'Ask')
  const question = 'How should we limit interrupt latency?'
  await composer(page).fill(question)
  await button(page, 'Scheduler').click()
  await button(page, 'Selection actions').click()
  await page.getByRole('menuitem', { name: 'Record decision' }).click()
  await expect(composer(page)).toHaveValue('')
  await expect(button(page, 'Save decision')).toBeDisabled()
  await composer(page).fill('Use a deadline scheduler.')
  await thread(page, 'Kernel architecture')
  await expect(composer(page)).toHaveValue(question)
  await expect(button(page, 'Agent mode · Ask')).toBeVisible()
  await thread(page, /^Draft · Use a deadline scheduler/)
  await expect(button(page, 'Remove Scheduler')).toBeVisible()
  await expect(button(page, 'Save decision')).toBeEnabled()
})

test('recover a local decision after a failed save without sending it as an agent request', async ({
  page,
  context,
}) => {
  await openWorkspace(page, 'split')
  await button(page, 'Scheduler').click()
  await mode(page, 'Decision')
  const note = 'Recheck the interrupt budget on wake.'
  await composer(page).fill(note)
  await page.route('**/api/save', (route) => route.abort())
  await button(page, 'Save decision').click()
  await expect(button(page, 'Check save status')).toBeVisible()
  const restored = await context.newPage()
  await openWorkspace(restored, 'split')
  await expect(composer(restored)).toHaveValue(note)
  await expect(button(restored, 'Remove Scheduler')).toBeVisible()
  await expect(button(restored, 'Save decision')).toBeVisible()
})

test.describe('phone drawer', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('a proposal from chat opens an unobstructed canvas review', async ({ page }) => {
    await openWorkspace(page, 'split')
    await button(page, 'Show chat').tap()
    await button(page, 'Review changes').tap()
    await expect(page.getByRole('complementary', { name: 'Chat sidebar' })).toHaveCount(0)
    await button(page, 'Before').tap()
    await button(page, 'Proposed').tap()
    await expect(button(page, 'Apply changes')).toBeInViewport()
    await button(page, 'Cancel review').tap()
    await expect(button(page, 'Preview Isolate device drivers on System services')).toBeInViewport()
    await button(page, 'Show chat').tap()
    await expect(button(page, 'Review changes')).toBeVisible()
  })
})
