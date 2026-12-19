import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }
const panel = (page: Page) => page.getByRole('complementary', { name: 'Chat sidebar' })
const input = (page: Page) => panel(page).getByRole('textbox', { name: 'Design instruction' })
const replies = (page: Page) => panel(page).locator('.answer-copy > .md')
const draft = (page: Page) => panel(page).locator('.composer .citation')
const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
const cite = (page: Page) => button(panel(page), 'Cite')
const editor = (page: Page) => page.getByRole('dialog', { name: 'Citation comment', exact: true })
const comment = (page: Page) => editor(page).getByRole('textbox', { name: 'Citation comment' })
const switcher = (page: Page) => panel(page).getByRole('button', { name: /^Switch thread/ })
const kernel = 'Kernel architecture'
const memory = 'Memory management isolates processes'
const drivers = 'its own process and IPC endpoint'

async function workspace(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  await expect(response).toBeOK()
  return (await response.json()) as WorkspaceData
}

async function connect(page: Page, request: APIRequestContext) {
  const { workspace: data } = await workspace(request)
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
    data: { projectId: data.projects[0].id, target },
  })
  await expect(response).toBeOK()
  await openWorkspace(page, 'split')
  await expect(button(panel(page), 'Demo Laptop · Orbit OS')).toBeVisible()
}

// Drag across rendered characters, including bold spans and soft wraps. A
// synthetic selection alone would miss pointer-up and toolbar focus bugs.
async function drag(page: Page, root: Locator, quote: string, last = false) {
  await root.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  const [start, end] = await root.evaluate(
    (el, { quote, last }) => {
      const text = el.textContent ?? ''
      const at = last ? text.lastIndexOf(quote) : text.indexOf(quote)
      if (at < 0) throw new Error('Missing passage: ' + quote)
      return [at, at + quote.length - 1].map((position, i) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode() as Text; node; node = walker.nextNode() as Text) {
          if (position < node.length) {
            const range = document.createRange()
            range.setStart(node, position)
            range.setEnd(node, position + 1)
            const rect = range.getBoundingClientRect()
            return { x: i ? rect.right - 0.5 : rect.left + 0.5, y: rect.top + rect.height / 2 }
          }
          position -= node.length
        }
        throw new Error('Missing character in rendered response.')
      })
    },
    { quote, last },
  )
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 12 })
  await page.mouse.up()
  expect(await page.evaluate(() => document.getSelection()?.toString().trim())).toBe(quote)
}

async function startCitation(page: Page, root: Locator, quote: string, last = false) {
  await drag(page, root, quote, last)
  await expect(cite(page)).toBeInViewport()
  await cite(page).click()
  await expect(comment(page)).toBeFocused()
  await expect(comment(page)).toHaveValue('')
  await expect(editor(page)).toBeInViewport({ ratio: 1 })
}

async function attach(page: Page, root: Locator, quote: string, last = false) {
  await startCitation(page, root, quote, last)
  await button(editor(page), 'Save').click()
  await expect(editor(page)).toHaveCount(0)
  await expect(input(page)).toBeFocused()
  await expect(cite(page)).toHaveCount(0)
  await expect(draft(page).last()).toContainText(quote)
}

// When the first chip is inserted the plain textarea becomes a rich textbox.
// Check the actual prose independently of quote labels, icons and spacing.
async function expectProse(field: Locator, text: string) {
  await expect
    .poll(() =>
      field.evaluate((el) => {
        if (el instanceof HTMLTextAreaElement) return el.value
        const copy = el.cloneNode(true) as HTMLElement
        copy.querySelectorAll('.citation').forEach((chip) => chip.remove())
        return copy.textContent?.replace(/\s+/g, ' ').trim()
      }),
    )
    .toBe(text)
}

test('chat citations survive a reload and stay with the correct draft and canvas references', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const note = 'How does this affect the scheduler?'
  await input(page).fill('@Shell')
  await input(page).press('Tab')
  await input(page).fill(note)
  await attach(page, replies(page).first(), memory)
  await attach(page, replies(page).last(), drivers)
  await expectProse(input(page), note)
  await expect(draft(page)).toHaveCount(2)
  await switcher(page).click()
  await page.getByRole('menuitem', { name: 'Memory isolation', exact: true }).click()
  await expect(draft(page)).toHaveCount(0)
  await switcher(page).click()
  await page.getByRole('menuitem', { name: kernel, exact: true }).click()
  await page.reload()
  await expectProse(input(page), note)
  await expect(button(panel(page), 'Remove Shell')).toBeVisible()
  await expect(draft(page)).toHaveCount(2)
  await expect(draft(page).first()).toContainText(memory)
  await button(draft(page).first(), 'Remove citation').click()
  await expect(draft(page)).toHaveCount(1)
  await expect(draft(page)).toContainText(drivers)
  await button(draft(page), 'Remove citation').click()
  await expect(draft(page)).toHaveCount(0)
  await expectProse(input(page), note)
})

test('each inline citation keeps its own comment and place through editing, reload and send', async ({
  page,
  request,
}) => {
  await connect(page, request)
  const initial = (await workspace(request)).workspace.projects[0].threads.find((t) => t.title === kernel)!
  const before = 'Compare the two decisions.'
  const between = 'Then consider driver failure.'
  const first = 'How is isolation enforced?'
  const revised = 'Can two processes share a frame?'
  const second = 'Which service restarts it?'
  const extra = 'What if the restart fails?'
  await input(page).fill(before)
  await startCitation(page, replies(page).first(), memory)
  await comment(page).fill(first)
  await comment(page).press('Enter')
  await expect(input(page)).toBeFocused()
  await expect(draft(page)).toHaveText(first)
  await page.keyboard.insertText(' ' + between)
  await startCitation(page, replies(page).last(), drivers)
  await comment(page).fill(second)
  await comment(page).press('Shift+Enter')
  await page.keyboard.insertText(extra)
  const multiline = second + '\n' + extra
  await expect(comment(page)).toHaveValue(multiline)
  await button(editor(page), 'Save').click()
  await expect(draft(page)).toHaveText([first, multiline])
  await expectProse(input(page), before + ' ' + between)
  await page.reload()
  await button(draft(page).first(), 'Edit citation').click()
  await expect(comment(page)).toHaveValue(first)
  await comment(page).fill(revised)
  await comment(page).press('Enter')
  await expect(draft(page)).toHaveText([revised, multiline])
  await page.reload()
  await expect(draft(page)).toHaveText([revised, multiline])
  await button(draft(page).last(), 'Edit citation').click()
  await expect(comment(page)).toHaveValue(multiline)
  await comment(page).press('Control+Enter')
  await expect(editor(page)).toHaveCount(0)
  await expect(draft(page)).toHaveCount(0)
  await expect(replies(page).last()).toContainText('The kernel stays up')
  await expect(button(panel(page), 'Stop agent')).toHaveCount(0)
  await saved(page)
  const thread = (await workspace(request)).workspace.projects[0].threads.find((t) => t.id === initial.id)!
  expect(thread.messages).toHaveLength(initial.messages.length + 2)
  const sent = thread.messages.at(-2)!
  expect(sent.text.replace(/\s+/g, ' ').trim()).toBe(before + ' ' + between)
  expect(sent.citations).toMatchObject([
    { messageId: initial.messages[1].id, quote: memory, comment: revised },
    { messageId: initial.messages[3].id, quote: drivers, comment: multiline },
  ])
  const [a, b] = sent.citations!
  expect(sent.text.slice(0, a.position).trim()).toBe(before)
  expect(sent.text.slice(a.position, b.position).trim()).toBe(between)
  await page.reload()
  const copies = panel(page).locator('.user-copy').last().locator('.citation')
  await expect(copies.locator('.citation-comment')).toHaveText([revised, multiline])
  await expect(copies.first().getByRole('button', { name: /^Go to quoted passage/ })).toContainText(memory)
  await expect(copies.last().getByRole('button', { name: /^Go to quoted passage/ })).toContainText(drivers)
  await copies
    .first()
    .getByRole('button', { name: /^Go to quoted passage/ })
    .click()
  await expect(panel(page).locator('article.result-focus')).toHaveAttribute(
    'data-msg',
    initial.messages[1].id,
  )
})

test('canceling a new citation or a pending edit preserves the rest of the draft', async ({ page }) => {
  await openWorkspace(page, 'split')
  const existing = 'Keep my draft intact.'
  const saved = 'Can I replace the driver?'
  const unsaved = 'This comment should be discarded.'
  await input(page).fill(existing)
  await startCitation(page, replies(page).first(), memory)
  await button(editor(page), 'Cancel').click()
  await expect(editor(page)).toHaveCount(0)
  await expect(draft(page)).toHaveCount(0)
  await expectProse(input(page), existing)
  await startCitation(page, replies(page).last(), drivers)
  await comment(page).fill(saved)
  await comment(page).press('Escape')
  await page.getByRole('button', { name: 'Keep editing', exact: true }).click()
  await expect(comment(page)).toHaveValue(saved)
  await button(editor(page), 'Save').click()
  await button(draft(page), 'Edit citation').click()
  await comment(page).fill(unsaved)
  await button(editor(page), 'Cancel').click()
  await page.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(editor(page)).toHaveCount(0)
  await expect(draft(page)).toHaveText(saved)
  await expectProse(input(page), existing)
  await button(draft(page), 'Edit citation').click()
  await expect(comment(page)).toHaveValue(saved)
})

test('a cited follow-up survives retry and links back to the exact assistant passage after sending', async ({
  page,
  request,
}) => {
  await connect(page, request)
  const original = (await workspace(request)).workspace.projects[0].threads.find((t) => t.title === kernel)!
  const question = 'What happens when the driver crashes?'
  await attach(page, replies(page).first(), memory)
  await page.keyboard.insertText(question)
  await page.route('**/api/run', (route) => route.fulfill({ status: 400, json: { error: 'Retry launch' } }), {
    times: 1,
  })
  await button(panel(page), 'Send message').click()
  await button(panel(page), 'Retry').click()
  await expectProse(input(page), question)
  await expect(draft(page)).toContainText(memory)
  await button(panel(page), 'Send message').click()
  await expect(replies(page).last()).toContainText('The kernel stays up')
  await expect(button(panel(page), 'Stop agent')).toHaveCount(0)
  await saved(page)
  const thread = (await workspace(request)).workspace.projects[0].threads.find((t) => t.id === original.id)!
  expect(thread.messages.at(-2)).toMatchObject({
    role: 'user',
    text: question,
    citations: [{ threadId: original.id, messageId: original.messages[1].id, quote: memory }],
  })
  await page.reload()
  await expect(draft(page)).toHaveCount(0)
  const sent = panel(page).locator('.user-copy').last()
  await expect(sent.locator(':scope > p[data-passage]')).toHaveText(question)
  await expect(sent.locator('.citation')).toContainText(memory)
  await sent.getByRole('button', { name: /^Go to quoted passage/ }).click()
  const focused = panel(page).locator('article.result-focus')
  await expect(focused).toHaveAttribute('data-msg', original.messages[1].id)
  await expect(focused).toBeInViewport()
  await expect
    .poll(() =>
      page.evaluate(() => Array.from(CSS.highlights.get('strata-passage') ?? [], (r) => r.toString())),
    )
    .toContain(memory)
})

test('citing during review returns to the draft and leaves the proposal pending', async ({
  page,
  request,
}) => {
  await openWorkspace(page, 'split')
  const prompt = 'What if this driver crashes?'
  await input(page).fill(prompt)
  const review = button(panel(page), 'Review changes')
  await review.click()
  await expect(panel(page)).toContainText('Reviewing a proposal')
  await attach(page, replies(page).last(), drivers)
  await expectProse(input(page), prompt)
  await expect(review).toBeVisible()
  const project = (await workspace(request)).workspace.projects[0]
  const thread = project.threads.find((t) => t.title === kernel)!
  expect(thread.messages.at(-1)?.proposal?.status).toBe('pending')
})

test('Agents can cite text beyond a response preview and reply in that agent’s discussion', async ({
  page,
  request,
}) => {
  await connect(page, request)
  const other = 'Unsent question for the first thread'
  const task = 'Simulate a driver crash'
  await input(page).fill(other)
  await button(panel(page), 'New chat').click()
  await input(page).fill(task)
  await button(panel(page), 'Send message').click()
  await expect(replies(page).last()).toContainText('one driver can recover independently')
  await expect(button(panel(page), 'Stop agent')).toHaveCount(0)
  await switcher(page).click()
  await page.getByRole('menuitem', { name: kernel, exact: true }).click()
  await expect(input(page)).toHaveValue(other)
  await button(panel(page), 'Agents').click()
  await button(panel(page), 'Show response').click()
  const response = panel(page).locator('.agent-response .md')
  await attach(page, response, 'restart policy in user space')
  await expect(switcher(page)).toHaveText(task)
  await expectProse(input(page), '')
  await page.keyboard.insertText('Who owns that policy?')
  await button(panel(page), 'Send message').click()
  await expect(panel(page).locator('.user-copy .citation')).toContainText('restart policy in user space')
  await expect(button(panel(page), 'Stop agent')).toHaveCount(0)
  const thread = (await workspace(request)).workspace.projects[0].threads.find((t) => t.title === task)!
  expect(thread.messages.at(-2)?.citations).toMatchObject([
    { threadId: thread.id, messageId: thread.messages[1].id, quote: 'restart policy in user space' },
  ])
  await switcher(page).click()
  await page.getByRole('menuitem', { name: kernel, exact: true }).click()
  await expect(input(page)).toHaveValue(other)
  await expect(draft(page)).toHaveCount(0)
})

test('Send in the Agents bubble posts the comment alone to its source discussion', async ({
  page,
  request,
}) => {
  const { workspace: data, revision } = await workspace(request)
  const source = data.projects[0].threads.find((t) => t.title === kernel)!
  source.agent = true
  await expect(
    await request.post('/api/save', { headers, data: { workspace: data, revision, client: 'browser' } }),
  ).toBeOK()
  await connect(page, request)
  const other = 'Keep this private question in the other draft.'
  const reply = 'What happens when the driver is replaced?'
  await switcher(page).click()
  await page.getByRole('menuitem', { name: 'Memory isolation', exact: true }).click()
  await input(page).fill(other)
  await button(panel(page), 'Agents').click()
  await button(panel(page), 'Show response').click()
  await startCitation(page, panel(page).locator('.agent-response .md'), drivers)
  await comment(page).fill(reply)
  await button(editor(page), 'Send').click()
  await expect(editor(page)).toHaveCount(0)
  await expect(switcher(page)).toHaveText(kernel)
  await expect(replies(page).last()).toContainText('The kernel stays up')
  await expect(button(panel(page), 'Stop agent')).toHaveCount(0)
  await saved(page)
  const thread = (await workspace(request)).workspace.projects[0].threads.find((t) => t.id === source.id)!
  expect(thread.messages).toHaveLength(source.messages.length + 2)
  expect(thread.messages.at(-2)).toMatchObject({
    role: 'user',
    text: '',
    citations: [
      { threadId: source.id, messageId: source.messages.at(-1)!.id, quote: drivers, comment: reply },
    ],
  })
  const sent = panel(page).locator('.user-copy').last()
  await expect(sent.locator('.citation-comment')).toHaveText(reply)
  await expect(sent).not.toContainText(other)
  await expect(draft(page)).toHaveCount(0)
  await switcher(page).click()
  await page.getByRole('menuitem', { name: 'Memory isolation', exact: true }).click()
  await expect(input(page)).toHaveValue(other)
})

test('a quote-only draft remembers the second occurrence of a repeated phrase', async ({ page, request }) => {
  const { workspace: data, revision } = await workspace(request)
  const thread = data.projects[0].threads.find((t) => t.title === kernel)!
  const phrase = 'restart the driver'
  thread.messages[1].text = 'First, restart the driver.\n\nAfter cleanup, **restart the driver** again.'
  const response = await request.post('/api/save', {
    headers,
    data: { workspace: data, revision, client: 'browser' },
  })
  await expect(response).toBeOK()
  await openWorkspace(page, 'split')
  await attach(page, replies(page).first(), phrase, true)
  await expect(button(panel(page), 'Send message')).toBeDisabled()
  await page.reload()
  await draft(page)
    .getByRole('button', { name: /^Go to quoted passage/ })
    .click()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const phrase = document.querySelector('article.result-focus .md strong')
        return Array.from(CSS.highlights.get('strata-passage') ?? []).some((range) =>
          phrase?.contains(range.startContainer),
        )
      }),
    )
    .toBe(true)
  await expect(draft(page)).toContainText(phrase)
})

test('a compact agent preview supports a drag across Markdown without opening the thread first', async ({
  page,
  request,
}) => {
  const { workspace: data, revision } = await workspace(request)
  const thread = data.projects[0].threads.find((t) => t.title === kernel)!
  thread.agent = true
  thread.messages.at(-1)!.text = 'Keep **driver state** in user space. Keep driver state in user space.'
  await expect(
    await request.post('/api/save', { headers, data: { workspace: data, revision, client: 'browser' } }),
  ).toBeOK()
  await openWorkspace(page, 'split')
  await button(panel(page), 'Agents').click()
  const preview = panel(page).locator('.agent-excerpt')
  const quote = 'driver state in user space'
  await attach(page, preview, quote)
  await draft(page)
    .getByRole('button', { name: /^Go to quoted passage/ })
    .click()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const first = document.querySelector('article.result-focus .md strong')
        const mark = Array.from(CSS.highlights.get('strata-passage') ?? [])[0]
        return mark && first?.contains(mark.startContainer) && mark.toString()
      }),
    )
    .toBe(quote)
})

test('canvas and full discussion share the same citations, keyboard shortcut and composer', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const last = panel(page).getByRole('article').last()
  await last.hover()
  await button(last, 'Show on canvas').click()
  await page.keyboard.press('Alt+j')
  const card = page.getByRole('region', { name: 'Design context' })
  const response = card.locator('.source-text .md')
  const composer = page.getByRole('textbox', { name: 'Design instruction' })
  await drag(page, response, drivers)
  await expect(button(card, 'Cite')).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(button(card, 'Cite')).toHaveCount(0)
  await expect(card).toBeVisible()
  await drag(page, response, drivers)
  await expect(button(card, 'Cite')).toBeVisible()
  await page.keyboard.press('Alt+Enter')
  await expect(comment(page)).toBeFocused()
  await comment(page).press('Enter')
  await expect(composer).toBeFocused()
  await page.keyboard.insertText('How does this affect IPC?')
  await expect(page.locator('.composer .citation')).toContainText(drivers)
  await button(card, 'Full discussion').click()
  const transcript = page.getByRole('dialog', { name: kernel })
  await drag(page, transcript.locator('.answer-copy > .md').first(), memory)
  await button(transcript, 'Cite').click()
  await expect(comment(page)).toBeFocused()
  await button(editor(page), 'Save').click()
  await expect(transcript).toHaveCount(0)
  await expect(composer).toBeFocused()
  await expectProse(composer, 'How does this affect IPC?')
  await expect(page.locator('.composer .citation')).toHaveText([drivers, memory])
  await page
    .locator('.composer .citation')
    .last()
    .getByRole('button', { name: /^Go to quoted passage/ })
    .click()
  await expect(card).toContainText(memory)
  await expect
    .poll(() => page.evaluate(() => Array.from(CSS.highlights.get('strata-passage') ?? [], String)))
    .toContain(memory)
})

test.describe('touchscreen', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('the Agents dialog sends a selected passage to the canvas composer', async ({ page, request }) => {
    const { workspace: data, revision } = await workspace(request)
    const thread = data.projects[0].threads.find((t) => t.title === kernel)!
    thread.agent = true
    await expect(
      await request.post('/api/save', { headers, data: { workspace: data, revision, client: 'browser' } }),
    ).toBeOK()
    await openWorkspace(page, 'canvas')
    await page.getByRole('button', { name: 'Agents', exact: true }).tap()
    const modal = page.getByRole('dialog', { name: 'Agents', exact: true })
    await button(modal, 'Show response').tap()
    await modal.locator('.agent-response p').evaluate((el, phrase) => {
      const text = el.firstChild!
      const at = text.textContent!.indexOf(phrase)
      window.getSelection()!.setBaseAndExtent(text, at, text, at + phrase.length)
    }, drivers)
    await expect(button(modal, 'Cite')).toBeInViewport({ ratio: 1 })
    await button(modal, 'Cite').tap()
    await expect(comment(page)).toBeFocused()
    await expect(button(editor(page), 'Save')).toBeInViewport({ ratio: 1 })
    await button(editor(page), 'Save').tap()
    await expect(modal).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Design instruction' })).toBeFocused()
    const item = page.locator('.composer .citation')
    await expect(item).toHaveText(drivers)
    await expect(button(item, 'Remove citation')).toBeInViewport({ ratio: 1 })
    await button(item, 'Remove citation').tap()
    await expect(item).toHaveCount(0)
  })
})

test('only a selection inside one assistant response offers Cite', async ({ page }) => {
  await openWorkspace(page, 'split')
  await drag(page, panel(page).locator('.user-copy > p').last(), 'that boundary')
  await expect(cite(page)).toHaveCount(0)
  await drag(page, replies(page).first(), memory)
  await expect(cite(page)).toBeVisible()
  await button(panel(page), 'Cancel selection').click()
  await expect(cite(page)).toHaveCount(0)
  await panel(page)
    .locator('.chat-scroll')
    .evaluate((root) => {
      const [first, second] = root.querySelectorAll('.answer-copy > .md')
      const range = document.createRange()
      range.setStart(first, 0)
      range.setEnd(second, 1)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
  await expect(cite(page)).toHaveCount(0)
  await expect(draft(page)).toHaveCount(0)
})
