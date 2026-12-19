import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshotSize } from '../src/lib/snapshot-size.ts'

test('model snapshots preserve small crops and use the available detail for large or narrow canvases', () => {
  assert.deepEqual(snapshotSize(100, 150), { width: 300, height: 450 })
  assert.deepEqual(snapshotSize(1064, 742), { width: 1888, height: 1317 })
  assert.deepEqual(snapshotSize(1024, 1024), { width: 1600, height: 1600 })
  assert.deepEqual(snapshotSize(2048, 1248), { width: 2048, height: 1248 })
  assert.deepEqual(snapshotSize(1, 4_000_000), { width: 1, height: 2048 })
  for (let w = 1; w < 4_000_000; w *= 1.27) {
    for (let h = 1; h < 4_000_000; h *= 1.51) {
      const { width, height } = snapshotSize(w, h)
      assert(width >= 1 && width <= 2048 && height >= 1 && height <= 2048)
      assert(Math.ceil(width / 32) * Math.ceil(height / 32) <= 2500)
      assert.deepEqual(snapshotSize(h, w), { width: height, height: width })
      assert(Math.abs(width * h - height * w) <= Math.max(w, h))
    }
  }
})
