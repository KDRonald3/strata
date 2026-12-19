import { AxeBuilder } from '@axe-core/playwright'
import type { Locator, Page } from '@playwright/test'
import { expect, openWorkspace, test } from './support/workspace'

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })

// Audit the whole page, including controls outside the active panel. Keep
// collecting findings across screens so one issue won't mask the others.
async function audit(page: Page, screen: string, ready: Locator) {
  await test.step(screen, async () => {
    await expect(ready).toBeVisible()
    const { violations } = await new AxeBuilder({ page }).analyze()
    const failures = violations.flatMap(({ id, nodes }) =>
      nodes.map(({ target, failureSummary }) => ({ rule: id, target, failureSummary })),
    )
    expect.soft(failures, screen).toEqual([])
  })
}

test('accessibility of split chat, proposal review, agents and T3 selection', async ({ page }) => {
  await openWorkspace(page, 'split')
  const chat = page.getByRole('complementary', { name: 'Chat sidebar' })
  const review = button(chat, 'Review changes')
  await audit(page, 'Chat and canvas', review)
  await review.click()
  await audit(page, 'Proposal review', button(page, 'Apply changes'))
  await button(page, 'Cancel review').click()

  await button(chat, 'Agents').click()
  await audit(page, 'Agent sidebar', button(chat, 'Run agents'))
  await button(chat, 'New chat').click()
  await audit(page, 'New chat', button(chat, 'Record a local decision'))
  await button(chat, 'Choose workspace').click()
  await audit(page, 'T3 workspace selection', page.getByRole('combobox', { name: 'T3 project' }))
})

test('accessibility of canvas decisions, history, search and agents', async ({ page }) => {
  await openWorkspace(page)
  const decision = button(page, 'Why? Decision on Microkernel')
  const context = page.getByRole('region', { name: 'Design context' })
  await audit(page, 'Canvas and composer', decision)
  await decision.click()
  const fullDiscussion = button(context, 'Full discussion')
  await audit(page, 'Decision source', fullDiscussion)
  await fullDiscussion.click()
  await audit(page, 'Discussion transcript', page.getByRole('dialog', { name: 'Service boundaries' }))
  await page.keyboard.press('Escape')
  await expect(fullDiscussion).toBeFocused()

  await button(context, 'Trace this choice').click()
  await audit(page, 'Component history', button(context, 'v2'))
  await button(context, 'v2').click()
  await audit(page, 'Historical version', button(context, 'Return to today'))
  await button(context, 'Close context').click()

  const search = button(page, 'Search')
  await search.click()
  const query = page.getByRole('combobox', { name: 'Search this workspace' })
  await expect(query).toBeFocused()
  await query.fill('granular kernel architecture')
  await audit(
    page,
    'Search results',
    page.getByRole('option').filter({ hasText: 'independent processes' }).first(),
  )
  await query.press('Escape')
  await expect(search).toBeFocused()
  await button(page, 'Agents').click()
  await audit(page, 'Agent activity', button(page, 'Run agents'))
  await button(page, 'Run agents').click()
  await audit(page, 'Parallel agent setup', page.getByRole('textbox', { name: 'Agent 1 task' }))
})
