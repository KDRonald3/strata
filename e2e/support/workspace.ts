import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type Page } from '@playwright/test'

export { expect }

// Keep both halves of the workspace isolated. Changing the browser context alone
// would leave the previous test's project, T3 grants and threads in SQLite.
export const test = base.extend({
  context: async ({ context }, use) => {
    const errors: string[] = []
    context.on('weberror', (event) => errors.push(event.error().message))
    context.on('console', (event) => {
      if (event.type() === 'error' && /Content Security Policy/i.test(event.text())) errors.push(event.text())
    })
    await use(context)
    expect(errors, 'No browser exceptions or blocked resources').toEqual([])
  },
  baseURL: async ({}, use, info) => {
    const dist = process.env.STRATA_E2E_DIST_DIR
    if (!dist) throw new Error('Run Playwright with the Strata project configuration.')
    const folder = await mkdtemp(join(tmpdir(), 'strata-browser-'))
    const server = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './e2e/support/simulated-t3.ts', 'server/index.ts', '--port', '0'],
      {
        cwd: new URL('../../', import.meta.url),
        env: {
          PATH: process.env.PATH,
          HOME: folder,
          TMPDIR: tmpdir(),
          STRATA_DATA_DIR: folder,
          STRATA_DIST_DIR: dist,
          STRATA_MODEL_DIR: process.env.STRATA_E2E_MODEL_DIR || join(folder, 'no-model'),
          STRATA_SEARCH_IDLE_MS: process.env.STRATA_E2E_SEARCH_IDLE_MS,
          T3CODE_HOME: join(folder, 'no-live-t3'),
          STRATA_T3_BINARY: join(folder, 'no-live-t3', 'missing'),
          STRATA_SIMULATE_T3: '1',
          STRATA_SIMULATION_TICK_MS: '450',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const exited = once(server, 'exit')
    let log = ''
    server.stderr.on('data', (chunk) => {
      log += chunk
    })
    try {
      const url = await new Promise<string>((resolve, reject) => {
        server.stdout.on('data', (chunk) => {
          log += chunk
          const match = log.match(/Strata running at (http:\/\/127\.0\.0\.1:\d+)\s/)
          if (match) resolve(match[1])
        })
        server.once('error', reject)
        server.once('exit', () => reject(new Error('Strata failed to start. ' + log)))
      })
      await use(url)
    } finally {
      server.kill('SIGTERM')
      const force = setTimeout(() => server.kill('SIGKILL'), 3000)
      try {
        await exited
        if (info.status !== info.expectedStatus) {
          await info.attach('strata-server.log', { body: log, contentType: 'text/plain' })
        }
      } finally {
        clearTimeout(force)
        await rm(folder, { recursive: true, force: true })
      }
    }
  },
})

export async function openWorkspace(page: Page, layout: 'canvas' | 'split' = 'canvas') {
  // Split tests exercise the unmodified first-run preferences.
  if (layout === 'canvas')
    await page.addInitScript(() => {
      if (localStorage.getItem('strata.layout') === null)
        localStorage.setItem('strata.layout', JSON.stringify('canvas'))
    })
  const response = await page.goto('/')
  expect(response?.headers()['content-security-policy']).toContain("default-src 'self'")
  await expect(page.getByRole('region', { name: 'Architecture editor' })).toBeVisible()
  await page.evaluate(async () => {
    await document.fonts.ready
  })
}

export async function saved(page: Page) {
  await expect(page.getByRole('status').filter({ hasText: 'Saved locally' })).toHaveCount(1)
}
