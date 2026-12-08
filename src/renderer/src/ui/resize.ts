// Drag handles that resize panels through CSS variables (remembered per machine).
import type { PointerEvent as ReactPointerEvent } from 'react'

export function startResize(e: ReactPointerEvent, cssVar: '--chat-w' | '--timeline-h', min: number, max: number): void {
  e.preventDefault()
  const root = document.documentElement
  const vertical = cssVar === '--timeline-h'
  const from = vertical ? e.clientY : e.clientX
  const start = parseFloat(getComputedStyle(root).getPropertyValue(cssVar)) || (vertical ? 300 : 380)
  const move = (ev: PointerEvent): void => {
    const delta = from - (vertical ? ev.clientY : ev.clientX) // panels grow toward the top / left
    root.style.setProperty(cssVar, `${Math.round(Math.min(max, Math.max(min, start + delta)))}px`)
  }
  const up = (): void => {
    window.removeEventListener('pointermove', move)
    try {
      localStorage.setItem(cssVar, root.style.getPropertyValue(cssVar))
    } catch {
      // storage unavailable: size just isn't remembered
    }
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up, { once: true })
}

export function restoreSizes(): void {
  for (const v of ['--chat-w', '--timeline-h']) {
    try {
      const s = localStorage.getItem(v)
      if (s) document.documentElement.style.setProperty(v, s)
    } catch {
      // ignore
    }
  }
}
