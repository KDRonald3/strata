import { expect, openWorkspace, test } from './support/workspace'
import type { Workspace } from '../src/lib/model'
import type { APIRequestContext } from '@playwright/test'
import { readFile } from 'node:fs/promises'

test('connector labels follow pans and drags without repeated text measurement', async ({ page }) => {
  // Count layout work instead of asserting a hardware-dependent frame rate.
  await page.addInitScript(() => {
    const original = CanvasRenderingContext2D.prototype.measureText
    CanvasRenderingContext2D.prototype.measureText = function (text) {
      if (text === 'System calls' || text === 'Hardware access') performance.mark('edge-measure')
      if (text === 'Shell') performance.mark('tile-measure')
      return original.call(this, text)
    }
  })
  await openWorkspace(page, 'split')
  const measurements = () => page.evaluate(() => performance.getEntriesByName('edge-measure').length)
  const shell = page.locator('[data-node="shell"] .tile-hit')
  const label = page.locator('[data-edge="shell-kernel"][transform]')
  const line = page.locator('[data-edge="shell-kernel"] path').first()
  const other = page.locator('[data-edge="kernel-ram"][transform]')
  await expect(label).toHaveText('System calls')
  await expect(other).toHaveText('Hardware access')
  const original = await measurements()
  expect(original).toBeGreaterThan(0)
  const route = await line.getAttribute('d')
  const start = await label.getAttribute('transform')
  const fixed = await other.getAttribute('transform')
  const before = (await label.boundingBox())!
  await page.mouse.move(before.x + 12, before.y + 10)
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(before.x + 60, before.y + 40, { steps: 8 })
  await page.mouse.up({ button: 'middle' })
  await expect.poll(async () => (await label.boundingBox())!.x - before.x).toBeCloseTo(48, 0)
  expect(await measurements()).toBe(original)

  const box = (await shell.boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  // Settle selection/hover styling before counting pure translations.
  await expect(shell).toHaveAttribute('aria-pressed', 'true')
  const titleMeasurements = () => page.evaluate(() => performance.getEntriesByName('tile-measure').length)
  const titles = await titleMeasurements()
  expect(titles).toBeGreaterThan(0)
  await page.mouse.move(x + 42, y + 24, { steps: 8 })
  expect(await titleMeasurements()).toBe(titles)
  await expect(line).not.toHaveAttribute('d', route!)
  await expect(label).not.toHaveAttribute('transform', start!)
  await expect(other).toHaveAttribute('transform', fixed!)
  await page.mouse.up()
  expect(await measurements()).toBe(original)
  await page.keyboard.press('Control+z')
  await expect(line).toHaveAttribute('d', route!)
  await expect(label).toHaveAttribute('transform', start!)
})

async function seedLargeBoard(request: APIRequestContext) {
  const headers = { 'X-Strata': '1' }
  const state = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await state.json()) as { workspace: Workspace; revision: number }
  const board = workspace.projects[0].boards[0]
  const columns = 17
  board.blocks = Array.from({ length: columns * 11 }, (_, i) => ({
    id: 'n' + i,
    x: (i % columns) * 360,
    y: Math.floor(i / columns) * 180,
    width: 230,
    height: 90,
    kind: 'component',
    title: 'Service ' + i,
    body: 'Handle requests.',
    glyph: 'box',
    color: 'slate',
    style: 'tile',
  }))
  board.edges = [
    { id: 'far', from: 'n0', to: 'n1', label: 'Remote link' },
    { id: 'span', from: 'n85', to: 'n101', label: 'Crossing link', path: 'straight' },
  ]
  const saved = await request.post('/api/save', { headers, data: { workspace, revision, client: 'diagram' } })
  expect(saved.ok()).toBe(true)
  return board
}

test('large diagrams keep offscreen keyboard targets, crossing paths and complete exports', async ({
  page,
  request,
}) => {
  const board = await seedLargeBoard(request)
  await openWorkspace(page, 'split')
  const all = page.locator('.stage .tile-hit')
  const labels = page.locator('.stage [data-node] text')
  const remote = page.locator('[data-node="n0"]')
  const far = page.locator('[data-edge="far"][role="button"]')
  await expect(all).toHaveCount(board.blocks.length)
  await expect(remote).toContainText('Service 0')
  await page.keyboard.press('0')
  await expect(remote.locator('text')).toHaveCount(0)
  expect(await labels.count()).toBeLessThan(board.blocks.length)
  await expect(all).toHaveCount(board.blocks.length)
  await expect(far.locator('path')).toHaveCount(0)
  await expect(page.locator('[data-edge="span"][transform]')).toHaveText('Crossing link')

  // Cross multiple compositor margins, then reverse direction. No camera
  // jump should occur when the temporary pan surface is removed.
  const middle = page.locator('[data-node="n93"] .tile-hit')
  const start = (await middle.boundingBox())!
  await page.mouse.move(100, 265)
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(690, 373, { steps: 10 })
  await expect.poll(async () => (await middle.boundingBox())!.x - start.x).toBeCloseTo(590, 0)
  await page.mouse.move(156, 240, { steps: 8 })
  await expect.poll(async () => (await middle.boundingBox())!.x - start.x).toBeCloseTo(56, 0)
  await page.mouse.up({ button: 'middle' })
  await expect.poll(async () => (await middle.boundingBox())!.x - start.x).toBeCloseTo(56, 0)
  await expect.poll(async () => (await middle.boundingBox())!.y - start.y).toBeCloseTo(-25, 0)

  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).click()
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Vector image/ }).click(),
  ])
  const svg = await readFile(await file.path(), 'utf8')
  expect(svg).toContain('Service 0')
  expect(svg).toContain('Remote link')
  await page.keyboard.press('Escape')
  await far.focus()
  await expect(far).toBeFocused()
  await expect(far.locator('path').first()).toBeInViewport()
  await expect(remote).toContainText('Service 0')

  const tile = remote.locator('.tile-hit')
  const box = (await tile.boundingBox())!
  const line = far.locator('path').first()
  const route = await line.getAttribute('d')
  await page.mouse.move(box.x + 105, box.y + 42)
  await page.mouse.down()
  await page.mouse.move(box.x + 155, box.y + 76, { steps: 8 })
  await expect(line).not.toHaveAttribute('d', route!)
  const preview = await line.getAttribute('d')
  await expect.poll(async () => (await tile.boundingBox())!.x - box.x).toBeCloseTo(50, 0)
  await page.mouse.up()
  await expect(line).toHaveAttribute('d', preview!)
  await expect(all).toHaveCount(board.blocks.length)
  await page.keyboard.press('Control+z')
  await expect(line).toHaveAttribute('d', route!)
  await expect.poll(async () => (await tile.boundingBox())!.x).toBeCloseTo(box.x, 0)

  const last = all.last()
  await last.focus()
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport()
  await page.keyboard.press('Space')
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('1')
  await expect(remote).toContainText('Service 0')
})

test('wheel zoom stays under the cursor while moving and when text returns to its final scale', async ({
  page,
  request,
}) => {
  await seedLargeBoard(request)
  await openWorkspace(page, 'split')
  await page.keyboard.press('0')
  const stage = page.locator('svg.stage')
  const camera = () =>
    stage.locator('.scene').evaluate((g: SVGGElement) => {
      const { a, e, f } = g.getScreenCTM()!
      return { k: a, x: e, y: f }
    })
  await expect.poll(async () => (await camera()).k).toBeCloseTo(1)
  const cursor = { clientX: 359, clientY: 276 }
  for (const delta of [22, -22]) {
    const before = await camera()
    const moving = await stage.evaluate(
      async (svg: SVGSVGElement, args) => {
        const g = svg.querySelector<SVGGElement>('.scene')!
        const updated = new Promise<{ k: number; x: number; y: number }>((resolve) => {
          const observer = new MutationObserver(() => {
            if (!svg.style.transform) return
            observer.disconnect()
            const { a, e, f } = g.getScreenCTM()!
            resolve({ k: a, x: e, y: f })
          })
          observer.observe(svg, { attributes: true, attributeFilter: ['style'] })
        })
        for (let i = 0; i < 6; i++)
          svg.dispatchEvent(new WheelEvent('wheel', { ...args.cursor, deltaY: args.delta, cancelable: true }))
        return updated
      },
      { cursor, delta },
    )
    const ratio = Math.exp(-6 * delta * 0.0019)
    expect(moving.k).toBeCloseTo(before.k * ratio, 4)
    expect(moving.x).toBeCloseTo(cursor.clientX + (before.x - cursor.clientX) * ratio, 2)
    expect(moving.y).toBeCloseTo(cursor.clientY + (before.y - cursor.clientY) * ratio, 2)
    await expect.poll(() => stage.evaluate((svg: SVGSVGElement) => svg.style.transform)).toBe('')
    const final = await camera()
    expect(final.k).toBeCloseTo(moving.k, 4)
    expect(final.x).toBeCloseTo(moving.x, 2)
    expect(final.y).toBeCloseTo(moving.y, 2)
  }
  await stage.dispatchEvent('wheel', { ...cursor, deltaY: -48 })
  await page.keyboard.press('1')
  await expect.poll(async () => (await camera()).k).toBeLessThan(0.5)
  await expect(page.locator('[data-node="n0"]')).toContainText('Service 0')
})
