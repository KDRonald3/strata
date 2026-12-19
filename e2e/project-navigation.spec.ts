import type { APIRequestContext, Page } from '@playwright/test'
import { componentAt, linkedComponents, projectPin } from '../src/lib/component-projects'
import { blankProject } from '../src/lib/example'
import type { Project } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }

async function state(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  return (await response.json()) as WorkspaceData
}

function snapshot(p: Project, name: string) {
  const id = 'v' + (p.versions.length + 1)
  p.versions.push({
    id,
    name,
    parentId: p.baseVersionId,
    boards: structuredClone(p.boards),
    createdAt: Date.now(),
    note: '',
  })
  p.baseVersionId = id
}

async function seed(request: APIRequestContext, twice = false) {
  const { workspace, revision } = await state(request)
  const os = workspace.projects[0]
  const kernel = componentAt(os.boards, { boardId: 'system', blockId: 'kernel' })!
  const core = blankProject('Microkernel')
  const scheduler = blankProject('Scheduler')
  const queue = blankProject('Run queue')
  const alternative = blankProject('Hybrid core')
  snapshot(alternative, 'Hybrid design')
  snapshot(queue, 'Queue layout')
  for (const [parent, child] of [
    [scheduler, queue],
    [core, scheduler],
  ]) {
    parent.boards[0].blocks.push({
      ...kernel,
      x: 0,
      y: 0,
      title: child.name,
      linkedBoardId: undefined,
      projectLink: projectPin(child, 'v1'),
    })
    snapshot(parent, parent.name + ' baseline')
  }
  core.boards[0].title = 'Kernel plan'
  snapshot(core, 'Low latency')
  core.boards[0].blocks[0].body = 'Add a preemption boundary.'
  snapshot(core, 'Preemption')
  kernel.projectLink = projectPin(core, 'v1')
  // Both placements have the same component name, but different canvases and pins.
  if (twice) componentAt(os.boards, { boardId: 'ipc', blockId: 'gate' })!.projectLink = projectPin(core, 'v2')
  snapshot(os, 'Stable release')
  workspace.projects.push(core, scheduler, queue, alternative)
  await expect(
    await request.post('/api/save', {
      headers,
      data: { workspace, revision, client: 'navigation-seed' },
    }),
  ).toBeOK()
}

const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const trail = (page: Page) => page.getByRole('navigation', { name: 'Subproject navigation' })
const pin = (page: Page, project: string, n: number) =>
  page.getByRole('button', { name: 'Open pinned version · ' + project + ' v' + n, exact: true })
const useThird = (page: Page) => trail(page).getByRole('button', { name: 'Use v3 in Orbit OS' })

async function switchTo(page: Page, name: string) {
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Switch project/ })
    .click()
  await page
    .getByRole('menu', { name: 'Switch project' })
    .getByRole('menuitem', { name, exact: true })
    .click()
}

async function changeKernel(page: Page) {
  await page
    .getByRole('region', { name: 'Architecture editor' })
    .getByRole('button', { name: 'Microkernel', exact: true })
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Change project or version/ }).click()
  return page.getByRole('dialog', { name: 'Change project or version' })
}

test('using a new release chooses one placement across canvases and leaves every other pin intact', async ({
  page,
  request,
}) => {
  await seed(request, true)
  await openWorkspace(page, 'split')
  await switchTo(page, 'Microkernel')
  await expect(trail(page)).toContainText('2 links')
  await useThird(page).click()
  const menu = page.getByRole('menu', { name: 'Use v3 in Orbit OS' })
  await expect(menu).not.toContainText('Opened here')
  await expect(menu.getByRole('menuitem').first()).toHaveAccessibleName(
    'Microkernel System overview · Uses v1',
  )
  await expect(menu.getByRole('menuitem', { name: /Microkernel.*System overview.*Uses v1/ })).toBeEnabled()
  await menu.getByRole('menuitem', { name: /Microkernel.*IPC flow.*Uses v2/ }).click()
  await expect(heading(page)).toHaveText('Orbit OS / IPC flow')
  await expect(pin(page, 'Microkernel', 3)).toBeVisible()
  await saved(page)
  const os = (await state(request)).workspace.projects[0]
  expect(linkedComponents(os.boards).map(({ link }) => link.versionNumber)).toEqual([1, 3])
  expect(linkedComponents(os.versions[3].boards).map(({ link }) => link.versionNumber)).toEqual([1, 2])

  await switchTo(page, 'Microkernel')
  await useThird(page).press('Enter')
  await expect(menu.getByRole('menuitem', { name: /IPC flow.*Uses v3/ })).toBeDisabled()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: /System overview.*Uses v1/ })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(heading(page)).toHaveText('Orbit OS / System overview')
  await expect(pin(page, 'Microkernel', 3)).toBeVisible()
  await saved(page)
  await page.keyboard.press('Control+z')
  await expect(pin(page, 'Microkernel', 1)).toBeVisible()
  await saved(page)
  const parent = (await state(request)).workspace.projects[0]
  expect(linkedComponents(parent.boards).map(({ link }) => link.versionNumber)).toEqual([1, 3])
})

test('identical duplicated links show their position and identify the component that opened the project', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page)
  await page.getByRole('button', { name: 'Microkernel', exact: true }).click()
  await page.keyboard.press('Control+d')
  await expect(pin(page, 'Microkernel', 1)).toHaveCount(2)
  await saved(page)
  // Duplicate leaves the copy selected. Use its own menu even though it overlaps the original.
  await page.getByRole('button', { name: 'Selection actions' }).click()
  await page.getByRole('menuitem', { name: 'Open project', exact: true }).click()
  await useThird(page).click()
  const menu = page.getByRole('menu', { name: 'Use v3 in Orbit OS' })
  const original = menu.getByRole('menuitem', { name: /Upper left · Microkernel/ })
  const copy = menu.getByRole('menuitem', { name: /Lower right · Microkernel/ })
  await expect(original).not.toContainText('Opened here')
  await expect(copy).toContainText('Opened here')
  await expect(menu.getByText('Opened here', { exact: false })).toHaveCount(1)
  await original.click()
  await expect(heading(page)).toHaveText('Orbit OS / System overview')
  await saved(page)
  const parent = (await state(request)).workspace.projects[0]
  expect(linkedComponents(parent.boards).map(({ link }) => link.versionNumber)).toEqual([3, 1])
  expect(
    componentAt(parent.boards, { boardId: 'system', blockId: 'kernel' })!.projectLink?.versionNumber,
  ).toBe(3)
})

test('three identical placements retain distinct labels even when two are stacked', async ({
  page,
  request,
}) => {
  await seed(request)
  const { workspace, revision } = await state(request)
  const board = workspace.projects[0].boards[0]
  const first = board.blocks.find((block) => block.id === 'kernel')!
  board.blocks.push({ ...first, id: 'stacked' }, { ...first, id: 'farther', x: 721, y: 441 })
  await expect(
    await request.post('/api/save', {
      headers,
      data: { workspace, revision, client: 'stacked-placements' },
    }),
  ).toBeOK()
  await openWorkspace(page)
  await switchTo(page, 'Microkernel')
  await useThird(page).click()
  const menu = page.getByRole('menu', { name: 'Use v3 in Orbit OS' })
  await expect(menu.getByRole('menuitem')).toHaveCount(3)
  await expect(menu.getByRole('menuitem', { name: /1 of 3/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /3 of 3.*X 721, Y 441/ })).toBeVisible()
  await menu.getByRole('menuitem', { name: /2 of 3/ }).click()
  await saved(page)
  const parent = (await state(request)).workspace.projects[0]
  expect(linkedComponents(parent.boards).map(({ link }) => link.versionNumber)).toEqual([1, 3, 1])
})

test('a stale child tab cannot advance a repinned parent and a reload keeps each tab on its own project', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page)
  const other = await page.context().newPage()
  await openWorkspace(other)
  await switchTo(page, 'Microkernel')
  await expect(useThird(page)).toBeVisible()
  const dialog = await changeKernel(other)
  await dialog.getByRole('radio', { name: /v2 · Low latency/ }).check()
  await dialog.getByRole('button', { name: 'Update link' }).click()
  await saved(other)
  await expect(trail(page)).toContainText('Uses v2')
  await expect(useThird(page)).toHaveCount(0)
  await switchTo(other, 'Hybrid core')
  await expect(heading(other)).toHaveText('Hybrid core / System overview')
  await page.reload()
  await expect(heading(page)).toHaveText('Microkernel / Kernel plan')
  await expect(trail(page)).toContainText('Uses v2')
  await expect(useThird(page)).toHaveCount(0)
  await other.reload()
  await expect(heading(other)).toHaveText('Hybrid core / System overview')

  await trail(page).getByRole('button', { name: 'Back to Orbit OS' }).click()
  await expect(pin(page, 'Microkernel', 2)).toBeVisible()
  await switchTo(page, 'Microkernel')
  await expect(useThird(page)).toBeVisible()
  await switchTo(other, 'Orbit OS')
  const replace = await changeKernel(other)
  await replace.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'Hybrid core' })
  await replace.getByRole('button', { name: 'Update link' }).click()
  await saved(other)
  await expect(pin(other, 'Hybrid core', 1)).toBeVisible()
  await expect(trail(page)).toHaveCount(0)
  await expect(heading(page)).toHaveText('Microkernel / Kernel plan')
  await expect(page.getByRole('button', { name: /^Switch project/ })).not.toHaveAccessibleDescription(
    /Subproject/,
  )
  const os = (await state(request)).workspace.projects[0]
  expect(linkedComponents(os.boards)[0].link.projectName).toBe('Hybrid core')
  expect(linkedComponents(os.versions[3].boards)[0].link.projectName).toBe('Microkernel')
})

test('jumping up a four-level historical trail restores the chosen release and comparison', async ({
  page,
  request,
}) => {
  await seed(request)
  const before = await state(request)
  await openWorkspace(page)
  await page.getByRole('button', { name: /^View version history/ }).click()
  const stable = page.getByRole('button', { name: /v4 Stable release/ })
  await stable.click()
  const compare = page.getByRole('combobox', { name: 'Compare with' })
  await compare.selectOption('v2')
  await pin(page, 'Microkernel', 1).click()
  await expect(compare).toHaveValue('')
  await pin(page, 'Scheduler', 1).click()
  await expect(compare).toHaveValue('')
  await compare.selectOption('draft')
  await pin(page, 'Run queue', 1).click()
  await expect(compare).toHaveValue('')
  await expect(heading(page)).toHaveText('Run queue / System overview')
  await page.reload()
  await expect(compare).toHaveValue('')
  await expect(trail(page).getByRole('button', { name: 'Back to Scheduler v1' })).toBeVisible()
  await trail(page).getByRole('button', { name: 'Back to Scheduler v1' }).click()
  await expect(compare).toHaveValue('draft')
  await pin(page, 'Run queue', 1).click()
  await trail(page).getByRole('button', { name: 'Go to Microkernel v1' }).click()
  await expect(heading(page)).toHaveText('Microkernel / System overview')
  await expect(compare).toHaveValue('')
  await expect(trail(page).getByRole('button', { name: 'Back to Orbit OS v4' })).toBeVisible()
  await expect(trail(page).getByRole('button', { name: /^Use v/ })).toHaveCount(0)
  await pin(page, 'Scheduler', 1).click()
  await pin(page, 'Run queue', 1).click()
  await trail(page).getByRole('button', { name: 'All parent projects' }).click()
  await page.getByRole('menuitem', { name: 'Orbit OS v4', exact: true }).click()
  await expect(stable).toHaveAttribute('aria-current', 'true')
  await expect(compare).toHaveValue('v2')
  await expect(pin(page, 'Microkernel', 1)).toBeVisible()
  await expect(trail(page)).toHaveCount(0)
  expect((await state(request)).revision).toEqual(before.revision)
})

test.describe('touch', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })
  test('a saved kernel version can be applied to a different component on a phone', async ({
    page,
    request,
  }) => {
    await seed(request, true)
    await openWorkspace(page)
    await pin(page, 'Microkernel', 1).tap()
    const use = trail(page).getByRole('button', { name: 'Use v1 in Orbit OS' })
    await expect(use).toBeInViewport({ ratio: 0.99 })
    expect(await trail(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await use.tap()
    const menu = page.getByRole('menu', { name: 'Use v1 in Orbit OS' })
    await expect(menu).toBeInViewport({ ratio: 0.99 })
    await expect(menu.getByRole('menuitem', { name: /System overview/ })).toBeDisabled()
    await menu.getByRole('menuitem', { name: /IPC flow/ }).tap()
    await expect(heading(page)).toHaveText('Orbit OS / IPC flow')
    await expect(pin(page, 'Microkernel', 1)).toBeVisible()
    await saved(page)
    const parent = (await state(request)).workspace.projects[0]
    expect(linkedComponents(parent.boards).map(({ link }) => link.versionNumber)).toEqual([1, 1])
  })
})
