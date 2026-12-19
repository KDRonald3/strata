import { useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react'
import { currentDraft, draftKey, get, notify, viewCitation } from '../state'
import { imageCount, maxPromptImages, type Citation } from '../lib/model'
import type { inlineDraft } from '../lib/inline-draft'
import { openCitation } from './CitationEditor'

type Content = { text: string; citations: Citation[] }

export function InlineInstruction({
  input,
  value,
  onChange,
  onKeyDown,
  onFocus,
  onBlur,
}: {
  input: RefObject<HTMLElement | null>
  value: Content
  onChange: (next: Content) => void
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  onFocus: () => void
  onBlur: () => void
}) {
  const editor = useRef<ReturnType<typeof inlineDraft>>(undefined)
  const latest = useRef({ value, onChange })
  useLayoutEffect(() => {
    latest.current = { value, onChange }
    editor.current?.update(value)
  })
  useLayoutEffect(() => {
    const el = input.current!
    let active = true
    let caret: number | undefined
    function place(event: Event) {
      caret = (event as CustomEvent<number>).detail
      editor.current?.place(caret)
    }
    el.addEventListener('strata-caret', place)
    // Keep the normal text field and initial page load free of the rich
    // editor. A Save made while the module loads still lands after its chip.
    void import('../lib/inline-draft')
      .then(({ inlineDraft }) => {
        if (!active) return
        editor.current = inlineDraft(
          el,
          latest.current.value,
          (content) => latest.current.onChange(content),
          (name, item, index, root) => {
            if (name === 'source') viewCitation(item)
            else openCitation(item, { root }, index)
          },
          ({ text, citations }) => {
            if (text.length > 100000) {
              notify('Please split this into shorter requests.')
              return false
            }
            // Undo may bring back a citation with its own pictures after the
            // user has filled the available slots in the ordinary composer.
            const pending = get().uploads[draftKey()]?.count ?? 0
            if (imageCount({ images: currentDraft().images, citations }) + pending > maxPromptImages) {
              notify('Remove an image before restoring this citation.')
              return false
            }
            return true
          },
        )
        if (document.activeElement === el) editor.current.place(caret ?? Number(el.dataset.caret))
      })
      .catch(() => {
        if (active) notify('Could not load the citation editor. Reload to reopen your saved draft.')
      })
    return () => {
      active = false
      el.removeEventListener('strata-caret', place)
      editor.current?.destroy()
      editor.current = undefined
    }
  }, [input])
  return (
    <div
      ref={(el) => {
        input.current = el
      }}
      data-instruction=""
      tabIndex={0}
      className="inline-instruction"
      role="textbox"
      aria-label="Design instruction"
      aria-multiline="true"
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDownCapture={(event) => {
        if (event.target !== event.currentTarget) {
          // Let the chip's buttons receive Enter and Space natively.
          event.stopPropagation()
          return
        }
        onKeyDown(event)
        if (event.defaultPrevented) event.stopPropagation()
      }}
    />
  )
}
