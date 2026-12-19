import type { APIRequestContext } from '@playwright/test'
import { projectPin } from '../src/lib/component-projects'
import { blankProject } from '../src/lib/example'
import type { Workspace } from '../src/lib/model'
import { expect, openWorkspace, test } from './support/workspace'

// The working OS, each saved OS and the child's draft have different designs.
// Accidentally looking up a pin in the wrong snapshot must be observable.
async function seed(request: APIRequestContext) {
  const headers = { 'X-Strata': '1' }
  const response = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await response.json()) as { workspace: Workspace; revision: number }
  const parent = workspace.projects[0]
  const child = blankProject('Core')
  child.boards[0].title = 'Unreleased design'
  for (const name of ['First design', 'Buffered IPC', 'Direct IPC']) {
    const id = 'core-' + (child.versions.length + 1)
    child.versions.push({
      id,
      name,
      note: '',
      parentId: child.baseVersionId,
      createdAt: Date.now(),
      boards: [{ ...child.boards[0], title: name }],
    })
    child.baseVersionId = id
  }
  workspace.projects.push(child)
  const component = parent.boards[0].blocks.find((b) => b.id === 'kernel')!
  for (const n of [1, 3]) {
    component.projectLink = projectPin(child, 'core-' + n)
    const id = 'v' + (parent.versions.length + 1)
    parent.versions.push({
      id,
      parentId: parent.baseVersionId,
      name: 'Adopt core ' + n,
      note: '',
      createdAt: Date.now(),
      boards: structuredClone(parent.boards),
    })
    parent.baseVersionId = id
  }
  component.projectLink = projectPin(child, 'core-2')
  const result = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'project-link-history' },
  })
  expect(result.ok()).toBe(true)
}

test('tracing a component opens the pin from the chosen OS snapshot', async ({ page, request }) => {
  await seed(request)
  await openWorkspace(page)
  const editor = page.getByRole('region', { name: 'Architecture editor' })
  await editor.getByRole('button', { name: 'Microkernel', exact: true }).click()
  await page.keyboard.press('i')
  const context = page.getByRole('region', { name: 'Design context' })
  await expect(context.getByRole('button', { name: 'Open Core v2' })).toBeVisible()
  await context.getByRole('button', { name: 'v3', exact: true }).click()
  await expect(context.getByRole('button', { name: /^Open Core/ })).toHaveCount(0)
  await context.getByRole('button', { name: 'v4', exact: true }).click()
  await expect(context).toContainText('First design')
  await context.getByRole('button', { name: 'Open Core v1' }).click()
  await expect(page.getByRole('button', { name: 'Canvas menu' })).toHaveText('First design')
})

test('expanded fields open the selected pin independently of the comparison source', async ({
  page,
  request,
}) => {
  await seed(request)
  await openWorkspace(page, 'split')
  await page.getByRole('button', { name: /^View version history/ }).click()
  await page.getByRole('button', { name: /v5 Adopt core 3/ }).click()
  const comparison = page.getByRole('region', { name: 'Version comparison' })
  await comparison.getByRole('combobox').selectOption('v4')
  await comparison.getByRole('button', { name: 'Show changed fields' }).click()
  const fields = comparison.getByRole('group', { name: 'Changes to Microkernel' })
  await expect(fields).toContainText('Core v1 · First design')
  await expect(fields).toContainText('Core v3 · Direct IPC')
  await fields.getByRole('button', { name: 'Open Core v3' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Canvas menu' })).toHaveText('Direct IPC')
})
