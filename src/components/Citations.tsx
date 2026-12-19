import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ArrowBendUpLeftIcon, BookmarkSimpleIcon, QuotesIcon, XIcon } from '@phosphor-icons/react'
import type { Message } from '../lib/model'
import { citationPosition, orderedCitations } from '../lib/citation-text'
import { ImageStrip } from './Images'
import { openCitation } from './CitationEditor'
import { selectedPassage } from '../lib/passage-highlight'
import { viewCitation } from '../state'
import '../citations.css'

type Picked = {
  root: HTMLElement
  range: Range
  messageId: string
  threadId?: string
  quote: string
  start?: number
  end?: number
}

function readSelection(scope: HTMLElement): Picked | undefined {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  // Never infer a source from the active thread. The Agents list can
  // contain replies from multiple simultaneous assignments.
  for (const node of [selection.anchorNode, selection.focusNode]) {
    const el = node instanceof Element ? node : node?.parentElement
    const root = el?.closest<HTMLElement>('[data-passage]')
    const messageId = root?.dataset.passage
    if (!root || !messageId || !scope.contains(root)) continue
    const selected = selectedPassage(root, selection)
    if (!selected) continue
    const { quote, range, start, end } = selected
    return {
      root,
      range,
      messageId,
      quote,
      threadId: root.dataset.citeThread,
      ...(root.hasAttribute('data-excerpt') ? {} : { start, end }),
    }
  }
}

export function PassageActions({
  scope,
  onKeep,
  canvas,
}: {
  scope: RefObject<HTMLElement | null>
  onKeep?: (messageId: string, quote: string) => void
  canvas?: boolean
}) {
  const [picked, pick] = useState<Picked>()
  const bar = useRef<HTMLDivElement>(null)
  function dismiss() {
    pick(undefined)
    window.getSelection()?.removeAllRanges()
  }
  function cite() {
    if (!picked?.threadId) return
    const { threadId, messageId, quote, start, end } = picked
    dismiss()
    openCitation(
      { threadId, messageId, quote, ...(start !== undefined && { start, end }) },
      { root: picked.root, range: picked.range, area: scope.current ?? undefined },
    )
  }

  // A parent (Agents) or a following sibling (canvas) can own the ref.
  // Attach listeners after React commits every ref in the panel.
  useEffect(() => {
    const area = scope.current
    if (!area) return
    let dragging = false
    function refresh() {
      if (!dragging && !bar.current?.contains(document.activeElement)) pick(readSelection(area!))
    }
    function begin(event: PointerEvent) {
      if (bar.current?.contains(event.target as Node)) return
      dragging = event.pointerType === 'mouse' && area!.contains(event.target as Node)
      pick(undefined)
    }
    function finish() {
      if (!dragging) return
      dragging = false
      refresh()
    }
    document.addEventListener('selectionchange', refresh)
    document.addEventListener('pointerdown', begin, true)
    document.addEventListener('pointerup', finish, true)
    document.addEventListener('pointercancel', finish, true)
    return () => {
      document.removeEventListener('selectionchange', refresh)
      document.removeEventListener('pointerdown', begin, true)
      document.removeEventListener('pointerup', finish, true)
      document.removeEventListener('pointercancel', finish, true)
    }
  }, [scope])

  useLayoutEffect(() => {
    const el = bar.current
    const area = scope.current
    if (!el || !picked || !area) return
    // The popover stays in the originating panel's keyboard order while
    // escaping overflow clipping in the transcript, canvas card or sidebar.
    el.showPopover?.()
    // Warm the editor as the selection toolbar opens, off the startup path.
    if (picked.threadId) void import('../lib/inline-draft').catch(() => {})
    const { root, range } = picked
    function position() {
      if (!area!.contains(root) || !root.contains(range.commonAncestorContainer)) {
        pick(undefined)
        return
      }
      const bounds = area!.getBoundingClientRect()
      const viewport = window.visualViewport
      const left = viewport?.offsetLeft ?? 0
      const top = viewport?.offsetTop ?? 0
      const bottom = top + (viewport?.height ?? innerHeight)
      const right = left + (viewport?.width ?? innerWidth)
      const visible = Array.from(range.getClientRects()).filter(
        (r) =>
          r.width > 0 &&
          r.bottom > Math.max(top, bounds.top) &&
          r.top < Math.min(bottom, bounds.bottom) &&
          r.right > bounds.left &&
          r.left < bounds.right,
      )
      const first = visible[0]
      const last = visible.at(-1)
      el!.style.visibility = first ? 'visible' : 'hidden'
      if (!first || !last) return
      const w = el!.offsetWidth,
        h = el!.offsetHeight
      const above = first.top > top + h + 12
      const anchor = above ? first : last
      const x = (anchor.left + anchor.right - w) / 2
      const y = above ? first.top - h - 7 : last.bottom + 7
      el!.style.left = Math.max(left + 5, Math.min(right - w - 5, x)) + 'px'
      el!.style.top = Math.max(top + 5, Math.min(bottom - h - 5, y)) + 'px'
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      } else if (event.altKey && event.key === 'Enter' && picked?.threadId) {
        event.preventDefault()
        event.stopPropagation()
        cite()
      }
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(area)
    observer.observe(root)
    window.addEventListener('scroll', position, true)
    window.addEventListener('resize', position)
    window.visualViewport?.addEventListener('resize', position)
    window.addEventListener('keydown', key, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
      window.visualViewport?.removeEventListener('resize', position)
      window.removeEventListener('keydown', key, true)
    }
  }, [picked, scope])

  if (!picked || (!picked.threadId && !onKeep)) return null
  const keepName = canvas ? 'Keep selection' : 'Keep selection as decision'
  return (
    <div
      popover="manual"
      role="group"
      aria-label="Selected passage"
      className="passage-actions"
      ref={bar}
      onMouseDown={(event) => event.preventDefault()}
    >
      {picked.threadId && (
        <button
          type="button"
          onClick={cite}
          aria-keyshortcuts="Alt+Enter"
          title="Cite in a reply (Alt Enter)"
        >
          <QuotesIcon size={16} weight="fill" /> Cite
        </button>
      )}
      {onKeep && (
        <button
          type="button"
          onClick={() => {
            dismiss()
            onKeep(picked.messageId, picked.quote)
          }}
          aria-label={keepName}
          title={keepName}
        >
          <BookmarkSimpleIcon size={15} /> Keep
        </button>
      )}
      <button type="button" aria-label="Cancel selection" title="Cancel selection (Esc)" onClick={dismiss}>
        <XIcon size={14} />
      </button>
    </div>
  )
}

// Keep the order the author saw while composing, including consecutive
// comments on different passages with no surrounding text.
export function UserPrompt({ message }: { message: Message }) {
  const { id, text, citations } = message
  const media = <ImageStrip images={message.images} />
  if (!citations?.length)
    return (
      <>
        {media}
        {text && <p data-passage={id}>{text}</p>}
      </>
    )
  const blocks = []
  let from = 0
  for (const [i, c] of orderedCitations(text, citations).entries()) {
    const to = Math.max(from, citationPosition(c, text))
    const before = text.slice(from, to).trim()
    if (before)
      blocks.push(
        <p data-passage={id} key={'p' + i}>
          {before}
        </p>,
      )
    blocks.push(
      <div className="citation" key={i}>
        <button
          type="button"
          className="citation-source"
          aria-label={'Go to quoted passage · ' + c.quote}
          title={c.quote}
          onClick={() => viewCitation(c)}
        >
          <QuotesIcon size={15} weight="fill" />
          <span>{c.quote}</span>
          <ArrowBendUpLeftIcon size={14} />
        </button>
        <ImageStrip images={c.images} />
        {c.comment && (
          <p className="citation-comment" data-passage={id}>
            {c.comment}
          </p>
        )}
      </div>,
    )
    from = to
  }
  const after = text.slice(from).trim()
  if (after)
    blocks.push(
      <p data-passage={id} key="after">
        {after}
      </p>,
    )
  return (
    <>
      {media}
      {blocks}
    </>
  )
}
