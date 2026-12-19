import { AxeBuilder } from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import type { Design } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const interrupts = 'Interrupts & I/O'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const component = (page: Page, name: string) =>
  page.getByRole('region', { name: 'Architecture editor' }).getByRole('button', { name, exact: true })
const connection = (page: Page) => page.getByRole('dialog', { name: 'Edit connection' })
const destination = (page: Page) => connection(page).getByRole('combobox', { name: 'To inside Microkernel' })
const deviceFlow = (boards: Design) =>
  boards.find((b) => b.id === 'system')!.edges.find((e) => e.id === 'kernel-devices')!

async function flows(page: Page) {
  await button(page, 'Workspace actions').click()
  await page.getByRole('menuitem', { name: 'Flows', exact: true }).click()
  return page.getByRole('dialog', { name: 'Flows', exact: true })
}

async function createKernel(page: Page) {
  await component(page, 'Microkernel').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Open as project/ }).click()
  await button(page, 'Create and open').click()
  await expect(component(page, interrupts)).toBeVisible()
  await saved(page)
}

async function connectDevices(page: Page) {
  await button(page, 'Back to Orbit OS').click()
  const list = await flows(page)
  await list.getByRole('button', { name: /^Edit flow · Microkernel → I\/O devices/ }).click()
  await button(page, 'Reverse connection').click()
  await destination(page).selectOption({ label: interrupts })
  await button(page, 'Save changes').click()
  await expect(connection(page)).toHaveCount(0)
  await saved(page)
}

test('a flow follows the selected part in the pinned kernel even when its working copy changed', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  await createKernel(page)
  await component(page, interrupts).dblclick()
  const name = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
  await name.fill('Unreleased IRQ handler')
  await name.press('Enter')
  await expect(component(page, 'Unreleased IRQ handler')).toBeVisible()
  await saved(page)
  await connectDevices(page)
  await page.reload()
  const list = await flows(page)
  await list.getByRole('button', { name: 'Open ' + interrupts, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Microkernel / Internals')
  const versions = page.getByRole('group', { name: 'Design versions' })
  await expect(versions.getByRole('button', { name: /Initial design/ })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await expect(component(page, interrupts)).toHaveAttribute('aria-pressed', 'true')
  await expect(component(page, interrupts)).toBeInViewport()
  await expect(component(page, 'Unreleased IRQ handler')).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Compare with' })).toHaveValue('')
  await expect(page.locator('[data-handle=diff]')).toHaveCount(0)
  await button(page, 'Back to Orbit OS').click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Orbit OS / System overview')
  await expect(button(page, 'Open pinned version · Microkernel v1')).toBeVisible()
})

test('reversing a saved flow moves its internal endpoint and preserves the previous OS version', async ({
  page,
  request,
}) => {
  await openWorkspace(page)
  await createKernel(page)
  await connectDevices(page)
  await page.keyboard.press('Control+s')
  await page.getByRole('textbox', { name: 'Version name' }).fill('Device interrupts')
  await button(page, 'Save v4').click()
  await saved(page)

  const list = await flows(page)
  await list.getByRole('button', { name: /^Edit flow · I\/O devices/ }).click()
  await expect(destination(page)).toHaveValue(/:interrupts$/)
  await button(page, 'Reverse connection').click()
  await expect(destination(page)).toHaveCount(0)
  await expect(connection(page).getByRole('combobox', { name: 'From inside Microkernel' })).toHaveValue(
    /:interrupts$/,
  )
  await button(page, 'Save changes').click()
  await expect(connection(page)).toHaveCount(0)
  await saved(page)

  const response = await request.post('/api/state', { headers: { 'X-Strata': '1' }, data: {} })
  await expect(response).toBeOK()
  const { workspace } = (await response.json()) as WorkspaceData
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  const kernel = workspace.projects.find((p) => p.name === 'Microkernel')!
  const path = [{ boardId: kernel.versions[0].boards[0].id, blockId: 'interrupts', title: interrupts }]
  const snapshot = deviceFlow(os.versions[3].boards)
  expect(snapshot).toMatchObject({ from: 'devices', to: 'kernel', toPart: path })
  expect(snapshot.fromPart).toBeUndefined()
  const working = deviceFlow(os.boards)
  expect(working).toMatchObject({ from: 'kernel', to: 'devices', fromPart: path })
  expect(working.toPart).toBeUndefined()
})

test('draw a flow through two pinned levels and follow both breadcrumbs', async ({ page }) => {
  await openWorkspace(page)
  await createKernel(page)
  await component(page, 'Memory management').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Open as project/ }).click()
  await button(page, 'Create and open').click()
  await expect(component(page, 'Page tables')).toBeVisible()
  await button(page, 'Back to Microkernel').click()
  await page.keyboard.press('Control+s')
  await page.getByRole('textbox', { name: 'Version name' }).fill('Virtual memory')
  await button(page, 'Save v2').click()
  await button(page, 'Use v2 in Orbit OS').click()
  await page.keyboard.press('a')
  await component(page, 'Physical memory').click()
  await component(page, 'Microkernel').click()
  const draft = page.getByRole('dialog', { name: 'New flow' })
  await draft
    .getByRole('combobox', { name: 'To inside Microkernel' })
    .selectOption({ label: 'Memory management' })
  await draft
    .getByRole('combobox', { name: 'To inside Memory management' })
    .selectOption({ label: 'Page tables' })
  await draft.getByRole('textbox', { name: 'Connection label' }).fill('Virtual page')
  await button(page, 'Add flow').click()
  await saved(page)
  await button(page, 'Open Page tables').click()
  await expect(component(page, 'Page tables')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Back to Microkernel v2').click()
  await expect(component(page, 'Memory management')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Back to Orbit OS').click()
  const list = await flows(page)
  await list.getByRole('searchbox').fill('virtual page')
  await expect(list).toContainText('Microkernel › Memory management › Page tables')
})

test('the flow picker works on a narrow display and unlinking a destination is explicit and undoable', async ({
  page,
}) => {
  await openWorkspace(page)
  await createKernel(page)
  await connectDevices(page)
  await page.setViewportSize({ width: 360, height: 750 })
  const list = await flows(page)
  await list.getByRole('searchbox').fill('interrupt')
  await expect(list).toContainText('Interrupts & I/O')
  expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const results = await new AxeBuilder({ page }).include('[role="dialog"]').analyze()
  expect(results.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([])
  await list.getByRole('button', { name: /^Edit flow · I\/O devices/ }).click()
  await expect(destination(page)).toHaveValue(/:interrupts$/)
  expect(await connection(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button(page, 'Cancel').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await component(page, 'Microkernel').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Change project or version/ }).click()
  await page.locator('.unlink-project').click()
  const warning = page.getByRole('dialog', { name: 'Reroute 1 flow?' })
  await expect(warning).toContainText(interrupts)
  await warning.getByRole('button', { name: 'Cancel' }).click()
  await page.locator('.unlink-project').click()
  await button(page, 'Unlink and reroute').click()
  const link = component(page, 'I/O devices → Microkernel › Interrupts & I/O')
  await expect(link).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect(link).toBeVisible()
})
