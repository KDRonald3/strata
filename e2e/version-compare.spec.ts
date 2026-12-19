import { AxeBuilder } from '@axe-core/playwright'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { Block, Board, Workspace } from '../src/lib/model'
import { expect, openWorkspace, test } from './support/workspace'

const pane = (page: Page, side: 'before' | 'after') => page.locator('[data-compare-pane="' + side + '"]')
const changes = (page: Page) => page.getByRole('region', { name: 'Version comparison' })
const button = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole('button', { name, exact: typeof name === 'string' })

function part(id: string, title: string, x = 0): Block {
  return {
    id,
    title,
    x,
    y: 0,
    width: 230,
    height: 100,
    kind: 'component',
    body: '',
    glyph: 'chip',
    color: 'blue',
  }
}

// The same two components trade places. Location-based matching would link
// each one to the wrong counterpart, even though both diagrams fit exactly.
async function compare(page: Page, request: APIRequestContext, layout: 'split' | 'canvas' = 'canvas') {
  const headers = { 'X-Strata': '1' }
  const state = await request.post('/api/state', { headers, data: {} })
  const { workspace, revision } = (await state.json()) as { workspace: Workspace; revision: number }
  const project = workspace.projects[0]
  const main = (old: boolean): Board => ({
    id: project.boards[0].id,
    title: 'Interrupt path',
    blocks: [
      part('sender', old ? 'IRQ handler' : 'Interrupt broker', old ? 0 : 490),
      part('receiver', 'Device driver', old ? 490 : 0),
    ],
    edges: [{ id: 'signal', from: 'sender', to: 'receiver', label: old ? 'Wake' : 'Notify' }],
  })
  const retired = { id: 'polling', title: 'Polling loop', blocks: [part('timer', 'Timer')], edges: [] }
  const added = { id: 'delivery', title: 'Event delivery', blocks: [part('queue', 'Event queue')], edges: [] }
  project.versions.push(
    {
      id: 'old',
      name: 'Poll devices',
      note: '',
      parentId: 'v3',
      createdAt: 1,
      boards: [main(true), retired],
    },
    {
      id: 'new',
      name: 'Route interrupts',
      note: '',
      parentId: 'old',
      createdAt: 2,
      boards: [main(false), added],
    },
  )
  await expect(
    await request.post('/api/save', { headers, data: { workspace, revision, client: 'comparison' } }),
  ).toBeOK()
  await openWorkspace(page, layout)
  await button(page, /^View version history/).click()
  await button(page.getByRole('group', { name: 'Design versions' }), /Route interrupts/).click()
  await changes(page).getByRole('combobox').selectOption('old')
  if (!(await changes(page).isVisible())) await button(page, /^Show changes/).click()
}

test('selecting a moved part pairs its old and new names, fields and change navigation', async ({
  page,
  request,
}) => {
  await compare(page, request)
  const before = pane(page, 'before')
  const after = pane(page, 'after')
  const sender = button(before, /^IRQ handler/)
  const broker = button(after, 'Interrupt broker')
  const history = changes(page)
  await sender.click()
  for (const item of [sender, broker]) {
    await expect(item).toHaveAttribute('aria-pressed', 'true')
    await expect(item).toBeInViewport({ ratio: 0.99 })
  }
  const fields = history.getByRole('group', { name: 'Changes to Interrupt broker' })
  await expect(fields).toContainText('IRQ handler')
  await expect(fields).toContainText('Interrupt broker')
  await expect(fields).toContainText('Horizontal position')
  await expect(fields).toContainText('490 px')
  await expect(button(history, /Interrupt broker.*Renamed/)).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press(']')
  for (const view of [before, after])
    await expect(button(view, /^Device driver/)).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('[')
  await expect(broker).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('0')
  await expect(sender).toHaveAttribute('aria-pressed', 'false')
  await expect(broker).toHaveAttribute('aria-pressed', 'false')
  await button(history, /Notify/).click()
  const connection = history.getByRole('group', { name: 'Changes to Notify' })
  await expect(connection).toContainText('Wake')
  await expect(connection).toContainText('Notify')
  await expect(button(before, 'Wake')).toBeInViewport()
  await expect(button(after, 'Notify')).toBeInViewport()
  const { violations } = await new AxeBuilder({ page })
    .include('.version-compare')
    .include('.history-details')
    .analyze()
  expect(violations).toEqual([])
})

test('zooming either version and dragging the other moves the two diagrams together', async ({
  page,
  request,
}) => {
  await compare(page, request)
  const before = pane(page, 'before')
  const after = pane(page, 'after')
  const old = button(before, /^IRQ handler/)
  const next = button(after, 'Interrupt broker')
  const measure = (item: Locator) =>
    item.evaluate((el) => {
      const { x, y, width } = el.getBoundingClientRect()
      return [x, y, width].map(Math.round)
    })
  const positions = () => Promise.all([measure(old), measure(next)])
  await old.hover()
  const initial = await positions()
  await page.mouse.wheel(0, -120)
  await expect.poll(async () => (await measure(next))[2]).toBeGreaterThan(initial[1][2])
  const zoomed = await positions()
  expect(zoomed[0][2]).toBeGreaterThan(initial[0][2])
  const box = (await after.getByRole('group', { name: /^Interrupt path/ }).boundingBox())!
  await page.mouse.move(box.x + 15, box.y + 15)
  await page.mouse.down()
  await page.mouse.move(box.x + 55, box.y + 35, { steps: 4 })
  await page.mouse.up()
  await expect.poll(positions).toEqual(zoomed.map(([x, y, w]) => [x + 40, y + 20, w]))
  await button(page, 'Fit both').click()
  await expect.poll(positions).toEqual(initial)
})

test('a whole canvas added or removed uses a missing side, without changing the working copy', async ({
  page,
  request,
}) => {
  await compare(page, request)
  const history = changes(page)
  const before = pane(page, 'before')
  const after = pane(page, 'after')
  await button(history, /Event delivery.*New canvas/).click()
  await expect(before).toContainText('Canvas added')
  await expect(button(after, 'Event queue')).toBeInViewport()
  await button(after, 'Event queue').click()
  await expect(button(page, /^Show changes/)).toContainText('Added')
  await button(history, /Polling loop.*Removed canvas/).click()
  await expect(button(before, /^Timer/)).toBeInViewport()
  await expect(after).toContainText('Canvas removed')
  await expect(button(after, 'Event queue')).toHaveCount(0)
  await button(page, 'Exit comparison').click()
  await expect(button(page, 'Event queue')).toBeInViewport()
  await button(page, 'Open working copy').click()
  await expect(button(page, 'Microkernel')).toBeInViewport()
  await expect(button(page, 'Timer')).toHaveCount(0)
  await expect(button(page, 'Event queue')).toHaveCount(0)
})

test('expanding a comparison preserves the selected change and restores only the panels that were open', async ({
  page,
  request,
}) => {
  await compare(page, request, 'split')
  const chat = page.getByRole('complementary', { name: 'Chat sidebar' })
  const history = changes(page)
  const row = button(history, /Interrupt broker.*Renamed/)
  const selected = button(pane(page, 'before'), /^IRQ handler/)
  const expand = button(page, 'Expand comparison')
  await row.click()
  await button(page, 'Before').click()
  await expect(chat).toBeVisible()
  await expand.click()
  await expect(chat).toBeHidden()
  await expect(history).toBeHidden()
  await expect(selected).toHaveAttribute('aria-pressed', 'true')
  await expect(pane(page, 'after')).toBeHidden()
  await button(page, 'Restore panels').click()
  await expect(chat).toBeVisible()
  await expect(row).toHaveAttribute('aria-current', 'true')
  await expect(selected).toHaveAttribute('aria-pressed', 'true')
  await button(page.getByRole('complementary', { name: 'Project navigation' }), 'Hide navigation').click()
  await expand.click()
  await expect(chat).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(chat).toBeVisible()
  await expect(history).toBeHidden()
  await expect(selected).toHaveAttribute('aria-pressed', 'true')
  await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true')
})

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 760 }, hasTouch: true })
  test('inspecting a part of a removed canvas keeps its original diagram in view', async ({
    page,
    request,
  }) => {
    await compare(page, request)
    const timer = button(pane(page, 'before'), /^Timer/)
    await button(changes(page), /Polling loop.*Removed canvas/).tap()
    await timer.tap()
    await expect(timer).toBeInViewport()
    await expect(button(page, /^Show changes/)).toContainText('Removed')
    await button(page, 'Fit diagram').tap()
    await expect(timer).toBeInViewport()
  })

  test('choosing a change reveals the right side and preserves focus when toggling versions', async ({
    page,
    request,
  }) => {
    await compare(page, request)
    const history = changes(page)
    const before = pane(page, 'before')
    const after = pane(page, 'after')
    await button(history, /Interrupt broker.*Renamed/).tap()
    await expect(history).toBeHidden()
    await expect(before).toBeHidden()
    await expect(button(after, 'Interrupt broker')).toHaveAttribute('aria-pressed', 'true')
    await button(page, 'Before').tap()
    await expect(after).toBeHidden()
    await expect(button(before, /^IRQ handler/)).toHaveAttribute('aria-pressed', 'true')
    await button(page, 'Both').tap()
    await expect(button(before, /^IRQ handler/)).toBeInViewport()
    await expect(button(after, 'Interrupt broker')).toBeInViewport()
    await button(page, 'After').tap()
    await button(page, /^Show changes/).tap()
    await button(history, /Polling loop.*Removed canvas/).tap()
    await expect(after).toBeHidden()
    await expect(button(before, /^Timer/)).toBeInViewport()
    await button(page, /^Show changes/).tap()
    await button(history, /Event delivery.*New canvas/).tap()
    await expect(before).toBeHidden()
    await expect(button(after, 'Event queue')).toBeInViewport()
  })
})
