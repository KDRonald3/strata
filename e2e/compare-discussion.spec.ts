import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, openWorkspace, saved, test } from './support/workspace'
import type { Workspace } from '../src/lib/model'
import { backup, restoreBackup } from '../src/lib/portable'
import { projectEntries } from '../src/lib/documents'

const action = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', { name, exact: typeof name === 'string' })
const comparison = (page: Page) => page.getByRole('region', { name: 'Version comparison' })
const draft = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const view = 'View comparison v1 → v3'
const choice = { from: 'v1', to: 'v3' }
async function state(request: APIRequestContext) {
  const res = await request.post('/api/state', { headers: { 'x-strata': '1' }, data: {} })
  expect(res.ok()).toBeTruthy()
  return (await res.json()) as { workspace: Workspace; revision: number }
}
async function start(page: Page) {
  await action(page, /^View version history/).click()
  await action(page, /v3 Microkernel architecture/).click()
  const details = comparison(page)
  const select = details.getByRole('combobox', { name: 'Compare with' })
  await select.selectOption('draft')
  await expect(action(details, 'Ask about changes')).toHaveCount(0)
  await select.selectOption('v1')
  await action(details, 'Ask about changes').click()
  await expect(draft(page)).toHaveValue(/from v1 to v3/)
  await expect(draft(page)).toBeFocused()
  await expect(action(page, /^Agent mode/)).toHaveAccessibleName(/Ask/)
  await expect(action(page, view)).toBeVisible()
}
async function workspace(page: Page) {
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await action(dialog, 'Use workspace').click()
}
test('ask about two saved designs without disturbing another draft, then reopen the exact pair in either view', async ({
  page,
  request,
}) => {
  const launches: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/run')) launches.push(r.postDataJSON().mode)
  })
  await openWorkspace(page, 'split')
  const old = await state(request)
  await draft(page).fill('Keep this unrelated question.')
  await start(page)
  await expect(page.getByRole('heading', { name: 'Compare saved designs' })).toBeVisible()
  await expect(action(page, /^Switch thread/)).toHaveText('Compare v1 and v3')
  await expect(page.getByText('First sketch', { exact: true })).toBeVisible()
  await expect(page.getByText('Microkernel architecture', { exact: true })).toBeVisible()
  expect((await new AxeBuilder({ page }).include('aside.right').analyze()).violations).toEqual([])
  const question = 'What would we give up by moving drivers outside the kernel?'
  await draft(page).fill(question)
  await saved(page)
  await page.reload()
  await expect(action(page, view)).toBeVisible()
  await expect(draft(page)).toHaveValue(question)
  await action(page, view).click()
  await expect(comparison(page).getByRole('combobox')).toHaveValue('v1')
  await expect(action(page, /v3 Microkernel architecture/)).toHaveAttribute('aria-current', 'true')
  await action(page, 'Close preview').click()
  await expect(draft(page)).toHaveValue(question)
  await action(page, 'Use canvas mode').click()
  await action(page, view).click()
  await expect(comparison(page).getByRole('combobox')).toHaveValue('v1')
  await action(page, 'Back to discussion').last().click()
  await expect(draft(page)).toHaveValue(question)
  await expect(action(page, view)).toBeVisible()
  await action(page, 'Show chat').click()
  await action(page, /^Switch thread/).click()
  await page.getByRole('menuitem', { name: /Kernel architecture/ }).click()
  await expect(draft(page)).toHaveValue('Keep this unrelated question.')
  await action(page, /^View version history/).click()
  await action(page, /v3 Microkernel architecture/).click()
  await comparison(page).getByRole('combobox').selectOption('v1')
  await action(comparison(page), 'Ask about changes').click()
  await expect(draft(page)).toHaveValue(question)
  const p = (await state(request)).workspace.projects[0]
  expect(p.threads.length).toBe(old.workspace.projects[0].threads.length + 1)
  expect(p.boards).toEqual(old.workspace.projects[0].boards)
  expect(p.versions).toEqual(old.workspace.projects[0].versions)
  await action(page, 'Remove comparison').click()
  await expect(action(page, view)).toHaveCount(0)
  await expect(draft(page)).toHaveValue(question)
  expect(launches).toEqual([])
})
test('sent comparisons survive retry, local backup and the return from a canvas answer', async ({
  page,
  request,
}) => {
  await openWorkspace(page)
  await action(page, 'T3 Code').click()
  await workspace(page)
  await start(page)
  const question = 'Explain the trade-offs in the IPC boundary.'
  await draft(page).fill(question)
  await page.route(
    '**/api/run',
    (r) => r.fulfill({ status: 400, json: { error: 'No connection during the test' } }),
    { times: 1 },
  )
  await action(page, 'Send message').click()
  const focus = page.getByRole('region', { name: 'Design context' })
  await expect(focus).toContainText('No connection during the test')
  await action(focus, 'Edit and retry').click()
  await expect(draft(page)).toHaveValue(question)
  await expect(action(page, 'Remove comparison')).toBeVisible()
  await action(page, 'Send message').click()
  await expect
    .poll(async () => {
      const p = (await state(request)).workspace.projects[0]
      return p.threads[0].messages.at(-1)?.finishedAt
    })
    .toBeTruthy()
  const p = (await state(request)).workspace.projects[0]
  const messages = p.threads[0].messages
  expect(messages).toHaveLength(4)
  for (const i of [0, 2]) {
    expect(messages[i]).toMatchObject({ comparison: choice, text: question, mode: 'ask' })
  }
  expect(messages[3].error).toBeUndefined()
  expect(messages[3].text).toBeTruthy()
  expect(p.baseVersionId).toBe('v3')
  const restored = restoreBackup(backup(p))
  expect(restored.threads[0].messages[2].comparison).toEqual(choice)
  const result = projectEntries(restored).find((x) => x.messageId === messages[3].id)
  expect(result?.keywords).toContain('v1 First sketch')
  expect(result?.keywords).toContain('v3 Microkernel architecture')
  await action(focus, view).click()
  await expect(comparison(page).getByRole('combobox')).toHaveValue('v1')
  await action(page, 'Close preview').click()
  await expect(focus).toContainText(question)
  await action(page, 'Show chat').click()
  const history = page.getByRole('region', { name: 'Messages' })
  await expect(action(history, view)).toHaveCount(2)
  await action(history, view).last().click()
  await expect(comparison(page).getByRole('combobox')).toHaveValue('v1')
})
