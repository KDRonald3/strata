import { readFile, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, sep } from 'node:path'
import type { Browser, Route } from 'playwright-core'
import type { Board, Bounds, ImageAsset } from '../src/lib/model.ts'
import { inScene } from '../src/lib/geometry.ts'
import { uniqueImages, designImages } from '../src/lib/image-references.ts'

export type Snapshot = {
  bytes: Buffer
  mimeType: 'image/png' | 'image/jpeg'
  width: number
  height: number
  region: Bounds
}

const origin = 'https://strata.invalid'
const maxBytes = 2 * 1024 * 1024
const formats: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.woff2': 'font/woff2',
}
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'"

function imagesFor(board: Board, region?: Bounds) {
  const view = region && {
    left: region.x,
    top: region.y,
    right: region.x + region.width,
    bottom: region.y + region.height,
  }
  const blocks = view ? board.blocks.filter((block) => inScene(view, block)) : board.blocks
  const images = uniqueImages(designImages([{ ...board, blocks }]))
  let pixels = 0
  let bytes = 0
  for (const image of images.values()) {
    pixels += image.width * image.height
    bytes += image.sizeBytes
  }
  if (pixels > 96_000_000 || bytes > 48 * 1024 * 1024 || images.size > 256)
    throw new Error('Too many images in this snapshot. Request a smaller region of the canvas.')
  return images
}

async function launch() {
  const executablePath = process.env.STRATA_CHROMIUM_EXECUTABLE
  if (executablePath && !isAbsolute(executablePath))
    throw new Error('Use an absolute Chromium executable path.')
  try {
    const { chromium } = await import('playwright-core')
    return await chromium.launch({
      executablePath,
      chromiumSandbox: true,
      headless: true,
      timeout: 8000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
    })
  } catch {
    throw new Error('The snapshot browser is unavailable. Check the Strata Chromium installation.')
  }
}

// The browser is idle until the first tool call. Reuse the process briefly
// between inspections, with a new offline context for every drawing.
export class SnapshotRenderer {
  private queue = new Set<() => void>()
  private browser?: Browser
  private idle?: NodeJS.Timeout
  private life = new AbortController()

  constructor(
    private readonly dist: string,
    private readonly readImage: (image: ImageAsset) => Buffer,
  ) {}

  private release() {
    clearTimeout(this.idle)
    void this.browser?.close().catch(() => {})
    this.browser = undefined
  }

  close() {
    this.life.abort()
    this.release()
  }

  // Keep the current owner at the front until its browser context is gone.
  // A cancelled request can leave the queue without waiting for a large render.
  private reserve(signal: AbortSignal) {
    if (this.queue.size >= 8) throw new Error('Several snapshots are in progress. Try again shortly.')
    return new Promise<() => void>((resolve, reject) => {
      const cancel = () => {
        this.queue.delete(start)
        reject(signal.reason)
      }
      const start = () => {
        signal.removeEventListener('abort', cancel)
        resolve(() => {
          this.queue.delete(start)
          this.queue.values().next().value?.()
        })
      }
      this.queue.add(start)
      if (this.queue.size === 1) start()
      else signal.addEventListener('abort', cancel, { once: true })
    })
  }

  async render(board: Board, options: { region?: Bounds; signal: AbortSignal }): Promise<Snapshot> {
    const { region } = options
    const signal = AbortSignal.any([options.signal, this.life.signal, AbortSignal.timeout(20000)])
    signal.throwIfAborted()
    if (
      region &&
      (![region.x, region.y, region.width, region.height].every(Number.isFinite) ||
        Math.abs(region.x) > 2e6 ||
        Math.abs(region.y) > 2e6 ||
        region.width < 1 ||
        region.height < 1 ||
        region.width > 4e6 ||
        region.height > 4e6)
    )
      throw new Error('Choose a finite canvas region with positive width and height.')
    const done = await this.reserve(signal)
    clearTimeout(this.idle)
    const stop = () => this.release()
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const images = imagesFor(board, region)
      // Send a single JSON string across the Playwright boundary. Independently
      // encoding every coordinate of a long pen stroke can dwarf the drawing.
      const drawing = JSON.stringify(board)
      if (Buffer.byteLength(drawing) > 12 * 1024 * 1024)
        throw new Error('This canvas exceeds the snapshot size limit.')
      if (!this.browser?.isConnected()) this.browser = await launch()
      signal.throwIfAborted()
      const snapshot = await this.capture(this.browser, drawing, images, region)
      signal.throwIfAborted()
      return snapshot
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) this.release()
      else if (this.browser) this.idle = setTimeout(stop, 15_000).unref()
      done()
    }
  }

  // Fulfil requests in memory from the packaged drawing entry point and
  // exactly the image assets referenced by this board. Never navigate to a
  // workspace URL, forward credentials, or fetch a URL from board content.
  private async serve(route: Route, dist: string, images: Map<string, ImageAsset>) {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() !== 'GET' || url.origin !== origin || url.search) return route.abort()
    const name = url.pathname
    const id = /^\/api\/images\/([a-f0-9]{64})$/.exec(name)?.[1]
    const image = id && images.get(id)
    if (image) return route.fulfill({ contentType: image.mimeType, body: this.readImage(image) })
    if (name !== '/snapshot.html' && !/^\/assets\/[\w.-]+\.(?:js|css|woff2)$/.test(name)) return route.abort()
    const file = await realpath(join(dist, name))
    if (!file.startsWith(dist + sep)) return route.abort()
    return route.fulfill({
      contentType: formats[extname(name)],
      headers: { 'Content-Security-Policy': csp },
      body: await readFile(file),
    })
  }

  private async capture(
    browser: Browser,
    drawing: string,
    images: Map<string, ImageAsset>,
    region?: Bounds,
  ): Promise<Snapshot> {
    const context = await browser.newContext({
      offline: true,
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 2048, height: 2048 },
    })
    try {
      const dist = await realpath(this.dist)
      await context.route('**/*', (route) =>
        this.serve(route, dist, images).catch(() => route.abort().catch(() => {})),
      )
      const page = await context.newPage()
      await page.goto(origin + '/snapshot.html')
      const frame = await page.evaluate(
        ({ drawing, region }) => window.strataSnapshot(JSON.parse(drawing), region),
        {
          drawing,
          region,
        },
      )
      const clip = { x: 0, y: 0, width: frame.width, height: frame.height }
      const png = await page.screenshot({ clip })
      if (png.length <= maxBytes) return { ...frame, bytes: png, mimeType: 'image/png' }
      for (const quality of [90, 72, 50]) {
        const bytes = await page.screenshot({ clip, type: 'jpeg', quality })
        if (bytes.length <= maxBytes) return { ...frame, bytes, mimeType: 'image/jpeg' }
      }
      throw new Error('Choose a smaller region for this snapshot.')
    } catch {
      throw new Error(
        'Could not render the canvas snapshot. Check the drawing and its images or request a smaller region.',
      )
    } finally {
      await context.close().catch(() => {})
    }
  }
}
