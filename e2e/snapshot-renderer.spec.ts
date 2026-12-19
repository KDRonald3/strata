import { createHash } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import { SnapshotRenderer, type Snapshot } from '../server/snapshot-renderer'
import { CanvasSnapshots } from '../server/snapshots'
import { blankBoard, blankProject, exampleProject } from '../src/lib/example'
import type { Block, ImageAsset } from '../src/lib/model'

// Run against the real production drawing entry point without an API server.
function renderer(
  read: (asset: ImageAsset) => Buffer = () => {
    throw new Error('Unexpected image.')
  },
) {
  const dist = process.env.STRATA_E2E_DIST_DIR
  if (!dist) throw new Error('Run Playwright with the Strata project configuration.')
  return new SnapshotRenderer(dist, read)
}

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NgAAEAAAYAAWb0yWwAAAAASUVORK5CYII=',
  'base64',
)
const blue: ImageAsset = {
  id: createHash('sha256').update(png).digest('hex'),
  name: 'image.png',
  width: 2,
  height: 3,
  sizeBytes: png.length,
  mimeType: 'image/png',
}
const picture: Block = {
  id: 'blue',
  title: 'Reference',
  kind: 'image',
  glyph: 'display',
  color: 'slate',
  x: -100,
  y: 30,
  width: 100,
  height: 150,
  body: '',
  image: blue,
}

async function pixels(page: Page, snapshot: Pick<Snapshot, 'bytes' | 'mimeType'>) {
  return page.evaluate(
    async (url) => {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(image, 0, 0)
      const data = ctx.getImageData(0, 0, image.width, image.height).data
      let blue = 0
      let violet = 0
      let ink = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 255) blue++
        if (data[i + 2] - data[i] > 45 && data[i] > data[i + 1]) violet++
        if (data[i] < 60 && data[i + 1] < 60 && data[i + 2] < 75) ink++
      }
      return { blue, violet, ink, width: image.width, height: image.height }
    },
    'data:' + snapshot.mimeType + ';base64,' + snapshot.bytes.toString('base64'),
  )
}

test('the agent can see the full diagram and a cropped detail, including dark labels and colored glyphs', async ({
  page,
}) => {
  const service = renderer()
  const board = exampleProject().boards[0]
  const signal = AbortSignal.timeout(15000)
  try {
    const kernel = board.blocks.find((n) => n.id === 'kernel')!
    const region = { x: kernel.x, y: kernel.y, width: kernel.width, height: kernel.height }
    const initial = service.render(board, { signal })
    const controller = new AbortController()
    const cancelled = service.render(board, { signal: controller.signal })
    const closeUp = service.render(board, { signal, region })
    controller.abort(new Error('No longer needed'))
    await expect(cancelled).rejects.toThrow('No longer needed')
    const [full, detail] = await Promise.all([initial, closeUp])
    expect(full.mimeType).toBe('image/png')
    expect(full.width).toBe(1888)
    expect(full.height).toBe(1317)
    expect(full.region.x).toBeLessThan(0)
    expect(full.bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(detail.region).toEqual(region)
    for (const snapshot of [full, detail]) {
      const value = await pixels(page, snapshot)
      expect(value).toMatchObject({ width: snapshot.width, height: snapshot.height })
      expect(value.violet).toBeGreaterThan(500)
      expect(value.ink).toBeGreaterThan(500)
    }
  } finally {
    service.close()
  }
})

test('a snapshot decodes pasted pixels, excludes unrelated files and never reuses the prior board', async ({
  page,
}) => {
  const reads: string[] = []
  const service = renderer((image) => {
    reads.push(image.id)
    if (image.id !== blue.id) throw new Error('Image unavailable')
    return png
  })
  const board = blankBoard()
  const signal = AbortSignal.timeout(15000)
  board.blocks.push(picture, { ...picture, id: 'outside', x: 800, image: { ...blue, id: '0'.repeat(64) } })
  try {
    const region = { x: picture.x, y: picture.y, width: picture.width, height: picture.height }
    const cropped = await service.render(board, { region, signal })
    expect(reads).toEqual([blue.id])
    expect((await pixels(page, cropped)).blue).toBe(cropped.width * cropped.height)
    // Missing files fail the call instead of silently returning a broken scene.
    await expect(service.render(board, { signal })).rejects.toThrow(/could not render/i)
    const empty = await service.render(blankBoard(), { signal, region })
    expect(await pixels(page, empty)).toMatchObject({ blue: 0, violet: 0, ink: 0 })
  } finally {
    service.close()
  }
})

test('snapshot cancellation, invalid crops and excessive decoded image sizes stop processing', async () => {
  const service = renderer()
  const board = blankBoard()
  const signal = AbortSignal.timeout(15000)
  try {
    for (let i = 1; i <= 5; i++)
      board.blocks.push({
        ...picture,
        id: 'tile' + i,
        image: { ...blue, id: String(i).repeat(64), width: 6000, height: 4000 },
      })
    await expect(service.render(board, { signal })).rejects.toThrow(/too many images/i)
    for (const patch of [{ width: 0 }, { width: 5e6 }, { x: 3e6 }, { y: -3e6 }, { height: Infinity }]) {
      await expect(
        service.render(board, { signal, region: { x: 0, y: 0, width: 1, height: 1, ...patch } }),
      ).rejects.toThrow(/region/i)
    }
    const stop = new AbortController()
    const job = service.render(blankBoard(), { signal: stop.signal })
    stop.abort(new Error('Cancelled'))
    await expect(job).rejects.toThrow('Cancelled')
  } finally {
    service.close()
  }
  await expect(service.render(blankBoard(), { signal })).rejects.toThrow(/aborted/i)
})

test('a large textured picture falls back to a bounded JPEG without losing its framing', async ({ page }) => {
  // A seeded pattern reliably exceeds the PNG budget without a binary fixture.
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1024
    const ctx = canvas.getContext('2d')!
    const image = ctx.createImageData(canvas.width, canvas.height)
    let seed = 9
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      image.data[i] = seed & 255
      image.data[i + 1] = (seed >>> 8) & 255
      image.data[i + 2] = (seed >>> 16) & 255
      image.data[i + 3] = 255
    }
    ctx.putImageData(image, 0, 0)
    return canvas.toDataURL('image/jpeg', 0.95).split(',')[1]
  })
  const bytes = Buffer.from(data, 'base64')
  const asset: ImageAsset = {
    id: createHash('sha256').update(bytes).digest('hex'),
    name: 'texture.jpg',
    width: 1024,
    height: 1024,
    sizeBytes: bytes.length,
    mimeType: 'image/jpeg',
  }
  const region = { x: 0, y: 0, width: 1024, height: 1024 }
  const board = blankBoard()
  board.blocks.push({ ...picture, ...region, image: asset })
  const service = renderer(() => bytes)
  try {
    const result = await service.render(board, { signal: AbortSignal.timeout(15000), region })
    expect(result.mimeType).toBe('image/jpeg')
    expect(result.bytes.length).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(await pixels(page, result)).toMatchObject({ width: 1600, height: 1600 })
  } finally {
    service.close()
  }
})

test('a model can inspect the actual pixels of a proposed attachment before any edit is saved', async ({
  page,
}) => {
  const snapshots = new CanvasSnapshots(renderer(() => png))
  const project = blankProject('Device driver')
  const board = project.boards[0]
  const area = { x: 20, y: 30, width: 100, height: 150 }
  const operations = [
    {
      op: 'add_block',
      id: 'reference',
      block: { kind: 'image', attachment: 1, title: 'Reference', ...area },
    },
  ]
  const run = snapshots.wrap(
    {
      workspace: { schema: 1, projects: [project] },
      boardId: board.id,
      projectId: project.id,
      mode: 'design',
      images: [blue],
    },
    (key) => ({
      async run({ signal }) {
        const preview = await snapshots.capture({ key, region: area, operations }, signal)
        const rendered = await pixels(page, preview)
        expect(rendered.blue).toBe(rendered.width * rendered.height)
        expect(preview.description).toContain('Unsaved preview')
        const original = await snapshots.capture({ key, region: area }, signal)
        expect((await pixels(page, original)).blue).toBe(0)
        return 'Checked the preview'
      },
    }),
  )
  try {
    await run.run({ signal: AbortSignal.timeout(15000), onEvent: () => {}, tools: [] })
    expect(board.blocks).toEqual([])
  } finally {
    snapshots.close()
  }
})
