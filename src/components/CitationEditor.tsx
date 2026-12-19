import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { PaperclipIcon, QuotesIcon, XIcon } from '@phosphor-icons/react'
import { maxCitationComment, maxPromptImages, imageCount, type ImageAsset, type Citation } from '../lib/model'
import { chooseImages, uploadImages } from '../lib/images'
import { errorText } from '../lib/api'
import { ImageStrip, imageInputHandlers } from './Images'
import { clamp } from '../lib/geometry'
import { hasPrompt } from '../lib/citation-text'
import {
  commitCitation,
  currentDraft,
  draftKey,
  focusComposer,
  get,
  prepareCitation,
  report,
  sendMessage,
  useApp,
  type CitationPlan,
} from '../state'

type Anchor = { root: HTMLElement; range?: Range; area?: HTMLElement }
type Session = { plan: CitationPlan; anchor: Anchor }
const useEditor = create<{ active?: Session }>(() => ({}))

export function openCitation(item: Citation, anchor: Anchor, editing?: number) {
  const plan = prepareCitation(item, editing)
  if (plan) useEditor.setState({ active: { plan, anchor } })
}

// Show a tentative chip only in the matching draft. Cancel never has to
// reconstruct the draft or remove anything from another agent's thread.
export function usePendingCitation(key: string) {
  return useEditor((s) => {
    const plan = s.active?.plan
    return plan?.key === key && plan.isNew && !plan.separate ? plan.items : undefined
  })
}

function pinBubble(el: HTMLElement, { root, range, area }: Anchor) {
  function position() {
    const viewport = window.visualViewport
    const left = (viewport?.offsetLeft ?? 0) + 8
    const top = (viewport?.offsetTop ?? 0) + 8
    const right = left + (viewport?.width ?? innerWidth) - 16
    const bottom = top + (viewport?.height ?? innerHeight) - 16
    el.style.maxWidth = Math.max(0, right - left) + 'px'
    el.style.maxHeight = Math.max(0, bottom - top) + 'px'
    const bounds = area?.getBoundingClientRect()
    const lines =
      range && root.contains(range.commonAncestorContainer)
        ? Array.from(range.getClientRects()).filter(
            (line) =>
              line.width > 0 &&
              line.bottom > Math.max(top, bounds?.top ?? top) &&
              line.top < Math.min(bottom, bounds?.bottom ?? bottom) &&
              line.right > left &&
              line.left < right,
          )
        : []
    // Stay beside the selected words as the conversation reflows. An edit
    // launched from an existing chip opens above its place in the composer.
    el.toggleAttribute(
      'data-show-context',
      !lines.length || typeof Highlight === 'undefined' || !CSS.highlights,
    )
    const first = lines[0] ?? root.getBoundingClientRect()
    const last = lines.at(-1) ?? first
    const width = el.offsetWidth,
      height = el.offsetHeight
    const above = first.top - height - 6
    const below = last.bottom + 6
    const up = range
      ? below + height > bottom && (above >= top || first.top - top > bottom - last.bottom)
      : above >= top
    const x = range ? last.right - width : first.left
    el.style.left = clamp(x, left, Math.max(left, right - width)) + 'px'
    el.style.top = clamp(up ? above : below, top, Math.max(top, bottom - height)) + 'px'
  }
  position()
  const observer = new ResizeObserver(position)
  for (const target of [el, root, area]) if (target) observer.observe(target)
  window.addEventListener('scroll', position, true)
  window.addEventListener('resize', position)
  window.visualViewport?.addEventListener('resize', position)
  window.visualViewport?.addEventListener('scroll', position)
  return () => {
    observer.disconnect()
    window.removeEventListener('scroll', position, true)
    window.removeEventListener('resize', position)
    window.visualViewport?.removeEventListener('resize', position)
    window.visualViewport?.removeEventListener('scroll', position)
  }
}

function ReplyBubble({ session }: { session: Session }) {
  const { plan, anchor } = session
  const source = plan.items[plan.index]
  const original = source.comment ?? ''
  const [value, setValue] = useState(original)
  const [confirming, confirm] = useState(false)
  const [error, setError] = useState(false)
  const [images, setImages] = useState<ImageAsset[]>(source.images ?? [])
  const [pending, setPending] = useState(0)
  const [imageError, setImageError] = useState<string>()
  const queue = useRef(Promise.resolve())
  const uploads = useApp((s) => (!plan.separate ? s.uploads[plan.key] : undefined))
  const otherImages =
    useApp((s) => (plan.separate ? 0 : imageCount(s.drafts[plan.key] ?? {}))) -
    (source.images?.length ?? 0) +
    (uploads?.count ?? 0)
  const count = otherImages + pending + images.length
  function attach(files: File[]) {
    if (!files.length || confirming || useEditor.getState().active !== session) return
    if (count + files.length > maxPromptImages) {
      setImageError('Attach up to ' + maxPromptImages + ' images across this message.')
      return
    }
    setImageError(undefined)
    setPending((n) => n + files.length)
    queue.current = queue.current.then(async () => {
      try {
        if (useEditor.getState().active !== session) return
        const result = await uploadImages(files)
        if (useEditor.getState().active === session) setImages((items) => [...items, ...result])
      } catch (error) {
        setImageError(errorText(error))
      } finally {
        setPending((n) => n - files.length)
      }
    })
  }
  const bubble = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const keep = useRef<HTMLButtonElement>(null)
  const running = useApp(
    (s) =>
      !plan.separate &&
      Object.values(s.jobs).some(
        (job) => job.projectId === s.projectId && job.projectId + '/' + job.threadId === plan.key,
      ),
  )
  const canSave = !pending && !imageError && count <= maxPromptImages
  const canSend =
    canSave &&
    !uploads &&
    !running &&
    (!!images.length ||
      !!value.trim() ||
      hasPrompt({
        text: plan.draft.text,
        images: plan.draft.images,
        citations: plan.items.filter((_, i) => i !== plan.index),
      }))
  const mac = /Mac|iPhone|iPad/.test(navigator.platform)
  const local = plan.draft.mode === 'decision'
  function close() {
    useEditor.setState({ active: undefined })
  }
  function discard() {
    close()
    if (!plan.isNew)
      anchor.root.querySelector<HTMLElement>('[data-action="edit"]')?.focus({ preventScroll: true })
    else if (!get().dialog && get().chatTab === 'chat' && plan.key === draftKey() && !plan.separate) {
      focusComposer((source.position ?? 0) + plan.index)
    } else {
      anchor.root.closest<HTMLElement>('[tabindex], [role=dialog]')?.focus({ preventScroll: true })
    }
  }
  function cancel() {
    if (
      value !== original ||
      pending ||
      images.length !== (source.images?.length ?? 0) ||
      images.some((v, i) => v !== source.images?.[i])
    )
      confirm(true)
    else discard()
  }
  function finish(action: 'save' | 'send' | 'outside') {
    if (!canSave || confirming || useEditor.getState().active !== session || (action === 'send' && !canSend))
      return
    if (!commitCitation(plan, value.trim(), action === 'save', images)) {
      setError(true)
      return
    }
    close()
    // commitCitation resolves the source discussion first. Use that draft's
    // mode, references and T3 destination even if another thread was active.
    if (action === 'send') void sendMessage(currentDraft().text).catch(report)
  }
  const outside = useRef(() => {})
  outside.current = () => finish('outside')

  useLayoutEffect(() => {
    const el = bubble.current!
    el.showPopover?.()
    const range = anchor.range
    if (range && typeof Highlight !== 'undefined' && CSS.highlights) {
      CSS.highlights.set('strata-quoting', new Highlight(range))
    }
    const unpin = pinBubble(el, anchor)
    const onPointer = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('.image-preview')) return
      if (el.contains(e.target as Node)) return
      if (e.type === 'pointerdown') outside.current()
      // While this reply is uploading or waiting for a correction, a click
      // on the main Send button must not send the rest of the draft alone.
      if (useEditor.getState().active === session) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('click', onPointer, true)
    return () => {
      unpin()
      CSS.highlights?.delete('strata-quoting')
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('click', onPointer, true)
    }
  }, [anchor, session])
  useLayoutEffect(() => {
    if (confirming) keep.current?.focus({ preventScroll: true })
    else {
      const el = field.current!
      el.focus({ preventScroll: true })
      el.setSelectionRange(el.value.length, el.value.length)
    }
  }, [confirming])
  useLayoutEffect(() => {
    const el = field.current!
    el.style.height = 'auto'
    el.style.height = clamp(el.scrollHeight, 64, 160) + 'px'
  }, [value])
  return (
    <div
      ref={bubble}
      className="citation-editor"
      role="dialog"
      aria-label="Citation comment"
      popover="manual"
      {...imageInputHandlers(attach)}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault()
          if (confirming) confirm(false)
          else cancel()
        } else if (event.key === 'Tab') {
          const tabs = Array.from(
            bubble.current!.querySelectorAll<HTMLElement>('textarea:enabled,button:enabled'),
          )
          if (event.target === (event.shiftKey ? tabs[0] : tabs.at(-1))) {
            event.preventDefault()
            ;(event.shiftKey ? tabs.at(-1) : tabs[0])?.focus()
          }
        } else if (event.target === field.current && event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          finish(event.ctrlKey || event.metaKey ? 'send' : 'save')
        }
      }}
    >
      <div className="citation-context" title={source.quote}>
        <QuotesIcon size={14} weight="fill" />
        <span>{source.quote}</span>
      </div>
      {plan.separate && <p className="new-discussion">This reply starts a new discussion.</p>}
      <textarea
        rows={2}
        ref={field}
        aria-label="Citation comment"
        aria-description={source.quote}
        placeholder="Add an optional comment…"
        maxLength={maxCitationComment}
        value={value}
        disabled={confirming}
        onChange={(e) => setValue(e.target.value)}
      />
      <ImageStrip
        images={images}
        pending={!!pending}
        onRemove={
          confirming
            ? undefined
            : (i) => {
                setImages((items) => items.toSpliced(i, 1))
                setImageError(undefined)
              }
        }
      />
      {imageError && (
        <div className="composer-image-error" role="alert">
          <span className="fill">{imageError}</span>
          <button type="button" aria-label="Dismiss image error" onClick={() => setImageError(undefined)}>
            <XIcon />
          </button>
        </div>
      )}
      {error && <p role="alert">This draft changed. Copy your comment and reopen the citation.</p>}
      {confirming ? (
        <>
          <p role="alert">Discard your comment?</p>
          <div className="citation-actions">
            <button type="button" className="discard" onClick={discard}>
              Discard
            </button>
            <button type="button" ref={keep} className="save" onClick={() => confirm(false)}>
              Keep editing
            </button>
          </div>
        </>
      ) : (
        <div className="citation-actions">
          <button
            type="button"
            className="citation-attach"
            title="Attach images to this reply"
            aria-label="Attach images to citation"
            disabled={count >= maxPromptImages}
            onClick={() => void chooseImages().then(attach).catch(report)}
          >
            <PaperclipIcon size={16} />
          </button>
          {value.length >= maxCitationComment - 200 && (
            <small aria-live="polite">{maxCitationComment - value.length} left</small>
          )}
          <button type="button" onClick={cancel} aria-keyshortcuts="Escape">
            Cancel
          </button>
          <button
            type="button"
            className="save"
            onClick={() => finish('save')}
            disabled={!canSave}
            aria-keyshortcuts="Enter"
            title="Save this citation in your draft"
          >
            Save <kbd aria-hidden="true">↵</kbd>
          </button>
          <button
            type="button"
            className="send-draft"
            disabled={!canSend}
            onClick={() => finish('send')}
            aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}
            title={
              running
                ? 'Wait for this agent to finish'
                : local
                  ? 'Save the whole draft as a local decision'
                  : 'Send the entire draft with all citations'
            }
          >
            {local ? 'Save decision' : 'Send'} <kbd aria-hidden="true">{mac ? '⌘' : 'Ctrl+'}↵</kbd>
          </button>
        </div>
      )}
    </div>
  )
}

export function CitationEditor() {
  const session = useEditor((s) => s.active)
  if (!session) return null
  const host = session.anchor.root.closest('[aria-modal="true"]') ?? document.body
  return createPortal(<ReplyBubble session={session} />, host)
}
