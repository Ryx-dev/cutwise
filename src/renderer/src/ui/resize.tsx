// Handles that resize panels through CSS variables (remembered per machine).
import { useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { clamp } from '../../../shared/anim.ts'

const PANELS = {
  '--timeline-h': { min: 180, max: 640, normal: 300, label: 'Timeline height' },
  '--chat-w': { min: 300, max: 720, normal: 360, label: 'Chat width' }
}
const root = document.documentElement

/** Sits on the edge of its parent, which grows toward the top (timeline) or the left (chat). */
export function Resizer({ panel }: { panel: keyof typeof PANELS }): ReactNode {
  const { min, max, normal, label } = PANELS[panel]
  const vertical = panel === '--timeline-h'
  const [now, setNow] = useState(() => parseFloat(root.style.getPropertyValue(panel)) || normal)
  // the layout may show less than the wanted size, so changes start from what is on screen
  const sizeOf = (el: Element): number => el.parentElement!.getBoundingClientRect()[vertical ? 'height' : 'width']
  const set = (px: number): void => {
    const v = Math.round(clamp(px, min, max))
    root.style.setProperty(panel, `${v}px`)
    setNow(v)
  }
  const remember = (): void => {
    try {
      localStorage.setItem(panel, root.style.getPropertyValue(panel))
    } catch {
      // storage unavailable: size just isn't remembered
    }
  }
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const el = e.currentTarget
    const from = vertical ? e.clientY : e.clientX
    const start = sizeOf(el)
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => set(start + from - (vertical ? ev.clientY : ev.clientX))
    el.addEventListener('pointermove', move)
    el.addEventListener(
      'lostpointercapture',
      () => {
        el.removeEventListener('pointermove', move)
        remember()
      },
      { once: true }
    )
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const step = { [vertical ? 'ArrowUp' : 'ArrowLeft']: 16, [vertical ? 'ArrowDown' : 'ArrowRight']: -16 }[e.key]
    if (!step) return
    e.preventDefault()
    e.stopPropagation() // the same keys move the playhead
    set(sizeOf(e.currentTarget) + step)
    remember()
  }
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={now}
      title="Drag to resize, double-click to reset"
      className={`resizer ${vertical ? 'top' : 'left'}`}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => {
        set(normal)
        remember()
      }}
    />
  )
}

export function restoreSizes(): void {
  for (const v of Object.keys(PANELS)) {
    try {
      const s = localStorage.getItem(v)
      if (s) root.style.setProperty(v, s)
    } catch {
      // ignore
    }
  }
}
