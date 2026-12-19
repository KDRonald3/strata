import { AxeBuilder } from '@axe-core/playwright'
import { expect, openWorkspace, test } from './support/workspace'

test('the four local walkthroughs seek, load captions and keep the editor and playback positions', async ({
  page,
}) => {
  const videos = new Set<string>()
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (path.endsWith('.mp4')) videos.add(path)
  })
  await openWorkspace(page, 'split')
  const diagram = page.getByRole('region', { name: 'Architecture editor' })
  const scheduler = diagram.getByRole('button', { name: 'Scheduler', exact: true })
  await scheduler.click()
  const draft = page.getByRole('textbox', { name: 'Design instruction' })
  await draft.fill('How long can a task be preempted?')
  const drawing = diagram.locator('svg.stage > g[transform]')
  const camera = await drawing.getAttribute('transform')
  const open = async () => {
    await page.getByRole('button', { name: 'Workspace actions' }).click()
    await page.getByRole('menuitem', { name: 'Walkthroughs' }).click()
  }
  expect(videos.size).toBe(0)
  await open()
  const guide = page.getByRole('dialog', { name: 'Walkthroughs' })
  const video = guide.locator('video')
  const tab = (name: string) => guide.getByRole('tab', { name: new RegExp(name) })
  const current = guide.locator('.tour-chapters [aria-current=true]')
  await expect(tab('Split view')).toBeFocused()
  const state = () =>
    video.evaluate((v: HTMLVideoElement) => ({
      time: v.currentTime,
      playing: !v.paused,
      frames: v.getVideoPlaybackQuality().totalVideoFrames,
      captions: v.textTracks[0]?.cues?.length ?? 0,
    }))
  async function watch(title: string, seconds: number, cues: number) {
    await video.evaluate((v: HTMLVideoElement) => {
      v.textTracks[0].mode = 'showing'
    })
    await guide.getByRole('button', { name: new RegExp(title) }).click()
    await expect.poll(async () => (await state()).time).toBeGreaterThan(seconds)
    await expect(current).toContainText(title)
    await expect.poll(async () => (await state()).frames).toBeGreaterThan(1)
    const s = await state()
    expect(s.playing).toBe(true)
    expect(s.time).toBeLessThan(seconds + 6)
    await expect.poll(async () => (await state()).captions).toBe(cues)
    await video.evaluate((v: HTMLVideoElement) => v.pause())
  }
  await watch('Discuss a component', 40, 21)
  expect([...videos]).toEqual(['/walkthroughs/split.mp4'])
  await tab('Split view').press('ArrowRight')
  await expect(tab('Canvas mode')).toBeFocused()
  await expect(guide).toContainText('simulated')
  await watch('Ask about two versions', 392, 103)
  await tab('T3 Code').click()
  await expect(guide).toContainText('scripted model')
  await watch('Read the command output', 64, 24)
  await page.evaluate(() => localStorage.setItem('strata.video.subprojects', '176'))
  await tab('Subprojects').click()
  await expect(current).toContainText('Orbit OS and the kernel')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0)
  expect((await state()).time).toBe(0)
  await expect(guide).toContainText('simulated agent')
  await watch('Follow a system call inside the kernel', 18, 100)
  await watch('Open a nested snapshot', 199, 100)
  await watch('Draw connections while typing', 309, 100)
  await watch('Choose Interrupts & I/O', 363, 100)
  await watch('Turn on Full canvas access', 389, 100)
  await tab('Canvas mode').click()
  await expect(current).toContainText('Ask about two versions')
  await expect(current).toBeInViewport()
  expect((await state()).playing).toBe(false)
  expect([...videos]).toEqual([
    '/walkthroughs/split.mp4',
    '/walkthroughs/canvas.mp4',
    '/walkthroughs/linked.mp4',
    '/walkthroughs/subprojects.mp4',
  ])
  const { violations } = await new AxeBuilder({ page }).analyze()
  expect(violations.map((v) => v.id)).toEqual([])
  await page.keyboard.press('Escape')
  await expect(guide).toHaveCount(0)
  await expect(draft).toHaveValue('How long can a task be preempted?')
  await expect(scheduler).toHaveAttribute('aria-pressed', 'true')
  await expect(drawing).toHaveAttribute('transform', camera!)
  await page.keyboard.press('?')
  await page.getByRole('button', { name: 'Watch walkthroughs' }).click()
  await expect(current).toContainText('Discuss a component')
  expect((await state()).playing).toBe(false)
})

test('tapping chapters in short and narrow windows leaves the whole player visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openWorkspace(page)
  await page.getByRole('button', { name: 'Workspace actions' }).click()
  await page.getByRole('menuitem', { name: 'Walkthroughs' }).click()
  const guide = page.getByRole('dialog', { name: 'Walkthroughs' })
  const player = guide.locator('video')
  await expect(guide.getByRole('tab', { name: /Canvas mode/ })).toHaveAttribute('aria-selected', 'true')
  for (const [width, height, title] of [
    [390, 844, 'Create two alternatives'],
    [568, 320, 'Review the result'],
    [320, 568, 'Run parallel assignments'],
    [320, 568, 'Read the project tree'],
    [520, 322, 'Turn on Full canvas access'],
    [690, 750, 'Switch layouts'],
  ] as const) {
    await page.setViewportSize({ width, height })
    if (title === 'Read the project tree') await guide.getByRole('tab', { name: /Subprojects/ }).click()
    if (title === 'Switch layouts') await guide.getByRole('tab', { name: /Split view/ }).click()
    const chapter = guide.getByRole('button', { name: new RegExp(title) })
    await chapter.click()
    await expect(chapter).toHaveAttribute('aria-current', 'true')
    await expect(player).toBeInViewport({ ratio: 0.99 })
    expect(await guide.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  }
})
