import { expect, openWorkspace, test } from './support/workspace'
import type { Job } from '../src/lib/model'

test('live text and commands recover a missing starting frame alongside an older browser', async ({
  page,
}) => {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  type Frame = { type: string; jobs?: Job[]; job?: Job; text?: string }
  const legacy: Frame[] = []
  const current: Frame[] = []
  let previousId = ''
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (request.url.endsWith('/api/events')) previousId = requestId
  })
  cdp.on('Network.eventSourceMessageReceived', ({ requestId, data }) => {
    const frames = requestId === previousId ? legacy : current
    frames.push(JSON.parse(data))
  })
  await page.addInitScript(() => {
    let drop = true
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        if (!this.url.includes('progress=1')) return
        this.addEventListener('message', (event) => {
          const info = JSON.parse(event.data)
          if (drop && info.type === 'job' && info.job.state === 'running') {
            drop = false
            event.stopImmediatePropagation()
          }
        })
      }
    }
  })
  await openWorkspace(page)
  await page.evaluate(() => {
    const previous = new EventSource('/api/events')
    previous.onmessage = (event) => {
      if (JSON.parse(event.data).job?.state === 'completed') previous.close()
    }
  })
  await expect.poll(() => legacy[0]?.type).toBe('sync')
  const button = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' })
  await button('Discussions').click()
  await button('Open from T3 Code').click()
  await page.getByRole('textbox', { name: 'Find a T3 thread' }).fill('Boot handoff')
  await button(/Boot handoff · demo/).click()
  const source = page.getByRole('region', { name: 'Design context' })
  await expect(source).toContainText('versioned handoff')
  await page.getByRole('textbox', { name: 'Design instruction' }).fill('Simulate a driver restart')
  await button('Send message').click()
  await expect(source).toContainText('kernel stays up')
  await expect.poll(() => legacy.some((f) => f.job?.state === 'completed')).toBe(true)
  expect(legacy.some((f) => f.type === 'progress')).toBe(false)
  expect(legacy.some((f) => f.job?.state === 'running' && f.job.activities.length)).toBe(true)
  expect(current.some((f) => f.type === 'sync' && f.jobs?.[0]?.state === 'running')).toBe(true)
  expect(current.some((f) => f.type === 'progress' && f.text)).toBe(true)
  const terminal = current.find((f) => f.job?.state === 'completed')?.job
  expect(terminal).toEqual(legacy.find((f) => f.job?.state === 'completed')?.job)
  expect(terminal?.activities.some((activity) => activity.kind === 'command')).toBe(true)
})
