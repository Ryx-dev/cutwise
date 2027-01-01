// Shared interface pieces: icon buttons, tabs, sliders, menus, dialogs and the toast.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { Check, X, createLucideIcon, type LucideIcon } from 'lucide-react'
import { attempt, questionState, slice, uiState } from '../store.ts'

// ---------- icons lucide does not have, drawn on its 24 px grid ----------

const HALF_SOLID = 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4'
const HALF_DASHED = 'M7 3H5a2 2 0 0 0-2 2v2M3 11v2M3 17v2a2 2 0 0 0 2 2h2'
const MIRROR = { transform: 'matrix(-1 0 0 1 24 0)' }
export const TrimStart = createLucideIcon('trim-start', [
  ['path', { d: HALF_DASHED, key: 'a' }],
  ['path', { d: 'M11 2v20', key: 'b' }],
  ['path', { d: HALF_SOLID, key: 'c' }]
])
export const TrimEnd = createLucideIcon('trim-end', [
  ['path', { d: HALF_DASHED, ...MIRROR, key: 'a' }],
  ['path', { d: 'M13 2v20', key: 'b' }],
  ['path', { d: HALF_SOLID, ...MIRROR, key: 'c' }]
])
export const Transition = createLucideIcon('transition', [
  ['path', { d: 'M3 6.5v11a1 1 0 0 0 1.6.8L12 12 4.6 5.7A1 1 0 0 0 3 6.5Z', key: 'a' }],
  ['path', { d: 'M21 6.5v11a1 1 0 0 1-1.6.8L12 12l7.4-6.3a1 1 0 0 1 1.6.8Z', key: 'b' }]
])
/** An upright video and its copy, still to be filled. */
export const Mimic = createLucideIcon('mimic', [
  ['rect', { x: '3', y: '3', width: '11', height: '18', rx: '2', key: 'a' }],
  ['path', { d: 'm7 9 4 3-4 3Z', key: 'b' }],
  ['path', { d: 'M18 3h1a2 2 0 0 1 2 2v1.5M21 10.5v3M21 17.5V19a2 2 0 0 1-2 2h-1', key: 'c' }]
])

// ---------- buttons, tabs, sliders ----------

interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  icon: LucideIcon
  label: string
  shortcut?: string
  size?: number
}
export function IconButton({ icon: Icon, label, shortcut, size = 16, className = '', ...rest }: IconButtonProps): ReactNode {
  return (
    <button type="button" className={`btn ghost icon ${className}`} aria-label={label} title={shortcut ? `${label} (${shortcut})` : label} {...rest}>
      <Icon size={size} />
    </button>
  )
}

interface TabsProps<T extends string> {
  tabs: { id: T; label: string; icon?: LucideIcon }[]
  value: T
  onChange: (id: T) => void
  label: string
  panel?: string // id of the element the tabs switch
  vertical?: boolean
  className?: string
}
export function Tabs<T extends string>({ tabs, value, onChange, label, panel, vertical, className = 'tabs' }: TabsProps<T>): ReactNode {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const i = tabs.findIndex((t) => t.id === value)
    const to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: tabs.length - 1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    e.stopPropagation() // the same keys move the playhead
    const n = (to + tabs.length) % tabs.length
    onChange(tabs[n].id)
    ;(e.currentTarget.children[n] as HTMLElement).focus()
  }
  return (
    <div role="tablist" aria-label={label} aria-orientation={vertical ? 'vertical' : undefined} className={className} onKeyDown={onKeyDown}>
      {tabs.map(({ id, label: text, icon: Icon }) => (
        <button key={id} type="button" role="tab" aria-selected={id === value} aria-controls={panel} tabIndex={id === value ? 0 : -1} onClick={() => onChange(id)}>
          {Icon && <Icon size={20} />}
          {text}
        </button>
      ))}
    </div>
  )
}

/** Range input whose track fills from `origin` (the neutral value) to the current one. */
export function Slider({ value, min, max, origin = min, style, ...rest }: Omit<ComponentProps<'input'>, 'type'> & { value: number; min: number; max: number; origin?: number }): ReactNode {
  const pct = (v: number): string => `${(100 * (Math.min(max, Math.max(min, v)) - min)) / (max - min)}%`
  return <input type="range" min={min} max={max} value={value} style={{ '--a': pct(Math.min(origin, value)), '--b': pct(Math.max(origin, value)), ...style } as CSSProperties} {...rest} />
}

/** A field for a web address with its button. */
export function LinkForm({ label, button, disabled, onAdd }: { label: string; button: string; disabled?: boolean; onAdd: (url: string) => void }): ReactNode {
  const [url, setUrl] = useState('')
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault()
        onAdd(url.trim())
      }}
    >
      <input className="input grow" type="url" name="media-link" required autoFocus autoComplete="off" pattern="https?://.+" title="A link that starts with http:// or https://" placeholder="https://…" aria-label={label} value={url} onChange={(e) => setUrl(e.target.value)} />
      <button className="btn" type="submit" disabled={disabled}>
        {button}
      </button>
    </form>
  )
}

// ---------- menus ----------

export type MenuItem = { label: string; kbd?: string; checked?: boolean; disabled?: boolean; danger?: boolean; title?: string; run: () => unknown } | 'sep'
interface MenuState {
  items: MenuItem[]
  x: number
  y: number // opens downward from here
  above: number // or upward from here when there is no room below
}
const menuState = slice<MenuState | null>(null)

/** Open a menu at the pointer for a right-click, or under the button that was clicked. */
export function openMenu(e: MouseEvent, items: MenuItem[]): void {
  e.preventDefault()
  const r = e.type === 'contextmenu' ? null : e.currentTarget.getBoundingClientRect()
  menuState.set(r ? { items, x: r.left, y: r.bottom + 4, above: r.top - 4 } : { items, x: e.clientX, y: e.clientY, above: e.clientY })
}

function Menu({ menu }: { menu: MenuState }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showPopover()
    const w = el.offsetWidth
    const h = el.offsetHeight
    const left = Math.max(4, Math.min(menu.x, innerWidth - w - 4))
    const down = menu.y + h <= innerHeight - 4
    el.style.left = `${left}px`
    el.style.top = `${down ? menu.y : Math.max(4, menu.above - h)}px`
    el.style.transformOrigin = `${Math.min(w, menu.x - left)}px ${down ? 'top' : 'bottom'}`
    el.focus()
    const close = (): void => el.hidePopover()
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [menu])
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')]
    const i = all.indexOf(document.activeElement as HTMLElement)
    const to = { ArrowDown: i + 1, ArrowUp: i < 0 ? all.length - 1 : i - 1, Home: 0, End: all.length - 1 }[e.key]
    if (e.key === 'Tab') ref.current?.hidePopover()
    if (to === undefined || !all.length) return
    e.preventDefault()
    all[(to + all.length) % all.length].focus()
  }
  return (
    <div
      ref={ref}
      popover="auto"
      role="menu"
      tabIndex={-1}
      className="menu"
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      onToggle={(e) => {
        // a menu opened by the same click may already have replaced this one
        if (e.newState === 'closed' && menuState.get() === menu) menuState.set(null)
      }}
    >
      {menu.items.map((it, i) =>
        it === 'sep' ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            type="button"
            role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={it.checked}
            tabIndex={-1}
            disabled={it.disabled}
            title={it.title}
            className={it.danger ? 'danger' : undefined}
            onPointerEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
            onClick={() => {
              ref.current?.hidePopover()
              attempt(it.run)
            }}
          >
            {it.label}
            {it.kbd && <kbd>{it.kbd}</kbd>}
            {it.checked && <Check size={14} />}
          </button>
        )
      )}
    </div>
  )
}

let menuKey = 0
const menuKeys = new WeakMap<MenuState, number>()
/** Shows the menu opened by openMenu(); mounted once by the app. */
export function MenuHost(): ReactNode {
  const menu = menuState.use()
  if (!menu) return null
  if (!menuKeys.has(menu)) menuKeys.set(menu, ++menuKey)
  return <Menu key={menuKeys.get(menu)} menu={menu} />
}

// ---------- dialogs ----------

interface DialogProps {
  title: string
  onClose: () => void
  children?: ReactNode
  footer?: ReactNode
  className?: string
}
/** Modal dialog: the browser traps focus, closes on Escape and gives focus back. */
export function Dialog({ title, onClose, children, footer, className = '' }: DialogProps): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={`dialog ${className}`}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <h2 id={id}>{title}</h2>
      <div className="dialog-body">{children}</div>
      {footer && <div className="dialog-foot">{footer}</div>}
      <IconButton icon={X} label="Close" className="small dialog-close" onClick={onClose} />
    </dialog>
  )
}

/** The question asked by ask(). Focus starts on the answer that loses nothing. */
export function QuestionDialog(): ReactNode {
  const q = questionState.use()
  const action = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (q && !q.danger) action.current?.focus()
  }, [q])
  if (!q) return null
  return (
    <Dialog
      className="ask"
      title={q.title}
      onClose={() => q.answer(null)}
      footer={
        <>
          <button type="button" className="btn" onClick={() => q.answer(false)}>
            {q.cancel ?? 'Cancel'}
          </button>
          <button ref={action} type="button" className={`btn primary${q.danger ? ' danger' : ''}`} onClick={() => q.answer(true)}>
            {q.action}
          </button>
        </>
      }
    >
      {q.body && <p>{q.body}</p>}
    </Dialog>
  )
}

// ---------- toast ----------

/** A popover, so it shows above open dialogs too. */
export function Toast(): ReactNode {
  const toast = uiState.use((u) => u.toast)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.togglePopover(!!toast)
  }, [toast])
  // the last message stays while the toast fades out
  const last = useRef(toast)
  if (toast) last.current = toast
  return (
    <>
      <div ref={ref} popover="manual" aria-hidden className={`toast${last.current?.kind === 'error' ? ' error' : ''}`}>
        {last.current?.text}
      </div>
      <div className="sr-only" role="status">
        {toast?.text}
      </div>
    </>
  )
}
