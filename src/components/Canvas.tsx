import { hasDraft } from '../lib/drafts'
import '../canvas-images.css'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as PE } from 'react'
import {
  ArrowUpRightIcon,
  ArrowsOutSimpleIcon,
  BoundingBoxIcon,
  CaretDownIcon,
  ChatCircleDotsIcon,
  CopyIcon,
  CornersOutIcon,
  CubeIcon,
  FolderOpenIcon,
  LinkIcon,
  CursorIcon,
  FrameCornersIcon,
  HandIcon,
  ImageIcon,
  MinusIcon,
  PaperclipIcon,
  NoteBlankIcon,
  PencilSimpleIcon,
  PencilLineIcon,
  PlusIcon,
  TrashIcon,
  TextTIcon,
  XIcon,
  ArrowSquareOutIcon,
  DotsThreeIcon,
  StackIcon,
  SquaresFourIcon,
} from '@phosphor-icons/react'
import {
  currentBoard,
  currentProject,
  currentThread,
  currentDraft,
  attachDraftImages,
  editBoard,
  followFlow,
  get,
  locked,
  open,
  editComponentProject,
  openComponentProject,
  selectBoard,
  set,
  undo,
  useApp,
  notify,
  type Tool,
  closeLens,
  inspectContext,
  beginQuestion,
  referencesForSelection,
  focusComposer,
} from '../state'
import { uid, type Block, type Point, type Edge, type Side, type Bounds, type ImageAsset } from '../lib/model'
import { chooseImages, imageFiles, imageTitle, uploadImages } from '../lib/images'
import { clipboardPNG } from '../lib/clipboard-image'
import { showImage } from './Images'
import {
  bounds,
  center,
  clamp,
  contains,
  directions,
  expandedIds,
  fit,
  inside,
  nearest,
  port,
  rect,
  route,
  sceneWindow,
  smooth,
  wheelFrame,
  world,
  zoomAt,
  type Camera,
  type WheelFrame,
} from '../lib/geometry'
import { FocusCard, ReviewBar, intent } from './Focus'
import { createEvidenceSelector, reference } from '../lib/context'
import { projectFocus, reviewSubject } from '../lib/projection'
import { useProjectionMotion } from './useProjectionMotion'
import {
  ClockCounterClockwiseIcon,
  GitBranchIcon,
  FlaskIcon,
  BookmarkSimpleIcon,
  UsersThreeIcon,
  QuestionIcon,
} from '@phosphor-icons/react'
import { Scene, SceneDefs } from './Scene'
import { Button, Menu, MenuList, type MenuItems } from './ui'
import type { ChangeSummary } from '../lib/changes'
import { sketchDesign, report } from '../state'
import { tidyPositions } from '../lib/tidy'
import { projectLinkIssue } from '../lib/project-integrity'
import { GraphIcon } from '@phosphor-icons/react'

const tools = [
  { id: 'select', title: 'Select', key: 'V', icon: CursorIcon },
  { id: 'pan', title: 'Pan', key: 'H', icon: HandIcon },
  { id: 'component', title: 'Component', key: 'C', icon: CubeIcon },
  { id: 'connect', title: 'Connector', key: 'A', icon: ArrowUpRightIcon },
  { id: 'group', title: 'Frame', key: 'F', icon: BoundingBoxIcon },
  { id: 'text', title: 'Text', key: 'T', icon: TextTIcon },
  { id: 'note', title: 'Note', key: 'N', icon: NoteBlankIcon },
  { id: 'drawing', title: 'Draw', key: 'P', icon: PencilSimpleIcon },
] as const

type Gesture =
  | { kind: 'pan'; start: Point; initial: Camera }
  | { kind: 'marquee'; start: Point; prior: string[] }
  | { kind: 'place'; tool: Tool; start: Point }
  | { kind: 'free'; points: [number, number][] }
  | { kind: 'wire'; from: Block; side: Side; start: Point }
  | {
      kind: 'move'
      start: Point
      items: Block[]
      others: Block[]
      origin: Bounds
      main: string
      add?: boolean
    }
  | { kind: 'resize'; start: Point; block: Block; handle: string }
  | { kind: 'pinch'; initial: Camera; distance: number; start: Point }
type Copied = { blocks: Block[]; edges: Edge[] }
const selectionType = 'application/x-strata-selection'
let clipboard: (Copied & { token: string }) | undefined
const select = (...ids: string[]) => set({ selection: ids })
const outsideCanvas =
  'input,textarea,select,[contenteditable],[role=textbox],.composer,.focus-card,.modal,.menu,.right,.left,[role=dialog],dialog'
const isOutsideCanvas = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest(outsideCanvas)

function copySelection(e: ClipboardEvent) {
  if (!e.clipboardData || window.getSelection()?.toString()) return
  const copied = collect()
  if (!copied.blocks.length) return
  const token = uid()
  clipboard = { ...copied, token }
  e.preventDefault()
  e.clipboardData.setData(selectionType, token)
  e.clipboardData.setData('text/plain', copied.blocks.map((n) => n.title).join('\n'))
  const image = copied.blocks.length === 1 && copied.blocks[0].image
  if (image && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    // The marker keeps a round trip inside the editor lossless. Other apps
    // (including the prompt) receive a standard image.
    const marker = new Blob(['<span data-strata-selection="' + token + '"></span>'], { type: 'text/html' })
    void navigator.clipboard
      .write([new ClipboardItem({ 'image/png': clipboardPNG(image), 'text/html': marker })])
      .then(() => notify('Copied image'))
      .catch(() => notify('Copied to Strata. Use Attach to prompt if the browser blocks image copying.'))
  } else {
    notify('Copied ' + copied.blocks.length + ' item' + (copied.blocks.length === 1 ? '' : 's'))
  }
}

function collect(): Copied {
  const b = currentBoard()
  const ids = expandedIds(get().selection, b.blocks)
  return {
    blocks: b.blocks.filter((n) => ids.has(n.id)),
    edges: b.edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
  }
}
function duplicate(copied = collect(), pt?: Point) {
  if (!copied.blocks.length || locked()) return
  const positions = bounds(copied.blocks)
  let dx = pt ? pt.x - positions.x : 28,
    dy = pt ? pt.y - positions.y : 28
  if (pt) {
    while (
      currentBoard().blocks.some((n) => n.x === copied.blocks[0].x + dx && n.y === copied.blocks[0].y + dy)
    ) {
      dx += 28
      dy += 28
    }
  }
  const ids = new Map(copied.blocks.map((b) => [b.id, uid()]))
  const p = currentProject()
  for (const block of copied.blocks) {
    const pin = block.projectLink
    if (!pin) continue
    const problem = projectLinkIssue(get().workspace, p.id, pin.projectId)
    if (problem) return notify(problem)
    const child = get().workspace.projects.find((item) => item.id === pin.projectId)
    if (child?.versions[pin.versionNumber - 1]?.id !== pin.versionId)
      return notify('The copied component’s version is no longer available.')
  }
  editBoard((b) => {
    b.blocks.push(
      ...copied.blocks.map((n) => ({
        ...n,
        id: ids.get(n.id)!,
        x: n.x + dx,
        y: n.y + dy,
        linkedBoardId: p.boards.some((b) => b.id === n.linkedBoardId) ? n.linkedBoardId : undefined,
      })),
    )
    b.edges.push(
      ...copied.edges.map((e) => ({ ...e, id: uid(), from: ids.get(e.from)!, to: ids.get(e.to)! })),
    )
  })
  select(...ids.values())
}
function remove() {
  if (locked()) return
  const ids = new Set(get().selection)
  if (!ids.size) return
  editBoard((b) => {
    b.blocks = b.blocks.filter((n) => !ids.has(n.id))
    b.edges = b.edges.filter((e) => !ids.has(e.id) && !ids.has(e.from) && !ids.has(e.to))
  })
  select()
}

type Shape = Exclude<Block['kind'], 'image'>
function appendBlock(kind: Shape, start: Point, box?: Bounds, points?: Block['points']) {
  const [width, height] = {
    component: [234, 92],
    group: [420, 200],
    note: [215, 154],
    text: [238, 50],
    drawing: [1, 1],
  }[kind]
  const node: Block = {
    id: uid(),
    x: Math.round(start.x - width / 2),
    y: Math.round(start.y - height / 2),
    width,
    height,
    title: { component: 'Component', group: 'Frame', note: 'Note', text: 'Text', drawing: 'Drawing' }[kind],
    kind,
    glyph: 'box',
    style: 'tile',
    color: kind === 'note' ? 'amber' : kind === 'component' ? 'blue' : 'slate',
    body: '',
    ...box,
    points,
  }
  if (kind === 'drawing')
    editBoard((b) => {
      b.blocks.push(node)
    })
  if (kind !== 'drawing') {
    set({ tool: 'select', selection: [] })
    open({ kind: 'editItem', id: node.id, created: node })
  }
}

// Tile a batch in screen space so a pasted screenshot starts at a useful
// size regardless of the current zoom. Retain the original asset for preview.
function imageBlocks(
  images: ImageAsset[],
  at: Point,
  zoom: number,
  size: { w: number; h: number },
  existing: Block[],
): Block[] {
  const cols = Math.ceil(Math.sqrt(images.length))
  const rows = Math.ceil(images.length / cols)
  const cellWidth = Math.min(660, (size.w * 0.75) / cols)
  const cellHeight = Math.min(460, (size.h * 0.61) / rows)
  return images.map((image, i) => {
    const { width: w, height: h } = image
    const scale = Math.min(
      Math.max(1, 120 / Math.max(w, h)) / zoom,
      Math.max(32, cellWidth - 16) / (w * zoom),
      Math.max(32, cellHeight - 16) / (h * zoom),
      10000 / Math.max(w, h),
    )
    const width = clamp(w * scale, 1, 10000)
    const height = clamp(h * scale, 1, 10000)
    const row = Math.floor(i / cols)
    const count = Math.min(cols, images.length - row * cols)
    let x = Math.round(at.x + (((i % cols) - (count - 1) / 2) * cellWidth) / zoom - width / 2)
    let y = Math.round(at.y + ((row - (rows - 1) / 2) * cellHeight) / zoom - height / 2)
    while (existing.some((item) => item.x === x && item.y === y)) {
      x += Math.round(24 / zoom)
      y += Math.round(24 / zoom)
    }
    return {
      id: uid(),
      kind: 'image',
      image,
      title: imageTitle(image),
      body: '',
      glyph: 'display',
      color: 'slate',
      x: clamp(x, -1e6, 1e6),
      y: clamp(y, -1e6, 1e6),
      width,
      height,
    }
  })
}

function addEdge(n: Block, to: Block, side?: Side, endSide?: Side) {
  if (n.id === to.id) return
  const edge: Edge = { id: uid(), from: n.id, to: to.id, fromSide: side, toSide: endSide, label: '' }
  if (n.projectLink || to.projectLink) {
    set({ tool: 'select', selection: [] })
    open({ kind: 'editItem', id: edge.id, newFlow: edge })
    return
  }
  editBoard((b) => {
    b.edges.push(edge)
  })
  set({ tool: 'select', selection: [edge.id] })
}
function askAbout() {
  beginQuestion(referencesForSelection())
}
function clearSelection() {
  set({ selection: [], tool: 'select' })
}
function nearSide(b: Block, pt: Point, scale: number) {
  const side = nearest(b, pt),
    p = port(b, side)
  return Math.hypot(p.x - pt.x, p.y - pt.y) * scale < 22 ? side : undefined
}

function snapMove(origin: Bounds, dx: number, dy: number, others: Block[], k: number) {
  const guides: { x?: number; y?: number } = {}
  const amount = 6 / k
  const delta = { x: dx, y: dy }
  for (const a of ['x', 'y'] as const) {
    const key = a === 'x' ? 'width' : 'height'
    let best = amount
    let adjustment = 0
    for (const n of others) {
      for (const at of [0, 0.5, 1]) {
        const own = origin[a] + origin[key] * at + delta[a]
        const target = n[a] + n[key] * at
        const diff = target - own
        if (Math.abs(diff) < best) {
          best = Math.abs(diff)
          adjustment = diff
          guides[a] = target
        }
      }
    }
    delta[a] += adjustment
  }
  return { delta, guides }
}
const savedCameras = new Map<string, Camera>()
function findData(target: EventTarget | null, attr: string) {
  return (target as Element | null)?.closest?.('[' + attr + ']')?.getAttribute(attr) ?? undefined
}
const pointAt = (el: SVGSVGElement, e: { clientX: number; clientY: number }) => {
  // The SVG itself can translate during a pan. Pointer coordinates always
  // refer to the fixed editor viewport.
  const box = el.parentElement!.getBoundingClientRect()
  return { x: e.clientX - box.left, y: e.clientY - box.top }
}

const noRemoved: Block[] = []

export function Canvas({ changes, removed = noRemoved }: { changes?: ChangeSummary[]; removed?: Block[] }) {
  const board = useApp(currentBoard)
  const project = useApp(currentProject)
  const internalCanvas = project.interior && board.id === project.boards[0].id
  const jobs = useApp((s) => s.jobs)
  const lens = useApp((s) => s.lens)
  const discussion = useApp(currentThread)
  const source = useMemo(
    () => (lens?.messageId ? discussion?.messages.find((m) => m.id === lens.messageId) : undefined),
    [discussion?.messages, lens?.messageId],
  )
  const review = useApp((s) => s.review)
  const quiet = useApp((s) => s.quiet)
  const annotations = useApp((s) => s.markers)
  const chatFocus = useApp((s) => s.chatFocus?.itemId)
  const split = useApp((s) => s.layout === 'split' && !s.quiet)
  const related = useApp((s) => s.related)
  // Panning only changes the enclosing SVG transform. Keep the scene props stable.
  const focusItems = useMemo(
    () => (related?.boardId === board.id ? related.items : chatFocus ? [chatFocus] : undefined),
    [board.id, related, chatFocus],
  )
  const readEvidence = useMemo(createEvidenceSelector, [])
  const evidence = useMemo(
    () => readEvidence(project, board, jobs),
    [readEvidence, board, project.threads, jobs],
  )
  const inspected = review?.index === undefined ? undefined : review.proposal.changes[review.index]
  const subjectId = review
    ? ((inspected?.after ?? inspected?.before)?.id ??
      reviewSubject(review.boards.find((b) => b.id === board.id) ?? board, review.proposal))
    : lens?.itemId
  const projectId = useApp((s) => s.projectId)
  const selection = useApp((s) => s.selection)
  const readOnly = useApp(locked)
  const grid = useApp((s) => s.grid)
  const mode = useApp((s) => s.tool)
  const focus = useApp((s) => s.focusId)
  const viewKey = useApp((s) => s.versionId ?? s.review?.comparisonId ?? s.review?.messageId ?? 'live')
  const key = projectId + '/' + board.id + '/' + viewKey
  const canvas = useRef<SVGSVGElement>(null)
  const [camera, renderCamera] = useState<Camera>({ k: 1, x: 0, y: 0 })
  const cam = useRef(camera)
  const [preview, renderPreview] = useState<Map<string, Block> | null>(null)
  const previewRef = useRef(preview)
  function updatePreview(list: Block[] | null) {
    previewRef.current = list ? new Map(list.map((n) => [n.id, n])) : null
    renderPreview(previewRef.current)
  }
  const [size, resize] = useState({ w: 1, h: 1 })
  const gesture = useRef<Gesture | null>(null)
  const [hover, setHover] = useState<string>()
  const [wire, setWire] = useState<{ from: Point; to: Point }>()
  const [first, chooseFirst] = useState<string>()
  const [stroke, setStroke] = useState<[number, number][]>()
  const [space, holdSpace] = useState(false)
  const [panning, pan] = useState<Camera>()
  const [wheel, setWheel] = useState<WheelFrame>()
  const [area, marquee] = useState<Bounds>()
  const [guides, guide] = useState<{ x?: number; y?: number }>({})
  const [popup, setPopup] = useState<{ x: number; y: number }>()
  const [imageDrop, setImageDrop] = useState(false)
  const fingers = useRef(new Map<number, Point>())
  const manual = useRef(false)
  const display = useMemo(
    () => (removed.length ? { ...board, blocks: [...board.blocks, ...removed] } : board),
    [board, removed],
  )
  const targetProjection = useMemo(
    () =>
      !quiet && (lens || (review && !review.overview))
        ? projectFocus(
            display,
            subjectId,
            review
              ? inspected
                ? 'changes'
                : 'review'
              : source && (source.role === 'assistant' || source.text.length > 230)
                ? 'response'
                : lens!.view,
            size,
            camera,
          )
        : { camera, board: display, area: undefined, expanded: undefined },
    [display, subjectId, lens, source, review, size, camera, quiet],
  )
  const projection = useProjectionMotion(
    targetProjection,
    projectId,
    size,
    gesture,
    review ? 'review' : lens?.view,
  )
  const view = projection.camera
  const large = board.blocks.length > 120 || board.edges.length > 200
  const scaling = large && !panning && wheel?.target === view ? wheel : undefined
  const origin = scaling?.base ?? view
  // Zooming out may uncover more components. When zooming in, the existing
  // window already contains the full visible area.
  const { left, top, right, bottom } = sceneWindow(scaling?.pad ? view : origin, size)
  const viewport = useMemo(
    () => (large ? { left, top, right, bottom } : undefined),
    [large, left, top, right, bottom],
  )
  const toCamera = (c: Camera, remember = true) => {
    manual.current = remember
    cam.current = c
    if (remember) savedCameras.set(key, c)
    else savedCameras.delete(key)
    renderCamera(c)
  }
  const fitAll = () => toCamera(fit(display.blocks, size, 1.26, split), false)
  function reveal(target: EventTarget | null) {
    if (!viewport || lens || (review && !review.overview)) return
    const id =
      findData(target, 'data-context') ?? findData(target, 'data-node') ?? findData(target, 'data-edge')
    if (!id) return
    const node = display.blocks.find((n) => n.id === id)
    const edge = !node && board.edges.find((e) => e.id === id)
    const from = edge && display.blocks.find((n) => n.id === edge.from)
    const to = edge && display.blocks.find((n) => n.id === edge.to)
    const pt = node ? center(node) : edge && from && to ? route(edge, from, to).label : undefined
    if (!pt) return
    const { x, y, k } = cam.current
    if (inside({ x: 0, y: 0, width: size.w, height: size.h }, { x: x + pt.x * k, y: y + pt.y * k })) return
    toCamera({ x: size.w / 2 - pt.x * k, y: size.h / 2 - pt.y * k, k })
  }
  const zoom = (level: number, where = { x: size.w / 2, y: size.h / 2 - 30 }) =>
    toCamera(zoomAt(cam.current, level, where))
  const selected = useMemo(() => {
    const ids = new Set(selection)
    return board.blocks.filter((n) => ids.has(n.id))
  }, [board.blocks, selection])
  const selectedImages = selected.flatMap((n) => n.image ?? [])
  const boardGeneration = useRef(0)
  async function addImages(files?: File[], at?: Point) {
    if (locked() || get().lens || get().dialog || gesture.current) return
    const generation = boardGeneration.current
    const stillOpen = () =>
      canvas.current &&
      generation === boardGeneration.current &&
      !locked() &&
      get().projectId === projectId &&
      currentBoard().id === board.id
    const { k } = cam.current
    const point = at ?? world({ x: size.w / 2, y: size.h / 2 - 28 }, cam.current)
    const focused = document.activeElement
    try {
      const incoming = files ?? (await chooseImages())
      if (!incoming.length || !stillOpen()) return
      const images = await uploadImages(incoming)
      if (!images.length) return
      if (!stillOpen()) return notify('Canvas changed. Paste the image again on the intended canvas.')
      const existing = currentBoard().blocks
      if (existing.length + images.length > 5000) return notify('This canvas can hold up to 5,000 items.')
      const items = imageBlocks(images, point, k, size, existing)
      editBoard((draft) => {
        draft.blocks.push(...items)
      })
      if (
        !get().dialog &&
        !get().lens &&
        !gesture.current &&
        (document.activeElement === focused || document.activeElement === document.body)
      ) {
        chooseFirst(undefined)
        set({ selection: items.map((n) => n.id), tool: 'select' })
        canvas.current?.focus({ preventScroll: true })
      }
      notify(items.length === 1 ? 'Added image' : 'Added ' + items.length + ' images', true)
    } catch (error) {
      report(error)
    }
  }
  const canArrange =
    !readOnly && selected.length > 1 && selected.every((n) => n.kind !== 'group' && n.kind !== 'drawing')
  function tidy(layout: 'flow' | 'grid') {
    if (!canArrange) return
    try {
      const points = tidyPositions(board, selected, layout)
      const original = currentBoard()
      editBoard((draft) => {
        for (const n of draft.blocks) {
          const pt = points.get(n.id)
          if (pt) Object.assign(n, pt)
        }
      })
      canvas.current?.focus({ preventScroll: true })
      if (currentBoard() === original) return notify('The selection is already arranged.')
      const moved = currentBoard().blocks.filter((n) => points.has(n.id))
      const next = bounds(moved),
        c = cam.current
      if (
        next.x * c.k + c.x < 20 ||
        next.y * c.k + c.y < 65 ||
        (next.x + next.width) * c.k + c.x > size.w - 20 ||
        (next.y + next.height) * c.k + c.y > size.h - 90
      )
        toCamera(fit(moved, size, 1.26, split))
      notify('Arranged ' + moved.length + ' items', true)
    } catch (error) {
      report(error)
    }
  }
  const sole = selection.length === 1 ? selected[0] : undefined
  const component = sole?.kind === 'component' ? sole : undefined
  const selectedEdge = selection.length === 1 ? board.edges.find((e) => selection.includes(e.id)) : undefined
  const destinations = selectedEdge
    ? (['from', 'to'] as const).flatMap((end) => {
        const part = selectedEdge[end === 'from' ? 'fromPart' : 'toPart']?.at(-1)
        return part
          ? [
              {
                label: 'Open ' + part.title,
                icon: ArrowSquareOutIcon,
                onClick: () => followFlow(board.id, selectedEdge.id, end),
              },
            ]
          : []
      })
    : []
  const selectTool = (tool: Tool) => {
    if (readOnly && tool !== 'pan' && tool !== 'select') return
    if (lens) closeLens()
    chooseFirst(undefined)
    set({ tool, selection: [] })
  }
  function resetGesture() {
    updatePreview(null)
    gesture.current = null
    marquee(undefined)
    setWire(undefined)
    pan(undefined)
    guide({})
    setStroke(undefined)
  }
  function fitSelection() {
    if (!selected.length) return fitAll()
    toCamera(fit(selected, size, 1.8, split))
  }
  useLayoutEffect(() => {
    const el = canvas.current!.parentElement!
    const ro = new ResizeObserver(() => resize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    resize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])
  useLayoutEffect(() => {
    boardGeneration.current++
    setImageDrop(false)
    resetGesture()
    setHover(undefined)
    chooseFirst(undefined)
    const saved = savedCameras.get(key)
    if (saved) toCamera(saved)
    else toCamera(fit(display.blocks, size, 1.26, split), false)
  }, [key])
  const lastSize = useRef(size)
  useLayoutEffect(() => {
    const before = lastSize.current
    lastSize.current = size
    if (!manual.current) fitAll()
    else if (before.w > 1 && before.h > 1)
      toCamera({
        ...cam.current,
        x: cam.current.x + (size.w - before.w) / 2,
        y: cam.current.y + (size.h - before.h) / 2,
      })
  }, [size])
  useLayoutEffect(() => {
    if (!focus) return
    let target = board.blocks.find((n) => n.id === focus.id)
    const e = board.edges.find((e) => e.id === focus.id)
    if (e) target = board.blocks.find((n) => n.id === e.from)
    if (target) {
      const b = target
      const c = cam.current
      if (
        b.x * c.k + c.x < 27 ||
        b.y * c.k + c.y < 28 ||
        (b.x + b.width) * c.k + c.x > size.w - 30 ||
        (b.y + b.height) * c.k + c.y > size.h - 90 ||
        c.k < 0.55
      )
        toCamera(fit([b], size, 1.3, split))
    }
    set({ focusId: undefined })
  }, [focus])

  useEffect(() => {
    const el = canvas.current!
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (get().lens || (get().review && !get().review?.overview)) return
      const c = cam.current
      if (!e.ctrlKey && !e.metaKey && (e.shiftKey || Math.abs(e.deltaX) > 0)) {
        toCamera({ ...c, x: c.x - (e.deltaX || e.deltaY), y: c.y - (e.shiftKey ? 0 : e.deltaY) })
        return
      }
      const level = c.k * Math.exp(-clamp(e.deltaY, -200, 200) * (e.ctrlKey ? 0.008 : 0.0019))
      const next = zoomAt(c, level, pointAt(el, e))
      if (next.k === c.k) return
      if (large && !gesture.current) setWheel((prior) => wheelFrame(prior, c, next, size))
      toCamera(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [key, large, size])

  useEffect(() => {
    if (!wheel) return
    // The camera is already final. Restore native text, handles and the grid
    // at its exact scale as soon as another interaction begins or input stops.
    const finish = () => setWheel((current) => (current === wheel ? undefined : current))
    const timer = window.setTimeout(finish, 100)
    window.addEventListener('pointerdown', finish, true)
    window.addEventListener('keydown', finish, true)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointerdown', finish, true)
      window.removeEventListener('keydown', finish, true)
    }
  }, [wheel])

  useEffect(() => {
    const handlesClipboard = (e: ClipboardEvent) =>
      !e.defaultPrevented &&
      !get().dialog &&
      !document.querySelector('.menu') &&
      !get().lens &&
      !gesture.current &&
      !isOutsideCanvas(e.target instanceof Element ? e.target : document.activeElement)
    const onCopy = (e: ClipboardEvent) => {
      if (handlesClipboard(e) && selected.length) copySelection(e)
    }
    const onPaste = (e: ClipboardEvent) => {
      if (!handlesClipboard(e)) return
      const data = e.clipboardData
      const files = imageFiles(data)
      if (locked()) {
        if (files.length) notify('Return to the working copy to add images.')
        return
      }
      const ours =
        clipboard &&
        (data?.getData(selectionType) === clipboard.token ||
          (clipboard.blocks.length === 1 &&
            clipboard.blocks[0].image &&
            data?.getData('text/html').includes('data-strata-selection="' + clipboard.token + '"')))
      if (files.length && !ours) {
        e.preventDefault()
        void addImages(files)
      } else if (clipboard && ours) {
        e.preventDefault()
        duplicate(clipboard, world({ x: size.w / 2 - 55, y: size.h / 2 - 70 }, cam.current))
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        get().dialog ||
        document.querySelector('.menu') ||
        (e.target as Element)?.closest('input,textarea,select,[contenteditable=true]')
      )
        return
      const k = e.key.toLowerCase()
      const mod = e.metaKey || e.ctrlKey
      if (k === 'escape') {
        if (lens || review || quiet) return
        if (gesture.current || selection.length || mode !== 'select') {
          e.preventDefault()
          resetGesture()
          selectTool('select')
        }
        return
      }
      // A toolbar button can retain focus when the preview closes. Undo still
      // belongs to the diagram outside text fields and read-only previews.
      if (mod && !lens && !readOnly && (k === 'z' || k === 'y')) {
        e.preventDefault()
        undo(k === 'y' || e.shiftKey)
        return
      }
      if ((e.target as Element)?.closest('button,a,summary,.focus-card,.modal,.menu,.right,.left')) return
      if (lens || (review && !review.overview)) return
      const focused = findData(e.target, 'data-node') ?? findData(e.target, 'data-edge')
      if (!mod && k === ' ' && focused) {
        e.preventDefault()
        if (!review) select(focused)
        return
      }
      if (!mod && k === 'i' && selection.length === 1) {
        e.preventDefault()
        inspectContext(selection[0])
        return
      }
      if (k === ' ' && !(e.target as Element).closest('button')) {
        holdSpace(true)
        e.preventDefault()
        return
      }
      if (k === 'enter' && !mod) {
        const target =
          findData(e.target, 'data-node') ??
          findData(e.target, 'data-edge') ??
          (selection.length === 1 ? selection[0] : null)
        if (target) {
          open({ kind: 'editItem', id: target })
          e.preventDefault()
        }
        return
      }
      if (k === '0' && !mod) {
        zoom(1)
        e.preventDefault()
        return
      }
      if (k === '1' && !mod) {
        fitAll()
        e.preventDefault()
        return
      }
      if (k === '2' && !mod) {
        fitSelection()
        e.preventDefault()
        return
      }
      if (!mod && ['+', '=', '-'].includes(k)) {
        zoom(cam.current.k * (k === '-' ? 0.85 : 1.18))
        e.preventDefault()
        return
      }
      if (mod && k === 'a') {
        e.preventDefault()
        select(...board.blocks.map((b) => b.id))
        return
      }
      if (!mod && !e.altKey) {
        const entry = tools.find((t) => t.key.toLowerCase() === k)
        if (entry) {
          e.preventDefault()
          selectTool(entry.id)
          return
        }
      }
      if (readOnly) return
      if (mod && k === 'd') {
        e.preventDefault()
        duplicate()
        return
      }
      if (k === 'delete' || k === 'backspace') {
        e.preventDefault()
        remove()
        return
      }
      const arrow = (
        { arrowup: 'top', arrowdown: 'bottom', arrowleft: 'left', arrowright: 'right' } as Record<
          string,
          Side
        >
      )[k]
      if (arrow && selected.length) {
        e.preventDefault()
        const ids = expandedIds(selection, board.blocks)
        const by = e.shiftKey ? 10 : 1
        editBoard((b) => {
          for (const n of b.blocks)
            if (ids.has(n.id)) {
              n.x += directions[arrow].x * by
              n.y += directions[arrow].y * by
            }
        })
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.key === ' ') holdSpace(false)
    }
    const blur = () => {
      holdSpace(false)
      resetGesture()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('keyup', up)
    document.addEventListener('copy', onCopy)
    document.addEventListener('paste', onPaste)
    window.addEventListener('blur', blur)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('keyup', up)
      document.removeEventListener('copy', onCopy)
      document.removeEventListener('paste', onPaste)
      window.removeEventListener('blur', blur)
    }
  })

  function pointerDown(e: PE<SVGSVGElement>) {
    if (e.button === 2) return
    if (lens) {
      e.preventDefault()
      closeLens()
      return
    }
    if (review && !review.overview) return
    if (get().layout === 'split' && get().chatFocus) set({ chatFocus: undefined })
    if (
      get().layout === 'canvas' &&
      get().threadId &&
      !hasDraft(currentDraft()) &&
      get().tool === 'select' &&
      currentThread()?.messages.length
    )
      set({ threadId: '' })
    e.preventDefault()
    const el = e.currentTarget
    const screen = pointAt(el, e)
    const pt = world(screen, cam.current)
    el.setPointerCapture(e.pointerId)
    el.focus({ preventScroll: true })
    fingers.current.set(e.pointerId, screen)
    if (fingers.current.size === 2) {
      resetGesture()
      const [a, b] = [...fingers.current.values()]
      gesture.current = {
        kind: 'pinch',
        initial: cam.current,
        distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        start: center(rect(a, b)),
      }
      return
    }
    if (fingers.current.size > 2) return
    const id = findData(e.target, 'data-node')
    const node = board.blocks.find((n) => n.id === id)
    const edgeId = findData(e.target, 'data-edge')
    const handle = findData(e.target, 'data-resize')
    const side = findData(e.target, 'data-port') as Side | undefined
    if (
      review?.overview ||
      mode === 'pan' ||
      e.button === 1 ||
      space ||
      (readOnly && !node && !edgeId) ||
      (e.pointerType === 'touch' && !id && mode === 'select' && !edgeId)
    ) {
      gesture.current = { kind: 'pan', initial: cam.current, start: screen }
      pan(cam.current)
      return
    }
    if (readOnly) {
      if (node) select(node.id)
      else if (edgeId) select(edgeId)
      return
    }
    if (mode === 'drawing') {
      gesture.current = { kind: 'free', points: [[pt.x, pt.y]] }
      return
    }
    if (mode === 'select' && node && handle) {
      gesture.current = { kind: 'resize', start: pt, block: node, handle }
      return
    }
    if (mode === 'connect' || (mode === 'select' && side)) {
      if (!node) {
        chooseFirst(undefined)
        select()
        return
      }
      if (mode === 'connect' && first && node.id !== first) {
        const source = board.blocks.find((n) => n.id === first)
        if (source) addEdge(source, node)
        chooseFirst(undefined)
        return
      }
      select(node.id)
      const fromSide = side ?? nearest(node, pt)
      gesture.current = { kind: 'wire', start: pt, from: node, side: fromSide }
      return
    }
    if (mode !== 'select') {
      gesture.current = { kind: 'place', tool: mode, start: pt }
      return
    }
    if (edgeId) {
      select(edgeId)
      return
    }
    if (node) {
      if (e.shiftKey && selection.includes(node.id)) {
        select(...selection.filter((i) => i !== node.id))
        return
      }
      const next = e.shiftKey ? [...selection, node.id] : selection.includes(node.id) ? selection : [node.id]
      select(...next)
      const group = expandedIds(next, board.blocks)
      const items = board.blocks.filter((n) => group.has(n.id))
      gesture.current = {
        kind: 'move',
        start: pt,
        items,
        others: board.blocks.filter((n) => !group.has(n.id)),
        origin: bounds(items),
        main: node.id,
        add: e.shiftKey,
      }
      return
    }
    if (!e.shiftKey) select()
    gesture.current = { kind: 'marquee', start: pt, prior: e.shiftKey ? selection : [] }
  }

  function wireTarget(e: PE<SVGSVGElement>, p: Point, exclude: string) {
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const hovered = findData(el, 'data-node')
    const eligible = board.blocks.filter((b) => b.id !== exclude && b.kind !== 'drawing')
    return eligible.find((n) => n.id === hovered) ?? eligible.find((b) => b.kind !== 'group' && inside(b, p))
  }

  function move(e: PE<SVGSVGElement>) {
    const current = gesture.current
    const screen = current || fingers.current.has(e.pointerId) ? pointAt(e.currentTarget, e) : undefined
    if (screen && fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, screen)
    if (!current || !screen) {
      setHover(findData(e.target, 'data-node'))
      return
    }
    if (current.kind === 'pinch') {
      const [a, b] = [...fingers.current.values()]
      if (!a || !b) return
      const now = center(rect(a, b))
      const c = zoomAt(
        current.initial,
        (current.initial.k * Math.hypot(a.x - b.x, a.y - b.y)) / current.distance,
        current.start,
      )
      toCamera({ ...c, x: c.x + now.x - current.start.x, y: c.y + now.y - current.start.y })
      return
    }
    if (current.kind === 'pan') {
      const { initial, start } = current
      toCamera({ ...initial, x: initial.x + screen.x - start.x, y: initial.y + screen.y - start.y })
      return
    }
    const pt = world(screen, cam.current)
    if (current.kind === 'free') {
      const [x, y] = current.points.at(-1)!
      if (Math.hypot(x - pt.x, y - pt.y) * cam.current.k > 1.8 && current.points.length < 30000) {
        current.points.push([pt.x, pt.y])
        setStroke([...current.points])
      }
      return
    }
    const box = rect(current.start, pt)
    if (current.kind === 'wire') {
      const dest = wireTarget(e, pt, current.from.id)
      setHover(dest?.id)
      setWire({
        from: port(current.from, current.side),
        to: dest ? port(dest, nearSide(dest, pt, cam.current.k) ?? nearest(dest, center(current.from))) : pt,
      })
    }
    if (current.kind === 'marquee') {
      marquee(box)
      const ids = board.blocks.filter((n) => contains(box, n)).map((n) => n.id)
      select(...new Set([...current.prior, ...ids]))
    }
    if (current.kind === 'place') marquee(box)
    const dx = pt.x - current.start.x,
      dy = pt.y - current.start.y
    if (current.kind === 'move') {
      if (!previewRef.current && Math.hypot(dx, dy) * cam.current.k < 3) return
      const result =
        get().snap && !e.altKey
          ? snapMove(current.origin, dx, dy, current.others, cam.current.k)
          : { delta: { x: dx, y: dy }, guides: {} }
      guide(result.guides)
      updatePreview(
        current.items.map((n) => ({
          ...n,
          x: Math.round(n.x + result.delta.x),
          y: Math.round(n.y + result.delta.y),
        })),
      )
    }
    if (current.kind === 'resize') {
      const { block: b, handle } = current,
        west = handle.endsWith('w'),
        north = handle.startsWith('n')
      let w = clamp(
        Math.round(b.width + (west ? -dx : dx)),
        b.kind === 'drawing' ? 3 : b.kind === 'component' ? 120 : 74,
        10000,
      )
      let h = clamp(
        Math.round(b.height + (north ? -dy : dy)),
        b.kind === 'drawing' ? 3 : b.kind === 'text' ? 28 : 55,
        10000,
      )
      if (b.kind === 'image') {
        // Project the drag onto the diagonal anchored at the opposite corner.
        const scale =
          1 +
          ((west ? -dx : dx) * b.width + (north ? -dy : dy) * b.height) /
            (b.width * b.width + b.height * b.height)
        const longest = Math.max(b.width, b.height)
        const factor = clamp(scale, Math.max(1 / Math.min(b.width, b.height), 40 / longest), 10000 / longest)
        w = clamp(b.width * factor, 1, 10000)
        h = clamp(b.height * factor, 1, 10000)
      }
      updatePreview([
        { ...b, x: b.x + (west ? b.width - w : 0), y: b.y + (north ? b.height - h : 0), width: w, height: h },
      ])
    }
  }

  function up(e: PE<SVGSVGElement>) {
    const current = gesture.current
    fingers.current.delete(e.pointerId)
    if (!current) return
    const pt = world(pointAt(e.currentTarget, e), cam.current)
    const draft = previewRef.current
    if (draft)
      editBoard((b) => {
        for (const n of b.blocks) {
          const item = draft.get(n.id)
          if (item) {
            n.x = item.x
            n.y = item.y
            n.width = item.width
            n.height = item.height
          }
        }
      })
    if (current.kind === 'move' && !draft && !current.add) select(current.main)
    if (current.kind === 'free' && current.points.length > 1) {
      const b = bounds(current.points.map(([x, y]) => ({ x, y, width: 0, height: 0 })))
      b.width = clamp(b.width, 1, 10000)
      b.height = clamp(b.height, 1, 10000)
      appendBlock(
        'drawing',
        pt,
        b,
        current.points.map(([x, y]) => [
          +((x - b.x) / b.width).toFixed(5),
          +((y - b.y) / b.height).toFixed(5),
        ]),
      )
    }
    if (current.kind === 'wire') {
      const dest = wireTarget(e, pt, current.from.id)
      if (dest && Math.hypot(current.start.x - pt.x, current.start.y - pt.y) * cam.current.k > 5) {
        addEdge(current.from, dest, current.side, nearSide(dest, pt, cam.current.k))
        chooseFirst(undefined)
      } else {
        set({ tool: 'connect' })
        chooseFirst(current.from.id)
      }
    }
    if (current.kind === 'place') {
      const box = rect(current.start, pt)
      const kind = current.tool as Shape
      appendBlock(
        kind,
        current.start,
        box.width > 30 && box.height > 20
          ? {
              ...box,
              width: clamp(box.width, kind === 'component' ? 135 : 85, 10000),
              height: clamp(box.height, 55, 10000),
            }
          : undefined,
      )
    }
    resetGesture()
  }

  const context = (e: React.MouseEvent<SVGSVGElement>) => {
    e.preventDefault()
    if (lens || review) return
    const id = findData(e.target, 'data-node') ?? findData(e.target, 'data-edge')
    if (id && !selection.includes(id)) select(id)
    if (!id) select()
    setPopup({ x: e.clientX, y: e.clientY })
  }
  const zoomItems: MenuItems = [
    { icon: CornersOutIcon, label: 'Fit to canvas', shortcut: '1', onClick: fitAll },
    {
      icon: FrameCornersIcon,
      label: 'Zoom to selection',
      shortcut: '2',
      disabled: !selected.length,
      onClick: fitSelection,
    },
    null,
    ...[0.5, 1, 1.5, 2].map((k) => ({
      label: k * 100 + '%',
      selected: Math.abs(camera.k - k) < 0.001,
      onClick: () => zoom(k),
    })),
  ]
  const single = selection.length === 1 ? reference(board, selection[0]) : undefined
  const atPopup = () =>
    popup
      ? world(pointAt(canvas.current!, { clientX: popup.x, clientY: popup.y }), cam.current)
      : world({ x: size.w / 2, y: size.h / 2 }, cam.current)
  const menuItems: MenuItems = selection.length
    ? [
        !!sole?.image && {
          label: 'Preview image',
          icon: ArrowsOutSimpleIcon,
          onClick: () => showImage(sole.image!),
        },
        !readOnly &&
          !!selectedImages.length && {
            label: 'Attach to prompt',
            icon: PaperclipIcon,
            onClick: () => attachDraftImages(selectedImages),
          },
        !!single && {
          label: readOnly ? 'Details' : 'Edit',
          icon: PencilLineIcon,
          shortcut: 'Enter',
          onClick: () => open({ kind: 'editItem', id: selection[0] }),
        },
        ...destinations,
        !!component &&
          !readOnly && {
            label: component.projectLink ? 'Open project' : 'Open as project',
            icon: FolderOpenIcon,
            onClick: () =>
              component.projectLink
                ? openComponentProject(component.id, 'working')
                : editComponentProject(component.id, 'create'),
          },
        !!component?.projectLink && {
          label: 'Open pinned version',
          icon: GitBranchIcon,
          shortcut: 'v' + component.projectLink.versionNumber,
          onClick: () => openComponentProject(component.id),
        },
        !!component &&
          !readOnly && {
            label: component.projectLink ? 'Change project or version' : 'Link existing project',
            icon: LinkIcon,
            onClick: () => editComponentProject(component.id, 'link'),
          },
        !!component && (!readOnly || !!component.projectLink) && null,
        !!single && {
          label: 'Trace this choice',
          icon: ClockCounterClockwiseIcon,
          shortcut: 'I',
          onClick: () => inspectContext(selection[0]),
        },
        !readOnly && { label: 'Discuss selection', icon: ChatCircleDotsIcon, onClick: askAbout },
        !readOnly &&
          !!single && { label: 'Explain this', icon: QuestionIcon, onClick: () => intent(single, 'ask') },
        !readOnly &&
          !!single && {
            label: 'Explore an alternative',
            icon: GitBranchIcon,
            onClick: () => intent(single, 'design'),
          },
        !readOnly &&
          !!single && { label: 'Run an experiment', icon: FlaskIcon, onClick: () => intent(single, 'test') },
        !readOnly &&
          !!sole &&
          sole.kind === 'note' && {
            label: 'Use note as instruction',
            icon: ArrowUpRightIcon,
            onClick: () =>
              beginQuestion(referencesForSelection(), [sole.title, sole.body].filter(Boolean).join('\n')),
          },
        !readOnly && {
          label: 'Record decision',
          icon: BookmarkSimpleIcon,
          onClick: () => beginQuestion(referencesForSelection(), undefined, 'decision'),
        },
        !readOnly && {
          label: 'Run agents',
          icon: UsersThreeIcon,
          onClick: () => open({ kind: 'startAgents' }),
        },
        null,
        canArrange && { label: 'Arrange by connections', icon: GraphIcon, onClick: () => tidy('flow') },
        canArrange && { label: 'Arrange in a grid', icon: SquaresFourIcon, onClick: () => tidy('grid') },
        !readOnly &&
          !!selected.length && {
            label: 'Duplicate',
            icon: CopyIcon,
            shortcut: 'Ctrl D',
            onClick: () => duplicate(),
          },
        !readOnly && { label: 'Delete', icon: TrashIcon, danger: true, shortcut: 'Del', onClick: remove },
      ]
    : [
        !readOnly && {
          label: 'Add component',
          icon: CubeIcon,
          onClick: () => appendBlock('component', atPopup()),
        },
        !readOnly && {
          label: 'Add note',
          icon: NoteBlankIcon,
          onClick: () => appendBlock('note', atPopup()),
        },
        !readOnly && {
          label: 'Add image',
          icon: ImageIcon,
          onClick: () => void addImages(undefined, atPopup()),
        },
        !readOnly &&
          !!clipboard && { label: 'Paste', icon: CopyIcon, onClick: () => duplicate(clipboard, atPopup()) },
        !readOnly && { label: 'Discuss canvas', icon: ChatCircleDotsIcon, onClick: () => beginQuestion([]) },
        null,
        { label: 'Fit to canvas', icon: ArrowsOutSimpleIcon, shortcut: '1', onClick: fitAll },
        { label: 'Show grid', icon: SquaresFourIcon, selected: grid, onClick: () => set({ grid: !grid }) },
      ]
  const point = selected.length
    ? bounds(selected)
    : selectedEdge
      ? bounds(board.blocks.filter((n) => n.id === selectedEdge.from || n.id === selectedEdge.to))
      : undefined
  const toolPos = point
    ? {
        left: clamp(
          (point.x + point.width / 2) * camera.k + camera.x,
          Math.min(147, size.w / 2),
          Math.max(size.w - 147, size.w / 2),
        ),
        top: clamp(point.y * camera.k + camera.y - 54, 72, Math.max(72, size.h - 160)),
      }
    : { top: 16, left: '50%' }
  const k = origin.k
  const step = 22 * k * (k < 0.35 ? 3 : k < 0.63 ? 2 : 1)
  // During large pans move a bounded, composited SVG surface. Only rebase
  // its contents after traversing the spare margin or releasing the pointer.
  const pad = large && panning ? 256 : (scaling?.pad ?? 0)
  const originX = pad && panning ? view.x - ((view.x - panning.x) % pad) : origin.x
  const originY = pad && panning ? view.y - ((view.y - panning.y) % pad) : origin.y
  const ratio = view.k / k
  const dx = view.x - originX * ratio
  const dy = view.y - originY * ratio
  const width = size.w + pad * 2
  const height = size.h + pad * 2
  // A separate surface keeps the rest of a large diagram painted while
  // dragging. Lift the selection and its links together. Frames stay in the
  // original stack so their fill never obscures the enclosed components.
  const lifted =
    large &&
    preview &&
    selected.length === preview.size &&
    selected.every((n) => n.kind !== 'group' && preview.has(n.id))
      ? selected
      : undefined
  const layers = useMemo(() => {
    const source = projection.board
    if (!lifted) return { still: source }
    const ids = new Set(lifted.map((n) => n.id))
    const touches = (e: Edge) => ids.has(e.from) || ids.has(e.to)
    return {
      still: {
        ...source,
        blocks: source.blocks.filter((n) => !ids.has(n.id)),
        edges: source.edges.filter((e) => !touches(e)),
      },
      moving: { ...source, blocks: lifted, edges: source.edges.filter(touches) },
      endpoints: new Map(source.blocks.map((n) => [n.id, n])),
    }
  }, [projection.board, lifted])
  const scene = {
    viewport,
    onProjectPin:
      !lens && !review && !panning && !preview && !space && mode === 'select'
        ? openComponentProject
        : undefined,
    marks: annotations && !quiet && !readOnly && !lens && mode === 'select' ? evidence.marks : undefined,
    expanded: projection.expanded,
    k,
    selected: selection,
    related: focusItems,
    over: hover,
    editable: !readOnly && !lens && (mode === 'select' || mode === 'connect') && !space,
    connect: mode === 'connect' || !!wire,
    changes,
  }
  const transform = `translate(${originX} ${originY}) scale(${k})`
  const guidesView = (
    <>
      {guides.x !== undefined && (
        <path d={`M${guides.x} -200000V200000`} stroke="#c178dc" strokeWidth={1 / k} pointerEvents="none" />
      )}
      {guides.y !== undefined && (
        <path d={`M-200000 ${guides.y}H200000`} stroke="#c178dc" strokeWidth={1 / k} pointerEvents="none" />
      )}
    </>
  )
  return (
    <section
      className="canvas"
      aria-label="Architecture editor"
      data-image-drop={imageDrop || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files') || isOutsideCanvas(e.target)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = readOnly || lens ? 'none' : 'copy'
        if (!readOnly && !lens) setImageDrop(true)
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget))
          setImageDrop(false)
      }}
      onDrop={(e) => {
        setImageDrop(false)
        if (!e.dataTransfer.types.includes('Files') || isOutsideCanvas(e.target)) return
        e.preventDefault()
        if (!canvas.current || readOnly || lens) return
        const files = imageFiles(e.dataTransfer)
        if (!files.length) return notify('Drop a PNG, JPEG or WebP image onto the canvas.')
        void addImages(files, world(pointAt(canvas.current, e), cam.current))
      }}
    >
      <svg
        ref={canvas}
        viewBox={pad ? `${-pad} ${-pad} ${width} ${height}` : undefined}
        style={
          pad || scaling
            ? {
                position: 'absolute',
                left: -pad,
                top: -pad,
                width,
                height,
                willChange: panning ? 'transform' : undefined,
                transformOrigin: `${pad}px ${pad}px`,
                transform: `translate(${dx}px, ${dy}px) scale(${ratio})`,
              }
            : undefined
        }
        className={'stage tool-' + (panning ? 'grabbed' : space ? 'pan' : mode) + (readOnly ? ' locked' : '')}
        tabIndex={-1}
        onFocus={(e) => reveal(e.target)}
        onPointerDown={pointerDown}
        onPointerMove={move}
        onPointerUp={up}
        onContextMenu={context}
        onPointerCancel={(e) => {
          fingers.current.delete(e.pointerId)
          resetGesture()
        }}
        onDoubleClick={(e) => {
          if (get().dialog || mode !== 'select' || lens || review) return
          const dest = document.elementFromPoint(e.clientX, e.clientY)
          const id = findData(dest, 'data-node') ?? findData(dest, 'data-edge')
          if (id) {
            select(id)
            const image = board.blocks.find((b) => b.id === id)?.image
            if (image) showImage(image)
            else open({ kind: 'editItem', id })
          }
        }}
        onPointerLeave={() => {
          if (!gesture.current) setHover(undefined)
        }}
        aria-label={board.title}
      >
        <SceneDefs />
        {grid && (
          <>
            <pattern
              id="paper"
              x={originX % step}
              y={originY % step}
              width={step}
              height={step}
              patternUnits="userSpaceOnUse"
            >
              <circle cx={step / 2} cy={step / 2} r={clamp(k, 0.78, 1.15)} fill="#d8dae0" />
            </pattern>
            <rect x={-pad} y={-pad} width={width} height={height} fill="url(#paper)" />
          </>
        )}
        <g transform={transform}>
          {size.w > 1 && size.h > 1 && (
            <Scene {...scene} board={layers.still} preview={layers.moving ? null : preview} />
          )}
          {stroke && (
            <path
              d={smooth(stroke)}
              stroke="#232630"
              strokeWidth="2.5"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              pointerEvents="none"
            />
          )}
          {area && (
            <rect
              {...area}
              fill="#6a57d2"
              fillOpacity=".08"
              stroke="#6a57d2"
              strokeWidth={1 / k}
              strokeDasharray={mode === 'group' ? '6 3' : undefined}
              pointerEvents="none"
            />
          )}
          {wire && (
            <path
              d={`M${wire.from.x} ${wire.from.y}L${wire.to.x} ${wire.to.y}`}
              stroke="#6a57d2"
              strokeWidth="2"
              markerEnd="url(#arrow-6a57d2)"
              pointerEvents="none"
            />
          )}
          {!layers.moving && guidesView}
        </g>
      </svg>
      {layers.moving && (
        <svg
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            willChange: 'transform',
          }}
        >
          <g transform={transform}>
            <Scene {...scene} board={layers.moving} endpoints={layers.endpoints} preview={preview} />
            {guidesView}
          </g>
        </svg>
      )}
      {projection.area && <FocusCard area={projection.area} evidence={evidence} subjectId={subjectId} />}
      {review?.overview && !quiet && <ReviewBar review={review} />}
      {!board.blocks.length && !lens && !quiet && !review && internalCanvas && readOnly && (
        <div className="empty-canvas">
          <GraphIcon size={34} weight="duotone" />
          <h2>No internal parts in this version</h2>
          <p>Close the preview to work on the current design.</p>
        </div>
      )}
      {!board.blocks.length && !lens && !quiet && mode === 'select' && !readOnly && (
        <div className="empty-canvas">
          {internalCanvas ? (
            <GraphIcon size={34} weight="duotone" />
          ) : (
            <StackIcon size={34} weight="duotone" />
          )}
          <h2>{internalCanvas ? 'Design the internals' : 'Start this canvas'}</h2>
          <p>
            {internalCanvas
              ? 'Add the first part of ' + project.name + ' and connect it to the others as you build.'
              : split
                ? 'Place a component or describe your system in chat.'
                : 'Place a component or describe the system you want to build.'}
          </p>
          <button
            className="btn"
            onClick={() => appendBlock('component', world({ x: size.w / 2, y: size.h / 2 - 28 }, camera))}
          >
            <PlusIcon />
            Add component
          </button>
          {!split && (
            <button className="text-link" onClick={sketchDesign}>
              <GitBranchIcon />
              {internalCanvas ? 'Sketch internal design' : 'Sketch a first design'}
            </button>
          )}
        </div>
      )}
      {!!selection.length &&
        !lens &&
        !review &&
        !preview &&
        !panning &&
        !wire &&
        !area &&
        mode === 'select' && (
          <div className="selection-tools float" style={toolPos}>
            {!readOnly && (
              <button className="discuss-here" onClick={askAbout}>
                <ChatCircleDotsIcon size={16} />
                Discuss{selection.length > 1 ? ' (' + selection.length + ')' : ''}
              </button>
            )}
            {!readOnly && !!selectedImages.length && (
              <Button
                icon={PaperclipIcon}
                label="Attach to prompt"
                onClick={() => attachDraftImages(selectedImages)}
              />
            )}
            {selection.length === 1 && (
              <Button
                icon={ClockCounterClockwiseIcon}
                label="Trace this choice"
                short="I"
                onClick={() => inspectContext(selection[0])}
              />
            )}
            {selection.length === 1 && (
              <Button
                icon={PencilLineIcon}
                label={readOnly ? 'Details' : 'Edit'}
                onClick={() => open({ kind: 'editItem', id: selection[0] })}
              />
            )}
            {destinations.length === 1 && <Button {...destinations[0]} />}
            {destinations.length === 2 && (
              <Menu label="Follow flow" className="ib" items={destinations}>
                <ArrowSquareOutIcon />
              </Menu>
            )}
            {sole?.linkedBoardId && (
              <Button
                label="Open linked canvas"
                icon={ArrowSquareOutIcon}
                onClick={() => selectBoard(sole.linkedBoardId!)}
              />
            )}
            {!readOnly && selection.length > 1 && (
              <Button
                icon={UsersThreeIcon}
                label="Run agents for selection"
                onClick={() => open({ kind: 'startAgents' })}
              />
            )}
            {canArrange && (
              <Button icon={GraphIcon} label="Arrange by connections" onClick={() => tidy('flow')} />
            )}
            <Menu className="ib" label="Selection actions" items={menuItems}>
              <DotsThreeIcon weight="bold" size={18} />
            </Menu>
            <span className="bar" />
            <Button icon={XIcon} label="Deselect" onClick={clearSelection} />
          </div>
        )}
      {mode !== 'select' && mode !== 'pan' && (
        <div className="tool-hint">
          {mode === 'connect'
            ? first
              ? 'Choose the destination'
              : 'Select a source, then a destination'
            : mode === 'drawing'
              ? 'Drag to draw'
              : 'Click or drag to place ' +
                (mode === 'group' ? 'a frame' : mode === 'text' ? 'text' : 'a ' + mode)}
          <button onClick={() => selectTool('select')}>Esc</button>
        </div>
      )}
      {!readOnly && !quiet && (
        <div className="dock float" role="toolbar" aria-label="Canvas tools">
          {tools.map(({ id, title, key, icon: Icon }) => (
            <Button
              className={'dock-' + id}
              key={id}
              active={mode === id}
              short={key}
              aria-pressed={mode === id}
              label={title}
              onClick={() => selectTool(id)}
            >
              <Icon size={20} weight={mode === id && id === 'select' ? 'fill' : 'regular'} />
            </Button>
          ))}
          {!lens && (
            <Button
              className="dock-image"
              icon={ImageIcon}
              label="Add image"
              onClick={() => void addImages()}
            />
          )}
          <span className="dock-rule" />
          <Button
            icon={ChatCircleDotsIcon}
            label="Discuss selection"
            short="/"
            onClick={() => (lens ? focusComposer() : askAbout())}
          />
        </div>
      )}
      {!quiet && !lens && (!review || (review.overview && size.w > 1030)) && (
        <div className="zoom-controls float">
          <Button icon={MinusIcon} label="Zoom out" onClick={() => zoom(view.k / 1.18)} />
          <Menu
            className="zoom-menu"
            label="Zoom level"
            valueLabel={Math.round(view.k * 100) + '%'}
            items={zoomItems}
            above
          >
            {Math.round(view.k * 100)}%<CaretDownIcon size={11} />
          </Menu>
          <Button icon={PlusIcon} label="Zoom in" onClick={() => zoom(view.k * 1.18)} />
          <span className="bar" />
          <Button icon={CornersOutIcon} label="Fit to canvas" short="1" onClick={fitAll} />
        </div>
      )}
      <div hidden className="canvas-quick">
        <Menu className="ib" label="Canvas options" items={menuItems} align="end" above>
          <DotsThreeIcon size={18} />
        </Menu>
      </div>
      {popup && (
        <MenuList
          label="Canvas actions"
          box={{ left: popup.x, right: popup.x, top: popup.y, bottom: popup.y }}
          items={menuItems}
          close={() => setPopup(undefined)}
        />
      )}
    </section>
  )
}
