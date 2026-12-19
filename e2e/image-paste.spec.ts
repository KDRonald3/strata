import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { Project } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const kernel = 'Kernel architecture'
const stage = (page: Page) => page.locator('svg.stage')
const pictures = (page: Page) => stage(page).locator('[data-node].type-image')
const instruction = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const draft = (page: Page) => page.locator('.composer .image-thumb')
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const preview = (page: Page) => page.getByRole('dialog', { name: 'Image preview' })

async function switchThread(page: Page, title: string) {
  await page.getByRole('button', { name: /^Switch thread/ }).click()
  await page.getByRole('menuitem', { name: title, exact: true }).click()
}

async function cite(page: Page, quote: string) {
  const passage = page.locator('.answer-copy .md strong').filter({ hasText: quote })
  await passage.scrollIntoViewIfNeeded()
  await passage.evaluate((el) => window.getSelection()!.selectAllChildren(el))
  await button(page, 'Cite').click()
  const comment = page.getByRole('textbox', { name: 'Citation comment' })
  await expect(comment).toBeFocused()
  return comment
}

async function project(request: APIRequestContext) {
  const result = await request.post('/api/state', { headers, data: {} })
  await expect(result).toBeOK()
  return ((await result.json()) as WorkspaceData).workspace.projects[0]
}

async function connect(page: Page, request: APIRequestContext) {
  const initial = await project(request)
  const target = {
    environmentLabel: 'Demo Laptop',
    projectId: 'orbit',
    projectTitle: 'Orbit OS',
    runtimeMode: 'approval-required',
    model: 'codex-demo',
    instanceId: 'demo',
  }
  await expect(
    await request.post('/api/t3/target', { headers, data: { projectId: initial.id, target } }),
  ).toBeOK()
  await openWorkspace(page, 'split')
  await expect(button(page, 'Demo Laptop · Orbit OS')).toBeVisible()
  return initial.threads.find((t) => t.title === kernel)!.messages.length
}

async function sent(request: APIRequestContext, title: string, previous = 0) {
  const read = async () => (await project(request)).threads.find((t) => t.title === title)?.messages ?? []
  await expect
    .poll(
      async () => {
        const messages = await read()
        return messages.length === previous + 2 && !!messages.at(-1)?.finishedAt
      },
      { timeout: 15_000 },
    )
    .toBe(true)
  const messages = await read()
  const reply = messages.at(-1)!
  expect(reply.error).toBeFalsy()
  expect(reply).toMatchObject({ role: 'assistant', text: expect.stringMatching(/\S/) })
  return messages.at(-2)!
}

// Distinct pixels make it possible to detect crossed uploads even if the names survive.
async function png(page: Page, name: string) {
  return page.evaluate((label) => {
    const canvas = document.createElement('canvas')
    canvas.width = 180
    canvas.height = 90
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ff00ff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = 'black'
    ctx.fillText(label, 10, 30)
    return canvas.toDataURL('image/png').split(',')[1]
  }, name)
}

async function hasMagenta(page: Page, source: string) {
  return page.evaluate(async (src) => {
    const image = new Image()
    image.src = src
    await image.decode()
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(image, 0, 0, 300, 150)
    const pixels = ctx.getImageData(0, 0, 300, 150).data
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 245 && pixels[i + 1] < 10 && pixels[i + 2] > 245) return true
    }
    return false
  }, source)
}

async function paste(target: Locator, names: string[], native = false) {
  const images = await Promise.all(
    names.map(async (name) => ({ name, data: await png(target.page(), name) })),
  )
  await target.focus()
  await target.evaluate(
    async (el, { images, native }) => {
      const clipboardData = new DataTransfer()
      for (const { name, data } of images) {
        const bytes = Uint8Array.from(atob(data), (v) => v.charCodeAt(0))
        clipboardData.items.add(new File([bytes], name, { type: 'image/png' }))
      }
      if (native) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': clipboardData.files[0] })])
        return
      }
      // Copying a picture from another application may include a text fallback.
      clipboardData.setData('text/plain', 'https://example.invalid/not-the-prompt')
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    },
    { images, native },
  )
  if (native) await target.press('Control+v')
}

test('a native screenshot takes precedence over a copied component and stays editable after undo', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await openWorkspace(page)
  const tiles = stage(page).locator('.tile-hit')
  const before = await tiles.count()
  await button(stage(page), 'Shell').click()
  await page.keyboard.press('Control+c')
  await expect(page.getByRole('status').filter({ hasText: 'Copied 1 item' })).toBeVisible()
  await paste(stage(page), ['capture.png'], true)
  const image = pictures(page)
  const tile = image.locator('.tile-hit')
  await expect(tile).toHaveAttribute('aria-pressed', 'true')
  await expect(tiles).toHaveCount(before + 1)
  await expect(draft(page)).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect(tiles).toHaveCount(before)
  await page.keyboard.press('Control+Shift+z')
  await tile.click()
  const origin = (await tile.boundingBox())!
  await tile.hover()
  await page.mouse.down()
  await page.mouse.move(origin.x + origin.width / 2 + 40, origin.y + origin.height / 2 + 20, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await tile.boundingBox())!.x).toBeGreaterThan(origin.x + 30)
  const start = (await tile.boundingBox())!
  const grip = image.locator('[data-resize="se"]')
  await grip.hover()
  await page.mouse.down()
  await page.mouse.move(start.x + start.width + 84, start.y + start.height + 12, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await tile.boundingBox())!.width).toBeGreaterThan(start.width)
  await saved(page)
  const block = (await project(request)).boards[0].blocks.find((b) => b.kind === 'image')!
  expect(block.width / block.height).toBeCloseTo(2, 1)
  expect(block.image).toMatchObject({ width: 180, height: 90, mimeType: 'image/png' })
  await page.reload()
  await expect(image.locator('image')).toHaveAttribute('href', '/api/images/' + block.image!.id)
  await tile.dblclick()
  await expect(preview(page).locator('img')).toHaveJSProperty('naturalWidth', 180)
  await page.keyboard.press('Escape')
  await expect(preview(page)).toHaveCount(0)
  await tile.click()
  await page.keyboard.press('Control+c')
  await expect(page.getByRole('status').filter({ hasText: 'Copied image' })).toBeVisible()
  await instruction(page).press('Control+v')
  await expect(draft(page).locator('img')).toHaveJSProperty('naturalWidth', 180)
  await expect(instruction(page)).toHaveValue('')
  await expect(image).toHaveCount(1)
})

test('a picture on the canvas can be attached to a prompt and stays in its saved version', async ({
  page,
}) => {
  await openWorkspace(page)
  await paste(stage(page), ['diagram.png'])
  const tile = pictures(page).locator('.tile-hit')
  await tile.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Attach to prompt/ }).click()
  const href = await pictures(page).locator('image').getAttribute('href')
  await expect(draft(page).locator('img')).toHaveAttribute('src', href!)
  await button(page, 'Remove image · diagram.png').click()
  await expect(draft(page)).toHaveCount(0)
  await tile.click()
  await page.keyboard.press('Control+s')
  const save = page.getByRole('dialog', { name: 'Save version' })
  await save.getByRole('textbox', { name: 'Version name' }).fill('Visual reference')
  await button(save, 'Save v4').click()
  await saved(page)
  await tile.click()
  await page.keyboard.press('Delete')
  await expect(pictures(page)).toHaveCount(0)
  await saved(page)
  await page.getByRole('button', { name: /^View version history/ }).click()
  await page
    .getByRole('complementary', { name: 'Project navigation' })
    .getByRole('button', { name: /Visual reference/ })
    .click()
  await expect(pictures(page).locator('image')).toHaveAttribute('href', href!)
  await paste(stage(page), ['locked.png'])
  await button(page, 'Close preview').click()
  await expect(pictures(page)).toHaveCount(0)
  await expect(draft(page)).toHaveCount(0)
})

test('pasted images stay with their draft, references and inline citations through reload and send', async ({
  page,
  request,
}) => {
  const before = await connect(page, request)
  const note = 'Compare both diagrams.'
  const input = instruction(page)
  await input.fill('@Shell')
  await input.press('Tab')
  await input.fill(note)
  await paste(input, ['discard.png', 'first.png'])
  await expect(draft(page)).toHaveCount(2)
  await button(page, 'Remove image · discard.png').click()
  await expect(input).toHaveValue(note)
  const comment = await cite(page, 'IPC')
  await comment.fill('Where is this boundary?')
  await comment.press('Enter')
  await expect(input).toHaveAttribute('contenteditable', 'true')
  await paste(input, ['second.png'])
  await expect(draft(page)).toHaveCount(2)
  await expect(pictures(page)).toHaveCount(0)
  await switchThread(page, 'Memory isolation')
  await expect(draft(page)).toHaveCount(0)
  await switchThread(page, kernel)
  await page.reload()
  await expect(draft(page)).toHaveCount(2)
  await expect(button(page, 'Remove Shell')).toBeVisible()
  await button(page, 'Send message').click()
  const message = await sent(request, kernel, before)
  expect(message.text.trim()).toBe(note)
  expect(message.refs).toContainEqual(expect.objectContaining({ blockId: 'shell' }))
  expect(message.citations).toMatchObject([{ quote: 'IPC', comment: 'Where is this boundary?' }])
  expect(message.images?.map((image) => image.name)).toEqual(['first.png', 'second.png'])
  await page.reload()
  await expect(draft(page)).toHaveCount(0)
  const copy = page.locator('.user-copy').last()
  await expect(copy.locator('.image-thumb')).toHaveCount(2)
  await button(copy, 'View image · second.png').click()
  await expect(preview(page).locator('img')).toHaveAttribute('src', '/api/images/' + message.images![1].id)
})

test('an image-only prompt survives a failed launch and retry without placeholder text', async ({
  page,
  request,
}) => {
  const before = await connect(page, request)
  await paste(instruction(page), ['screenshot.png'])
  await expect(draft(page)).toHaveCount(1)
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error: 'Retry launch' } }), {
    times: 1,
  })
  await button(page, 'Send message').click()
  await button(page, 'Retry').click()
  await expect(draft(page)).toHaveCount(1)
  await expect(instruction(page)).toHaveValue('')
  await button(page, 'Send message').click()
  // Retry keeps the failed exchange in history and starts a second one.
  expect(await sent(request, kernel, before + 2)).toMatchObject({
    role: 'user',
    text: '',
    images: [{ name: 'screenshot.png' }],
  })
  await expect(draft(page)).toHaveCount(0)
})

test('a citation keeps its own images through canceled edits, reload and send', async ({ page, request }) => {
  const before = await connect(page, request)
  const editor = page.getByRole('dialog', { name: 'Citation comment' })
  const chip = page.locator('.composer .citation')
  const comment = await cite(page, 'IPC')
  await paste(comment, ['original.png'])
  await expect(button(editor, 'View image · original.png')).toBeVisible()
  await expect(comment).toHaveValue('')
  await expect(button(editor, 'Send')).toBeEnabled()
  await comment.fill('Check this hop.')
  await button(editor, 'Save').click()
  await button(chip, 'Edit citation').click()
  await button(editor, 'Remove image · original.png').click()
  await paste(comment, ['discard.png'])
  await expect(button(editor, 'View image · discard.png')).toBeVisible()
  await button(editor, 'Cancel').click()
  await button(editor, 'Discard').click()
  await button(chip, 'Edit citation').click()
  await expect(comment).toHaveValue('Check this hop.')
  await expect(editor.locator('.image-thumb')).toHaveCount(1)
  await button(editor, 'Remove image · original.png').click()
  await paste(comment, ['corrected.png'])
  await expect(button(editor, 'View image · corrected.png')).toBeVisible()
  await comment.fill('Recheck this hop.')
  await button(editor, 'Save').click()
  await expect(editor).toHaveCount(0)
  await page.reload()
  await button(chip, 'Edit citation').click()
  await expect(comment).toHaveValue('Recheck this hop.')
  await button(editor, 'View image · corrected.png').click()
  await expect(preview(page).locator('img')).toHaveJSProperty('naturalWidth', 180)
  await button(preview(page), 'Close image preview').click()
  await button(editor, 'Send').click()
  const message = await sent(request, kernel, before)
  expect(message.images ?? []).toEqual([])
  expect(message.citations).toMatchObject([
    { quote: 'IPC', comment: 'Recheck this hop.', images: [{ name: 'corrected.png' }] },
  ])
  await page.reload()
  const copy = page.locator('.user-copy').last()
  await expect(copy.locator('.image-thumb')).toHaveCount(1)
  await button(copy.locator('.citation .image-thumb'), 'View image · corrected.png').click()
  await expect(preview(page).locator('img')).toHaveJSProperty('naturalWidth', 180)
})

test('Attach canvas snapshot sends a bounded image of the whole design including pasted pixels', async ({
  page,
  request,
}) => {
  const before = await connect(page, request)
  await paste(stage(page), ['diagram.png'])
  await expect(pictures(page)).toHaveCount(1)
  const original = await pictures(page).locator('image').getAttribute('href')
  await instruction(page).fill('Review the complete design.')
  await button(page, 'Add context').click()
  await page.getByRole('menuitem', { name: 'Attach canvas snapshot' }).click()
  await button(draft(page), 'View image · System overview.png').click()
  const source = await preview(page).locator('img').getAttribute('src')
  expect(source).not.toBe(original)
  expect(await hasMagenta(page, source!)).toBe(true)
  await button(preview(page), 'Close image preview').click()
  await button(page, 'Send message').click()
  const message = await sent(request, kernel, before)
  expect(message.images).toMatchObject([{ name: 'System overview.png', mimeType: 'image/png' }])
  const snapshot = message.images![0]
  expect('/api/images/' + snapshot.id).toBe(source)
  expect(Math.max(snapshot.width, snapshot.height)).toBeLessThanOrEqual(2048)
  expect(snapshot.width).toBeGreaterThan(180)
  await expect(pictures(page)).toHaveCount(1)
})

test('a failed upload blocks accidental text-only sends until the error is cleared or the image is removed', async ({
  page,
  request,
}) => {
  const before = await connect(page, request)
  const input = instruction(page)
  const text = 'Review this screenshot.'
  const send = button(page, 'Send message')
  const error = page.getByRole('alert').filter({ hasText: 'Upload interrupted' })
  await input.fill(text)
  await paste(input, ['original.png'])
  await expect(draft(page)).toHaveCount(1)
  await page.route(
    '**/api/images',
    (route) => route.fulfill({ status: 503, json: { error: 'Upload interrupted' } }),
    { times: 2 },
  )
  await paste(input, ['replacement.png'])
  await expect(error).toBeVisible()
  await expect(send).toBeDisabled()
  await input.press('Enter')
  await expect(input).toHaveValue(text)
  await button(page, 'Remove image · original.png').click()
  await expect(error).toHaveCount(0)
  await expect(send).toBeEnabled()
  await paste(input, ['replacement.png'])
  await expect(error).toBeVisible()
  await expect(send).toBeDisabled()
  await button(page, 'Dismiss image error').click()
  await expect(error).toHaveCount(0)
  await expect(send).toBeEnabled()
  await paste(input, ['replacement.png'])
  await expect(draft(page)).toHaveCount(1)
  await send.click()
  expect(await sent(request, kernel, before)).toMatchObject({
    text,
    images: [{ name: 'replacement.png' }],
  })
})

test('an upload in progress follows its original discussion without taking over the next draft', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const input = instruction(page)
  await input.fill('Initial question')
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/api/images',
    async (route) => {
      await hold
      await route.continue()
    },
    { times: 1 },
  )
  const started = page.waitForRequest('**/api/images')
  try {
    await paste(input, ['kernel.png'])
    await started
    await expect(page.locator('.composer .image-pending')).toBeVisible()
    await expect(button(page, 'Send message')).toBeDisabled()
    await input.fill('Revised kernel question')
    await switchThread(page, 'Memory isolation')
    await expect(page.locator('.composer .image-pending')).toHaveCount(0)
    await input.fill('Unrelated memory question')
    await expect(button(page, 'Send message')).toBeEnabled()
  } finally {
    release()
  }
  // Wait for decoding and draft persistence while the other thread is still
  // active. Switching back before either step could hide a misrouted upload.
  await page.waitForFunction(() =>
    Object.keys(localStorage).some(
      (key) => key.startsWith('strata.compose/') && localStorage.getItem(key)?.includes('kernel.png'),
    ),
  )
  await expect(input).toHaveValue('Unrelated memory question')
  await expect(draft(page)).toHaveCount(0)
  await switchThread(page, kernel)
  await expect(button(draft(page), 'View image · kernel.png')).toBeVisible()
  await expect(input).toHaveValue('Revised kernel question')
  await page.reload()
  await expect(draft(page)).toHaveCount(1)
  await switchThread(page, 'Memory isolation')
  await expect(input).toHaveValue('Unrelated memory question')
  await expect(draft(page)).toHaveCount(0)
  await expect(pictures(page)).toHaveCount(0)
})

test('each parallel agent receives only the image pasted into its own task', async ({ page, request }) => {
  await connect(page, request)
  const tasks = ['Inspect the driver', 'Inspect the kernel']
  await button(page, 'Agents').click()
  await button(page, 'Run agents').click()
  const form = page.getByRole('dialog', { name: 'Run agents in parallel' })
  for (const [i, task] of tasks.entries()) {
    const field = form.getByRole('textbox', { name: 'Agent ' + (i + 1) + ' task' })
    await field.fill(task)
    await paste(field, ['task-' + i + '.png'])
    await expect(form.locator('.image-thumb')).toHaveCount(i + 1)
  }
  await button(form, 'Run 2 agents').click()
  const messages = await Promise.all(tasks.map((task) => sent(request, task)))
  for (const [i, message] of messages.entries()) {
    expect(message).toMatchObject({ role: 'user', text: tasks[i], images: [{ name: 'task-' + i + '.png' }] })
  }
  expect(messages[0].images![0].id).not.toBe(messages[1].images![0].id)
  await expect(pictures(page)).toHaveCount(0)
  await expect(draft(page)).toHaveCount(0)
})

test('an image-only agent task stays local when a linked T3 target cannot accept images', async ({
  page,
  request,
}) => {
  await connect(page, request)
  await button(page, 'Agents').click()
  await button(page, 'Run agents').click()
  const form = page.getByRole('dialog', { name: 'Run agents in parallel' })
  const run = button(form, 'Run 1 agent')
  const launches: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/run')) launches.push(r.url())
  })
  await paste(form.getByRole('textbox', { name: 'Agent 1 task' }), ['target.png'])
  await expect(run).toBeEnabled()
  await button(form, 'Choose a different workspace').first().click()
  await form.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await form.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await form.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await expect(form).toContainText('T3 Code can only receive images on its primary computer')
  await expect(run).toBeDisabled()
  await form.locator('form').evaluate((el: HTMLFormElement) => el.requestSubmit())
  await expect(form).toBeVisible()
  expect(launches).toHaveLength(0)
  await button(form, 'Use project default').click()
  await run.click()
  expect(await sent(request, 'target.png')).toMatchObject({ text: '', images: [{ name: 'target.png' }] })
  expect(launches).toHaveLength(1)
})

async function download(page: Page, type: RegExp) {
  await button(page, 'Workspace actions').click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Export' })
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: type }).click(),
  ])
  return readFile(await file.path())
}

test('artwork and project backups carry image bytes and a fresh import restores missing assets', async ({
  page,
  request,
}) => {
  await openWorkspace(page)
  await paste(stage(page), ['diagram.png'])
  await expect(pictures(page)).toHaveCount(1)
  await saved(page)
  const svg = (await download(page, /Vector image/)).toString()
  expect(svg).toContain('data:image/png;base64,')
  expect(svg).not.toContain('/api/images/')
  const raster = await download(page, /PNG image/)
  expect(await hasMagenta(page, 'data:image/png;base64,' + raster.toString('base64'))).toBe(true)
  const archive = JSON.parse((await download(page, /Project backup/)).toString()) as {
    schema: number
    project: Project
    images: Record<string, string>
  }
  expect(archive.schema).toBe(6)
  const image = archive.project.boards[0].blocks.find((b) => b.kind === 'image')!.image!
  const hash = (data: string) => createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')
  expect(hash(archive.images[image.id])).toBe(image.id)
  expect(JSON.stringify(await project(request))).not.toContain(archive.images[image.id])
  const canvas = JSON.parse((await download(page, /Obsidian canvas/)).toString())
  expect(canvas.strata.images).toEqual(archive.images)
  expect(canvas.nodes).toContainEqual(
    expect.objectContaining({ strata: expect.objectContaining({ kind: 'image', image }) }),
  )

  // Use bytes the host has never seen so the original upload cannot mask a broken restore.
  const fresh = await png(page, 'imported')
  image.id = hash(fresh)
  image.sizeBytes = Buffer.byteLength(fresh, 'base64')
  archive.images = { [image.id]: fresh }
  await page.getByRole('button', { name: /^Switch project/ }).click()
  await page.getByRole('menuitem', { name: 'Import project' }).click()
  await page.getByLabel('Choose a file').setInputFiles({
    name: 'restored.strata.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  })
  await expect(pictures(page).locator('image')).toHaveAttribute('href', '/api/images/' + image.id)
  const restored = await request.get('/api/images/' + image.id)
  await expect(restored).toBeOK()
  expect((await restored.body()).toString('base64')).toBe(fresh)
})

test('the main composer cannot send a half-uploaded citation reply', async ({ page, request }) => {
  const before = await connect(page, request)
  const launches: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/run')) launches.push(r.url())
  })
  await instruction(page).fill('Look at this IPC route.')
  const field = await cite(page, 'IPC')
  const editor = page.getByRole('dialog', { name: 'Citation comment' })
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/api/images',
    async (route) => {
      await pending
      await route.continue()
    },
    { times: 1 },
  )
  try {
    await paste(field, ['route.png'])
    await expect(editor.locator('.image-pending')).toBeVisible()
    await expect(button(editor, 'Send')).toBeDisabled()
    await button(page, 'Send message').click()
    await expect(editor).toBeVisible()
    expect(launches).toHaveLength(0)
  } finally {
    release()
  }
  await expect(button(editor, 'View image · route.png')).toBeVisible()
  await button(editor, 'Send').click()
  const message = await sent(request, kernel, before)
  expect(launches).toHaveLength(1)
  expect(message).toMatchObject({
    text: 'Look at this IPC route.',
    citations: [{ quote: 'IPC', images: [{ name: 'route.png' }] }],
  })
})

test('file pickers and drops keep images in the chosen surface, even above an existing flow label', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const data = await png(page, 'Over an edge')
  const file = { name: 'reference.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') }
  const picker = page.waitForEvent('filechooser')
  await button(page, 'Attach images').click()
  await (await picker).setFiles(file)
  await expect(button(draft(page), 'View image · reference.png')).toBeVisible()
  await expect(pictures(page)).toHaveCount(0)
  const label = stage(page).getByText('System calls', { exact: true }).first()
  const box = (await label.boundingBox())!
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2
  const drop = async (target: Locator) =>
    target.evaluate(
      (el, { data, x, y }) => {
        const transfer = new DataTransfer()
        transfer.items.add(
          new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'drop.png', { type: 'image/png' }),
        )
        for (const type of ['dragover', 'drop'])
          el.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              dataTransfer: transfer,
              clientX: x,
              clientY: y,
            }),
          )
      },
      { data, x, y },
    )
  await drop(stage(page))
  await expect(pictures(page)).toHaveCount(1)
  expect(
    await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.type-image'), { x, y }),
  ).toBe(true)
  await drop(instruction(page))
  await expect(draft(page)).toHaveCount(2)
  await expect(pictures(page)).toHaveCount(1)
  const boardPicker = page.waitForEvent('filechooser')
  await button(page, 'Add image').click()
  await (await boardPicker).setFiles(file)
  await expect(pictures(page)).toHaveCount(2)
  await expect(draft(page)).toHaveCount(2)
})
