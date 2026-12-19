import type { Locator, Page } from '@playwright/test'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, saved, test } from './support/workspace'

const panel = (page: Page) => page.getByRole('complementary', { name: 'Chat sidebar' })
const composer = (page: Page) => panel(page).getByRole('textbox', { name: 'Design instruction' })
const chips = (page: Page) => composer(page).locator('.citation')
const editor = (page: Page) => page.getByRole('dialog', { name: 'Citation comment', exact: true })
const comment = (page: Page) => editor(page).getByRole('textbox', { name: 'Citation comment' })
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true })

// All three passages are in a single response. They share the same source
// message ID, so keeping comments by message alone would lose information.
async function cite(page: Page, passage: string, reply: string) {
  const word = panel(page).locator('.answer-copy > .md').first().getByText(passage, { exact: true })
  await word.scrollIntoViewIfNeeded()
  const { left, right, y } = await word.evaluate((el) => {
    const box = el.getBoundingClientRect()
    return { left: box.left + 0.5, right: box.right - 0.5, y: box.top + box.height / 2 }
  })
  await page.mouse.move(left, y)
  await page.mouse.down()
  await page.mouse.move(right, y, { steps: 5 })
  await page.mouse.up()
  await button(panel(page), 'Cite').click()
  await expect(comment(page)).toBeFocused()
  await expect(comment(page)).toHaveAttribute('aria-description', passage)
  await comment(page).fill(reply)
}

async function save(page: Page) {
  await button(editor(page), 'Save').click()
  await expect(editor(page)).toHaveCount(0)
  await expect(composer(page)).toBeFocused()
}

async function decisionMode(page: Page) {
  await panel(page)
    .getByRole('button', { name: /^Agent mode/ })
    .click()
  await page.getByRole('menuitem', { name: /^Decision / }).click()
}

test('Save inserts at the remembered caret and resumes typing immediately after each citation', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const start = 'Compare '
  const end = ' before shipping.'
  const first = 'Who schedules it?'
  const second = 'Who delivers it?'
  const field = composer(page)
  await field.fill(start + end)
  await field.evaluate((el, at) => (el as HTMLTextAreaElement).setSelectionRange(at, at), start.length)
  await cite(page, 'Scheduling', first)
  await save(page)
  await page.keyboard.insertText(' with ')
  await cite(page, 'IPC', second)
  await save(page)
  await page.keyboard.insertText(' in detail')
  // Test what was actually inserted, independently of the editor's caret metadata.
  const expected = start + first + ' with ' + second + ' in detail' + end
  await expect(field).toHaveText(expected)
  await expect(chips(page)).toHaveText([first, second])
  await page.reload()
  await expect(field).toHaveText(expected)
  await expect(chips(page)).toHaveText([first, second])
})

test('Backspace and undo remove and restore only the middle of three adjacent citations', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const first = 'Fixed priority'
  const middle = 'One address space per task'
  const last = 'Bounded queues'
  await cite(page, 'Scheduling', first)
  await save(page)
  await cite(page, 'Memory management', 'Separate address spaces')
  await save(page)
  await cite(page, 'IPC', last)
  await save(page)
  await button(chips(page).nth(1), 'Edit citation').click()
  await comment(page).fill(middle)
  await save(page)
  await expect(chips(page)).toHaveText([first, middle, last])
  await page.keyboard.press('Backspace')
  await expect(chips(page)).toHaveText([first, last])
  await page.keyboard.press('Control+z')
  await expect(chips(page)).toHaveText([first, middle, last])
  await page.keyboard.press('Control+Shift+z')
  await expect(chips(page)).toHaveText([first, last])
  await page.keyboard.press('Control+z')
  await page.reload()
  await expect(chips(page)).toHaveText([first, middle, last])
  await expect(
    chips(page)
      .nth(1)
      .getByRole('button', { name: /^Go to quoted passage/ }),
  ).toHaveAttribute('title', 'Memory management')
})

test('clicking outside saves the pending comment to the draft without sending it', async ({ page }) => {
  await openWorkspace(page, 'split')
  const note = 'Set an upper bound on latency.'
  await cite(page, 'IPC', note)
  const canvas = await page.getByRole('region', { name: 'Architecture editor' }).boundingBox()
  await page.mouse.click(canvas!.x + canvas!.width / 3, canvas!.y + canvas!.height / 2)
  await expect(editor(page)).toHaveCount(0)
  await expect(chips(page)).toHaveText(note)
  await page.reload()
  await expect(chips(page)).toHaveText(note)
  await expect(panel(page).getByRole('article').filter({ hasText: note })).toHaveCount(0)
})

test('Enter during IME composition neither accepts the comment nor submits the draft', async ({ page }) => {
  await openWorkspace(page, 'split')
  await decisionMode(page)
  const text = 'メモリを分離する'
  await cite(page, 'Memory management', text)
  const enter = { key: 'Enter', code: 'Enter', isComposing: true }
  await comment(page).dispatchEvent('keydown', enter)
  await comment(page).dispatchEvent('keydown', { ...enter, ctrlKey: true })
  await expect(comment(page)).toHaveValue(text)
  await expect(comment(page)).toBeFocused()
  await comment(page).press('Enter')
  await expect(composer(page)).toBeFocused()
  await expect(chips(page)).toHaveText(text)
  await composer(page).dispatchEvent('keydown', enter)
  await expect(chips(page)).toHaveText(text)
  await expect(button(panel(page), 'Save decision')).toBeEnabled()
})

test('a local decision keeps both cited passages separate from the words of the decision', async ({
  page,
  request,
}) => {
  await openWorkspace(page, 'split')
  await decisionMode(page)
  const launches: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/run')) launches.push(req.url())
  })
  const first = 'Use deadline scheduling.'
  const second = 'Bound queue depth.'
  await cite(page, 'Scheduling', first)
  await save(page)
  await cite(page, 'IPC', second)
  await button(editor(page), 'Save decision').click()
  await expect(editor(page)).toHaveCount(0)
  await expect(chips(page)).toHaveCount(0)
  await saved(page)
  const response = await request.post('/api/state', { headers: { 'X-Strata': '1' }, data: {} })
  await expect(response).toBeOK()
  const { workspace } = (await response.json()) as WorkspaceData
  const thread = workspace.projects[0].threads.find((t) => t.title === 'Kernel architecture')!
  const messageId = thread.messages[1].id
  expect(thread.messages.at(-1)).toMatchObject({
    local: true,
    mode: 'decision',
    text: '',
    citations: [
      { messageId, quote: 'Scheduling', comment: first },
      { messageId, quote: 'IPC', comment: second },
    ],
    decisions: [{ quote: first + '\n\n' + second }],
  })
  await page.reload()
  await expect(panel(page).locator('.user-copy').last().locator('.citation-comment')).toHaveText([
    first,
    second,
  ])
  expect(launches).toEqual([])
})

test('the source stays highlighted, chips and their editor are keyboard accessible, and cancel restores the draft', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const note = 'Explain why this is in the kernel.'
  const original = 'Review the following.'
  await composer(page).fill(original)
  const line = panel(page).locator('.answer-copy li').first()
  await line.evaluate((el) => {
    el.scrollIntoView({ block: 'center' })
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
  })
  await expect(button(panel(page), 'Cite')).toBeVisible()
  await page.keyboard.press('Alt+Enter')
  await expect(comment(page)).toBeFocused()
  await expect(composer(page)).toHaveText(original + (await line.textContent()))
  await comment(page).fill(note)
  await expect
    .poll(() => page.evaluate(() => Array.from(CSS.highlights.get('strata-quoting') ?? [], String)))
    .toEqual([await line.textContent()])
  const { AxeBuilder } = await import('@axe-core/playwright')
  expect(
    (await new AxeBuilder({ page }).include('.citation-editor').include('.composer').analyze()).violations,
  ).toEqual([])
  await comment(page).press('Tab')
  await expect(button(editor(page), 'Attach images to citation')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(editor(page), 'Cancel')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(editor(page), 'Save')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(composer(page)).toBeFocused()
  await expect(chips(page)).toHaveText(note)
  expect(await page.evaluate(() => CSS.highlights.has('strata-quoting'))).toBe(false)
  const edit = button(chips(page), 'Edit citation')
  await edit.focus()
  await page.keyboard.press('Enter')
  await expect(comment(page)).toHaveValue(note)
  await comment(page).fill('Change this one comment.')
  await comment(page).press('Escape')
  await page.keyboard.press('Escape')
  await expect(comment(page)).toBeFocused()
  await comment(page).press('Escape')
  await button(editor(page), 'Discard').click()
  await expect(chips(page)).toHaveText(note)
  await expect(composer(page)).toHaveText(original + note)
})

test('an empty edited reply disables Send and a long multiline comment reopens in full', async ({ page }) => {
  await openWorkspace(page, 'split')
  await cite(page, 'IPC', '')
  const send = button(editor(page), 'Send')
  await expect(send).toBeDisabled()
  await comment(page).press('Control+Enter')
  await expect(comment(page)).toBeFocused()
  const long = 'Should delivery have a time limit?\n'.repeat(250).slice(0, 8000).trim()
  await comment(page).fill(long)
  await expect(send).toBeEnabled()
  await expect(comment(page)).toHaveCSS('height', '160px')
  await save(page)
  await expect(chips(page)).toContainText('…')
  await page.reload()
  await button(chips(page), 'Edit citation').click()
  await expect(comment(page)).toHaveValue(long)
  await comment(page).fill('   ')
  await expect(send).toBeDisabled()
  await save(page)
  await expect(chips(page)).toHaveText('IPC')
  await expect(button(panel(page), 'Send message')).toBeDisabled()
})

test('typing a component mention after a quote, editing surrounding prose and pasting text keep the quote intact', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const reply = 'Deliver a copy to the client.'
  await cite(page, 'IPC', reply)
  await save(page)
  await page.keyboard.type('@Shell')
  await page.keyboard.press('Tab')
  await expect(button(panel(page), 'Remove Shell')).toBeVisible()
  await expect(composer(page)).toBeFocused()
  await page.keyboard.type('Explain the handoff.')
  await page.keyboard.press('Shift+Enter')
  await composer(page).evaluate((el) => {
    const data = new DataTransfer()
    data.setData('text/html', '<b class="citation" data-action="remove">Fake</b>')
    data.setData('text/plain', 'Only this line.')
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
  })
  await expect(composer(page)).toHaveText(reply + 'Explain the handoff.\nOnly this line.')
  await expect(chips(page)).toHaveCount(1)
  await page.reload()
  await expect(composer(page)).toHaveText(reply + 'Explain the handoff.\nOnly this line.')
  await expect(button(panel(page), 'Remove Shell')).toBeVisible()
  await expect(chips(page)).toHaveText(reply)
})

test('deleting the last inline reply supports undo, and keyboard editing still targets the restored words', async ({
  page,
}) => {
  await openWorkspace(page, 'split')
  const task = 'Retry with a shorter deadline.'
  await cite(page, 'Scheduling', task)
  await save(page)
  await page.keyboard.press('Backspace')
  await expect(chips(page)).toHaveCount(0)
  await expect(button(panel(page), 'Send message')).toBeDisabled()
  await page.keyboard.press('Control+z')
  await expect(chips(page)).toHaveText(task)
  await expect(button(panel(page), 'Send message')).toBeEnabled()
  await button(chips(page), 'Edit citation').click()
  await expect(comment(page)).toHaveValue(task)
  await comment(page).press('Escape')
  await expect(button(chips(page), 'Edit citation')).toBeFocused()
})
