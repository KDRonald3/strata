import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { expect, openWorkspace, test } from './support/workspace'
import { blankBoard, blankProject, exampleProject } from '../src/lib/example'
import type { Board } from '../src/lib/model'
import { backup } from '../src/lib/portable'

async function exportDialog(page: Page) {
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).click()
  return page.getByRole('dialog', { name: 'Export' })
}

async function downloadImage(page: Page, type: 'svg' | 'png', name = 'System overview') {
  const dialog = await exportDialog(page)
  const [file] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    dialog.getByRole('button', { name: type === 'svg' ? /Vector image/ : /PNG image/ }).click(),
  ])
  expect(file.suggestedFilename()).toBe(name + '.' + type)
  return readFile(await file.path())
}

test('export downloads standalone artwork even with an expanded source card', async ({ page }) => {
  await openWorkspace(page)
  const initial = await downloadImage(page, 'svg')
  await page.locator('[data-context="kernel"]').click()
  await expect(page.locator('.stage [data-node="kernel"]')).toHaveCount(0)
  const exported = await downloadImage(page, 'svg')
  expect(exported.equals(initial)).toBe(true)
  const xml = exported.toString('utf8')
  expect(xml).toContain('Microkernel')
  expect(xml).toContain('System calls')
  expect(xml).toContain('marker-end="url(#arrow-')
  expect(xml).toContain('data:font/woff2;base64,')
  expect(xml).not.toMatch(
    /data-handle|data-node|data-edge|tabindex|role="button"|Decision|Isolate device drivers|Why\?|<foreignObject|<script/,
  )
  const png = await downloadImage(page, 'png')
  expect(png.readUInt32BE(0)).toBe(0x89504e47)
  const chip = exampleProject().boards[0].blocks.find((b) => b.id === 'kernel')!
  const dims = await page.evaluate(
    async ({ xml, data, chip }) => {
      const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml')
      const svg = parsed.documentElement as unknown as SVGSVGElement
      const image = new Image()
      image.src = 'data:image/png;base64,' + data
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(image, 0, 0)
      // Ensure the illustration itself survived rasterization.
      const scale = image.width / svg.viewBox.baseVal.width
      const x = (chip.x - svg.viewBox.baseVal.x) * scale
      const y = (chip.y - svg.viewBox.baseVal.y) * scale
      const pixels = ctx.getImageData(x, y, chip.width * scale, chip.height * scale).data
      let violet = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 2] - pixels[i] > 50) violet++
      return {
        name: svg.localName,
        width: svg.width.baseVal.value,
        height: svg.height.baseVal.value,
        violet,
        background: Array.from(ctx.getImageData(0, 0, 1, 1).data),
      }
    },
    { xml, data: png.toString('base64'), chip },
  )
  expect(dims.name).toBe('svg')
  expect(dims.violet).toBeGreaterThan(500)
  expect(dims.background).toEqual([255, 255, 255, 255])
  expect(png.readUInt32BE(16)).toBe(dims.width * 3)
  expect(png.readUInt32BE(20)).toBe(dims.height * 3)
})

test('export ignores selection and renders the chosen side of a proposal without review markup', async ({
  page,
}) => {
  await openWorkspace(page)
  const draft = await downloadImage(page, 'svg')
  await page.getByRole('button', { name: 'Microkernel', exact: true }).click()
  await expect(page.locator('.stage [data-handle="resize"]').first()).toBeVisible()
  expect((await downloadImage(page, 'svg')).equals(draft)).toBe(true)
  await page.locator('[data-context="services"]').click()
  const review = page.getByRole('region', { name: 'Review changes' })
  await expect(review).toBeVisible()
  const proposed = (await downloadImage(page, 'svg')).toString('utf8')
  expect(proposed).toContain('Driver host')
  expect(proposed).toContain('Driver IPC')
  expect(proposed).not.toMatch(/System services|Isolate device drivers|data-handle|#27816b/)
  await review.getByRole('button', { name: 'Before' }).click()
  expect((await downloadImage(page, 'svg')).equals(draft)).toBe(true)
})

test('canonical rendering fits outlying labels, escapes XML and bounds raster memory', async ({ page }) => {
  await openWorkspace(page)
  const project = blankProject('Image test')
  const block = {
    kind: 'text',
    glyph: 'box',
    color: 'slate',
    body: '',
    x: -333.25,
    y: 0,
    width: 200,
    height: 64,
  } as const
  const board: Board = {
    id: project.boards[0].id,
    title: 'One & two',
    blocks: [
      { ...block, id: 'applications', title: 'Applications' },
      { ...block, id: 'shell', title: 'Shell', y: 400 },
      { ...block, id: 'far', title: '<tag>\u0001', x: 120000 },
    ],
    edges: [
      {
        id: 'curve',
        from: 'applications',
        to: 'shell',
        label: 'Long curved connection outside its blocks',
        path: 'curve',
        fromSide: 'left',
        toSide: 'left',
      },
    ],
  }
  project.boards = [board, blankBoard('Empty')]
  await page.getByRole('button', { name: 'Switch project' }).click()
  await page.getByRole('menuitem', { name: 'Import project' }).click()
  await page.getByLabel('Choose a file').setInputFiles({
    name: 'image-test.strata.json',
    mimeType: 'application/json',
    buffer: Buffer.from(backup(project)),
  })
  const canvases = page.getByRole('button', { name: 'Canvas menu' })
  await expect(canvases).toHaveText(board.title)
  const vector = await downloadImage(page, 'svg', board.title)
  const result = await page.evaluate((xml) => {
    const svg = new DOMParser().parseFromString(xml, 'image/svg+xml')
      .documentElement as unknown as SVGSVGElement
    return {
      x: svg.viewBox.baseVal.x,
      title: svg.querySelector('title')?.textContent,
      body: svg.querySelector('g')?.textContent,
    }
  }, vector.toString('utf8'))
  expect(result.title).toBe(board.title)
  expect(result.body).toContain('<tag>\uFFFD')
  expect(result.x).toBeLessThan(-580)
  const png = await downloadImage(page, 'png', board.title)
  expect(png.readUInt32BE(16)).toBe(8192)

  await canvases.click()
  await page.getByRole('menuitem', { name: 'Empty', exact: true }).click()
  const dialog = await exportDialog(page)
  await dialog.getByRole('button', { name: /Vector image/ }).click()
  await expect(dialog).toContainText('before exporting')
})
