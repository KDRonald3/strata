import { readFile } from 'node:fs/promises'
import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext } from '@playwright/test'
import { designDiff } from '../src/lib/changes'
import { projectPin } from '../src/lib/component-projects'
import { blankProject } from '../src/lib/example'
import type { Block, Workspace } from '../src/lib/model'
import { expect, openWorkspace, test } from './support/workspace'

async function pinKernel(request: APIRequestContext) {
  const headers = { 'X-Strata': '1' }
  const state = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await state.json()) as { workspace: Workspace; revision: number }
  const kernel = workspace.projects[0].boards[0].blocks.find((b) => b.id === 'kernel')!
  const child = blankProject('Microkernel')
  const board = child.boards[0]
  board.title = 'Unreleased changes'
  child.baseVersionId = 'kernel-v1'
  child.versions.push({
    id: child.baseVersionId,
    parentId: null,
    name: 'IPC & scheduling',
    note: '',
    createdAt: Date.now(),
    boards: [{ ...board, title: 'Saved kernel design' }],
  })
  workspace.projects.push(child)
  kernel.projectLink = projectPin(child, child.baseVersionId)
  const reply = await request.post('/api/save', {
    headers,
    data: { workspace, revision, client: 'pin-seed' },
  })
  expect(reply.ok()).toBe(true)
}

test('a component pin coexists with its decision and opens the saved design', async ({ page, request }) => {
  await pinKernel(request)
  await openWorkspace(page)
  const pin = page.getByRole('button', { name: 'Open pinned version · Microkernel v1' })
  await expect(pin).toHaveAccessibleDescription('IPC & scheduling')
  await expect(page.locator('[data-context="kernel"]')).toBeVisible()
  const { violations } = await new AxeBuilder({ page }).include('[data-node="kernel"]').analyze()
  expect(violations).toEqual([])
  await pin.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Trace this choice' })).toBeVisible()
  await page.keyboard.press('Escape')
  await pin.press('Space')
  await expect(page.getByRole('button', { name: 'Canvas menu' })).toHaveText('Saved kernel design')
})

test('a pinned redesign opens alone, even after comparing and reloading', async ({ page, request }) => {
  const headers = { 'X-Strata': '1' }
  const read = async () => {
    const result = await request.post('/api/state', { headers, data: {} })
    await expect(result).toBeOK()
    return (await result.json()) as { workspace: Workspace; revision: number }
  }
  const { workspace, revision } = await read()
  const parent = blankProject('Delivery network')
  const child = blankProject('Parcel hub')
  const board = child.boards[0]
  const card = (id: string, title: string, x: number, y: number): Block => ({
    id,
    title,
    x,
    y,
    kind: 'component',
    body: '',
    color: 'blue',
    glyph: 'box',
    width: 210,
    height: 72,
  })
  const wire = (from: string, to: string) => ({ id: from + '-' + to, from, to, label: '' })
  // Each manual station shares its position with a replacement in the automated hub.
  const original = [
    {
      ...board,
      blocks: [
        card('old-desk', 'Intake desk', 20, 160),
        card('old-table', 'Sorting table', 280, 160),
        card('old-cart', 'Dispatch cart', 560, 160),
      ],
      edges: [wire('old-desk', 'old-table'), wire('old-table', 'old-cart')],
    },
  ]
  board.blocks = [
    { ...card('intake', 'Processing', 0, 0), kind: 'group', width: 510, height: 360 },
    { ...card('routes', 'Routes', 540, 0), kind: 'group', width: 250, height: 360 },
    card('scanner', 'Barcode scanner', 20, 160),
    card('sorter', 'Sorter', 280, 160),
    card('local', 'Local delivery', 560, 50),
    card('regional', 'Regional delivery', 560, 160),
    card('review', 'Manual review', 560, 270),
  ]
  board.edges = [
    wire('scanner', 'sorter'),
    wire('sorter', 'local'),
    wire('sorter', 'regional'),
    wire('sorter', 'review'),
  ]
  expect(designDiff(original, child.boards)).toHaveLength(16)
  child.versions.push(
    { id: 'v1', name: 'Manual dispatch', note: '', parentId: null, createdAt: 1, boards: original },
    { id: 'v2', name: 'Automated sorting', note: '', parentId: 'v1', createdAt: 2, boards: child.boards },
  )
  child.baseVersionId = 'v2'
  parent.boards[0].blocks.push({ ...card('hub', 'Parcel hub', 0, 0), projectLink: projectPin(child, 'v2') })
  workspace.projects.unshift(parent, child)
  await expect(
    await request.post('/api/save', {
      headers,
      data: { workspace, revision, client: 'parcel-pin' },
    }),
  ).toBeOK()
  const before = await read()
  await page.setViewportSize({ width: 1920, height: 1080 })
  await openWorkspace(page, 'split')
  const pin = page.getByRole('button', { name: 'Open pinned version · Parcel hub v2' })
  const canvas = page.getByRole('region', { name: 'Architecture editor' })
  const compare = page.getByRole('combobox', { name: 'Compare with' })
  const previous = page.locator('[data-compare-pane="before"]')
  const current = page.locator('[data-compare-pane="after"]')
  const control = (name: string) => page.getByRole('button', { name, exact: true })
  const clean = async () => {
    await expect(previous).toBeHidden()
    await expect(current).toBeHidden()
    await expect(page.getByRole('button', { name: /v2 Automated sorting/ })).toHaveAttribute(
      'aria-current',
      'true',
    )
    await expect(canvas.locator('.scene-node.type-group')).toHaveCount(2)
    await expect(canvas.locator('.scene-node.type-component')).toHaveCount(5)
    await expect(canvas.locator('[data-edge][role=button]')).toHaveCount(4)
    await expect(canvas.locator('[data-handle=diff], [data-node^=old-]')).toHaveCount(0)
    await expect(compare).toHaveValue('')
    await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toHaveCount(0)
  }
  await pin.click()
  await clean()
  await compare.selectOption('v1')
  await expect(compare).toHaveValue('v1')

  // Each pane must render a single complete design, even when the same
  // positions contain entirely different components in the two snapshots.
  await expect(previous).toBeVisible()
  await expect(current).toBeVisible()
  await expect(previous.locator('.scene-node.type-component[data-node^="old-"]')).toHaveCount(3)
  await expect(previous.locator('[data-edge][role=button]')).toHaveCount(2)
  await expect(previous.locator('.scene-node:not([data-node^="old-"])')).toHaveCount(0)
  await expect(current.locator('.scene-node.type-group')).toHaveCount(2)
  await expect(current.locator('.scene-node.type-component')).toHaveCount(5)
  await expect(current.locator('[data-edge][role=button]')).toHaveCount(4)
  await expect(current.locator('[data-node^="old-"]')).toHaveCount(0)
  await expect(page.locator('[data-compare-pane] [data-handle=diff]')).toHaveCount(0)

  await control('Before').click()
  await expect(previous).toBeVisible()
  await expect(current).toBeHidden()
  await control('After').click()
  await expect(previous).toBeHidden()
  await expect(current).toBeVisible()
  await control('Both').click()
  await expect(previous).toBeVisible()
  await expect(current).toBeVisible()

  const rows = page.locator('.diff-row')
  const active = page.locator('.diff-row[aria-current="true"]')
  const selected = '.scene-node:has([data-handle="select"][aria-pressed="true"])'
  await expect(rows).toHaveCount(16)
  await control('Added 11').click()
  await expect(rows).toHaveCount(11)
  await expect(rows.filter({ hasText: 'Intake desk' })).toHaveCount(0)
  await control('Removed 5').click()
  await expect(rows).toHaveCount(5)
  await expect(rows.filter({ hasText: 'Processing' })).toHaveCount(0)
  await rows.filter({ hasText: 'Intake desk' }).first().click()
  await expect(active).toContainText('Intake desk')
  await expect(previous.locator(selected)).toHaveAttribute('data-node', 'old-desk')
  await expect(current.locator(selected)).toHaveCount(0)
  await control('Next change').click()
  await expect(active).toContainText('Sorting table')
  await expect(previous.locator(selected)).toHaveAttribute('data-node', 'old-table')
  await expect(current.locator(selected)).toHaveCount(0)
  await control('Fit both').click()
  await expect(active).toHaveCount(0)
  await expect(previous.locator(selected)).toHaveCount(0)
  await expect(current.locator(selected)).toHaveCount(0)
  await control('Exit comparison').click()
  await clean()

  await compare.selectOption('v1')
  await compare.selectOption('')
  await clean()
  await compare.selectOption('v1')
  await page.reload()
  await clean()
  await compare.selectOption('v1')
  await page.getByRole('button', { name: 'Back to Delivery network', exact: true }).click()
  await pin.click()
  await clean()
  await page
    .getByRole('complementary', { name: 'Chat sidebar' })
    .getByRole('button', { name: 'Return to working copy', exact: true })
    .click()
  await expect(page.getByRole('toolbar', { name: 'Canvas tools' })).toBeVisible()
  await expect(canvas.locator('.scene-node.type-component')).toHaveCount(5)
  await page.getByRole('button', { name: /^View version history/ }).click()
  await page.getByRole('button', { name: /v2 Automated sorting/ }).click()
  await clean()
  const after = await read()
  expect(after.revision).toBe(before.revision)
  expect(after.workspace).toEqual(before.workspace)
})

test('a vector export preserves the pinned version without editor controls', async ({ page, request }) => {
  await pinKernel(request)
  await openWorkspace(page)
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).click()
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Vector image/ }).click(),
  ])
  const xml = await readFile(await file.path(), 'utf8')
  expect(xml).toContain('Microkernel v1 · IPC &amp; scheduling')
  expect(xml).toContain('>v1</text>')
  expect(xml).not.toMatch(/data-project-pin|context-link|tabindex|role="button"/)
})
