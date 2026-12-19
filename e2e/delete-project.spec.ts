import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { projectPin } from '../src/lib/component-projects'
import { blankProject } from '../src/lib/example'
import type { Project } from '../src/lib/model'
import { partSketch } from '../src/lib/part-sketch'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const heading = (page: Page) => page.getByRole('heading', { level: 1 })

async function state(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  return (await response.json()) as WorkspaceData
}

async function save(request: APIRequestContext, { workspace, revision }: WorkspaceData) {
  const response = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'delete-seed' },
  })
  await expect(response).toBeOK()
}

async function seedSeparateProjects(request: APIRequestContext) {
  const data = await state(request)
  data.workspace.projects.push(blankProject('Storage lab'))
  await save(request, data)
  return state(request)
}

function snapshot(project: Project, name: string) {
  const id = 'v' + (project.versions.length + 1)
  project.versions.push({
    id,
    parentId: project.baseVersionId,
    name,
    note: '',
    createdAt: Date.now(),
    boards: structuredClone(project.boards),
  })
  project.baseVersionId = id
}

async function seedLinkedProject(request: APIRequestContext, savedOnly: boolean) {
  const data = await state(request)
  const os = data.workspace.projects[0]
  const child = blankProject('Kernel lab')
  const parts = partSketch('Interrupt handler', child.boards[0].id)
  child.boards = [parts]
  snapshot(child, 'First internals')
  snapshot(os, 'Stable release')
  // Everything here, including the original flow and version history, must survive.
  const expected = structuredClone(data.workspace)
  const version = os.versions.at(-1)!.boards[0]
  for (const board of savedOnly ? [version] : [version, os.boards[0]]) {
    board.blocks.find((b) => b.id === 'kernel')!.projectLink = projectPin(child, 'v1')
    board.edges.find((e) => e.id === 'kernel-devices')!.fromPart = [
      { boardId: parts.id, blockId: parts.blocks[0].id, title: 'Interrupt handler' },
    ]
  }
  data.workspace.projects.push(child)
  await save(request, data)
  return expected
}

async function projectAction(page: Page, name: string, root = page.getByRole('main')) {
  await root.getByRole('button', { name: /^Switch project/ }).click()
  await page
    .getByRole('menu', { name: 'Switch project' })
    .getByRole('menuitem', { name, exact: true })
    .click()
}

async function confirmation(page: Page, project: string) {
  const dialog = page.getByRole('dialog', { name: 'Delete project?', exact: true })
  await expect(dialog).toContainText(project)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(button(dialog, 'Cancel')).toBeVisible()
  await expect(button(dialog, 'Delete project')).toBeEnabled()
  return dialog
}

async function confirm(page: Page, dialog: Locator) {
  const deleted = page.waitForResponse('**/api/project/delete')
  await button(dialog, 'Delete project').click()
  const response = await deleted
  expect(response.ok(), await response.text()).toBe(true)
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

for (const savedOnly of [false, true]) {
  const links = savedOnly ? 'only a saved pin' : 'working and saved pins'
  test(
    'deleting a project with ' + links + ' keeps parent cards, flows and history',
    async ({ page, request }) => {
      const expected = await seedLinkedProject(request, savedOnly)
      const before = await state(request)
      await openWorkspace(page)
      const pin = page.locator('[data-project-pin="kernel"]')
      await expect(pin).toHaveCount(savedOnly ? 0 : 1)
      await projectAction(page, 'Kernel lab')
      await expect(heading(page)).toContainText('Kernel lab')
      await projectAction(page, 'Delete project')
      const dialog = await confirmation(page, 'Kernel lab')
      await expect(dialog).toContainText('Orbit OS')
      await expect(dialog).toContainText(/v4.*Stable release/)
      await expect(dialog).toContainText(savedOnly ? /1 flow endpoint/ : /2 flow endpoints/)
      await expect(dialog).toContainText(/unlink.*saved versions/i)
      await button(dialog, 'Cancel').click()
      await expect(dialog).toHaveCount(0)
      await expect(heading(page)).toContainText('Kernel lab')
      const cancelled = await state(request)
      expect(cancelled.revision).toBe(before.revision)
      expect(cancelled.workspace).toEqual(before.workspace)

      if (savedOnly) await projectAction(page, 'Delete project')
      else {
        await projectAction(page, 'Project settings')
        await button(page.getByRole('dialog', { name: 'Project settings' }), 'Delete project').click()
      }
      await confirm(page, await confirmation(page, 'Kernel lab'))
      await expect(heading(page)).toContainText('Orbit OS')
      await expect(pin).toHaveCount(0)
      const result = await state(request)
      expect(result.revision).toBe(before.revision + 1)
      expect(result.workspace).toEqual(expected)
      await page.reload()
      await expect(heading(page)).toContainText('Orbit OS')
      await expect(
        button(page.getByRole('region', { name: 'Architecture editor' }), 'Microkernel'),
      ).toBeVisible()
      await expect(pin).toHaveCount(0)
      expect((await state(request)).workspace).toEqual(expected)
    },
  )
}

test('deleting a busy project stops its run and removes its queued follow-up in one confirmation', async ({
  page,
  request,
}) => {
  const { workspace } = await seedSeparateProjects(request)
  const [{ id: projectId }, survivor] = workspace.projects
  const target = {
    environmentLabel: 'Demo Laptop',
    projectId: 'orbit',
    projectTitle: 'Orbit OS',
    runtimeMode: 'approval-required',
    model: 'codex-demo',
    instanceId: 'demo',
  }
  await expect(await request.post('/api/t3/target', { headers, data: { projectId, target } })).toBeOK()
  await openWorkspace(page, 'split')
  await expect(button(page, 'Demo Laptop · Orbit OS')).toBeVisible()
  const input = page.getByRole('textbox', { name: 'Design instruction' })
  await input.fill('Wait for guidance before scheduling work.')
  await button(page, 'Send message').click()
  await expect(button(page, 'Stop agent')).toBeVisible()
  const followUp = 'Review the driver next.'
  await input.fill(followUp)
  await button(page, 'Queue').click()
  await expect(page.getByRole('group', { name: 'Queued messages' })).toContainText(followUp)
  await projectAction(page, 'Delete project')
  const dialog = await confirmation(page, 'Orbit OS')
  await expect(dialog).toContainText(/1 running agent/i)
  await expect(dialog).toContainText(/1 queued message/i)
  await confirm(page, dialog)
  await expect(heading(page)).toContainText('Storage lab')
  await page.reload()
  await expect(heading(page)).toContainText('Storage lab')
  const result = await state(request)
  expect(result.workspace.projects).toEqual([survivor])
  expect(result.connections[projectId]).toBeUndefined()
  expect(result.jobs).toEqual([])
  expect(result.queue ?? []).toEqual([])
})

test('a missing deletion response is reconciled without automatically repeating the request', async ({
  page,
  request,
}) => {
  const before = await seedSeparateProjects(request)
  await openWorkspace(page)
  await projectAction(page, 'Delete project')
  const dialog = await confirmation(page, 'Orbit OS')
  await expect(dialog).toContainText(/not linked|no other project links/i)
  let attempts = 0
  await page.route('**/api/project/delete', async (route) => {
    // Drop the first request before delivery. On the user's retry, lose only
    // the response after the server has committed the deletion.
    if (++attempts === 2) await route.fetch()
    await route.abort()
  })
  await button(dialog, 'Delete project').click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  expect(attempts).toBe(1)
  const failed = await state(request)
  expect(failed.revision).toBe(before.revision)
  expect(failed.workspace).toEqual(before.workspace)
  await button(dialog, 'Delete project').click()
  await expect(dialog).toHaveCount(0)
  await expect(heading(page)).toContainText('Storage lab')
  expect(attempts).toBe(2)
  const result = await state(request)
  expect(result.revision).toBe(before.revision + 1)
  expect(result.workspace.projects).toEqual([before.workspace.projects[1]])
})

test('the phone sidebar can delete the last project and opens a fresh, empty workspace', async ({
  page,
  request,
}) => {
  const before = await state(request)
  await page.setViewportSize({ width: 360, height: 640 })
  await openWorkspace(page)
  await button(page, 'Show navigation').click()
  await projectAction(page, 'Delete project', page.getByRole('complementary', { name: 'Project navigation' }))
  const dialog = await confirmation(page, 'Orbit OS')
  await expect(dialog).toContainText(/blank|empty|untitled project/i)
  await expect(button(dialog, 'Cancel')).toBeInViewport()
  await expect(button(dialog, 'Delete project')).toBeInViewport()
  await confirm(page, dialog)
  await expect(heading(page)).toContainText('Untitled project')
  await page.reload()
  await expect(heading(page)).toContainText('Untitled project')
  const { workspace, revision } = await state(request)
  expect(revision).toBe(before.revision + 1)
  expect(workspace.projects).toHaveLength(1)
  const fresh = workspace.projects[0]
  expect(fresh.id).not.toBe(before.workspace.projects[0].id)
  expect(fresh).toMatchObject({
    name: 'Untitled project',
    boards: [{ blocks: [], edges: [] }],
    versions: [],
    baseVersionId: null,
    threads: [{ messages: [] }],
  })
})
