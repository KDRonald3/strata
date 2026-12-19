import { useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { create } from 'zustand'
import {
  ArrowsInSimpleIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadSimpleIcon,
  MagnifyingGlassPlusIcon,
  SpinnerGapIcon,
  XIcon,
} from '@phosphor-icons/react'
import type { ImageAsset } from '../lib/model'
import { imageFiles, imageURL } from '../lib/images'
import { clipboardPNG } from '../lib/clipboard-image'
import '../images.css'

// Capture before the rich text editor handles a text or HTML fallback.
export function imageInputHandlers(attach: (files: File[]) => void) {
  function take(e: ClipboardEvent | DragEvent, data: DataTransfer) {
    const files = imageFiles(data)
    if (!files.length) return
    e.preventDefault()
    e.stopPropagation()
    attach(files)
  }
  return {
    onPasteCapture: (e: ClipboardEvent) => take(e, e.clipboardData),
    onDragOverCapture(e: DragEvent) {
      if (e.dataTransfer.types.includes('Files')) {
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'copy'
      }
    },
    onDropCapture: (e: DragEvent) => take(e, e.dataTransfer),
  }
}

type View = { images: ImageAsset[]; index: number }
const useView = create<{ view?: View }>(() => ({}))
export function showImage(image: ImageAsset) {
  useView.setState({ view: { images: [image], index: 0 } })
}

export function ImageStrip({
  images = [],
  onRemove,
  pending = false,
}: {
  images?: ImageAsset[]
  onRemove?: (index: number) => void
  pending?: boolean
}) {
  const strip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = strip.current
    if (el && onRemove && el.scrollWidth > el.clientWidth) el.scrollLeft = el.scrollWidth
  }, [images.length, pending])
  if (!images.length && !pending) return null
  return (
    <div
      ref={strip}
      className={'image-strip' + (onRemove ? ' editable' : '')}
      role="group"
      aria-label="Attached images"
    >
      {images.map((image, index) => (
        <div className="image-thumb" key={image.id + '-' + index}>
          <button
            className="image-open"
            type="button"
            title={image.name + ' · ' + image.width + ' × ' + image.height}
            aria-label={'View image · ' + image.name}
            onClick={() => useView.setState({ view: { images, index } })}
          >
            <img
              src={imageURL(image)}
              width={image.width}
              height={image.height}
              alt={image.name}
              loading={onRemove ? 'eager' : 'lazy'}
              decoding="async"
            />
          </button>
          {onRemove && (
            <button
              type="button"
              className="image-remove"
              title="Remove image"
              aria-label={'Remove image · ' + image.name}
              onClick={() => onRemove(index)}
            >
              <XIcon size={12} weight="bold" />
            </button>
          )}
        </div>
      ))}
      {pending && (
        <span role="status" className="image-pending">
          <SpinnerGapIcon className="spin" size={16} /> Adding image…
        </span>
      )}
    </div>
  )
}

export function ImagePreview() {
  const view = useView((s) => s.view)
  return view ? <Viewer {...view} /> : null
}

function Viewer({ images, index }: View) {
  const ref = useRef<HTMLDialogElement>(null)
  const image = images[index]
  const [zoom, setZoom] = useState(false)
  const [copied, setCopied] = useState<'done' | 'error'>()
  const canCopy = !!navigator.clipboard?.write && typeof ClipboardItem !== 'undefined'
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  function close() {
    useView.setState({ view: undefined })
  }
  function step(by: number) {
    setZoom(false)
    setCopied(undefined)
    useView.setState({ view: { images, index: (index + by + images.length) % images.length } })
  }
  async function copy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': clipboardPNG(image) })])
      if (useView.getState().view?.index === index) setCopied('done')
    } catch {
      if (useView.getState().view?.index === index) setCopied('error')
    }
  }
  const zoomLabel = zoom ? 'Fit image' : 'Actual size'
  return (
    <dialog
      ref={ref}
      className="image-preview"
      aria-label="Image preview"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        } else if (images.length > 1 && ['ArrowLeft', 'ArrowRight'].includes(e.key) && !zoom) {
          e.preventDefault()
          step(e.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <header>
        <div className="fill">
          <strong className="truncate" title={image.name}>
            {image.name}
          </strong>
          <small>
            {image.width} × {image.height} · {image.mimeType.slice(6).toUpperCase()}
          </small>
        </div>
        {canCopy && (
          <button type="button" title="Copy image" aria-label="Copy image" onClick={copy}>
            {copied === 'done' ? <CheckIcon /> : <CopyIcon />}
          </button>
        )}
        <a href={imageURL(image)} download={image.name} title="Download image" aria-label="Download image">
          <DownloadSimpleIcon />
        </a>
        <button type="button" title={zoomLabel} aria-label={zoomLabel} onClick={() => setZoom(!zoom)}>
          {zoom ? <ArrowsInSimpleIcon /> : <MagnifyingGlassPlusIcon />}
        </button>
        <button type="button" aria-label="Close image preview" title="Close (Esc)" onClick={close}>
          <XIcon />
        </button>
      </header>
      <div className="image-viewport" data-zoom={zoom || undefined}>
        <img src={imageURL(image)} alt={image.name} onClick={() => setZoom(!zoom)} />
      </div>
      {(images.length > 1 || copied) && (
        <footer>
          {images.length > 1 && (
            <>
              <button type="button" aria-label="Previous image" onClick={() => step(-1)}>
                <CaretLeftIcon />
              </button>
              <span aria-live="polite">
                {index + 1} / {images.length}
              </span>
              <button type="button" aria-label="Next image" onClick={() => step(1)}>
                <CaretRightIcon />
              </button>
            </>
          )}
          {copied && (
            <span role="status">{copied === 'done' ? 'Copied' : 'Could not copy. Try Download.'}</span>
          )}
        </footer>
      )}
    </dialog>
  )
}
