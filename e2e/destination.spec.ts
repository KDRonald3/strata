import { type APIRequestContext, type Page } from '@playwright/test'
import { expect, openWorkspace, test } from './support/workspace'

const headers = { 'x-strata': '1' }
const ask = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const checkFinished = (page: Page) =>
  expect(page.getByText(/Keep the restart policy in user space/)).toBeVisible()
const prompt = 'Run a driver restart check in the isolated checkout.'

async function post(request: APIRequestContext, path: string, data: object = {}) {
  const response = await request.post('/api/' + path, { headers, data })
  await expect(response).toBeOK()
  return response.json()
}

async function useLocalDefault(page: Page, request: APIRequestContext) {
  const { workspace } = await post(request, 'state')
  const projectId = workspace.projects[0].id
  await post(request, 't3/target', {
    projectId,
    target: {
      environmentLabel: 'Demo Laptop',
      projectId: 'orbit',
      projectTitle: 'Orbit OS',
      instanceId: 'demo',
      model: 'codex-demo',
      runtimeMode: 'auto',
      worktree: false,
    },
  })
  await openWorkspace(page, 'split')
  return projectId
}

async function remoteDraft(page: Page, request: APIRequestContext) {
  const projectId = await useLocalDefault(page, request)
  await page.getByRole('button', { name: 'Demo Laptop · Orbit OS', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Choose where this discussion will run.')
  await dialog.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await dialog.getByRole('checkbox', { name: 'Use a separate Git worktree' }).check()
  await dialog.getByRole('button', { name: 'Use workspace' }).click()
  await ask(page).fill(prompt)
  return projectId
}

test('a supervised remote draft keeps its destination through reload and same-host reconnection', async ({
  page,
  request,
}) => {
  const projectId = await remoteDraft(page, request)
  const target = page.getByRole('button', { name: /^Demo Workstation · Orbit OS/ })
  await page.reload()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(target).toBeVisible()
  await post(request, 't3/disconnect')
  await expect(page.getByRole('button', { name: 'Connect T3 Code', exact: true })).toBeVisible()
  await post(request, 't3/connect', { access: 'auto' })
  await expect(target).toBeVisible()
  const launch = page.waitForRequest('**/api/run')
  await page.getByRole('button', { name: 'Send message' }).click()
  const input = (await launch).postDataJSON()
  expect(input).toMatchObject({
    viaEnvironmentId: 'demo-laptop',
    boundThreadId: null,
    target: {
      environmentId: 'demo-studio',
      projectId: 'orbit',
      runtimeMode: 'approval-required',
      worktree: true,
    },
  })
  await checkFinished(page)
  const { connections } = await post(request, 'state')
  expect(connections[projectId].bindings[input.threadId]).toMatchObject({
    ...input.target,
    worktreePath: expect.stringContaining('/demo/worktrees/'),
  })
  expect(connections[projectId].target).toMatchObject({
    environmentLabel: 'Demo Laptop',
    runtimeMode: 'auto',
  })
})

test('a draft from a previous T3 installation waits for an explicit destination', async ({
  page,
  request,
}) => {
  await remoteDraft(page, request)
  const status = await post(request, 't3/status')
  await page.route('**/api/t3/status', (route) =>
    route.fulfill({ json: { ...status, environmentId: 'another-host' } }),
  )
  const sent: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/run')) sent.push(req.url())
  })
  await page.reload()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: 'Choose workspace' })).toBeVisible()
  await page.getByRole('button', { name: 'Send message' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('The saved workspace belongs to a different T3 connection.')
  await expect(dialog.getByRole('button', { name: 'Use workspace' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(sent).toEqual([])
  await expect(ask(page)).toHaveValue(prompt)
})

test('a failed launch can be retried on the selected workspace after reloading', async ({
  page,
  request,
}) => {
  await remoteDraft(page, request)
  const reason = 'Test launch rejected before T3 accepted it.'
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error: reason } }), {
    times: 1,
  })
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(page.getByText(reason)).toBeVisible()
  await expect
    .poll(async () => {
      const { workspace } = await post(request, 'state')
      return workspace.projects[0].threads
        .find((t: { title: string }) => t.title === 'Kernel architecture')
        .messages.at(-1)?.error
    })
    .toBe(reason)
  await page.reload()
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: /^Demo Workstation · Orbit OS/ })).toBeVisible()
  const launch = page.waitForRequest('**/api/run')
  await ask(page).press('Enter')
  expect((await launch).postDataJSON().target).toMatchObject({
    environmentId: 'demo-studio',
    runtimeMode: 'approval-required',
    worktree: true,
  })
  await checkFinished(page)
})

test('a slow workspace refresh cannot undo a newer computer selection from another window', async ({
  page,
  request,
}) => {
  const projectId = await useLocalDefault(page, request)
  const { workspace, revision, connections } = await post(request, 'state')
  workspace.projects[0].name = 'Revised OS'
  let captured!: () => void
  const snapshot = new Promise<void>((resolve) => {
    captured = resolve
  })
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/api/state',
    async (route) => {
      const response = await route.fetch()
      captured()
      await hold
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const selected = page.getByRole('button', { name: 'Demo Workstation · Orbit OS', exact: true })
  try {
    await post(request, 'save', { workspace, revision, client: 'other-window' })
    await snapshot
    await post(request, 't3/target', {
      projectId,
      target: {
        ...connections[projectId].target,
        environmentId: 'demo-studio',
        environmentLabel: 'Demo Workstation',
      },
    })
    await expect(selected).toBeVisible()
  } finally {
    release()
  }
  await expect(page.getByRole('button', { name: 'Switch project · Revised OS' })).toBeVisible()
  await expect(selected).toBeVisible()
})

test('a draft needs confirmation after another window binds the same chat to a different workspace', async ({
  page,
  request,
}) => {
  const projectId = await remoteDraft(page, request)
  const { workspace, revision, connections } = await post(request, 'state')
  const project = workspace.projects[0]
  const thread = project.threads.find((t: { title: string }) => t.title === 'Kernel architecture')
  // Emulate the second window's submission, including its distinct target.
  thread.messages.push(
    { id: 'another-question', role: 'user', text: 'Test the driver restart', createdAt: Date.now() },
    { id: 'another-reply', role: 'assistant', text: '', createdAt: Date.now(), runId: 'another-run' },
  )
  const saved = await post(request, 'save', { workspace, revision, client: 'second-window' })
  await post(request, 'run', {
    projectId,
    threadId: thread.id,
    id: 'another-run',
    boardId: project.boards[0].id,
    mode: 'ask',
    revision: saved.revision,
    target: connections[projectId].target,
    viaEnvironmentId: 'demo-laptop',
    boundThreadId: null,
  })
  await checkFinished(page)
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await expect(ask(page)).toHaveValue(prompt)
  const dispatched: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/run')) dispatched.push(req.url())
  })
  await ask(page).press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('This draft was written for a different workspace.')
  await expect(dialog).toContainText('Demo Laptop')
  await dialog.getByRole('button', { name: 'Use this linked workspace' }).click()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: 'Demo Laptop · Orbit OS', exact: true })).toBeVisible()
  expect(dispatched).toEqual([])
})

test('an unsent reply to an imported T3 chat cannot silently become a new launch on another host', async ({
  page,
  request,
}) => {
  await useLocalDefault(page, request)
  await page.getByRole('button', { name: /^Switch thread/ }).click()
  await page.getByRole('menuitem', { name: 'Open from T3 Code' }).click()
  await page.getByRole('button', { name: /Boot handoff · demo/ }).click()
  await expect(page.getByRole('button', { name: 'Refresh from T3 Code' })).toBeVisible()
  await ask(page).fill(prompt)
  const status = await post(request, 't3/status')
  await page.route('**/api/t3/status', (route) =>
    route.fulfill({ json: { ...status, environmentId: 'another-host' } }),
  )
  const sent: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/run')) sent.push(req.url())
  })
  await page.reload()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: 'Choose workspace' })).toBeVisible()
  await ask(page).press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('This draft was written for a different workspace.')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  expect(sent).toEqual([])
  await expect(ask(page)).toHaveValue(prompt)
})

test('a rejected parallel task retains its custom computer and permissions for retry', async ({
  page,
  request,
}) => {
  await useLocalDefault(page, request)
  const panel = page.getByRole('complementary', { name: 'Chat sidebar' })
  await panel.getByRole('button', { name: 'Agents' }).click()
  await panel.getByRole('button', { name: 'Run agents' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Agent 1 task' }).fill(prompt)
  await dialog.getByRole('button', { name: 'Choose a different workspace' }).first().click()
  await dialog.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await dialog.getByRole('checkbox', { name: 'Use a separate Git worktree' }).check()
  const reason = 'Test task was rejected before T3 issued a receipt.'
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error: reason } }), {
    times: 1,
  })
  await dialog.getByRole('button', { name: 'Run 1 agent' }).click()
  await panel.getByRole('button', { name: /Test task was rejected/ }).click()
  await expect(panel.getByText(reason)).toBeVisible()
  await panel.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(panel.getByRole('button', { name: /^Demo Workstation · Orbit OS/ })).toBeVisible()
  const launch = page.waitForRequest('**/api/run')
  await ask(page).press('Enter')
  expect((await launch).postDataJSON().target).toMatchObject({
    environmentId: 'demo-studio',
    runtimeMode: 'approval-required',
    worktree: true,
  })
  await checkFinished(page)
})

test('a rejected canvas question keeps its workspace for retry without redirecting the next question', async ({
  page,
  request,
}) => {
  const projectId = await useLocalDefault(page, request)
  await page.getByRole('button', { name: 'Use canvas mode' }).click()
  await page.getByRole('button', { name: 'Start a separate discussion' }).click()
  await page.getByRole('button', { name: 'Demo Laptop · Orbit OS' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Choose where this discussion will run.')
  await dialog.getByRole('combobox', { name: 'Computer' }).selectOption({ label: 'Demo Workstation' })
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('combobox', { name: 'Thread permissions' }).selectOption({ label: 'Supervised' })
  await dialog.getByRole('checkbox', { name: 'Use a separate Git worktree' }).check()
  await dialog.getByRole('button', { name: 'Use workspace' }).click()
  await page.getByRole('button', { name: /^Agent mode/ }).click()
  await page.getByRole('menuitem', { name: /^Ask / }).click()
  await ask(page).fill(prompt)
  const error = 'Test rejection in canvas mode.'
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error } }), { times: 1 })
  const first = page.waitForRequest('**/api/run')
  await ask(page).press('Enter')
  const sent = (await first).postDataJSON()
  await expect(page.getByText(error)).toBeVisible()
  expect(sent.target).toMatchObject({
    environmentId: 'demo-studio',
    runtimeMode: 'approval-required',
    worktree: true,
  })
  await expect
    .poll(async () => (await post(request, 'state')).workspace.projects[0].threads[0].messages.at(-1)?.error)
    .toBe(error)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Demo Laptop · Orbit OS' })).toBeVisible()
  await page.getByRole('button', { name: 'Discussions', exact: true }).click()
  await dialog.getByRole('button', { name: /^Run a driver restart check/ }).click()
  await page.getByRole('button', { name: 'Edit and retry' }).click()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: 'Agent mode · Ask' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Demo Workstation · Orbit OS/ })).toBeVisible()
  const retry = page.waitForRequest('**/api/run')
  await ask(page).press('Enter')
  const repeated = (await retry).postDataJSON()
  expect(repeated.target).toEqual(sent.target)
  expect(repeated.threadId).toEqual(sent.threadId)
  await checkFinished(page)
  expect((await post(request, 'state')).connections[projectId].target.environmentLabel).toBe('Demo Laptop')
})

test('an unsent prompt retains the computer and permissions in use when it was written', async ({
  page,
  request,
}) => {
  const projectId = await useLocalDefault(page, request)
  await expect(page.getByRole('button', { name: 'Demo Laptop · Orbit OS' })).toBeVisible()
  await ask(page).fill(prompt)
  await post(request, 't3/target', {
    projectId,
    target: {
      environmentId: 'demo-studio',
      environmentLabel: 'Demo Workstation',
      projectId: 'orbit',
      projectTitle: 'Orbit OS',
      instanceId: 'demo',
      model: 'codex-demo',
      runtimeMode: 'approval-required',
      worktree: true,
    },
  })
  await page.reload()
  await expect(ask(page)).toHaveValue(prompt)
  await expect(page.getByRole('button', { name: 'Demo Laptop · Orbit OS' })).toBeVisible()
  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Demo Workstation · Orbit OS/ })).toBeVisible()
})

test('the first connection in the chat footer sets the project workspace', async ({ page, request }) => {
  await post(request, 't3/disconnect')
  await openWorkspace(page, 'split')
  await page.getByRole('button', { name: 'Connect T3 Code', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox', { name: 'Access level' })).toHaveValue('approval-required')
  await dialog.getByRole('button', { name: 'Connect T3 Code' }).click()
  await expect(dialog).toContainText('Choose the default workspace for new discussions in Orbit OS.')
  await dialog.getByRole('combobox', { name: 'T3 project' }).selectOption({ label: 'Orbit OS' })
  await dialog.getByRole('button', { name: 'Use workspace' }).click()
  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Demo Laptop · Orbit OS' })).toBeVisible()
  const { workspace, connections } = await post(request, 'state')
  expect(connections[workspace.projects[0].id].target.runtimeMode).toBe('approval-required')
})
