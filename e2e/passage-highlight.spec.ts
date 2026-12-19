import type { APIRequestContext, Page } from '@playwright/test'
import type { WorkspaceData } from '../src/lib/startup'
import { expect, openWorkspace, test } from './support/workspace'

async function answer(page: Page, request: APIRequestContext, text: string) {
  const headers = { 'X-Strata': '1' }
  const response = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await response.json()) as WorkspaceData
  const thread = workspace.projects[0].threads.find((t) => t.title === 'Kernel architecture')!
  thread.messages[1].text = text
  await expect(
    await request.post('/api/save', { headers, data: { workspace, revision, client: 'browser' } }),
  ).toBeOK()
  await openWorkspace(page, 'split')
  return page.locator('.answer-copy > .md').first()
}

async function citeSelection(page: Page) {
  await page.getByRole('button', { name: 'Cite', exact: true }).click()
  const comment = page.getByRole('dialog', { name: 'Citation comment' })
  await expect(comment.getByRole('textbox')).toBeFocused()
  await comment.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Design instruction' })).toBeFocused()
}

test('a reverse selection preserves the rendered words and paragraph breaks across Markdown', async ({
  page,
  request,
}) => {
  const root = await answer(
    page,
    request,
    'First, **mark the pending request**.\n\nThen await `reply()` before cleanup.',
  )
  await root.scrollIntoViewIfNeeded()
  const selected = await root.evaluate((el) => {
    const a = el.querySelector('strong')!.firstChild!
    const b = el.querySelector('code')!.firstChild!
    const selection = window.getSelection()!
    selection.setBaseAndExtent(b, b.textContent!.length, a, 0)
    return selection.toString()
  })
  expect(selected).toContain('\n')
  await citeSelection(page)
  const source = page.getByRole('button', { name: 'Go to quoted passage' })
  // The inline chip may collapse whitespace. Its saved source must retain
  // paragraph boundaries exactly as they appeared in the original selection.
  await expect(source).toHaveText(selected)
  const saved = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('strata.compose/'))!
    return JSON.parse(localStorage.getItem(key)!).citations[0].quote
  })
  expect(saved).toBe(selected)
  await source.click()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const range = Array.from(CSS.highlights.get('strata-passage') ?? [])[0]
        return [range?.startContainer.parentElement?.tagName, range?.endContainer.parentElement?.tagName]
      }),
    )
    .toEqual(['STRONG', 'CODE'])
})

test('returning to a quoted command reveals the correct line inside a scrolling code block', async ({
  page,
  request,
}) => {
  const quote = 'acknowledge(irq)'
  const root = await answer(
    page,
    request,
    ['```c', ...Array(65).fill('wait();'), ' '.repeat(130) + quote, '```'].join('\n'),
  )
  const pre = root.locator('pre')
  await pre.evaluate((el, quote) => {
    el.scrollTop = el.scrollHeight
    el.scrollLeft = el.scrollWidth
    el.scrollIntoView({ block: 'center' })
    const text = el.querySelector('code')!.firstChild!
    const start = text.textContent!.indexOf(quote)
    window.getSelection()!.setBaseAndExtent(text, start, text, start + quote.length)
  }, quote)
  await citeSelection(page)
  await page.reload()
  await page.getByRole('button', { name: 'Go to quoted passage' }).click()
  await expect
    .poll(() =>
      pre.evaluate((el) => {
        const range = Array.from(CSS.highlights.get('strata-passage') ?? [])[0] as Range | undefined
        const line = range?.getBoundingClientRect()
        const bounds = el.getBoundingClientRect()
        const scroll = el.closest('.chat-scroll')!.getBoundingClientRect()
        if (
          !line ||
          line.left < bounds.left ||
          line.right > bounds.right ||
          line.top < Math.max(bounds.top, scroll.top) ||
          line.bottom > Math.min(bounds.bottom, scroll.bottom)
        )
          return
        return range?.toString()
      }),
    )
    .toBe(quote)
})
