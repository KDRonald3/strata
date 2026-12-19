import { readFile } from 'node:fs/promises'
import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext, Page } from '@playwright/test'
import { blankProject } from '../src/lib/example'
import { restoreBackup } from '../src/lib/portable'
import type { Workspace } from '../src/lib/model'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }

async function snapshot(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  expect(response.ok()).toBe(true)
  return (await response.json()) as { workspace: Workspace; revision: number }
}

// A second client's save goes through the real API and revision event.
async function otherWindow(request: APIRequestContext, update: (workspace: Workspace) => void) {
  const { workspace, revision } = await snapshot(request)
  update(workspace)
  const response = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'second-client' },
  })
  expect(response.ok()).toBe(true)
}

async function rename(page: Page, kind: 'project' | 'canvas' | 'thread', value: string) {
  const button = { project: /^Switch project/, canvas: /^Canvas menu/, thread: /^Chat options$/ }[kind]
  const title = kind === 'project' ? 'Project settings' : 'Rename ' + kind
  await page.getByRole('button', { name: button }).click()
  await page.getByRole('menuitem', { name: title, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: title })
  const input = dialog.getByRole('textbox', { name: 'Name' })
  await input.fill(value)
  return { dialog, input, save: dialog.getByRole('button', { name: 'Save changes' }) }
}

test('project settings preserve independent edits and require a choice for overlapping fields', async ({
  page,
  request,
}) => {
  await openWorkspace(page, 'split')
  const first = await rename(page, 'project', 'Aster OS')
  await otherWindow(request, (w) => {
    w.projects[0].color = 'amber'
  })
  await expect(first.dialog.getByRole('button', { name: 'amber' })).toHaveAttribute('aria-pressed', 'true')
  await first.save.click()
  await saved(page)
  expect((await snapshot(request)).workspace.projects[0]).toMatchObject({ name: 'Aster OS', color: 'amber' })

  const { dialog, input, save } = await rename(page, 'project', 'Local name')
  await dialog.getByRole('button', { name: 'blue' }).click()
  await otherWindow(request, (w) => {
    w.projects[0].name = 'Remote name'
    w.projects[0].color = 'rose'
  })
  await expect(page.getByRole('button', { name: /Switch project.*Remote name/ })).toBeVisible()
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('Remote name')
  await expect(dialog.getByRole('alert')).toContainText('rose')
  await expect(input).toHaveValue('Local name')
  await expect(save).toBeDisabled()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  await dialog.getByRole('button', { name: 'Use saved values' }).click()
  await expect(input).toHaveValue('Remote name')
  await expect(dialog.getByRole('button', { name: 'rose' })).toHaveAttribute('aria-pressed', 'true')
  await save.click()
  await saved(page)
  expect((await snapshot(request)).workspace.projects[0]).toMatchObject({
    name: 'Remote name',
    color: 'rose',
  })
})

for (const kind of ['canvas', 'thread'] as const) {
  test(
    'a stale ' + kind + ' rename keeps the draft until the user resolves the conflict',
    async ({ page, request }) => {
      await openWorkspace(page, 'split')
      const { dialog, input, save } = await rename(page, kind, 'My title')
      const trigger = page.getByRole('button', {
        name: kind === 'canvas' ? /^Canvas menu/ : /^Switch thread/,
      })
      for (const title of ['Saved title', 'Another revision']) {
        await otherWindow(request, (w) => {
          const project = w.projects[0]
          const item = kind === 'canvas' ? project.boards[0] : project.threads[0]
          item.title = title
        })
        await expect(trigger).toHaveText(title)
        await save.click()
        await expect(dialog.getByRole('alert')).toContainText(title)
        await expect(input).toHaveValue('My title')
        await dialog.getByRole('button', { name: 'Keep my edits' }).click()
      }
      await save.click()
      await saved(page)
      await page.reload()
      await expect(trigger).toHaveText('My title')
    },
  )
}

async function failNextSave(page: Page) {
  await page.route(
    '**/api/save',
    (route) => route.fulfill({ status: 503, json: { error: 'Unable to save right now.' } }),
    { times: 1 },
  )
}

test('a conflict in another project offers the actual local draft and can be recovered after reload', async ({
  page,
  request,
}) => {
  await otherWindow(request, (w) => w.projects.push(blankProject('Other')))
  await openWorkspace(page, 'split')
  await failNextSave(page)
  const { save } = await rename(page, 'canvas', 'Unpublished design')
  await save.click()
  const warning = page.getByRole('button', { name: 'Check save status' })
  await expect(warning).toBeVisible()
  await page.getByRole('button', { name: /^Switch project/ }).click()
  await page.getByRole('menuitem', { name: 'Other' }).click()
  await otherWindow(request, (w) => {
    w.projects[0].boards[0].title = 'Saved design'
  })
  await warning.click()
  const dialog = page.getByRole('dialog', { name: 'Save status' })
  const reload = dialog.getByRole('button', { name: 'Reload saved workspace' })
  await expect(reload).toBeVisible()
  await expect(dialog.getByRole('alert')).toContainText('Orbit OS')
  const backups = dialog.getByRole('button', { name: /Download backup of/ })
  await expect(backups).toHaveCount(2)
  await expect(backups.first()).toHaveAccessibleName(/^Download backup of Orbit OS.*Unsaved changes/)
  await expect(backups.first()).toContainText('Unsaved changes')
  await expect(backups.last()).toContainText('No local changes')
  await expect(backups.last()).toContainText('Open project')
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  const [download] = await Promise.all([page.waitForEvent('download'), backups.first().click()])
  expect(download.suggestedFilename()).toBe('Orbit OS.strata.json')
  const data = await readFile(await download.path(), 'utf8')
  expect(restoreBackup(data).boards[0].title).toBe('Unpublished design')
  await page.setViewportSize({ width: 320, height: 680 })
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.setViewportSize({ width: 1440, height: 900 })
  page.on('dialog', (dialog) => dialog.accept())
  await Promise.all([page.waitForEvent('load'), reload.click()])
  await expect(warning).toHaveCount(0)
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Import', exact: true }).click()
  await page.getByLabel('Choose a file').setInputFiles({
    name: download.suggestedFilename(),
    mimeType: 'application/json',
    buffer: Buffer.from(data),
  })
  await expect(page.getByRole('button', { name: /Canvas menu.*Unpublished design/ })).toBeVisible()
  await saved(page)
  const { workspace } = await snapshot(request)
  const copies = workspace.projects.filter((p) => p.name === 'Orbit OS')
  expect(copies.map((p) => p.boards[0].title)).toEqual(['Unpublished design', 'Saved design'])

  await failNextSave(page)
  const { save: renameCopy } = await rename(page, 'canvas', 'Recovered draft')
  await renameCopy.click()
  await warning.click()
  const newCopy = dialog.getByRole('button', { name: 'Download backup of Orbit OS (1)' })
  const oldCopy = dialog.getByRole('button', { name: 'Download backup of Orbit OS (2)' })
  await expect(newCopy).toContainText('Recovered draft')
  await expect(oldCopy).toContainText('Saved design')
  const [copy] = await Promise.all([page.waitForEvent('download'), newCopy.click()])
  expect(copy.suggestedFilename()).toBe('Orbit OS (1).strata.json')
  expect(restoreBackup(await readFile(await copy.path(), 'utf8')).name).toBe('Orbit OS')
})

test('canvas autosaves reject malformed or stale changes and mixed workspace payloads', async ({
  request,
}) => {
  const original = await snapshot(request)
  const project = original.workspace.projects[0]
  const board = { ...project.boards[0], title: 'Changed title' }
  const data = { projectId: project.id, board, revision: original.revision, client: 'canvas-editor' }
  for (const bad of [
    { workspace: original.workspace },
    { threads: [] },
    { projectId: 'unknown' },
    { board: { ...board, id: 'unknown' } },
    { board: { ...board, title: ' ' } },
    { board: { ...board, blocks: [] } },
  ]) {
    const response = await request.post('/api/save', { headers, data: { ...data, ...bad } })
    expect(response.status()).toBe(400)
  }
  expect(await snapshot(request)).toEqual(original)
  const saved = await request.post('/api/save', { headers, data })
  expect(saved.status()).toBe(200)
  expect(await saved.json()).toEqual({ revision: original.revision + 1 })
  expect((await request.post('/api/save', { headers, data })).status()).toBe(409)
  project.boards[0] = board
  expect((await snapshot(request)).workspace).toEqual(original.workspace)
})

test('other-window chat updates preserve the undo history of the local drawing', async ({
  page,
  request,
}) => {
  await openWorkspace(page, 'split')
  const board = page.getByRole('region', { name: 'Architecture editor' })
  const { workspace, revision } = await snapshot(request)
  const original = workspace.projects[0].boards[0]
  await board.getByRole('button', { name: 'Shell', exact: true }).click()
  const saving = page.waitForRequest('**/api/save')
  await page.keyboard.press('ArrowRight')
  const body = (await saving).postDataJSON()
  await saved(page)
  const after = (await snapshot(request)).workspace.projects[0].boards[0]
  expect(after).not.toEqual(original)
  expect(body).toEqual({
    projectId: workspace.projects[0].id,
    board: after,
    client: expect.any(String),
    revision,
  })
  await otherWindow(request, (w) => {
    w.projects[0].threads[0].messages[0].pinned = true
  })
  await expect(page.getByRole('button', { name: 'Unpin message' })).toHaveCount(1)
  await page.keyboard.press('Control+z')
  await saved(page)
  const result = (await snapshot(request)).workspace.projects[0]
  expect(result.boards[0]).toEqual(original)
  expect(result.threads[0].messages[0].pinned).toBe(true)
})

test('an oversized restore leaves the working copy, snapshots and undo intact', async ({ page, request }) => {
  await openWorkspace(page, 'split')
  const { save } = await rename(page, 'canvas', 'Before the restore')
  await save.click()
  await saved(page)
  const before = await snapshot(request)
  await page.getByRole('button', { name: /^View version history/ }).click()
  await page.getByRole('button', { name: /v2 Memory isolation/ }).click()
  await page.getByRole('button', { name: 'Restore v2', exact: true }).click()
  // Force just the size calculation over the limit without sending a 64 MiB
  // test project through the search worker and SVG rendering pipeline.
  await page.evaluate(() => {
    const base = window.Blob
    window.Blob = class extends base {
      get size() {
        return 65 * 1024 * 1024
      }
    }
  })
  const dialog = page.getByRole('dialog', { name: 'Restore v2?' })
  await dialog.getByRole('button', { name: 'Restore v2' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Restoring this version would exceed')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText(/Before restoring v2/)).toHaveCount(0)
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(page.getByRole('button', { name: /^Canvas menu/ })).toHaveText('Before the restore')
  // The semantic index can finish in the meantime. Check the durable state.
  const after = await snapshot(request)
  expect(after.revision).toBe(before.revision)
  expect(after.workspace).toEqual(before.workspace)
  await page.keyboard.press('Control+z')
  await saved(page)
  const project = (await snapshot(request)).workspace.projects[0]
  expect(project.boards[0].title).toBe('System overview')
  expect(project.versions).toHaveLength(3)
  expect(project.baseVersionId).toBe('v3')
})
