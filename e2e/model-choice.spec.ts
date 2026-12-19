import type { Page } from '@playwright/test'
import type { RemoteCatalog } from '../src/lib/remote'
import { expect, openWorkspace, test } from './support/workspace'

// A provider instance may be named anything, and two accounts can offer the
// same model. The picker must keep the provider ID together with the model.
const catalog: RemoteCatalog = {
  projects: [
    { id: 'kernel', title: 'Kernel', path: '/demo/kernel', defaultModel: 'opus', defaultInstanceId: 'lab' },
    {
      id: 'drivers',
      title: 'Drivers',
      path: '/demo/drivers',
      defaultModel: 'gpt',
      defaultInstanceId: 'personal',
    },
  ],
  models: [
    { model: 'opus', label: 'Opus', driverKind: 'claudeAgent', instanceId: 'lab' },
    { model: 'gpt', label: 'GPT', driverKind: 'codex', instanceId: 'work' },
    { model: 'gpt', label: 'GPT', driverKind: 'codex', instanceId: 'personal' },
  ],
  runtimeMode: 'approval-required',
}
const key = (instance: string, model = 'gpt') => JSON.stringify([instance, model])
const picker = (page: Page) => {
  const dialog = page.getByRole('dialog')
  return {
    dialog,
    computer: dialog.getByRole('combobox', { name: 'Computer' }),
    model: dialog.getByRole('combobox', { name: 'Model in T3 Code' }),
    project: dialog.getByRole('combobox', { name: 'T3 project' }),
    save: dialog.getByRole('button', { name: 'Use workspace' }),
  }
}
async function start(page: Page, getModels = () => catalog.models) {
  await page.route('**/api/t3/catalog', (route) =>
    route.fulfill({ json: { ...catalog, models: getModels() } }),
  )
  await openWorkspace(page, 'split')
  await page.getByRole('button', { name: 'Choose workspace', exact: true }).click()
  const fields = picker(page)
  await fields.computer.selectOption({ label: 'Demo Workstation' })
  await expect(fields.model).toBeVisible()
  return fields
}

test('an experiment uses the selected Codex instance through project changes, access review and reload', async ({
  page,
}) => {
  const { model, project, dialog, save } = await start(page)
  await expect(model).toHaveValue(key('work'))
  await project.selectOption('kernel')
  await expect(model).toHaveValue(key('work'))
  await project.selectOption('drivers')
  await expect(model).toHaveValue(key('personal'))
  await model.selectOption({ label: 'GPT · Codex · work' })
  for (const id of ['kernel', '', 'drivers']) {
    await project.selectOption(id)
    await expect(model).toHaveValue(key('work'))
  }
  await dialog.getByRole('button', { name: 'Access', exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Access level' }).selectOption('approval-required')
  await dialog.getByRole('button', { name: 'Update access' }).click()
  await expect(model).toHaveValue(key('work'))
  await expect(project).toHaveValue('drivers')
  await save.click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Demo Workstation · Drivers', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Microkernel', exact: true }).first().click()
  await page.getByRole('button', { name: 'Selection actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Run an experiment' }).click()
  const launch = page.waitForRequest('**/api/run')
  await page.getByRole('button', { name: 'Send message' }).click()
  expect((await launch).postDataJSON()).toMatchObject({
    mode: 'ask',
    target: {
      environmentId: 'demo-studio',
      projectId: 'drivers',
      instanceId: 'work',
      model: 'gpt',
      runtimeMode: 'approval-required',
    },
  })
})

test('an explicit non-Codex instance is preserved and a missing provider requires reselection', async ({
  page,
}) => {
  let models = catalog.models
  const { model, project, dialog, save } = await start(page, () => models)
  await model.selectOption({ label: 'Opus · Claude · lab' })
  await project.selectOption('drivers')
  await expect(model).toHaveValue(key('lab', 'opus'))
  await save.click()
  await expect(dialog).toHaveCount(0)
  const target = page.getByRole('button', { name: 'Demo Workstation · Drivers', exact: true })
  await target.click()
  await expect(model).toHaveValue(key('lab', 'opus'))
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  models = catalog.models.filter((m) => m.instanceId !== 'lab')
  await target.click()
  await expect(model).toHaveValue('')
  await expect(save).toBeDisabled()
  await project.selectOption('')
  await expect(model).toHaveValue('')
  await expect(save).toBeDisabled()
  await model.selectOption({ label: 'GPT · Codex · personal' })
  await expect(save).toBeEnabled()
})

test('first setup chooses a Codex instance that supports the current grant', async ({ page }) => {
  const { model, project, save } = await start(page, () =>
    catalog.models.map((m) => (m.instanceId === 'work' ? { ...m, runtimeModes: ['full-access'] } : m)),
  )
  await expect(model).toHaveValue(key('personal'))
  await project.selectOption('kernel')
  await expect(model).toHaveValue(key('personal'))
  await expect(save).toBeEnabled()
  await model.selectOption({ label: 'Opus · Claude · lab' })
  await expect(page.getByRole('dialog')).toContainText('signed in with ChatGPT on Demo Workstation')
})
