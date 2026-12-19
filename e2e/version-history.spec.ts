import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext } from '@playwright/test'
import type { Workspace } from '../src/lib/model'
import { expect, openWorkspace, test } from './support/workspace'

async function addSnapshots(request: APIRequestContext) {
  const headers = { 'X-Strata': '1' }
  const state = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await state.json()) as { workspace: Workspace; revision: number }
  const project = workspace.projects[0]
  for (let i = 4; i <= 30; i++) {
    const boards = structuredClone(project.boards)
    boards[0].blocks.find((b) => b.id === 'kernel')!.title = 'Kernel build ' + i
    project.versions.push({
      id: 'v' + i,
      parentId: 'v' + (i - 1),
      name: 'Scheduling policy ' + i,
      note: i === 30 ? 'Bound the time slice for input processing. '.repeat(120) : 'Check latency at load.',
      createdAt: Date.now() + i,
      boards,
    })
  }
  const reply = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'history-seed' },
  })
  expect(reply.ok()).toBe(true)
}

test('a long version list keeps the selected snapshot and its comparison together', async ({
  page,
  request,
}) => {
  await addSnapshots(request)
  await openWorkspace(page, 'split')
  const history = page.getByRole('button', { name: /^View version history/ })
  await history.press('Enter')
  const snapshots = page.getByRole('group', { name: 'Design versions' })
  const preview = page.getByRole('region', { name: 'Version comparison' })
  const compare = preview.getByRole('combobox', { name: 'Compare with' })
  const newest = snapshots.getByRole('button', { name: /Scheduling policy 30/ })
  const oldest = snapshots.getByRole('button', { name: /First sketch/ })
  const working = snapshots.getByRole('button', { name: /Working copy/ })
  await expect(working).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(compare).toBeInViewport({ ratio: 0.99 })
  await expect(compare).toHaveValue('')
  await compare.selectOption('v29')
  await expect(preview.getByRole('button', { name: /Kernel build 30/ })).toBeInViewport({ ratio: 0.99 })
  await expect(newest).toHaveAttribute('aria-current', 'true')
  await newest.press('Tab')
  await expect(compare).toBeFocused()
  await compare.press('Shift+Tab')
  await expect(newest).toBeFocused()
  await newest.press('End')
  await expect(oldest).toBeFocused()
  await expect(oldest).toHaveAttribute('aria-current', 'true')
  await expect(oldest).toBeInViewport({ ratio: 0.99 })
  await expect(compare).toHaveValue('')
  await oldest.press('ArrowUp')
  const second = snapshots.getByRole('button', { name: /Memory isolation/ })
  await expect(second).toBeFocused()
  await expect(compare).toHaveValue('')
  await second.press('Home')
  await expect(working).toBeFocused()
  await expect(working).toBeInViewport({ ratio: 0.99 })
  await expect(preview).toHaveCount(0)
  await working.press('ArrowDown')
  await expect(newest).toBeFocused()
  await expect(compare).toHaveValue('')
  await preview.getByText('Notes for v30').click()
  await expect(preview.getByText(/Bound the time slice/)).toBeVisible()
  await preview.getByText('Notes for v30').click()
  const { violations } = await new AxeBuilder({ page }).include('aside.left').analyze()
  expect(violations).toEqual([])
  await compare.press('Shift+Tab')
  await expect(newest).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(history).toBeFocused()
})

test('the phone drawer reveals an older version selected from the full list', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await addSnapshots(request)
  await openWorkspace(page)
  await page.getByRole('button', { name: 'Show navigation' }).click()
  await page.getByRole('button', { name: 'Version history', exact: true }).click()
  const selected = page.getByRole('button', { name: /Scheduling policy 9 / })
  await selected.click()
  await expect(selected).toBeInViewport({ ratio: 0.99 })
  const preview = page.getByRole('region', { name: 'Version comparison' })
  await expect(preview.getByRole('combobox', { name: 'Compare with' })).toBeInViewport({ ratio: 0.99 })
  await preview.getByRole('combobox').selectOption('v8')
  await page.getByRole('button', { name: /^Show changes/ }).click()
  const change = preview.getByRole('button', { name: /Kernel build 9/ })
  await expect(change).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(selected).toBeInViewport({ ratio: 0.99 })
  await expect(change).toBeInViewport({ ratio: 0.99 })
  await change.click()
  await expect(page.getByRole('complementary', { name: 'Project navigation' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Kernel build 9', exact: true })).toBeInViewport()
})
