import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bounds,
  inScene,
  sceneWindow,
  wheelFrame,
  world,
  zoomAt,
  type WheelFrame,
} from '../src/lib/geometry.ts'

test('scene windows include the camera frame, including handles at negative coordinates and extreme zoom', () => {
  const size = { w: 1020, h: 901 }
  for (const k of [0.06, 0.35, 0.72, 1, 1.6, 4]) {
    for (const x of [-99999.25, 0, 1492.5]) {
      const camera = { x, y: -x + 30.5, k }
      const view = sceneWindow(camera, size)
      const tl = world({ x: 0, y: 0 }, camera)
      const br = world({ x: size.w, y: size.h }, camera)
      assert.ok(view.left <= tl.x - 40 && view.top <= tl.y - 40)
      assert.ok(view.right >= br.x + 40 && view.bottom >= br.y + 40)
    }
  }
  const window = (x: number) => sceneWindow({ x, y: 45, k: 1 }, size)
  assert.deepEqual(window(20), window(80))
})

test('offscreen endpoints can still have visible connectors, labels and loops', () => {
  const view = { left: 0, top: 0, right: 100, bottom: 100 }
  const block = (x: number, y = 20) => ({ x, y, width: 100, height: 80 })
  const left = block(-2000)
  const right = block(2000)
  assert.equal(inScene(view, left), false)
  assert.equal(inScene(view, right), false)
  assert.equal(inScene(view, left, right), true)
  assert.equal(inScene(view, left, block(-500)), false)
  const near = block(180)
  assert.equal(inScene(view, near), false)
  assert.equal(inScene(view, near, near), true)
  assert.equal(inScene(view, block(-20)), true)
})

test('single-pass bounds handle empty scenes and maximum-length freehand strokes', () => {
  assert.deepEqual(bounds([]), { x: 0, y: 0, width: 0, height: 0 })
  const stroke = Array.from({ length: 30_000 }, (_, i) => ({ x: i - 20, y: -i, width: 0, height: 0 }))
  assert.deepEqual(bounds(stroke), { x: -20, y: -29_999, width: 29_999, height: 29_999 })
})

test('wheel bursts preserve the focal point and refresh before a surface edge becomes visible', () => {
  const size = { w: 1020, h: 900 }
  let from = { x: -4201, y: -2703.5, k: 0.5 }
  let frame: WheelFrame | undefined
  let refreshes = 0
  for (let i = 0; i < 120; i++) {
    const cursor = { x: (i * 391) % size.w, y: (i * 173) % size.h }
    const next = zoomAt(from, from.k * (i % 40 < 20 ? 1.05 : 1 / 1.05), cursor)
    frame = wheelFrame(frame, from, next, size)
    if (frame) {
      const { base, pad } = frame
      const scale = next.k / base.k
      const x = next.x - scale * base.x
      const y = next.y - scale * base.y
      assert.ok(x - scale * pad <= 0.1 && y - scale * pad <= 0.1)
      assert.ok(x + scale * (size.w + pad) >= size.w - 0.1)
      assert.ok(y + scale * (size.h + pad) >= size.h - 0.1)
      const p = world(cursor, from)
      assert.ok(Math.abs(x + scale * (p.x * base.k + base.x) - cursor.x) < 1e-8)
      assert.ok(Math.abs(y + scale * (p.y * base.k + base.y) - cursor.y) < 1e-8)
    } else refreshes++
    from = next
  }
  assert.ok(refreshes > 0 && refreshes < 20)
  const jump = zoomAt(from, 4, { x: 500, y: 450 })
  assert.equal(wheelFrame(frame, from, jump, size), undefined)
})
