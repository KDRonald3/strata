import { readFile } from 'node:fs/promises'
import type { APIRequestContext, Page } from '@playwright/test'
import type { Design } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const component = (page: Page, name: string) =>
  page.getByRole('region', { name: 'Architecture editor' }).getByRole('button', { name, exact: true })
const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const timeline = (page: Page) => page.getByRole('group', { name: 'Design versions' })
const comparison = (page: Page) => page.getByRole('region', { name: 'Version comparison' })
const pin = (boards: Design, id: string) =>
  boards.flatMap((b) => b.blocks).find((b) => b.id === id)!.projectLink!

async function projects(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers: { 'X-Strata': '1' }, data: {} })
  await expect(response).toBeOK()
  return ((await response.json()) as WorkspaceData).workspace.projects
}

async function action(page: Page, name: string) {
  await button(page, 'Workspace actions').click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}

async function save(page: Page, n: number, name: string, child?: string) {
  await page.keyboard.press('Control+s')
  const dialog = page.getByRole('dialog', { name: 'Save version' })
  if (child) await expect(dialog).toContainText(child)
  await dialog.getByRole('textbox', { name: 'Version name' }).fill(name)
  await button(page, 'Save v' + n).click()
  await saved(page)
}

async function create(page: Page, name: string) {
  await component(page, name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Open as project' }).click()
  await button(page, 'Create and open').click()
  await expect(heading(page)).toHaveText(name + ' / Internals')
  await expect(component(page, name)).toHaveCount(0)
  await saved(page)
}

// Follow the IPC part into its own copy of the original detail diagram.
async function nestedOS(page: Page) {
  await openWorkspace(page)
  await create(page, 'Microkernel')
  await component(page, 'IPC').click()
  await button(page, 'Open linked canvas').click()
  await expect(heading(page)).toHaveText('Microkernel / IPC flow')
  await create(page, 'Reply endpoint')
  await expect(component(page, 'Reply slot')).toBeInViewport()
  await button(page, 'Back to Microkernel').click()
  await expect(heading(page)).toHaveText('Microkernel / IPC flow')
  await save(page, 2, 'Single reply', 'Reply endpoint v1')
  await button(page, 'Use v2 in Orbit OS').click()
  await save(page, 4, 'Blocking calls', 'Microkernel v2')
}

async function rename(page: Page, from: string, to: string) {
  await component(page, from).dblclick()
  const field = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
  await field.fill(to)
  await field.press('Enter')
  await expect(component(page, to)).toBeVisible()
}

test('each level adopts a release explicitly and old OS versions reopen the nested path', async ({
  page,
  request,
}) => {
  await nestedOS(page)
  await rename(page, 'Shell', 'Terminal')
  await save(page, 5, 'Terminal refresh', 'Microkernel v2')
  await button(page, 'Switch project · Orbit OS').click()
  await page.getByRole('menuitem', { name: 'Reply endpoint' }).click()
  await rename(page, 'Reply slot', 'Reply queue')
  await save(page, 2, 'Queued replies')
  const before = await projects(request)
  const kernel = before.find((p) => p.name === 'Microkernel')!
  const os = before.find((p) => p.name === 'Orbit OS')!
  expect(pin(kernel.boards, 'endpoint').versionNumber).toBe(1)
  expect(pin(os.boards, 'kernel').versionNumber).toBe(2)
  await button(page, 'Use v2 in Microkernel').click()
  await expect(heading(page)).toHaveText('Microkernel / IPC flow')
  await expect(component(page, 'Reply endpoint')).toBeVisible()
  await expect(component(page, 'Reply queue')).toHaveCount(0)
  await expect(button(page, 'Open pinned version · Reply endpoint v2')).toBeVisible()
  await expect(page.getByRole('button', { name: /^Use v\d+ in Orbit OS/ })).toHaveCount(0)
  await save(page, 3, 'Asynchronous IPC', 'Reply endpoint v2')
  const after = await projects(request)
  expect(after.find((p) => p.id === os.id)).toEqual(os)
  expect(after.find((p) => p.id === kernel.id)?.versions.slice(0, 2)).toEqual(kernel.versions)
  await button(page, 'Use v3 in Orbit OS').click()
  await save(page, 6, 'Nonblocking calls', 'Microkernel v3')

  // v5 changed only the shell. The list of subprojects must still include its pin.
  await action(page, 'Version history')
  await timeline(page)
    .getByRole('button', { name: /Terminal refresh/ })
    .click()
  await comparison(page).getByRole('button', { name: 'Microkernel v2', exact: true }).click()
  await expect(heading(page)).toHaveText('Microkernel / Internals')
  await expect(component(page, 'Microkernel')).toHaveCount(0)
  await expect(component(page, 'IPC')).toBeVisible()
  await comparison(page).getByRole('button', { name: 'Reply endpoint v1', exact: true }).click()
  await page.reload()
  await expect(heading(page)).toHaveText('Reply endpoint / Internals')
  await expect(component(page, 'Reply slot')).toBeVisible()
  await expect(component(page, 'Reply endpoint')).toHaveCount(0)
  await expect(component(page, 'Reply queue')).toHaveCount(0)
  // Looking at a different endpoint release must never offer to edit a saved kernel.
  await timeline(page)
    .getByRole('button', { name: /Queued replies/ })
    .click()
  await expect(component(page, 'Reply queue')).toBeVisible()
  await expect(component(page, 'Reply slot')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Use v\d+ in/ })).toHaveCount(0)
  await button(page, 'Back to Microkernel v2').click()
  await expect(heading(page)).toHaveText('Microkernel / IPC flow')
  await expect(button(page, 'Open pinned version · Reply endpoint v1')).toBeVisible()
  await button(page, 'Back to Orbit OS v5').click()
  await expect(timeline(page).getByRole('button', { name: /Terminal refresh/ })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await expect(button(page, 'Open pinned version · Microkernel v2')).toBeVisible()
  await button(page, 'Close preview').click()
  await expect(button(page, 'Open pinned version · Microkernel v3')).toBeVisible()
})

test('a restored backup keeps nested working and historical backlinks inside the new project family', async ({
  page,
  request,
}) => {
  await nestedOS(page)
  const originals = await projects(request)
  await action(page, 'Export')
  const backup = page.getByRole('button', { name: /Project backup/ })
  await expect(backup).toContainText('2 linked projects')
  const [file] = await Promise.all([page.waitForEvent('download'), backup.click()])
  await action(page, 'Import')
  await page.getByLabel('Choose a file').setInputFiles({
    name: file.suggestedFilename(),
    mimeType: 'application/json',
    buffer: await readFile(await file.path()),
  })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await saved(page)
  const copies = (await projects(request)).filter((p) => !originals.some((o) => o.id === p.id))
  expect(copies).toHaveLength(3)
  const os = copies.find((p) => p.name === 'Orbit OS')!
  const core = copies.find((p) => p.name === 'Microkernel')!
  const endpoint = copies.find((p) => p.name === 'Reply endpoint')!
  for (const design of [os.boards, os.versions[3].boards])
    expect(pin(design, 'kernel').projectId).toBe(core.id)
  for (const design of [core.boards, core.versions[1].boards])
    expect(pin(design, 'endpoint').projectId).toBe(endpoint.id)

  // Give the copy a distinct title so navigation cannot silently land on the original.
  await button(page, 'Switch project · Orbit OS').click()
  await page.getByRole('menuitem', { name: 'Project settings' }).click()
  await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill('Restored OS')
  await button(page, 'Save changes').click()
  await saved(page)
  await action(page, 'Subprojects')
  const overview = page.getByRole('dialog', { name: 'Subprojects' })
  await overview.getByRole('button', { name: 'Open project · Microkernel' }).click()
  await action(page, 'Subprojects')
  await expect(overview).toContainText('Reply endpoint v1')
  const live = overview.getByRole('button', { name: /Restored OS.*Uses v2/ })
  await expect(live).toHaveCount(1)
  await live.click()
  await expect(heading(page)).toHaveText('Restored OS / System overview')
  await expect(component(page, 'Microkernel')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Open pinned version · Microkernel v2').click()
  await action(page, 'Subprojects')
  await expect(overview.getByRole('button', { name: /Change project or version/ })).toHaveCount(0)
  await overview.getByText(/Used in saved designs/).click()
  await overview.getByRole('button', { name: /Restored OS v4.*Blocking calls/ }).click()
  await expect(timeline(page).getByRole('button', { name: /Blocking calls/ })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await expect(component(page, 'Microkernel')).toHaveAttribute('aria-pressed', 'true')
})
