import type { Page, Locator } from '@playwright/test'
import type { Workspace } from '../src/lib/model'
import { expect, openWorkspace, saved, test } from './support/workspace'

const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })
const editor = (page: Page) => page.getByRole('region', { name: 'Architecture editor' })
test('a first sketch is editable before it is sent, with the same canvas in both layouts', async ({
  page,
}) => {
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/run')) sent.push(r.url())
  })
  await openWorkspace(page, 'split')
  await button(page, /^Switch project/).click()
  await page.getByRole('menuitem', { name: 'New project' }).click()
  const name = page.getByRole('textbox', { name: 'Name' })
  await name.fill('Atlas OS')
  await name.press('Enter')
  await button(page, 'Sketch a first design').click()
  const text = page.getByRole('textbox', { name: 'Design instruction' })
  await expect(text).toHaveValue(/Sketch the architecture of Atlas OS on System overview/)
  const value = await text.inputValue()
  await text.fill(value + ' Keep drivers replaceable.')
  await expect(button(page, 'Remove System overview')).toBeVisible()
  await button(page, 'Use canvas mode').click()
  await expect(text).toHaveValue(/Keep drivers replaceable/)
  await saved(page)
  await page.reload()
  await expect(text).toHaveValue(/Keep drivers replaceable/)
  expect(sent).toEqual([])
})

test('arrange selected components by their connections in one reversible edit', async ({ page, request }) => {
  const headers = { 'x-strata': '1' }
  const read = async () =>
    (await (await request.post('/api/state', { headers, data: {} })).json()) as {
      workspace: Workspace
      revision: number
    }
  const { workspace, revision } = await read()
  const project = workspace.projects[0]
  const board = project.boards[0]
  const core = board.blocks.find((b) => b.id === 'kernel')!
  const names = ['Router', 'Shell', 'Service', 'Timer', 'Driver']
  board.blocks = names.map((title, i) => ({
    ...core,
    id: 'node' + i,
    title,
    x: 240 * (i % 3),
    y: 200 * Math.floor(i / 3),
    width: 210,
    height: 94,
  }))
  board.edges = [
    [1, 0],
    [2, 0],
    [0, 3],
    [0, 4],
  ].map(([a, b], i) => ({ id: 'edge' + i, from: 'node' + a, to: 'node' + b, label: '' }))
  await expect(
    await request.post('/api/save', { headers, data: { workspace, revision, client: 'fixture' } }),
  ).toBeOK()
  await openWorkspace(page, 'split')
  await button(editor(page), 'Router').click()
  await page.keyboard.press('Control+a')
  await button(editor(page), 'Arrange by connections').click()
  await saved(page)
  const result = (await read()).workspace.projects[0].boards[0]
  const [router, shell, service, timer, driver] = result.blocks
  expect(shell.y).toBeLessThan(router.y)
  expect(service.y).toEqual(shell.y)
  expect(timer.y).toBeGreaterThan(router.y)
  expect(driver.y).toEqual(timer.y)
  expect(result.edges).toEqual(board.edges)
  await page.keyboard.press('Control+z')
  await saved(page)
  expect((await read()).workspace.projects[0].boards[0]).toEqual(board)
})
