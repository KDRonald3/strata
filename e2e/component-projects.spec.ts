import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext, Page } from '@playwright/test'
import { changeProjectLink } from '../src/lib/component-projects'
import type { Design } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

async function state(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers: { 'X-Strata': '1' }, data: {} })
  expect(response.ok()).toBe(true)
  return (await response.json()) as WorkspaceData
}

async function seedLinkedKernel(request: APIRequestContext) {
  const { workspace, revision } = await state(request)
  const location = { projectId: workspace.projects[0].id, boardId: 'system', blockId: 'kernel' }
  const linked = changeProjectLink(workspace, location, undefined, {
    kind: 'create',
    name: 'Microkernel',
    includeCanvas: true,
  })
  // Leave Orbit OS first so both a new browser and a second window open on the linked component.
  const data = { ...workspace, projects: linked.workspace.projects.toReversed() }
  const response = await request.post('/api/save', {
    headers: { 'X-Strata': '1' },
    data: { workspace: data, revision, client: 'kernel-seed' },
  })
  expect(response.ok()).toBe(true)
}

const item = (page: Page, name: string) =>
  page.getByRole('region', { name: 'Architecture editor' }).getByRole('button', { name, exact: true })
const pin = (page: Page) => page.locator('[data-project-pin="kernel"]')
const kernelLink = (boards: Design) =>
  boards.find((b) => b.id === 'system')!.blocks.find((n) => n.id === 'kernel')!.projectLink
const back = (page: Page) => page.getByRole('button', { name: /^Back to Orbit OS/ })

async function componentAction(page: Page, name: RegExp, component = 'Microkernel') {
  await item(page, component).click({ button: 'right' })
  await page.getByRole('menuitem', { name }).click()
}

async function createKernel(page: Page) {
  await componentAction(page, /^Open as project/)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('textbox', { name: 'Project name' })).toHaveValue('Microkernel')
  await expect(dialog.getByRole('checkbox', { name: /IPC flow/ })).toBeChecked()
  await dialog.getByRole('button', { name: 'Create and open' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Microkernel / Internals')
  await expect(item(page, 'Microkernel')).toHaveCount(0)
  for (const part of [
    'Trap handler',
    'IPC',
    'Scheduler',
    'Memory management',
    'Interrupts & I/O',
    'Capability checks',
  ])
    await expect(item(page, part)).toBeInViewport()
  await saved(page)
}

async function rename(page: Page, from: string, to: string) {
  await item(page, from).dblclick()
  const name = page.getByRole('dialog', { name: 'Edit component' }).getByRole('textbox', { name: 'Name' })
  await name.fill(to)
  await name.press('Enter')
  await expect(item(page, to)).toBeVisible()
}

async function saveVersion(page: Page, number: number, name: string) {
  await page.keyboard.press('Control+s')
  const dialog = page.getByRole('dialog', { name: 'Save version' })
  await dialog.getByRole('textbox', { name: 'Version name' }).fill(name)
  await dialog.getByRole('button', { name: 'Save v' + number, exact: true }).click()
  await saved(page)
}

test('OS versions keep the chosen kernel snapshot while both projects evolve', async ({ page, request }) => {
  await openWorkspace(page, 'split')
  await createKernel(page)
  await rename(page, 'Trap handler', 'Short traps')
  await saveVersion(page, 2, 'Lightweight trap handling')
  await rename(page, 'Short traps', 'Polling core')
  await saveVersion(page, 3, 'Message polling')
  await back(page).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v1')
  await expect(item(page, 'Microkernel')).toBeVisible()
  await saveVersion(page, 4, 'First kernel pin')
  await rename(page, 'Shell', 'Command broker')
  await saveVersion(page, 5, 'New shell, same kernel')

  await componentAction(page, /^Change project or version/)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('radio', { name: /v1 · Initial design/ })).toBeChecked()
  await dialog.getByRole('radio', { name: /v2 · Lightweight trap handling/ }).check()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  await dialog.getByRole('button', { name: 'Update link' }).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v2')
  await saveVersion(page, 6, 'Adopt short traps')

  const { workspace, connections, jobs } = await state(request)
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  const kernel = workspace.projects.find((p) => p.name === 'Microkernel')!
  expect(kernel.threads.map((t) => t.messages)).toEqual([[]])
  expect(connections[kernel.id]).toEqual({ bindings: {} })
  expect(jobs).toEqual([])
  expect(kernel.boards.map((b) => b.title)).toEqual(['Internals', 'IPC flow'])
  const first = kernel.versions[0].boards[0]
  const trap = first.blocks.find((b) => b.title === 'Trap handler')!
  expect(first.blocks.find((b) => b.title === 'IPC')!.linkedBoardId).toBe('ipc')
  const connected = new Set(first.edges.flatMap(({ from, to }) => [from, to]))
  for (const part of first.blocks.filter((b) => b.kind === 'component'))
    expect(connected.has(part.id)).toBe(true)
  expect(kernel.versions.map((v) => v.boards[0].blocks.find((b) => b.id === trap.id)?.title)).toEqual([
    'Trap handler',
    'Short traps',
    'Polling core',
  ])
  const [v1, v2] = kernel.versions.map((v) => ({ projectId: kernel.id, versionId: v.id }))
  expect(os.versions.slice(3).map((v) => kernelLink(v.boards))).toMatchObject([v1, v1, v2])
  expect(kernelLink(os.boards)).toMatchObject(v2)

  await page.reload()
  await page.getByRole('button', { name: /^View version history/ }).click()
  const versions = page.getByRole('group', { name: 'Design versions' })
  const original = versions.getByRole('button', { name: /First kernel pin/ })
  await original.click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v1')
  await pin(page).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Microkernel / Internals')
  await expect(item(page, 'Trap handler')).toBeVisible()
  await expect(item(page, 'Microkernel')).toHaveCount(0)
  await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toHaveCount(0)
  await page.reload()
  await expect(versions.getByRole('button', { name: /Initial design/ })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await expect(back(page)).toHaveAccessibleName('Back to Orbit OS v4')
  await expect(page.getByRole('button', { name: /Use v\d+ in Orbit OS/ })).toHaveCount(0)
  await back(page).click()
  await expect(original).toHaveAttribute('aria-current', 'true')
  await expect(item(page, 'Shell')).toBeVisible()
  await versions.getByRole('button', { name: /Adopt short traps/ }).click()
  const comparison = page.getByRole('region', { name: 'Version comparison' })
  await comparison.getByRole('combobox').selectOption(os.versions[4].id)
  await expect(comparison).toContainText('Microkernel v1 → v2')
  await comparison.getByRole('button', { name: 'Show changed fields' }).click()
  await expect(comparison).toContainText('Microkernel v2 · Lightweight trap handling')
  await page.getByRole('button', { name: 'Close preview' }).click()

  // The badge opens the exact saved design. The context menu opens the editable project.
  await pin(page).press('Enter')
  await expect(item(page, 'Short traps')).toBeVisible()
  await back(page).click()
  await componentAction(page, /^Open project/)
  await expect(item(page, 'Polling core')).toBeVisible()
  await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toBeVisible()
  await page.getByRole('button', { name: 'Use v3 in Orbit OS' }).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v3')
  await page.keyboard.press('Control+z')
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v2')
  await saved(page)
})

test('a new component starts empty inside and can be sketched or assembled part by part', async ({
  page,
  request,
}) => {
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/run')) sent.push(r.url())
  })
  await openWorkspace(page, 'split')
  await page.getByRole('button', { name: /^Switch project/ }).click()
  await page.getByRole('menuitem', { name: 'New project' }).click()
  const field = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
  await field.fill('Car')
  await field.press('Enter')
  const add = page.getByRole('button', { name: 'Add component', exact: true })
  await add.click()
  await field.fill('Engine')
  await field.press('Enter')
  await componentAction(page, /^Open as project/, 'Engine')
  await page.getByRole('dialog').getByRole('button', { name: 'Create and open' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Engine / Internals')
  await expect(item(page, 'Engine')).toHaveCount(0)
  await expect(add).toBeVisible()
  await page.getByRole('button', { name: 'Sketch internal design', exact: true }).click()
  const draft = page.getByRole('textbox', { name: 'Design instruction' })
  await expect(draft).toHaveValue(/Engine/)
  await expect(draft).toHaveValue(/internal|inside/i)
  await expect(page.getByRole('button', { name: 'Remove Internals' })).toBeVisible()
  expect(sent).toEqual([])

  await add.click()
  await field.fill('Piston')
  await field.press('Enter')
  await expect(item(page, 'Piston')).toBeVisible()
  await saveVersion(page, 2, 'Single cylinder')
  await page.getByRole('button', { name: 'Back to Car' }).click()
  await expect(item(page, 'Engine')).toBeVisible()
  await expect(item(page, 'Piston')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open pinned version · Engine v1' })).toBeVisible()
  await componentAction(page, /^Open project/, 'Engine')
  await expect(item(page, 'Piston')).toBeVisible()
  await expect(item(page, 'Engine')).toHaveCount(0)
  const { workspace } = await state(request)
  const engine = workspace.projects.find((p) => p.name === 'Engine')!
  expect(engine.versions[0].boards[0]).toMatchObject({ blocks: [], edges: [] })
  expect(engine.versions[1].boards[0].blocks.map((block) => block.title)).toEqual(['Piston'])
  expect(sent).toEqual([])
})

test('replacing and unlinking a project leaves saved OS versions navigable and protected', async ({
  page,
  request,
}) => {
  await openWorkspace(page)
  await createKernel(page)
  await back(page).click()
  await saveVersion(page, 4, 'Original core')

  const switcher = page.getByRole('button', { name: /^Switch project/ })
  await switcher.click()
  await page.getByRole('menuitem', { name: 'New project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Hybrid core')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await saved(page)
  await switcher.click()
  await page.getByRole('menuitem', { name: 'Orbit OS' }).click()
  const project = dialog.getByRole('combobox', { name: 'Project' })
  await componentAction(page, /^Change project or version/)
  await project.selectOption({ label: 'Hybrid core' })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v1')
  const before = await state(request)
  expect(before.workspace.projects.find((p) => p.name === 'Hybrid core')!.versions).toHaveLength(0)

  await componentAction(page, /^Change project or version/)
  await project.selectOption({ label: 'Hybrid core' })
  await dialog.getByRole('button', { name: 'Save v1 and link' }).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Hybrid core v1')
  await saveVersion(page, 5, 'Try hybrid')
  await componentAction(page, /^Change project or version/)
  await dialog.getByRole('button', { name: 'Unlink' }).click()
  await expect(pin(page)).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Hybrid core v1')
  await page.keyboard.press('Control+Shift+z')
  await expect(pin(page)).toHaveCount(0)

  await componentAction(page, /^Link existing project/)
  await project.selectOption({ label: 'Microkernel' })
  await dialog.getByRole('button', { name: 'Link project' }).click()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v1')
  await saved(page)
  const { workspace } = await state(request)
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  const hybrid = workspace.projects.find((p) => p.name === 'Hybrid core')!
  expect(hybrid.versions).toHaveLength(1)
  expect(kernelLink(os.versions[3].boards)).toEqual(kernelLink(os.boards))
  expect(kernelLink(os.versions[4].boards)).toMatchObject({
    projectId: hybrid.id,
    versionId: hybrid.versions[0].id,
  })

  await switcher.click()
  await page.getByRole('menuitem', { name: 'Hybrid core' }).click()
  await page.getByRole('button', { name: 'Show navigation' }).click()
  await page
    .getByRole('complementary', { name: 'Project navigation' })
    .getByRole('button', { name: /^Switch project/ })
    .click()
  await page.getByRole('menuitem', { name: 'Delete project' }).click()
  await expect(dialog).toContainText('Orbit OS')
  await expect(dialog).toContainText('v5 · Try hybrid')
  await expect(dialog.getByRole('button', { name: 'Delete project' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Hybrid core')
})

test('a duplicated component keeps its pin but cannot be pasted into its own project', async ({
  page,
  request,
}) => {
  await seedLinkedKernel(request)
  await openWorkspace(page)
  expect((await new AxeBuilder({ page }).include('[data-node="kernel"]').analyze()).violations).toEqual([])
  await item(page, 'Microkernel').click()
  await page.keyboard.press('Control+c')
  await page.keyboard.press('Control+d')
  const badges = page.getByRole('button', { name: 'Open pinned version · Microkernel v1' })
  await expect(badges).toHaveCount(2)
  await saved(page)
  const { workspace } = await state(request)
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  const copies = os.boards[0].blocks.filter((b) => b.title === 'Microkernel')
  expect(copies.map((b) => b.projectLink)).toEqual([kernelLink(os.boards), kernelLink(os.boards)])
  await page.keyboard.press('Control+z')
  await expect(badges).toHaveCount(1)
  await componentAction(page, /^Open project/)
  await item(page, 'Trap handler').click()
  await page.keyboard.press('Control+v')
  await expect(page.getByRole('status').filter({ hasText: 'cannot link to its own project' })).toBeVisible()
  await expect(badges).toHaveCount(0)
  await expect(item(page, 'Microkernel')).toHaveCount(0)
  await expect(item(page, 'Trap handler')).toHaveCount(1)
})

test('a second window linking a component blocks a stale project creation', async ({ page, request }) => {
  await seedLinkedKernel(request)
  await openWorkspace(page, 'split')
  const other = await page.context().newPage()
  await openWorkspace(other, 'split')
  await componentAction(page, /^Open as project/, 'Shell')
  const create = page.getByRole('dialog').getByRole('button', { name: 'Create and open' })
  await expect(create).toBeEnabled()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  await componentAction(other, /^Link existing project/, 'Shell')
  await other.getByRole('dialog').getByRole('button', { name: 'Link project' }).click()
  await saved(other)
  await expect(page.locator('[data-project-pin="shell"]')).toHaveCount(1)
  await expect(create).toBeDisabled()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('changed in another window')
  const { workspace } = await state(request)
  expect(workspace.projects).toHaveLength(2)
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  expect(os.boards[0].blocks.find((n) => n.id === 'shell')!.projectLink).toEqual(kernelLink(os.boards))
})

test('restoring a removed component brings back its exact link without rewriting its project', async ({
  page,
  request,
}) => {
  await seedLinkedKernel(request)
  await openWorkspace(page, 'split')
  await saveVersion(page, 4, 'Kernel included')
  const before = await state(request)
  const child = before.workspace.projects.find((p) => p.name === 'Microkernel')!
  await item(page, 'Microkernel').click()
  await page.keyboard.press('Delete')
  await expect(pin(page)).toHaveCount(0)
  await page.getByRole('button', { name: /^View version history/ }).click()
  const panel = page.getByRole('complementary', { name: 'Project navigation' })
  await panel.getByRole('button', { name: /Kernel included/ }).click()
  await panel.getByRole('button', { name: 'Restore v4' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Restore v4' }).click()
  await saved(page)
  await page.reload()
  await expect(pin(page)).toHaveAccessibleName('Open pinned version · Microkernel v1')
  const { workspace } = await state(request)
  const os = workspace.projects.find((p) => p.name === 'Orbit OS')!
  expect(kernelLink(os.boards)).toEqual(kernelLink(os.versions[3].boards))
  expect(workspace.projects.find((p) => p.id === child.id)).toEqual(child)
  expect(os.versions[4].name).toBe('Before restoring v4')
  expect(os.versions[4].boards[0].blocks.some((b) => b.id === 'kernel')).toBe(false)
})

test('the subproject overview separates new releases from pins and traces saved parent usage', async ({
  page,
  request,
}) => {
  await seedLinkedKernel(request)
  await openWorkspace(page, 'split')
  await saveVersion(page, 4, 'Stable core')
  await componentAction(page, /^Open project/)
  await rename(page, 'IPC', 'Experimental IPC')
  await saveVersion(page, 2, 'Alternative protocol')
  await back(page).click()
  const overview = page.getByRole('dialog', { name: 'Subprojects' })
  const showOverview = async () => {
    await page.getByRole('button', { name: 'Workspace actions' }).click()
    await page.getByRole('menuitem', { name: 'Subprojects' }).click()
  }
  await showOverview()
  const pinned = overview.getByRole('button', { name: 'Open pinned version · Microkernel v1' })
  await expect(pinned).toContainText('v2 available')
  await expect(overview.getByRole('button', { name: /Change project or version/ })).toBeEnabled()
  expect.soft((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  await pinned.click()
  await expect(item(page, 'IPC')).toBeVisible()
  await expect(item(page, 'Microkernel')).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Subproject navigation' })
    .getByRole('button', { name: /Microkernel/ })
    .click()
  await expect(overview.getByRole('heading', { name: 'Used by' })).toBeVisible()
  await overview.getByText('Used in saved designs (1)').click()
  const historical = overview.getByRole('button', { name: /Orbit OS v4 · Stable core/ })
  await expect(historical).toContainText('Uses v1')
  await historical.click()
  await expect(item(page, 'Microkernel')).toHaveAttribute('aria-pressed', 'true')
  await expect(
    page.getByRole('group', { name: 'Design versions' }).getByRole('button', { name: /Stable core/ }),
  ).toHaveAttribute('aria-current', 'true')
  await showOverview()
  await expect(pinned).toBeVisible()
  await expect(pinned).not.toContainText('v2 available')
  await expect(overview.getByRole('button', { name: /Change project or version/ })).toHaveCount(0)
  await overview.getByRole('button', { name: 'Open project · Microkernel' }).click()
  await expect(item(page, 'Experimental IPC')).toBeVisible()
  await expect(back(page)).toHaveAccessibleName('Back to Orbit OS v4')
  await expect(page.getByRole('button', { name: 'Use v2 in Orbit OS' })).toHaveCount(0)
})

test.describe('touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('a component can become a project without a mouse or copying its detail canvas', async ({
    page,
    request,
  }) => {
    await openWorkspace(page)
    // At phone scale the decision button covers the lower half of the card. Tap its title.
    await item(page, 'Microkernel').tap({ position: { x: 64, y: 16 } })
    await page.getByRole('button', { name: 'Selection actions' }).tap()
    await page.getByRole('menuitem', { name: /^Open as project/ }).tap()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: 'Project name' }).fill('Kernel lab')
    await dialog.getByRole('checkbox', { name: /IPC flow/ }).uncheck()
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await dialog.getByRole('button', { name: 'Create and open' }).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kernel lab / Internals')
    await expect(item(page, 'IPC')).toBeInViewport()
    await expect(item(page, 'Microkernel')).toHaveCount(0)
    await saved(page)
    const { workspace } = await state(request)
    const kernel = workspace.projects.find((p) => p.name === 'Kernel lab')!
    expect(kernel.boards).toHaveLength(1)
    expect(kernel.boards[0].blocks.some((b) => b.linkedBoardId)).toBe(false)
    await back(page).tap()
    await expect(pin(page)).toHaveAccessibleName('Open pinned version · Kernel lab v1')
    await pin(page).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kernel lab / Internals')
    await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toHaveCount(0)
    await back(page).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Orbit OS / System overview')
  })
})
