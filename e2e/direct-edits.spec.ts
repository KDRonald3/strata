import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { Design, Project } from '../src/lib/model'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', { name, exact: typeof name === 'string' })
const access = (page: Page) => page.getByRole('switch', { name: 'Full canvas access' })
const receipt = (page: Page) => page.getByRole('region', { name: 'Canvas edit', exact: true })
const item = (page: Page, name: string) =>
  button(page.getByRole('region', { name: 'Architecture editor' }), name)
const block = (boards: Design, id: string, boardId = 'system') =>
  boards.find((b) => b.id === boardId)!.blocks.find((b) => b.id === id)!
const discussion = (p: Project) => p.threads.find((t) => t.title === 'Kernel architecture')!
const reply = (p: Project) => discussion(p).messages.at(-1)!
const protect = 'Implement the shared memory permissions we agreed on.'
const splitKernel =
  'Split out the microkernel as a project, link it in IPC, draw driver recovery on a linked canvas, and save Restartable drivers.'

async function state(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  return (await response.json()) as WorkspaceData
}

test.beforeEach(async ({ page, request }) => {
  const { workspace } = await state(request)
  const target = {
    environmentLabel: 'Demo Laptop',
    projectId: 'orbit',
    projectTitle: 'Orbit OS',
    runtimeMode: 'approval-required',
    model: 'codex-demo',
    instanceId: 'demo',
  }
  const response = await request.post('/api/t3/target', {
    headers,
    data: { projectId: workspace.projects[0].id, target },
  })
  await expect(response).toBeOK()
  await openWorkspace(page, 'split')
  await expect(button(page, 'Demo Laptop · Orbit OS')).toBeVisible()
  await expect(access(page)).not.toBeChecked()
  await access(page).click()
  await expect(access(page)).toBeChecked()
})

async function launch(page: Page, prompt = protect) {
  await page.getByRole('textbox', { name: 'Design instruction' }).fill(prompt)
  const started = page.waitForResponse('**/api/run')
  await button(page, 'Send message').click()
  expect((await started).ok()).toBe(true)
  await expect(button(page, 'Stop agent')).toBeVisible()
}

async function selectMode(page: Page, name: RegExp) {
  await button(page, /^Agent mode/).click()
  await page.getByRole('menuitem', { name }).click()
}

test('direct edits autosave with undo and redo while access stays with one discussion', async ({
  page,
  request,
}) => {
  const before = (await state(request)).workspace.projects[0]
  await launch(page)
  await expect(receipt(page)).toContainText('Applied and saved')
  await expect(receipt(page)).toContainText('Guard shared memory')
  await expect(item(page, 'Page isolation')).toBeVisible()
  await expect(access(page)).toBeChecked()
  const edited = (await state(request)).workspace.projects[0]
  expect(edited.versions).toEqual(before.versions)
  expect(reply(edited)).toMatchObject({ edit: { status: 'applied' } })
  expect(reply(edited).refs).toContainEqual({
    boardId: 'system',
    blockId: 'virtual-memory',
    title: 'Page isolation',
  })
  expect(reply(edited).proposal).toBeUndefined()
  expect(block(edited.boards, 'virtual-memory').body).toContain('read-only for the consumer')

  await receipt(page).getByText('1 change', { exact: true }).click()
  const { AxeBuilder } = await import('@axe-core/playwright')
  const { violations } = await new AxeBuilder({ page }).analyze()
  expect.soft(violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])])).toEqual([])
  await button(receipt(page), /^Page isolation/).click()
  await expect(item(page, 'Page isolation')).toHaveAttribute('aria-pressed', 'true')
  await button(receipt(page), 'Undo canvas edit').click()
  await saved(page)
  await expect(receipt(page)).toContainText('Undone')
  await expect(item(page, 'Memory manager')).toBeVisible()
  expect((await state(request)).workspace.projects[0].boards).toEqual(before.boards)
  await page.keyboard.press('Control+Shift+z')
  await saved(page)
  await expect(receipt(page)).toContainText('Applied and saved')
  expect((await state(request)).workspace.projects[0].boards).toEqual(edited.boards)
  await page.reload()
  await expect(item(page, 'Page isolation')).toBeVisible()
  await expect(access(page)).toBeChecked()
  await expect(receipt(page)).toContainText('Applied and saved')
  const refresh = page.waitForResponse('**/api/t3/attach')
  await button(page, 'Refresh from T3 Code').click()
  expect((await refresh).ok()).toBe(true)
  await expect(receipt(page)).toHaveCount(1)
  await expect(access(page)).toBeChecked()
  await button(page, 'New chat').click()
  await expect(access(page)).not.toBeChecked()
  await button(page, /^Switch thread/).click()
  await page.getByRole('menuitem', { name: 'Kernel architecture' }).click()
  await expect(access(page)).toBeChecked()
  await access(page).click()
  await saved(page)
  await page.reload()
  await expect(access(page)).not.toBeChecked()
})

test('Ask stays text-only and an earlier proposal can be implemented by reference after enabling access', async ({
  page,
  request,
}) => {
  const before = (await state(request)).workspace.projects[0]
  await selectMode(page, /^Ask /)
  await expect(access(page)).toHaveCount(0)
  await launch(page)
  await expect(button(page, 'Stop agent')).toHaveCount(0)
  const answer = (await state(request)).workspace.projects[0]
  expect(answer.boards).toEqual(before.boards)
  expect(reply(answer).text).toContain('Keep page tables private')
  expect(reply(answer).proposal).toBeUndefined()
  expect(reply(answer).edit).toBeUndefined()
  await selectMode(page, /^Design /)
  await expect(access(page)).toBeChecked()
  await access(page).click()
  await launch(page)
  await expect(page.getByRole('article').filter({ hasText: 'Guard shared memory' })).toBeVisible()
  const pending = (await state(request)).workspace.projects[0]
  expect(pending.boards).toEqual(before.boards)
  expect(reply(pending).proposal?.status).toBe('pending')
  expect(reply(pending).edit).toBeUndefined()
  await expect(receipt(page)).toHaveCount(0)

  await access(page).click()
  await launch(page, 'Implement the changes we agreed on and save them on the canvas.')
  await expect(receipt(page)).toContainText('Applied and saved')
  await expect(item(page, 'Page isolation')).toBeVisible()
  const after = (await state(request)).workspace.projects[0]
  expect(block(after.boards, 'virtual-memory')).toEqual(reply(pending).proposal!.changes[0].after)
  expect(reply(after).edit?.status).toBe('applied')
  const proposalStatus = (p: Project, id: string) =>
    discussion(p).messages.find((m) => m.id === id)!.proposal?.status
  expect(proposalStatus(after, reply(pending).id)).toBe('applied')
  expect(proposalStatus(after, reply(before).id)).toBe('pending')
  await button(receipt(page), 'Undo canvas edit').click()
  await saved(page)
  const undone = (await state(request)).workspace.projects[0]
  expect(undone.boards).toEqual(before.boards)
  expect(proposalStatus(undone, reply(pending).id)).toBe('pending')
  await button(receipt(page), 'Redo canvas edit').click()
  await saved(page)
  expect(proposalStatus((await state(request)).workspace.projects[0], reply(pending).id)).toBe('applied')
})

test('turning access off and back on cannot authorize an older run', async ({ page, request }) => {
  await launch(page)
  const before = (await state(request)).workspace.projects[0]
  await access(page).click()
  await saved(page)
  await expect(access(page)).not.toBeChecked()
  await access(page).click()
  await saved(page)
  await expect(access(page)).toBeChecked()
  await expect(receipt(page)).toContainText('Changes not applied')
  await expect(receipt(page)).toContainText('Full canvas access changed before the agent finished')
  const after = (await state(request)).workspace.projects[0]
  expect(after.boards).toEqual(before.boards)
  await button(receipt(page), 'Edit and retry').click()
  await expect(page.getByRole('textbox', { name: 'Design instruction' })).toHaveValue(protect)
  await button(page, 'Send message').click()
  await expect(receipt(page).last()).toContainText('Applied and saved')
  await expect(item(page, 'Page isolation')).toBeVisible()
})

test('parallel tasks only write directly when their own output mode permits it', async ({
  page,
  request,
}) => {
  const proposed = 'Propose a way to protect shared pages'
  await button(page, 'Agents').click()
  await button(page, 'Run agents').click()
  const form = page.getByRole('dialog', { name: 'Run agents in parallel' })
  await form.getByRole('textbox', { name: 'Agent 1 task' }).fill(protect)
  await button(form, 'Agent 1 output · Can propose').click()
  await page.getByRole('menuitem', { name: /^Full canvas access/ }).click()
  await form.getByRole('textbox', { name: 'Agent 2 task' }).fill(proposed)
  await expect(button(form, 'Agent 2 output · Can propose')).toBeVisible()
  await button(form, 'Run 2 agents').click()
  await expect.poll(async () => (await state(request)).jobs.length).toBe(2)
  await expect.poll(async () => (await state(request)).jobs.length).toBe(0)
  const after = (await state(request)).workspace.projects[0]
  const editor = after.threads.find((t) => t.title === protect)!
  const reviewer = after.threads.find((t) => t.title === proposed)!
  expect(editor.messages.at(-1)?.edit?.status).toBe('applied')
  expect(reviewer.messages.at(-1)?.proposal?.status).toBe('pending')
  expect(reviewer.messages.at(-1)?.edit).toBeUndefined()
  await button(page, /Implement the shared memory/).click()
  await expect(receipt(page)).toContainText('Applied and saved')
  await expect(access(page)).toBeChecked()
  await button(page, 'Agents').click()
  await button(page, /Propose a way to protect/).click()
  await expect(access(page)).not.toBeChecked()
  await expect(button(page, 'Review changes')).toBeVisible()
})

test('a new Canvas prompt grants access only to the discussion it creates', async ({ page }) => {
  await button(page, 'Use canvas mode').click()
  await button(page, 'Start a separate discussion').click()
  await expect(access(page)).not.toBeChecked()
  await access(page).click()
  await expect(access(page)).toBeChecked()
  await launch(page)
  await expect(receipt(page)).toContainText('Applied and saved')
  await expect(access(page)).toBeChecked()
  await page.getByRole('textbox', { name: 'Design instruction' }).focus()
  await button(page, 'Start a separate discussion').click()
  await expect(access(page)).not.toBeChecked()
  await button(page, 'Discussions').click()
  await button(page.getByRole('dialog'), /^Implement the shared memory/).click()
  await expect(access(page)).toBeChecked()
  await expect(receipt(page)).toContainText('Applied and saved')
})

test('a delegated edit merges with a concurrent drag and both windows see the same saved result', async ({
  page,
  request,
}) => {
  const other = await page.context().newPage()
  await openWorkspace(other, 'split')
  const original = block((await state(request)).workspace.projects[0].boards, 'virtual-memory')
  const memory = item(other, 'Memory manager')
  const bounds = (await memory.boundingBox())!
  await selectMode(page, /^Delegate /)
  await expect(access(page)).toBeChecked()
  await launch(page)
  await other.mouse.move(bounds.x + 24, bounds.y + 24)
  await other.mouse.down()
  await other.mouse.move(bounds.x - 26, bounds.y + 62, { steps: 6 })
  await other.mouse.up()
  await saved(other)
  const pending = await state(request)
  expect(pending.jobs).toHaveLength(1)
  const moved = block(pending.workspace.projects[0].boards, 'virtual-memory')
  expect(moved.x).not.toBe(original.x)
  for (const viewer of [page, other]) {
    await expect(item(viewer, 'Page isolation')).toBeVisible()
    await expect(receipt(viewer)).toContainText('Applied and saved')
  }
  const after = (await state(request)).workspace.projects[0]
  expect(block(after.boards, 'virtual-memory')).toMatchObject({
    x: moved.x,
    y: moved.y,
    title: 'Page isolation',
  })
  expect(reply(after).activities?.some((a) => a.kind === 'agent')).toBe(true)
})

test('a manual rename wins a same-field race without applying the rest of the edit', async ({
  page,
  request,
}) => {
  const before = (await state(request)).workspace.projects[0]
  await launch(page)
  await item(page, 'Memory manager').dblclick()
  const name = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
  await name.fill('Page mapping service')
  await name.press('Enter')
  await saved(page)
  await expect(receipt(page)).toContainText('Changes not applied')
  await expect(button(receipt(page), 'Undo canvas edit')).toHaveCount(0)
  await expect(item(page, 'Page mapping service')).toBeVisible()
  const after = (await state(request)).workspace.projects[0]
  block(before.boards, 'virtual-memory').title = 'Page mapping service'
  expect(after.boards).toEqual(before.boards)
  expect(reply(after).edit?.status).toBe('conflict')
  await page.reload()
  await expect(receipt(page)).toContainText('Changes not applied')
})

test('an agent can create a versioned subproject and linked canvas after the browser closes', async ({
  page,
  context,
  request,
}) => {
  const before = (await state(request)).workspace.projects[0]
  await launch(page, splitKernel)
  await page.close()
  await expect.poll(async () => (await state(request)).jobs.length, { timeout: 15000 }).toBe(0)
  const { workspace, connections } = await state(request)
  expect(workspace.projects).toHaveLength(2)
  const os = workspace.projects.find((p) => p.id === before.id)!
  const child = workspace.projects.find((p) => p.name === 'Microkernel')!
  expect(child.versions).toHaveLength(1)
  expect(child.boards.map((b) => b.title)).toEqual(['Internals', 'IPC flow'])
  expect(child.versions[0].boards).toEqual(child.boards)
  expect(child.boards[0].blocks.some((b) => b.title === 'Microkernel')).toBe(false)
  expect(child.boards[0].blocks.find((b) => b.title === 'IPC')?.linkedBoardId).toBe('ipc')
  expect(connections[child.id]).toEqual({ bindings: {} })
  const pin = block(os.boards, 'kernel').projectLink
  expect(pin).toMatchObject({ projectId: child.id, versionId: child.versions[0].id, versionNumber: 1 })
  expect(block(os.boards, 'gate', 'ipc').projectLink).toEqual(pin)
  expect(block(os.boards, 'services').linkedBoardId).toBe('recovery')
  const recovery = os.boards.find((b) => b.id === 'recovery')!
  expect(recovery.edges).toMatchObject([{ from: 'supervisor', to: 'driver', label: 'Restart' }])
  expect(os.versions.slice(0, -1)).toEqual(before.versions)
  expect(os.versions.at(-1)).toMatchObject({ name: 'Restartable drivers', boards: os.boards })
  expect(reply(os)).toMatchObject({
    versionId: os.versions.at(-1)!.id,
    fromDraft: false,
    edit: { status: 'applied', versionId: os.versions.at(-1)!.id },
  })
  expect(reply(os).refs).toContainEqual({ boardId: 'recovery', edgeId: 'restart', title: 'Restart' })
  const reopened = await context.newPage()
  await openWorkspace(reopened, 'split')
  await expect(receipt(reopened)).toContainText('Applied and saved')
  await button(receipt(reopened), /^View v4/).click()
  await expect(button(reopened, 'Close preview')).toBeVisible()
  await reopened.locator('[data-project-pin="kernel"]').click()
  await expect(button(reopened, 'Back to Orbit OS v4')).toBeVisible()
  await expect(item(reopened, 'Microkernel')).toHaveCount(0)
  await expect(item(reopened, 'Memory management')).toBeVisible()
  await expect(item(reopened, 'IPC')).toBeVisible()
})

test('a version save racing another change never creates a partial canvas or orphaned subproject', async ({
  page,
  request,
}) => {
  const before = (await state(request)).workspace.projects[0]
  await launch(page, splitKernel)
  await item(page, 'Shell').click()
  await page.keyboard.press('ArrowRight')
  await saved(page)
  const moved = await state(request)
  expect(moved.jobs).toHaveLength(1)
  const boards = moved.workspace.projects[0].boards
  expect(block(boards, 'shell').x).not.toBe(block(before.boards, 'shell').x)
  await expect(receipt(page)).toContainText('Changes not applied')
  const after = await state(request)
  expect(after.workspace.projects).toHaveLength(1)
  expect(after.workspace.projects[0].versions).toEqual(before.versions)
  expect(after.workspace.projects[0].boards).toEqual(boards)
})

test('a text answer with full access cannot be mistaken for a saved edit', async ({ page, request }) => {
  const before = (await state(request)).workspace.projects[0]
  await launch(page, 'Explain how a driver restarts without editing the canvas.')
  await expect(page.getByText('No canvas changes submitted')).toBeVisible()
  await expect(receipt(page)).toHaveCount(0)
  expect((await state(request)).workspace.projects[0].boards).toEqual(before.boards)
})

test('cancelling a direct edit from Canvas mode leaves the diagram unchanged', async ({ page, request }) => {
  const before = (await state(request)).workspace.projects[0]
  await button(page, 'Use canvas mode').click()
  await expect(access(page)).toBeChecked()
  await launch(page)
  await button(page, 'Stop agent').click()
  await expect(page.getByRole('region', { name: 'Design context' })).toContainText('This run stopped.')
  await expect(receipt(page)).toHaveCount(0)
  const after = (await state(request)).workspace.projects[0]
  expect(after.boards).toEqual(before.boards)
  expect(reply(after).stopped).toBe(true)
  expect(reply(after).edit).toBeUndefined()
})

test('restoring an archive and starting fresh from an empty chat both require fresh access', async ({
  page,
  request,
}) => {
  await button(page, 'Chat options').click()
  await page.getByRole('menuitem', { name: 'Archive thread' }).click()
  await saved(page)
  const archived = discussion((await state(request)).workspace.projects[0])
  expect(archived.archived).toBe(true)
  expect(archived.canvasAccess).toBeUndefined()
  await button(page, 'Chat options').click()
  await page.getByRole('menuitem', { name: 'Archived discussions' }).click()
  await button(page.getByRole('dialog', { name: 'Archived threads' }), 'Restore').click()
  await expect(button(page, /^Switch thread · Kernel architecture/)).toBeVisible()
  await expect(access(page)).not.toBeChecked()

  await button(page, 'New chat').click()
  await access(page).click()
  await saved(page)
  const [granted] = (await state(request)).workspace.projects[0].threads
  expect(granted.canvasAccess).toBeTruthy()
  expect(granted.messages).toHaveLength(0)
  await button(page, 'New chat').click()
  await saved(page)
  await expect(access(page)).not.toBeChecked()
  const [fresh, previous] = (await state(request)).workspace.projects[0].threads
  expect(fresh.id).not.toBe(granted.id)
  expect(fresh.canvasAccess).toBeUndefined()
  expect(previous).toMatchObject({ id: granted.id, canvasAccess: granted.canvasAccess })
})
