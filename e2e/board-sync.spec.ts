import type { APIRequestContext, Page } from '@playwright/test'
import type { BoardUpdate } from '../src/lib/board-save'
import type { Board, Workspace } from '../src/lib/model'
import { expect, openWorkspace, saved, test } from './support/workspace'

const headers = { 'X-Strata': '1' }

async function snapshot(request: APIRequestContext) {
  const response = await request.post('/api/state', { headers, data: {} })
  expect(response.ok()).toBe(true)
  return (await response.json()) as { workspace: Workspace; revision: number }
}

async function edit(request: APIRequestContext, update: (board: Board) => void, index = 0) {
  const { workspace, revision } = await snapshot(request)
  const project = workspace.projects[0]
  const board = project.boards[index]
  update(board)
  const response = await request.post('/api/save', {
    headers,
    data: { projectId: project.id, board, revision, client: 'another-computer' },
  })
  expect(response.ok()).toBe(true)
}

async function watch(page: Page) {
  const stream = await page.context().newCDPSession(page)
  await stream.send('Network.enable')
  const events: { type: string; board?: BoardUpdate }[] = []
  stream.on('Network.eventSourceMessageReceived', ({ data }) => events.push(JSON.parse(data)))
  await openWorkspace(page, 'split')
  await expect.poll(() => events.some((event) => event.type === 'sync')).toBe(true)
  let reads = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/state') reads++
  })
  return { saves: () => events.filter((event) => event.type === 'saved'), reads: () => reads }
}

const item = (page: Page, name: string) =>
  page.getByRole('region', { name: 'Architecture editor' }).getByRole('button', { name, exact: true })
const title = (page: Page) => page.getByRole('button', { name: /^Canvas menu/ })

test('two editors receive moves without reloading history or echoing their own canvas', async ({
  page,
  request,
}) => {
  const viewer = await watch(page)
  const peer = await page.context().newPage()
  const author = await watch(peer)
  const shell = item(page, 'Shell')
  const draft = page.getByRole('textbox', { name: 'Design instruction' })
  await draft.fill('Show which commands need a capability.')
  await shell.click()
  const position = () => shell.evaluate((el) => el.getBoundingClientRect().x)
  const initial = await position()
  await item(peer, 'Shell').click()
  await peer.keyboard.press('ArrowRight')
  await saved(peer)
  await expect.poll(position).toBeGreaterThan(initial)
  await expect(shell).toHaveAttribute('aria-pressed', 'true')
  await expect(draft).toHaveValue('Show which commands need a capability.')
  expect(viewer.reads()).toBe(0)
  expect(author.saves()).toHaveLength(0)
  expect(viewer.saves()).toHaveLength(1)
  // The origin still owns its undo stack. Both windows must now agree.
  await peer.keyboard.press('Control+z')
  await saved(peer)
  await expect.poll(position).toBe(initial)
  await edit(request, (board) => {
    board.title = 'Boundary sketch'
  })
  await expect(title(page)).toHaveText('Boundary sketch')
  await expect(title(peer)).toHaveText('Boundary sketch')
  expect(viewer.reads()).toBe(0)
  expect(author.reads()).toBe(0)
  expect(author.saves()).toHaveLength(1)
  expect(viewer.saves()).toHaveLength(3)
  await expect(draft).toHaveValue('Show which commands need a capability.')
})

test('missing, malformed and oversized board events recover from authoritative snapshots', async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        let count = 0
        this.addEventListener('message', (event) => {
          const info = JSON.parse(event.data)
          if (info.type !== 'saved') return
          count++
          if (count === 1) event.stopImmediatePropagation()
          if (count === 3) {
            event.stopImmediatePropagation()
            info.board = { ...info.board, blocks: [] }
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(info) }))
          }
        })
      }
    }
  })
  const viewer = await watch(page)
  await edit(request, (board) => {
    board.title = 'First revision'
  })
  await edit(
    request,
    (board) => {
      board.title = 'Different canvas'
    },
    1,
  )
  await expect(title(page)).toHaveText('First revision')
  expect(viewer.reads()).toBe(1)
  await edit(request, (board) => {
    board.title = 'Intact drawing'
  })
  await expect(title(page)).toHaveText('Intact drawing')
  expect(viewer.reads()).toBe(2)
  await edit(request, (board) => {
    board.title = 'Large drawing'
    board.blocks[0].body = '界'.repeat(90_000)
  })
  await expect(title(page)).toHaveText('Large drawing')
  expect(viewer.reads()).toBe(3)
  expect(viewer.saves().at(-1)?.board).toBeUndefined()
  await edit(request, (board) => {
    board.title = 'Small drawing'
    board.blocks[0].body = ''
  })
  await expect(title(page)).toHaveText('Small drawing')
  expect(viewer.reads()).toBe(3)
  await expect(item(page, 'Shell')).toBeVisible()
})

for (const conflict of [false, true]) {
  test(
    'an unsaved move and a remote ' +
      (conflict ? 'overlapping move require recovery' : 'rename merge safely'),
    async ({ page, request }) => {
      const viewer = await watch(page)
      const { workspace } = await snapshot(request)
      const original = workspace.projects[0].boards[0].blocks.find((b) => b.id === 'shell')!
      await page.route('**/api/save', (route) => route.fulfill({ status: 503, json: { error: 'Offline' } }), {
        times: 1,
      })
      await item(page, 'Shell').click()
      await page.keyboard.press('ArrowRight')
      const warning = page.getByRole('button', { name: 'Check save status' })
      await expect(warning).toBeVisible()
      await edit(request, (board) => {
        board.title = 'From another computer'
        if (conflict) board.blocks.find((b) => b.id === 'shell')!.x -= 20
      })
      const dialog = page.getByRole('dialog', { name: 'Save status' })
      await warning.click()
      if (conflict) {
        await expect(dialog.getByRole('button', { name: 'Reload saved workspace' })).toBeVisible()
        await expect(dialog.getByRole('alert')).toContainText('same block x')
        await expect(dialog.getByRole('button', { name: /Download backup of/ })).toContainText(
          'Unsaved changes',
        )
      } else {
        await expect(title(page)).toHaveText('From another computer')
        await dialog.getByRole('button', { name: 'Retry save' }).click()
        await saved(page)
      }
      const latest = (await snapshot(request)).workspace.projects[0].boards[0]
      const x = latest.blocks.find((b) => b.id === 'shell')!.x
      if (conflict) expect(x).toBe(original.x - 20)
      else expect(x).toBeGreaterThan(original.x)
      expect(latest.title).toBe('From another computer')
      expect(viewer.reads()).toBe(0)
    },
  )
}

test('moving a block beside a large note sends only coordinates and survives a reload', async ({
  page,
  request,
}) => {
  await edit(request, (board) => {
    board.blocks[0].body = '界'.repeat(90_000)
  })
  const viewer = await watch(page)
  const peer = await page.context().newPage()
  const author = await watch(peer)
  const shell = item(page, 'Shell')
  const position = () => shell.evaluate((el) => el.getBoundingClientRect().x)
  const initial = await position()
  await item(peer, 'Shell').click()
  const requestSent = peer.waitForRequest('**/api/save')
  await peer.keyboard.press('ArrowRight')
  const body = (await requestSent).postDataJSON()
  await saved(peer)
  await expect.poll(position).toBeGreaterThan(initial)
  expect(body.board).toEqual({
    id: 'system',
    positions: [{ id: 'shell', x: expect.any(Number), y: expect.any(Number) }],
  })
  expect(viewer.saves().at(-1)?.board).toEqual(body.board)
  expect(viewer.reads()).toBe(0)
  expect(author.saves()).toHaveLength(0)
  const savedBoard = (await snapshot(request)).workspace.projects[0].boards[0]
  expect(savedBoard.blocks[0].body.length).toBe(90_000)
  expect(savedBoard.blocks.find((b) => b.id === 'shell')?.x).toBe(body.board.positions[0].x)
  await page.reload()
  await expect.poll(position).toBeGreaterThan(initial)
})

test('a move already in flight rebases against a remote rename exactly once', async ({ page, request }) => {
  const viewer = await watch(page)
  const { workspace } = await snapshot(request)
  const original = workspace.projects[0].boards[0].blocks.find((b) => b.id === 'shell')!
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/api/save',
    async (route) => {
      await hold
      await route.continue()
    },
    { times: 1 },
  )
  await item(page, 'Shell').click()
  const first = page.waitForRequest('**/api/save')
  await page.keyboard.press('ArrowRight')
  await first
  try {
    await edit(request, (board) => {
      board.title = 'Other editor'
    })
    await expect.poll(() => viewer.saves().length).toBe(1)
    expect(viewer.reads()).toBe(0)
  } finally {
    release()
  }
  await expect(title(page)).toHaveText('Other editor')
  await saved(page)
  const result = await snapshot(request)
  expect(result.revision).toBe(2)
  const board = result.workspace.projects[0].boards[0]
  expect(board.title).toBe('Other editor')
  expect(board.blocks.find((b) => b.id === 'shell')!.x).toBeGreaterThan(original.x)
  expect(viewer.reads()).toBe(1)
})

test('a remote edit refreshes an open proposal and closes it if the target conflicts', async ({
  page,
  request,
}) => {
  const viewer = await watch(page)
  await page.getByRole('button', { name: 'Review changes', exact: true }).click()
  const review = page.getByRole('region', { name: 'Review changes' })
  await expect(review).toBeVisible()
  await edit(request, (board) => {
    board.blocks.find((b) => b.id === 'shell')!.title = 'Terminal interface'
  })
  await expect(item(page, 'Terminal interface')).toBeAttached()
  await expect(review).toBeVisible()
  await edit(request, (board) => {
    board.blocks.find((b) => b.id === 'services')!.title = 'Separate drivers'
  })
  await expect(review).toHaveCount(0)
  await expect(item(page, 'Separate drivers')).toBeVisible()
  expect(viewer.reads()).toBe(0)
})

test('position saves reject invalid, duplicate, stale and mixed edits atomically', async ({ request }) => {
  const initial = await snapshot(request)
  const project = initial.workspace.projects[0]
  const original = project.boards[0]
  const move = { id: 'shell', x: 44.5, y: 21 }
  const update = { id: original.id, positions: [move] }
  const send = (board: unknown) =>
    request.post('/api/save', {
      headers,
      data: { projectId: project.id, board, revision: initial.revision, client: 'other-computer' },
    })
  for (const bad of [
    { ...update, positions: [] },
    { ...update, positions: [move, move] },
    { ...update, positions: [move, { ...move, id: 'absent' }] },
    { ...update, positions: [{ ...move, x: 1e8 }] },
    { ...update, positions: [{ ...move, title: 'Mixed' }] },
    { ...update, title: 'Mixed' },
    { ...original, ...update },
    { ...update, id: 'missing' },
  ])
    expect((await send(bad)).status()).toBe(400)
  expect((await snapshot(request)).workspace).toEqual(initial.workspace)
  expect((await send(update)).status()).toBe(200)
  expect((await send(update)).status()).toBe(409)
  Object.assign(
    original.blocks.find((b) => b.id === 'shell')!,
    move,
  )
  const after = await snapshot(request)
  expect(after.workspace).toEqual(initial.workspace)
  expect(after.revision).toBe(initial.revision + 1)
})

test('the first nudge saves promptly and a rapid sequence coalesces without losing the last position', async ({
  page,
  request,
}) => {
  const start = new Date('2026-01-01T12:00:00Z')
  await page.clock.install({ time: start })
  await watch(page)
  await item(page, 'Shell').click()
  await page.clock.pauseAt(new Date(start.getTime() + 60_000))
  const positions: number[] = []
  page.on('request', (req) => {
    if (new URL(req.url()).pathname !== '/api/save') return
    const board = req.postDataJSON().board as Board
    positions.push(board.blocks.find((b) => b.id === 'shell')!.x)
  })
  const before = (await snapshot(request)).workspace.projects[0].boards[0]
  const x = before.blocks.find((b) => b.id === 'shell')!.x
  await page.keyboard.press('ArrowRight')
  await page.clock.fastForward(1)
  await saved(page)
  expect(positions).toHaveLength(1)
  for (let i = 0; i < 7; i++) {
    await page.keyboard.press('ArrowRight')
    await page.clock.fastForward(15)
  }
  expect(positions).toHaveLength(1)
  await page.clock.fastForward(50)
  await saved(page)
  expect(positions).toHaveLength(2)
  expect(positions[1]).toBe(x + 8 * (positions[0] - x))
  const after = (await snapshot(request)).workspace.projects[0].boards[0]
  expect(after.blocks.find((b) => b.id === 'shell')!.x).toBe(positions[1])
})
