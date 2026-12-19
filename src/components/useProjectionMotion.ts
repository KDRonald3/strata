import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Projection } from '../lib/projection.ts'

const duration = 210
const small = ({ board }: Projection) =>
  board.blocks.length <= 120 &&
  board.edges.length <= 200 &&
  board.blocks.reduce((n, block) => n + (block.points?.length ?? 0), 0) <= 6000

// Only shared geometry travels. The card, text, edges and newly added items
// always belong to the destination, even on the very first frame.
export function projectionFrames(from: Projection, to: Projection) {
  if (from.board.id !== to.board.id || !small(from) || !small(to) || (!from.expanded && !to.expanded)) return
  const origins = new Map(from.board.blocks.map((b) => [b.id, b]))
  const start = from.camera
  return (elapsed: number, target: Projection = to): Projection => {
    if (elapsed >= duration || (target !== to && !small(target))) return target
    const t = 1 - (1 - Math.max(0, elapsed) / duration) ** 3
    const mix = (a: number, b: number, f = t) => a + (b - a) * f
    const end = target.camera
    const camera = { x: mix(start.x, end.x), y: mix(start.y, end.y), k: mix(start.k, end.k) }
    // Weight world coordinates by zoom to keep screen paths straight.
    const f = (t * end.k) / camera.k
    const blocks = target.board.blocks.map((b) => {
      const a = origins.get(b.id)
      if (!a || (a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)) return b
      return {
        ...b,
        x: mix(a.x, b.x, f),
        y: mix(a.y, b.y, f),
        width: mix(a.width, b.width, f),
        height: mix(a.height, b.height, f),
      }
    })
    return { ...target, camera, board: { ...target.board, blocks } }
  }
}

type Motion = { key: string; render: NonNullable<ReturnType<typeof projectionFrames>>; elapsed: number }

export function useProjectionMotion(
  target: Projection,
  project: string,
  size: { w: number; h: number },
  gesture: RefObject<unknown>,
  view?: string,
): Projection {
  const scope = project + '/' + target.board.id + '/' + size.w + 'x' + size.h
  const key = target.expanded ? scope + '/' + view + '/' + target.expanded : scope
  const last = useRef<{ scope: string; key: string; shown: Projection } | null>(null)
  const [motion, setMotion] = useState<Motion>()
  const shown = motion?.key === key ? motion.render(motion.elapsed, target) : target

  // Only opening, switching or closing an inline card can start a transition.
  // Camera updates, drag previews and streamed text change target, never key.
  useLayoutEffect(() => {
    const prior = last.current
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
    const render =
      prior?.scope === scope &&
      prior.key !== key &&
      !gesture.current &&
      !document.hidden &&
      !preference.matches &&
      projectionFrames(prior.shown, target)
    if (!render) {
      if (motion) setMotion(undefined)
      return
    }
    const start = performance.now()
    const controller = new AbortController()
    let frame = 0
    function stop() {
      controller.abort()
      cancelAnimationFrame(frame)
      setMotion(undefined)
    }
    const tick = (now: number) => {
      const elapsed = now - start
      if (gesture.current || elapsed >= duration) return stop()
      setMotion({ key, render, elapsed })
      frame = requestAnimationFrame(tick)
    }
    // Direct manipulation takes over immediately, including wheel zoom.
    for (const event of ['pointerdown', 'wheel', 'keydown'])
      window.addEventListener(event, stop, { capture: true, passive: true, signal: controller.signal })
    preference.addEventListener('change', stop, { signal: controller.signal })
    tick(start)
    return () => {
      controller.abort()
      cancelAnimationFrame(frame)
    }
  }, [key])
  useLayoutEffect(() => {
    last.current = { scope, key, shown }
  })
  return shown
}
