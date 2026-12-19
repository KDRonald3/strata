import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { changeProjectLink } from '../src/lib/component-projects'
import { blankProject, newThread } from '../src/lib/example'
import type { Consultation, Project, Thread, Workspace } from '../src/lib/model'
import type { RemoteThread } from '../src/lib/remote'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

async function post(request: APIRequestContext, path: string, data: object = {}) {
  const response = await request.post('/api/' + path, { headers: { 'X-Strata': '1' }, data })
  await expect(response).toBeOK()
  return response.json()
}

const state = (request: APIRequestContext): Promise<WorkspaceData> => post(request, 'state')
const save = (request: APIRequestContext, revision: number, workspace: Workspace) =>
  post(request, 'save', { revision, workspace, client: 'parent-agent-seed' })

async function seed(request: APIRequestContext) {
  const { workspace, revision } = await state(request)
  const location = { projectId: workspace.projects[0].id, boardId: 'system', blockId: 'kernel' }
  const linked = changeProjectLink(workspace, location, undefined, {
    kind: 'create',
    name: 'Microkernel',
    includeCanvas: true,
  })
  await save(request, revision, linked.workspace)
  const [child, parent] = linked.workspace.projects
  return { child, parent, location, pin: linked.link! }
}

async function attach(request: APIRequestContext, projectId: string, environmentId?: string) {
  const [remote]: RemoteThread[] = await post(request, 't3/threads', { environmentId })
  const { thread } = await post(request, 't3/attach', { projectId, environmentId, externalId: remote.id })
  return thread as Thread
}

function shareKernel(workspace: Workspace, parent: Project) {
  const second = blankProject('Recovery OS')
  const block = parent.boards[0].blocks.find((b) => b.id === 'kernel')!
  second.boards[0].blocks.push({ ...block, linkedBoardId: undefined })
  workspace.projects.push(second)
  return second
}

async function parentWindow(page: Page, projectId: string, threadId: string) {
  const peer = await page.context().newPage()
  await peer.addInitScript(
    (nav) => {
      localStorage.setItem('strata.layout', JSON.stringify('split'))
      sessionStorage.setItem('strata.nav', JSON.stringify(nav))
    },
    {
      projectId,
      threadId,
      boardId: 'system',
    },
  )
  await openWorkspace(peer, 'split')
  await expect(chat(peer)).toContainText('versioned handoff')
  return peer
}

const button = (root: Locator | Page, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })
const chat = (page: Page) => page.getByRole('complementary', { name: 'Chat sidebar' })
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Ask agent' })
const composer = (page: Page) => page.getByRole('textbox', { name: 'Design instruction' })
const question = (page: Page) => dialog(page).getByRole('textbox', { name: 'Question' })
const send = (page: Page) => button(dialog(page), 'Send question')
const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const answer = 'Keep page tables private.'

test('a new subproject can ask a specific parent chat and revisit both copies without changing either design', async ({
  page,
  request,
}) => {
  const { child, parent } = await seed(request)
  const other = await attach(request, parent.id)
  const target = await attach(request, parent.id, 'demo-studio')
  const before = await state(request)
  const draft = 'Unsent notes about our interrupt table'
  const parentDraft = 'My separate notes about the bootloader.'
  const prompt = 'How should we protect shared memory across services?'
  await openWorkspace(page, 'split')
  await expect(heading(page)).toHaveText('Microkernel / Internals')
  await composer(page).fill(draft)
  const peer = await parentWindow(page, parent.id, target.id)
  await composer(peer).fill(parentDraft)
  await button(chat(page), 'Ask agent').click()
  const agents = dialog(page).getByRole('combobox', { name: 'Agent' })
  await expect(agents.getByRole('option')).toHaveCount(2)
  await expect(agents).toContainText('Demo Workstation')
  await agents.selectOption(target.id)
  await expect(dialog(page)).toContainText('Microkernel v1 on System overview')
  await expect(send(page)).toBeDisabled()
  await question(page).fill(prompt)
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  const launch = page.waitForRequest('**/api/run')
  await send(page).click()
  expect((await launch).postDataJSON()).toMatchObject({
    projectId: child.id,
    threadId: child.threads[0].id,
    mode: 'ask',
    parentAgent: {
      projectId: parent.id,
      threadId: target.id,
      binding: { environmentId: 'demo-studio' },
    },
  })
  await expect(dialog(page)).toHaveCount(0)
  await expect(chat(page)).toContainText(prompt)
  await expect(composer(page)).toHaveValue(draft)
  await expect(chat(page)).toContainText(answer, { timeout: 15_000 })
  await expect(chat(peer)).toContainText(answer)
  await expect(composer(peer)).toHaveValue(parentDraft)
  await expect.poll(async () => (await state(request)).jobs).toEqual([])
  const after = await state(request)
  expect(after.connections).toEqual(before.connections)
  for (const original of before.workspace.projects) {
    const current = after.workspace.projects.find((p) => p.id === original.id)!
    expect(current.boards).toEqual(original.boards)
    expect(current.versions).toEqual(original.versions)
  }
  const [kernel, os] = after.workspace.projects
  expect(os.threads.find((t) => t.id === other.id)).toEqual(other)
  const source = kernel.threads.find((t) => t.id === child.threads[0].id)!
  const destination = os.threads.find((t) => t.id === target.id)!
  expect(source.messages).toHaveLength(2)
  expect(destination.messages).toHaveLength(target.messages.length + 2)
  const exchangeId = source.messages[0].consultation?.exchangeId
  expect(exchangeId).toBeTruthy()
  for (const [thread, direction, project, counterpart] of [
    [source, 'toParent', os, destination],
    [destination, 'fromChild', kernel, source],
  ] as const) {
    const [sent, reply] = thread.messages.slice(-2)
    expect(sent).toMatchObject({ role: 'user', text: prompt, mode: 'ask' })
    expect(reply).toMatchObject({ role: 'assistant', text: expect.stringContaining(answer) })
    expect(reply.proposal).toBeUndefined()
    expect(reply.edit).toBeUndefined()
    for (const message of [sent, reply])
      expect(message.consultation).toMatchObject({
        direction,
        exchangeId,
        projectId: project.id,
        threadId: counterpart.id,
      })
  }
  await page.reload()
  await expect(composer(page)).toHaveValue(draft)
  await button(chat(page), /^Open Orbit OS · /).click()
  await expect(heading(page)).toHaveText('Orbit OS / System overview')
  await expect(button(chat(page), 'Ask agent')).toBeEnabled()
  await expect(chat(page)).toContainText('versioned handoff')
  await expect(chat(page).locator('article.result-focus')).toContainText(answer)
  await expect(composer(page)).toHaveValue(parentDraft)
  const refreshed = page.waitForResponse('**/api/t3/attach')
  await button(chat(page), 'Refresh from T3 Code').click()
  const { thread }: { thread: Thread } = await (await refreshed).json()
  expect(thread.messages.map((m) => m.id)).toEqual(destination.messages.map((m) => m.id))
  await button(chat(page), /^Open Microkernel · /).click()
  await expect(heading(page)).toHaveText('Microkernel / Internals')
  await expect(chat(page).locator('article.result-focus')).toContainText(answer)
  await expect(composer(page)).toHaveValue(draft)

  // From the OS, contact the kernel directly, then open both ends of this exchange.
  const kernelAgent = await attach(request, child.id, 'demo-compute')
  await button(chat(peer), 'Ask agent').click()
  const projects = dialog(peer).getByRole('combobox', { name: 'Project' })
  await projects.selectOption(parent.id)
  await expect(dialog(peer)).toContainText('This project')
  await expect(dialog(peer).getByRole('combobox', { name: 'Agent' })).toHaveValue(other.id)
  await projects.selectOption(child.id)
  await expect(dialog(peer)).toContainText('Subproject')
  await expect(dialog(peer).getByRole('combobox', { name: 'Agent' })).toHaveValue(kernelAgent.id)
  await question(peer).fill('Can the driver restart independently?')
  await send(peer).click()
  await expect(chat(peer)).toContainText('The kernel stays up.', { timeout: 15_000 })
  await button(chat(peer), 'Open Microkernel · ' + kernelAgent.title).click()
  await expect(chat(peer).locator('article.result-focus')).toContainText('The kernel stays up.')
  await button(chat(peer), 'Open Orbit OS · ' + target.title).click()
  await expect(chat(peer).locator('article.result-focus')).toContainText('The kernel stays up.')
})

test('sibling discussions exchange a question and reply without involving the OS', async ({
  page,
  request,
}) => {
  const { child, parent, location } = await seed(request)
  const { revision, workspace } = await state(request)
  const linked = changeProjectLink(workspace, { ...location, blockId: 'scheduler' }, undefined, {
    kind: 'create',
    name: 'Scheduler',
    includeCanvas: false,
  })
  await save(request, revision, linked.workspace)
  const target = await attach(request, child.id)
  await openWorkspace(page, 'split')
  await expect(heading(page)).toContainText('Scheduler /')
  await button(chat(page), 'Ask agent').click()
  await expect(dialog(page)).toContainText('Sibling project')
  await expect(dialog(page).getByRole('combobox', { name: 'Agent' })).toHaveValue(target.id)
  await question(page).fill('How is shared memory protected during a context switch?')
  await send(page).click()
  await expect(chat(page)).toContainText(answer, { timeout: 15_000 })
  await button(chat(page), 'Open Microkernel · ' + target.title).click()
  await expect(chat(page).locator('article.result-focus')).toContainText(answer)
  await button(chat(page), /^Open Scheduler · /).click()
  await expect(chat(page).locator('article.result-focus')).toContainText(answer)
  expect((await state(request)).workspace.projects.find((p) => p.id === parent.id)).toEqual(
    linked.workspace.projects.find((p) => p.id === parent.id),
  )
})

test('the Agents panel can ask another direct parent from a specific child agent without contacting its own T3 thread', async ({
  request,
  page,
}) => {
  const { child, parent } = await seed(request)
  const source = await attach(request, child.id)
  const { revision, workspace } = await state(request)
  const kernel = workspace.projects.find((p) => p.id === child.id)!
  kernel.threads.find((t) => t.id === source.id)!.agent = true
  const second = shareKernel(workspace, parent)
  await save(request, revision, workspace)
  await attach(request, parent.id, 'demo-compute')
  const alias = await attach(request, second.id)
  const target = await attach(request, second.id, 'demo-studio')
  const before = await state(request)
  await openWorkspace(page)
  await button(page, 'Agents').click()
  const panel = page.getByRole('dialog', { name: 'Agents', exact: true })
  const ask = button(panel, 'Ask agent from this discussion')
  await expect(ask).toHaveAccessibleDescription(source.title)
  await ask.click()
  const parents = dialog(page).getByRole('combobox', { name: 'Project' })
  await expect(parents.getByRole('option')).toHaveCount(2)
  await parents.selectOption(second.id)
  const agents = dialog(page).getByRole('combobox', { name: 'Agent' })
  await expect(agents.getByRole('option')).toHaveCount(1)
  await expect(agents).toHaveValue(target.id)
  await question(page).fill('Can a driver restart without bringing down the kernel?')
  const launch = page.waitForRequest('**/api/run')
  await send(page).click()
  expect((await launch).postDataJSON()).toMatchObject({
    threadId: source.id,
    parentAgent: { projectId: second.id, threadId: target.id },
  })
  const context = page.getByRole('region', { name: 'Design context' })
  await expect(context).toContainText('The kernel stays up.', { timeout: 15_000 })
  await expect.poll(async () => (await state(request)).jobs).toEqual([])
  const after = await state(request)
  expect(after.connections).toEqual(before.connections)
  const project = (data: WorkspaceData, id: string) => data.workspace.projects.find((p) => p.id === id)!
  expect(project(after, parent.id)).toEqual(project(before, parent.id))
  const recovery = project(after, second.id)
  expect(recovery.threads.find((t) => t.id === alias.id)).toEqual(alias)
  expect(recovery.threads.find((t) => t.id === target.id)!.messages.at(-1)?.consultation).toMatchObject({
    projectId: child.id,
    threadId: source.id,
    direction: 'fromChild',
  })
})

test('a rejected parent request retries in the same dialog without replacing the child draft', async ({
  request,
  page,
}) => {
  const { parent } = await seed(request)
  const target = await attach(request, parent.id)
  const binding = (await state(request)).connections[parent.id].bindings[target.id]
  const reason = 'Parent agent temporarily unavailable.'
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error: reason } }), {
    times: 1,
  })
  await openWorkspace(page, 'split')
  const draft = 'Keep this as a separate child draft.'
  const prompt = 'What are the shared page permissions?'
  await composer(page).fill(draft)
  await button(chat(page), 'Ask agent').click()
  await question(page).fill(prompt)
  await question(page).press('Control+Enter')
  await expect(chat(page)).toContainText(reason)
  await expect(chat(page).getByRole('link', { name: 'Open in T3 Code' })).toHaveAttribute(
    'href',
    'https://t3.example.invalid/demo-laptop/' + binding.threadId,
  )
  await saved(page)
  await page.reload()
  await button(chat(page), 'Retry').click()
  await expect(question(page)).toHaveValue(prompt)
  await expect(dialog(page).getByRole('combobox', { name: 'Agent' })).toHaveValue(target.id)
  await send(page).click()
  await expect(chat(page)).toContainText(answer, { timeout: 15_000 })
  await expect(composer(page)).toHaveValue(draft)
  await expect.poll(async () => (await state(request)).jobs).toEqual([])
  const os = (await state(request)).workspace.projects.find((p) => p.id === parent.id)!
  const delivered = os.threads.find((t) => t.id === target.id)!.messages
  expect(delivered.filter((m) => m.text === prompt)).toHaveLength(1)
})

test('a canvas question cannot follow a removed link or silently switch to another parent', async ({
  request,
  page,
}) => {
  const { parent, location, pin } = await seed(request)
  const initial = await state(request)
  const second = shareKernel(initial.workspace, parent)
  await save(request, initial.revision, initial.workspace)
  await attach(request, parent.id)
  await attach(request, second.id, 'demo-studio')
  await page.setViewportSize({ width: 390, height: 844 })
  await openWorkspace(page)
  await button(page, 'Add context').click()
  await page.getByRole('menuitem', { name: 'Ask agent' }).click()
  const parents = dialog(page).getByRole('combobox', { name: 'Project' })
  await parents.selectOption(parent.id)
  await question(page).fill('Who owns the page tables?')
  await expect(send(page)).toBeEnabled()
  expect(await dialog(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const { workspace, revision } = await state(request)
  const unlinked = changeProjectLink(workspace, location, pin, { kind: 'unlink' })
  await save(request, revision, unlinked.workspace)
  await expect(dialog(page).getByRole('alert')).toContainText('project link changed')
  await expect(parents).toHaveValue('')
  await expect(send(page)).toBeDisabled()
  await expect(question(page)).toHaveValue('Who owns the page tables?')
  await parents.selectOption(second.id)
  await expect(send(page)).toBeEnabled()
  await button(dialog(page), 'Cancel').click()
  expect((await state(request)).workspace).toEqual(unlinked.workspace)
})

test('an open question waits for a writable parent chat and respects a task started in another window', async ({
  request,
  page,
}) => {
  const { parent } = await seed(request)
  await openWorkspace(page, 'split')
  await button(chat(page), 'Agents').click()
  await button(chat(page), 'Ask agent').click()
  const problem = dialog(page).getByRole('alert')
  const prompt = 'How do we hand over interrupts?'
  await question(page).fill(prompt)
  await expect(problem).toContainText('start or import')
  await expect(send(page)).toBeDisabled()
  const target = await attach(request, parent.id)
  const agents = dialog(page).getByRole('combobox', { name: 'Agent' })
  await agents.selectOption(target.id)
  await expect(send(page)).toBeEnabled()
  const peer = await parentWindow(page, parent.id, target.id)
  await composer(peer).fill('Pause for a test question about a device driver.')
  await button(chat(peer), 'Send message').click()
  await expect(problem).toContainText('agent is busy')
  await expect(send(page)).toBeDisabled()
  await question(page).press('Control+Enter')
  await expect(question(page)).toHaveValue(prompt)
  await button(chat(peer), 'Stop agent').click()
  await expect(send(page)).toBeEnabled()
  await expect(question(page)).toHaveValue(prompt)
  await button(dialog(page), 'Cancel').click()
  expect(JSON.stringify((await state(request)).workspace)).not.toContain(prompt)
})

test('stopping a new canvas question stops the parent turn and keeps a scoped retry', async ({
  request,
  page,
}) => {
  const { child, parent } = await seed(request)
  const target = await attach(request, parent.id, 'demo-studio')
  const prompt = 'Pause for a test question before checking the driver.'
  await openWorkspace(page)
  const peer = await parentWindow(page, parent.id, target.id)
  await button(page, 'Add context').click()
  await page.getByRole('menuitem', { name: 'Ask agent' }).click()
  await question(page).fill(prompt)
  await send(page).click()
  const context = page.getByRole('region', { name: 'Design context' })
  await expect(button(context, /^Open Orbit OS · /)).toBeVisible()
  await expect(chat(peer)).toContainText('Which driver should the experiment restart?')
  await expect(context).toContainText('The agent needs your input in T3 Code')
  await expect(context).not.toContainText('Which driver should the experiment restart?')
  await expect(context.getByRole('link', { name: 'Open in T3 Code' })).toHaveAttribute('href', /demo-studio/)
  await button(context, 'Stop this agent').click()
  await expect(context).toContainText('This run stopped.')
  await expect(chat(peer)).toContainText('Stop requested.')
  await expect.poll(async () => (await state(request)).jobs).toEqual([])
  const { workspace } = await state(request)
  const [kernel, os] = workspace.projects
  expect(kernel.threads).toHaveLength(child.threads.length + 1)
  expect(kernel.threads.find((t) => t.id === child.threads[0].id)!.messages).toEqual([])
  expect(kernel.threads[0].messages.at(-1)?.stopped).toBe(true)
  expect(os.threads.find((t) => t.id === target.id)!.messages.at(-1)?.stopped).toBe(true)
  await button(context, 'Edit and retry').click()
  await expect(question(page)).toHaveValue(prompt)
  await expect(dialog(page).getByRole('combobox', { name: 'Agent' })).toHaveValue(target.id)
  await expect(send(page)).toBeEnabled()
})

test('an agent-initiated exchange stays navigable from activity history after unlinking', async ({
  request,
  page,
}) => {
  const { location, pin } = await seed(request)
  const { workspace, revision } = await state(request)
  const [kernel, os] = workspace.projects
  const source = kernel.threads[0]
  source.title = 'Interrupt routing'
  source.agent = true
  const target = newThread('System architect', 'system')
  os.threads.unshift(target)
  const toParent: Consultation = {
    direction: 'toParent',
    exchangeId: 'irq-exchange',
    projectId: os.id,
    projectName: os.name,
    threadId: target.id,
    threadTitle: target.title,
  }
  const fromChild: Consultation = {
    direction: 'fromChild',
    exchangeId: toParent.exchangeId,
    projectId: kernel.id,
    projectName: kernel.name,
    threadId: source.id,
    threadTitle: source.title,
  }
  const now = Date.now()
  const prompt = 'Should the interrupt handler acknowledge the device directly?'
  const advice = 'The user-space driver acknowledges the device.'
  const summary = 'The kernel only routes the notification.'
  // The browser receives an MCP consultation as an activity inside the
  // original agent response. Only the parent stores it as its own turn.
  source.messages.push(
    { role: 'user', id: 'task', text: 'Check IRQ ownership with the OS architect.', createdAt: now },
    {
      role: 'assistant',
      id: 'summary',
      text: summary,
      createdAt: now + 1,
      finishedAt: now + 4,
      activities: [
        {
          id: 'ask-architect',
          kind: 'agent',
          state: 'completed',
          title: 'Consulted system architect',
          detail: prompt + '\n' + advice,
          consultation: toParent,
        },
      ],
    },
  )
  target.messages.push(
    { role: 'user', id: 'question', text: prompt, createdAt: now + 2, consultation: fromChild },
    { role: 'assistant', id: 'advice', text: advice, createdAt: now + 3, consultation: fromChild },
    { role: 'user', id: 'follow-up', text: 'What about process scheduling?', createdAt: now + 5 },
    { role: 'assistant', id: 'later', text: 'Schedule by priority.', createdAt: now + 6 },
  )
  const unlinked = changeProjectLink(workspace, location, pin, { kind: 'unlink' })
  await save(request, revision, unlinked.workspace)
  await openWorkspace(page, 'split')
  const panel = chat(page)
  await expect(button(panel, 'Ask agent')).toHaveCount(0)
  await button(panel, 'Agents').click()
  await button(panel, 'Show response').click()
  await panel.getByText('Consulted system architect').click()
  await expect(panel.getByText(advice, { exact: false })).toBeVisible()
  await button(panel, 'Open Orbit OS · System architect').click()
  await expect(heading(page)).toHaveText('Orbit OS / System overview')
  await expect(panel.locator('article.result-focus')).toContainText(advice)
  await button(panel, 'Open Microkernel · Interrupt routing').click()
  await expect(heading(page)).toHaveText('Microkernel / Internals')
  await expect(panel.locator('article.result-focus')).toContainText(summary)
  await expect(button(panel, 'Open Orbit OS · System architect')).toBeVisible()
  await expect(button(panel, 'Ask agent')).toHaveCount(0)
})
