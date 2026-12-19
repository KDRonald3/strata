import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext } from '@playwright/test'
import { projectPin } from '../src/lib/component-projects'
import { blankProject } from '../src/lib/example'
import type { Project, Workspace } from '../src/lib/model'
import { expect, openWorkspace, test } from './support/workspace'

const longName = 'Scheduler for independently replaceable system components and time-critical drivers'

function snapshot(project: Project) {
  const id = 'v' + (project.versions.length + 1)
  project.versions.push({
    id,
    parentId: project.baseVersionId,
    boards: structuredClone(project.boards),
    createdAt: Date.now(),
    name: 'Design ' + id,
    note: '',
  })
  project.baseVersionId = id
}

async function seed(request: APIRequestContext, many = false) {
  const headers = { 'X-Strata': '1' }
  const state = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision }: { workspace: Workspace; revision: number } = await state.json()
  const os = workspace.projects[0]
  const core = blankProject('Microkernel', 'blue')
  const timers = blankProject(longName, 'mint')
  const laptop = blankProject('Laptop OS', 'amber')
  const component = os.boards[0].blocks.find((b) => b.id === 'kernel')!
  snapshot(timers)
  core.boards[0].blocks.push({
    ...component,
    linkedBoardId: undefined,
    title: 'Scheduler',
    projectLink: projectPin(timers, 'v1'),
  })
  snapshot(core)
  snapshot(core)
  snapshot(core)
  component.projectLink = projectPin(core, 'v2')
  os.boards[0].blocks.find((b) => b.id === 'scheduler')!.projectLink = projectPin(core, 'v1')
  laptop.boards[0].blocks.push({
    ...component,
    linkedBoardId: undefined,
    projectLink: projectPin(core, 'v3'),
  })
  workspace.projects.push(core, timers, laptop, blankProject('Storage lab', 'slate'))
  if (many) for (let i = 0; i < 25; i++) workspace.projects.push(blankProject('Standalone project ' + i))
  const response = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'project-tree' },
  })
  await expect(response).toBeOK()
}

test('shared projects open from their selected parent and keep the path after reload', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page)
  const trigger = page.getByRole('button', { name: /^Switch project/ })
  const menu = page.getByRole('menu', { name: 'Switch project' })
  const core = menu.getByRole('menuitem', { name: 'Microkernel', exact: true })
  const timers = menu.getByRole('menuitem', { name: longName, exact: true })
  await trigger.click()
  await expect(core).toHaveCount(2)
  await expect(core.first()).toHaveAccessibleDescription(
    /Subproject of Orbit OS.*Shared by 2 projects.*v1, v2/,
  )
  await expect(core.last()).toHaveAccessibleDescription(/Subproject of Laptop OS.*v3/)
  await expect(timers).toHaveCount(1)
  await expect(timers).toHaveAccessibleDescription(/Subproject of Microkernel.*v1/)
  await expect(menu.getByRole('menuitem', { name: 'Storage lab' })).toBeVisible()
  const { violations } = await new AxeBuilder({ page }).include('.project-switcher').analyze()
  expect(violations).toEqual([])
  await core.last().click()
  await expect(trigger).toHaveAccessibleDescription('Subproject of Laptop OS')
  await page.reload()
  await expect(trigger).toHaveAccessibleDescription('Subproject of Laptop OS')
  await trigger.click()
  await expect(core.last()).toHaveAttribute('aria-current', 'page')
  await timers.click()
  await expect(trigger).toHaveAccessibleDescription('Subproject of Microkernel')
  await trigger.click()
  await expect(timers).toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Back to Microkernel', exact: true }).click()
  await expect(trigger).toHaveAccessibleDescription('Subproject of Laptop OS')
  await page.getByRole('button', { name: 'Back to Laptop OS', exact: true }).click()
  await expect(trigger).toHaveAccessibleName('Switch project · Laptop OS')
  await trigger.click()
  await menu.getByRole('menuitem', { name: 'Storage lab' }).click()
  await expect(trigger).toHaveAccessibleName('Switch project · Storage lab')
  await expect(trigger).not.toHaveAccessibleDescription(/Subproject/)
})

test('project branches collapse, expand and navigate from the keyboard', async ({ page, request }) => {
  await seed(request)
  await openWorkspace(page)
  const trigger = page.getByRole('button', { name: /^Switch project/ })
  await trigger.press('Enter')
  const menu = page.getByRole('menu', { name: 'Switch project' })
  const os = menu.getByRole('menuitem', { name: 'Orbit OS', exact: true })
  const core = menu.getByRole('menuitem', { name: 'Microkernel', exact: true })
  await page.keyboard.press('ArrowDown')
  await expect(os).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(core).toHaveCount(1)
  await page.keyboard.press('ArrowRight')
  await expect(core).toHaveCount(2)
  await page.keyboard.press('ArrowRight')
  await expect(core.first()).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(menu.getByRole('menuitem', { name: longName })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(core.first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await trigger.click()
  await trigger.click()
  await expect(menu).toHaveCount(0)
  await trigger.click()
  await page.mouse.click(1100, 120)
  await expect(menu).toHaveCount(0)
})

test('the sidebar keeps project actions and long subproject names in reach on small screens', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 360, height: 540 })
  await seed(request, true)
  await openWorkspace(page)
  const showNavigation = page.getByRole('button', { name: 'Show navigation' })
  await showNavigation.click()
  const trigger = page.getByRole('button', { name: /^Switch project/ })
  await trigger.click()
  const menu = page.getByRole('menu', { name: 'Switch project' })
  await expect(menu).toBeInViewport({ ratio: 0.99 })
  await expect(menu.getByRole('menuitem', { name: 'Delete project' })).toBeInViewport()
  const projects = menu.getByRole('group', { name: 'Projects and subprojects' })
  expect(await projects.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const last = projects.getByRole('menuitem', { name: 'Standalone project 24' })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
  await expect(menu.getByRole('menuitem', { name: 'New project' })).toBeInViewport()
  await projects.getByRole('menuitem', { name: longName }).click()
  await showNavigation.click()
  await expect(trigger).toContainText('Subproject of Microkernel')
  const { violations } = await new AxeBuilder({ page }).include('button.project-menu').analyze()
  expect(violations).toEqual([])
})
