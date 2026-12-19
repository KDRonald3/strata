import { expect, openWorkspace, test } from './support/workspace'

test('the desktop keeps local save and computer labels', async ({ page }) => {
  await openWorkspace(page, 'split')
  await expect(page.getByRole('status').filter({ hasText: 'Saved locally' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Choose workspace', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox', { name: 'Computer' }).locator('option:checked')).toHaveText(
    'Demo Laptop (this computer)',
  )
  await dialog.getByRole('button', { name: 'Access', exact: true }).click()
  await expect(dialog).toContainText('Auto access on this computer')
})

const primaryT3 = {
  remoteComputer: 'studio',
  origin: 'https://studio.tail123.ts.net',
  environmentId: 'demo-laptop',
  available: true,
}
for (const separate of [false, true])
  test(
    'a remote browser distinguishes storage, drafts and agent computers with ' +
      (separate ? 'a separate T3 host' : 'T3 on the Strata host'),
    async ({ page, request, baseURL }) => {
      // The browser sees a synthetic HTTPS origin. Only the isolated loopback
      // fixture handles requests. Closing the stream simulates losing the link.
      const origin = 'https://workshop.tail123.ts.net:4317'
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText(text: string) {
              document.body.dataset.copied = text
              return Promise.resolve()
            },
          },
        })
      })
      let disconnect!: () => void
      const stream = new Promise<void>((resolve) => {
        disconnect = resolve
      })
      await page.route('**/*', async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== origin) return route.abort()
        if (separate && url.pathname === '/api/t3/status')
          return route.fulfill({ json: { ...primaryT3, connected: true, access: 'auto' } })
        if (url.pathname === '/api/events') {
          await stream
          return route.fulfill({ status: 204 })
        }
        const response = await request.fetch(baseURL + url.pathname + url.search, {
          method: req.method(),
          headers: { 'accept-encoding': 'identity', 'content-type': 'application/json', 'x-strata': '1' },
          data: req.postDataBuffer() ?? undefined,
        })
        await route.fulfill({ response })
      })
      try {
        await page.setViewportSize({ width: 375, height: 667 })
        await page.goto(origin)
        const dialog = page.getByRole('dialog')
        await expect(page.getByRole('status').filter({ hasText: 'Saved to workshop' })).toHaveCount(1)
        await page.getByRole('button', { name: 'Workspace actions' }).click()
        await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
        await expect(dialog.getByRole('heading', { name: 'Data on workshop' })).toBeVisible()
        await expect(dialog).toContainText('Unsent drafts stay in this browser.')
        const copy = dialog.getByRole('button', { name: /Copy private link/ })
        await expect(copy).toHaveAttribute('title', origin + '/')
        await copy.click()
        await expect(page.locator('body')).toHaveAttribute('data-copied', origin + '/')
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        const account = dialog.getByRole('button', { name: 'T3 Code access' })
        if (separate) await expect(account).toContainText('studio · Connected')
        await account.click()
        const computerName = separate ? 'studio' : 'workshop'
        await expect(dialog).toContainText('Auto access on ' + computerName)
        await expect(dialog.getByLabel('One-time pairing code')).toHaveCount(0)
        if (separate) await expect(dialog).toContainText('Strata saves your work on workshop.')
        await expect(dialog).not.toContainText('on this computer')
        await dialog.getByRole('button', { name: 'Workspace', exact: true }).click()
        const computer = dialog.getByRole('combobox', { name: 'Computer' })
        const hostLabel = separate ? 'studio (T3 host)' : 'workshop (Strata host)'
        await expect(computer.locator('option:checked')).toHaveText(hostLabel)
        await expect(dialog).toContainText('its own folder on ' + computerName + '.')
        await computer.selectOption({ label: 'Demo Workstation' })
        await expect(dialog).toContainText('its own folder on Demo Workstation.')
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        await dialog.getByRole('button', { name: 'Threads', exact: true }).click()
        await expect(computer.locator('option:checked')).toHaveText(hostLabel)
        await dialog.getByRole('textbox', { name: 'Find a T3 thread' }).fill('No matching thread title')
        await expect(dialog).toContainText('No matching threads on ' + computerName + '.')
        await expect(dialog).toContainText('search on workshop.')
        await page.keyboard.press('Escape')
      } finally {
        disconnect()
      }
      await page.getByRole('button', { name: 'Check save status' }).click()
      await expect(page.getByRole('alert')).toContainText('Can’t reach Strata on workshop. Check Tailscale')
    },
  )

test('Strata has a standalone app entry with same-origin launch and icons', async ({
  page,
  request,
  baseURL,
}) => {
  await openWorkspace(page, 'split')
  const manifest = await page.locator('link[rel=manifest]').getAttribute('href')
  expect(manifest).toBe('/strata.webmanifest')
  const response = await request.get(manifest!)
  expect(response.headers()['content-type']).toContain('application/manifest+json')
  const data = await response.json()
  expect(data).toMatchObject({
    name: 'Strata',
    id: '/strata',
    display: 'standalone',
    start_url: '/strata',
    scope: '/',
  })
  for (const size of [192, 512]) {
    const icon = data.icons.find((i: { sizes: string }) => i.sizes === size + 'x' + size)
    expect(new URL(icon.src, baseURL).origin).toBe(baseURL)
    const image = await request.get(icon.src)
    expect(image.headers()['content-type']).toBe('image/png')
    const bytes = await image.body()
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([size, size])
  }
  await page.goto(data.start_url)
  await expect(page.getByRole('region', { name: 'Architecture editor' })).toBeVisible()
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('button', { name: /Copy private link/ })).toHaveCount(0)
})

test('remote pairing stays private and is scoped to the current T3 server and grant', async ({ page }) => {
  const first = { ...primaryT3, connected: false }
  const replacement = {
    ...first,
    remoteComputer: 'other',
    origin: 'https://other.tail123.ts.net',
    environmentId: 'other-t3',
  }
  const posted: unknown[] = []
  // Simulate a T3 configuration change while a one-time code is on screen.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        window.addEventListener('fixture-connection', (e) => {
          const info = { type: 'connection', status: (e as CustomEvent).detail }
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(info) }))
        })
      }
    }
  })
  await page.route('**/api/t3/status', (route) => route.fulfill({ json: first }))
  await page.route('**/api/t3/connect', (route) => {
    const data = route.request().postDataJSON()
    posted.push(data)
    if (posted.length === 1) return route.fulfill({ status: 400, json: { error: 'The code expired.' } })
    return route.fulfill({ json: { ...first, access: data.access, connected: true } })
  })
  await page.route('**/api/t3/target', (route) =>
    route.fulfill({ json: { bindings: {}, target: route.request().postDataJSON().target } }),
  )
  await page.route('**/api/t3/disconnect', (route) => route.fulfill({ json: first }))
  await openWorkspace(page, 'split')
  await page.getByRole('button', { name: 'Connect T3 Code', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const action = (name: string) => dialog.getByRole('button', { name, exact: true })
  const permission = dialog.getByRole('combobox', { name: 'Access level' })
  const code = dialog.getByLabel('One-time pairing code')
  const connect = action('Connect T3 Code')
  await expect(dialog).toContainText('Running on studio')
  await expect(code).toHaveAttribute('type', 'password')
  await expect(code).toHaveAttribute('autocomplete', 'one-time-code')
  await expect(code).toHaveAccessibleDescription(/On studio, open T3 Code .*Sharing & access/)
  await expect(connect).toBeDisabled()
  await code.fill('  ')
  await expect(connect).toBeDisabled()
  await code.fill('dummy-old-code')
  await expect(connect).toBeEnabled()
  for (const status of [replacement, first]) {
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-connection', { detail })),
      status,
    )
    await expect(dialog).toContainText('Running on ' + status.remoteComputer)
    await expect(code).toHaveValue('')
    await expect(connect).toBeDisabled()
  }
  expect(posted).toHaveLength(0)
  await code.fill(' dummy-expired-code ')
  await code.press('Enter')
  await expect(dialog).toContainText('The code expired.')
  await expect(code).toHaveValue('')
  await expect(connect).toBeDisabled()
  await code.fill(' dummy-new-code ')
  await connect.click()
  await expect(dialog.getByRole('combobox', { name: 'Computer' }).locator('option:checked')).toHaveText(
    'studio (T3 host)',
  )
  await action('Access').click()
  await expect(code).toHaveCount(0)
  await expect(action('Continue')).toBeEnabled()
  await permission.selectOption('auto')
  await expect(action('Update access')).toBeDisabled()
  await code.fill('dummy-abandoned-code')
  await permission.selectOption('approval-required')
  await expect(code).toHaveCount(0)
  await permission.selectOption('auto')
  await expect(code).toHaveValue('')
  await code.fill('dummy-change-code')
  await action('Update access').click()
  await expect(dialog.getByRole('combobox', { name: 'Computer' })).toBeVisible()
  const pin = { origin: first.origin, environmentId: first.environmentId }
  expect(posted).toEqual([
    { ...pin, access: 'approval-required', pairingCode: 'dummy-expired-code' },
    { ...pin, access: 'approval-required', pairingCode: 'dummy-new-code' },
    { ...pin, access: 'auto', pairingCode: 'dummy-change-code' },
  ])
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption('approval-required')
  const target = page.waitForRequest('**/api/t3/target')
  await action('Use workspace').click()
  expect((await target).postDataJSON()).toMatchObject({
    viaEnvironmentId: first.environmentId,
    target: { environmentLabel: 'studio' },
  })
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await dialog.getByRole('button', { name: 'T3 Code access' }).click()
  await permission.selectOption('approval-required')
  await code.fill('dummy-never-disconnect-with-code')
  const disconnect = page.waitForRequest('**/api/t3/disconnect')
  await action('Disconnect').click()
  expect((await disconnect).postDataJSON()).toEqual({
    access: 'approval-required',
    viaEnvironmentId: first.environmentId,
  })
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('dummy-')
})
