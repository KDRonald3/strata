import { expect, openWorkspace, saved, test } from './support/workspace'

test('a decision follows the renamed component through both layouts and a reload', async ({ page }) => {
  await openWorkspace(page, 'split')
  const item = (name: string) =>
    page.getByRole('region', { name: 'Architecture editor' }).getByRole('button', { name, exact: true })
  const words = 'Give interactive work priority when a timer expires.'
  const name = 'Interrupt arbiter'
  await item('Scheduler').click()
  await page.getByRole('button', { name: 'Selection actions' }).click()
  await page.getByRole('menuitem', { name: 'Record decision' }).click()
  const composer = page.getByRole('textbox', { name: 'Design instruction' })
  await composer.fill(words)
  await composer.press('Enter')
  await saved(page)

  const search = page.getByRole('combobox', { name: 'Search this workspace' })
  const find = async (query: string) => {
    await page.keyboard.press('Control+k')
    await page.getByRole('button', { name: 'Pinned', exact: true }).click()
    await search.fill('"' + query + '"')
    await expect(page.getByRole('option')).toContainText([words])
    await search.press('Enter')
  }
  await find('Scheduler')
  await item('Scheduler').dblclick()
  const title = page.getByRole('dialog', { name: 'Edit component' }).getByRole('textbox', { name: 'Name' })
  await title.fill(name)
  await title.press('Enter')
  await saved(page)
  // An already warm index must pick up the new alias without a thread edit.
  await find(name)
  await expect(page.locator('article.result-focus')).toContainText(words)
  await page.keyboard.press('Alt+j')
  const card = page.getByRole('region', { name: 'Design context' })
  await expect(card.getByRole('heading', { name })).toBeVisible()

  await page.reload()
  await expect(item(name)).toBeVisible()
  for (const query of [name, 'Scheduler']) {
    await find(query)
    await expect(card.getByRole('heading', { name })).toBeVisible()
    await expect(card).toContainText(words)
    await card.getByRole('button', { name: 'Close context' }).click()
  }
})

test('a chat reference finds the snapshot containing a deleted draft item and leaves its base link intact', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const button = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' })
  const save = async (name: string) => {
    await page.keyboard.press('Control+s')
    const title = page.getByRole('textbox', { name: 'Version name' })
    await title.fill(name)
    await title.press('Enter')
    await saved(page)
  }
  await button(/^Switch project/).click()
  await page.getByRole('menuitem', { name: 'New project' }).click()
  const field = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
  await field.fill('Device management')
  await field.press('Enter')
  await save('Empty design')
  await button('Add component').click()
  const name = 'Parcel router'
  await field.fill(name)
  await field.press('Enter')
  const item = page
    .getByRole('region', { name: 'Architecture editor' })
    .getByRole('button', { name, exact: true })
  await item.click()
  await button('Selection actions').click()
  await page.getByRole('menuitem', { name: 'Record decision' }).click()
  const composer = page.getByRole('textbox', { name: 'Design instruction' })
  await composer.fill('Route requests through one endpoint.')
  await composer.press('Enter')
  await saved(page)
  await save('First boundary')
  await item.click()
  await page.keyboard.press('Delete')
  await expect(item).toHaveCount(0)
  await saved(page)
  await page.reload()
  const message = page.getByRole('article').filter({ hasText: 'Route requests through one endpoint.' })
  await message.getByRole('button', { name, exact: true }).click()
  await expect(item).toBeVisible()
  await expect(button('Restore v2')).toBeVisible()
  await button('Close preview').click()
  await message.hover()
  await message.getByRole('button', { name: 'v1', exact: true }).click()
  await expect(button('Restore v1')).toBeVisible()
  await expect(item).toHaveCount(0)
  await button('Close preview').click()
  await expect(button('Close preview')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Design instruction' })).toBeVisible()
  await expect(message).toBeVisible()
  await expect(item).toHaveCount(0)
})
