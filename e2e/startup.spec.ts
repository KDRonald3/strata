import { expect, test } from './support/workspace'

test('loads the workspace in parallel with the editor and retries a failed request once', async ({
  page,
}) => {
  // Delay the large editor module so a fast API failure reaches the tiny
  // startup module before React mounts. A sequential load would deadlock.
  let release!: () => void
  const gate = new Promise<void>((done) => {
    release = done
  })
  await page.route('**/assets/index-*.js', async (route) => {
    await gate
    await route.continue()
  })
  let requests = 0
  await page.route('**/api/state', async (route) => {
    requests++
    expect(route.request().method()).toBe('POST')
    expect(route.request().headers()['x-strata']).toBe('1')
    if (requests === 1) await route.fulfill({ status: 503, json: { error: 'Workspace unavailable' } })
    else await route.continue()
  })
  try {
    const failed = page.waitForResponse('**/api/state', { timeout: 7000 })
    await page.goto('/', { waitUntil: 'commit' })
    expect((await failed).status()).toBe(503)
    await expect(page.getByRole('img', { name: 'Loading Strata' })).toBeVisible()
  } finally {
    release()
  }
  await expect(page.getByText('Workspace unavailable')).toBeVisible()
  expect(requests).toBe(1)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('region', { name: 'Architecture editor' })).toBeVisible()
  expect(requests).toBe(2)

  // Icon definitions are trimmed only in production. Check the regular,
  // selected and decorative variants rendered by the first two screens.
  const blank = page.locator('svg[viewBox="0 0 256 256"]:empty')
  await expect(page.locator('.dock-select svg path')).toHaveCount(1)
  await expect(blank).toHaveCount(0)
  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(page.locator('.new-chat .thumbnail svg path')).toHaveCount(2)
  await expect(blank).toHaveCount(0)
})
