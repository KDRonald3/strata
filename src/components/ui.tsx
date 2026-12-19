import { createPortal } from 'react-dom'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
  type ButtonHTMLAttributes,
  type MouseEvent,
} from 'react'
import { XIcon, CheckIcon, CaretDownIcon, type Icon } from '@phosphor-icons/react'
import { clamp } from '../lib/geometry'

export function Button({
  label,
  icon: Icon,
  children,
  active,
  className = '',
  short,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  icon?: Icon
  active?: boolean
  short?: string
}) {
  return (
    <button
      type="button"
      className={'ib ' + (active ? 'active ' : '') + className}
      aria-label={label}
      title={label + (short ? '  (' + short + ')' : '')}
      {...rest}
    >
      {Icon && <Icon size={18} />} {children}
    </button>
  )
}
type Item = {
  label: string
  icon?: Icon
  shortcut?: string
  selected?: boolean
  disabled?: boolean
  danger?: boolean
  onClick: () => void
  info?: string
}
export type MenuItems = (Item | null | false)[]
export function Menu({
  label,
  valueLabel,
  children,
  items,
  align = 'start',
  className = '',
  above = false,
  style,
  disabled,
}: {
  label: string
  valueLabel?: string
  children: ReactNode
  items: MenuItems
  align?: 'start' | 'end'
  className?: string
  above?: boolean
  style?: CSSProperties
  disabled?: boolean
}) {
  const [box, setBox] = useState<DOMRect>()
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        type="button"
        aria-label={valueLabel ? label + ' · ' + valueLabel : label}
        title={label}
        className={className + ' menu-trigger'}
        style={style}
        disabled={disabled}
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={!!box}
        onClick={(e) => {
          e.stopPropagation()
          setBox(box ? undefined : e.currentTarget.getBoundingClientRect())
        }}
      >
        {children}
      </button>
      {box && (
        <MenuList
          label={label}
          items={items}
          box={box}
          align={align}
          above={above}
          close={() => {
            setBox(undefined)
            trigger.current?.focus({ preventScroll: true })
          }}
        />
      )}
    </>
  )
}
export function MenuList({
  items,
  box,
  align = 'start',
  above = false,
  close,
  label,
}: {
  items: MenuItems
  box: Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>
  align?: 'start' | 'end'
  above?: boolean
  close: () => void
  label: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const handle = useRef(close)
  handle.current = close
  useLayoutEffect(() => {
    const el = ref.current!
    const width = el.offsetWidth,
      height = el.offsetHeight
    el.style.left =
      clamp(align === 'end' ? box.right - width : box.left, 8, window.innerWidth - width - 8) + 'px'
    const up = above || box.bottom + height + 7 > window.innerHeight - 10
    el.style.top =
      clamp(up ? box.top - height - 6 : box.bottom + 6, 8, window.innerHeight - height - 8) + 'px'
    el.focus({ preventScroll: true })
    const dismiss = (e: Event) => {
      if (!el.contains(e.target as Node)) handle.current()
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [box, align, above])
  return createPortal(
    <div
      ref={ref}
      tabIndex={-1}
      className="menu"
      role="menu"
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          e.stopPropagation()
          const options = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          )
          const i = options.findIndex((n) => n === document.activeElement)
          options[
            (i < 0
              ? e.key === 'ArrowUp'
                ? options.length - 1
                : 0
              : i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
          ]?.focus()
        }
      }}
    >
      {items
        .filter((i) => i !== false)
        .map((i, key) =>
          i ? (
            <button
              key={i.label + key}
              role="menuitem"
              disabled={i.disabled}
              className={i.danger ? 'danger' : ''}
              onClick={() => {
                close()
                i.onClick()
              }}
            >
              {i.icon && <i.icon size={16} />}
              <span className="fill truncate">
                {i.label}
                {i.info && <small>{i.info}</small>}
              </span>
              {i.selected && <CheckIcon weight="bold" size={15} />}
              {i.shortcut && <kbd>{i.shortcut}</kbd>}
            </button>
          ) : (
            <div key={key} className="rule" />
          ),
        )}
    </div>,
    document.body,
  )
}

export function Modal({
  title,
  children,
  onClose,
  className = '',
  header = true,
}: {
  title: string
  children: ReactNode
  onClose: () => void
  className?: string
  header?: boolean
}) {
  const labelledBy = useId()
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const prev = document.activeElement
    const root = ref.current!
    const first = root.querySelector<HTMLElement>('[data-focus], input:not([type=hidden]),textarea')
    ;(first ?? root).focus()
    if (first instanceof HTMLInputElement) first.select()
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role=menu]')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close.current()
      }
      if (event.key === 'Tab') {
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled),select,textarea,[tabindex="0"]',
          ),
        ).filter((n) => n.getClientRects().length)
        if (!focusables.length) return
        if (event.shiftKey && (document.activeElement === focusables[0] || document.activeElement === root)) {
          event.preventDefault()
          focusables.at(-1)?.focus()
        }
        if (!event.shiftKey && document.activeElement === focusables.at(-1)) {
          event.preventDefault()
          focusables[0].focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (prev instanceof HTMLElement) prev.focus({ preventScroll: true })
    }
  }, [])
  return createPortal(
    <div
      className="shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={header ? labelledBy : undefined}
        aria-label={header ? undefined : title}
        tabIndex={-1}
        className={'modal ' + className}
      >
        {header && (
          <header>
            <h2 id={labelledBy}>{title}</h2>
            <Button icon={XIcon} label="Close" onClick={onClose} />
          </header>
        )}
        {children}
      </div>
    </div>,
    document.body,
  )
}

export function Select({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: string
  options: { id: string; name: string; disabled?: boolean }[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  return (
    <label className="field">
      {label}
      <span className="select-wrap">
        <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
          {options.map((item) => (
            <option value={item.id} key={item.id} disabled={item.disabled}>
              {item.name}
            </option>
          ))}
        </select>
        <CaretDownIcon size={15} />
      </span>
    </label>
  )
}

export function useOutside<T extends HTMLElement>(dismiss: () => void) {
  const ref = useRef<T>(null)
  useEffect(() => {
    const out = (e: MouseEvent | globalThis.MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.menu')) dismiss()
    }
    document.addEventListener('mousedown', out)
    return () => document.removeEventListener('mousedown', out)
  }, [dismiss])
  return ref
}
