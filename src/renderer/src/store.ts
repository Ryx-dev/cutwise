import { useSyncExternalStore } from 'react'
import type { Clip, Project, ProjectFile, Transcript } from '../../shared/types.ts'
import { newProject } from '../../shared/defaults.ts'

export interface Slice<T> {
  get(): T
  set(v: T | ((prev: T) => T)): void
  subscribe(f: () => void): () => void
  use(): T
}

export function slice<T>(initial: T): Slice<T> {
  let value = initial
  const subs = new Set<() => void>()
  const get = (): T => value
  const subscribe = (f: () => void): (() => void) => {
    subs.add(f)
    return () => subs.delete(f)
  }
  return {
    get,
    subscribe,
    set(v) {
      value = typeof v === 'function' ? (v as (p: T) => T)(value) : v
      subs.forEach((f) => f())
    },
    use: () => useSyncExternalStore(subscribe, get)
  }
}

export interface ExportJobState {
  status: 'running' | 'done' | 'error' | 'cancelled'
  progress: number // 0..1
  outPath?: string
  message?: string
}

export interface UiState {
  selection: string[] // clip ids
  zoom: number // timeline pixels per second
  snap: boolean
  leftTab: 'media' | 'text' | 'elements' | 'shapes' | 'captions' | 'transitions' | 'effects'
  projectPath: string | null
  dirty: boolean
  exportJob: ExportJobState | null
  flash: string[] // clip ids recently changed by AI
  busy: Record<string, string> // asset id -> work in progress ("Transcribing…")
  toast: { text: string; kind: 'info' | 'error' } | null
  showSettings: boolean
  showExport: boolean
  chatOpen: boolean
}

export interface MediaInfo {
  thumb?: string // data URL
  filmstrip?: string // data URL sprite of frames side by side
  filmCount?: number
  waveform?: number[] // peaks 0..1 at WAVE_RATE per second
}
export const WAVE_RATE = 50

export const projectState = slice<Project>(newProject())
export const uiState = slice<UiState>({
  selection: [],
  zoom: 60,
  snap: true,
  leftTab: 'media',
  projectPath: null,
  dirty: false,
  exportJob: null,
  flash: [],
  busy: {},
  toast: null,
  showSettings: false,
  showExport: false,
  chatOpen: true
})
/** Playhead lives in its own slice so 60fps updates only re-render what shows time. */
export const timeState = slice<{ t: number; playing: boolean }>({ t: 0, playing: false })
export const mediaCache = slice<Record<string, MediaInfo>>({})
export const transcripts = slice<Record<string, Transcript>>({})

export const setUi = (patch: Partial<UiState>): void => uiState.set((u) => ({ ...u, ...patch }))

// ---------- history ----------

const past: Project[] = []
const future: Project[] = []
let lastKey: string | null = null
let lastAt = 0
let gestureBase: Project | null = null
export const historyState = slice({ canUndo: false, canRedo: false })
const syncHistory = (): void => historyState.set({ canUndo: past.length > 0, canRedo: future.length > 0 })

function pushPast(p: Project): void {
  past.push(p)
  if (past.length > 200) past.shift()
  future.length = 0
}

/**
 * Apply an edit as one undo step. `fn` mutates a clone; if it throws, nothing changes.
 * Edits sharing a coalesceKey within 1.2s merge into one step (slider drags).
 */
export function commit(fn: (p: Project) => void, coalesceKey?: string): void {
  const prev = projectState.get()
  const next = structuredClone(prev)
  fn(next)
  const now = performance.now()
  const merge = coalesceKey !== undefined && coalesceKey === lastKey && now - lastAt < 1200
  if (!merge && !gestureBase) pushPast(prev)
  lastKey = coalesceKey ?? null
  lastAt = now
  projectState.set(next)
  pruneSelection(next)
  setUi({ dirty: true })
  syncHistory()
}

/** Start a drag: later commits merge into one undo step until endGesture. */
export function beginGesture(): void {
  if (!gestureBase) gestureBase = projectState.get()
}
export function endGesture(): void {
  if (gestureBase && gestureBase !== projectState.get()) {
    pushPast(gestureBase)
    syncHistory()
  }
  gestureBase = null
}

export function undo(steps = 1): number {
  let n = 0
  while (n < steps && past.length) {
    future.push(projectState.get())
    projectState.set(past.pop()!)
    n++
  }
  lastKey = null
  pruneSelection(projectState.get())
  syncHistory()
  return n
}
export function redo(steps = 1): number {
  let n = 0
  while (n < steps && future.length) {
    past.push(projectState.get())
    projectState.set(future.pop()!)
    n++
  }
  lastKey = null
  syncHistory()
  return n
}

export function loadProject(file: ProjectFile, path: string | null): void {
  past.length = 0
  future.length = 0
  projectState.set(file.project)
  transcripts.set(file.transcripts ?? {})
  setUi({ selection: [], projectPath: path, dirty: false })
  timeState.set({ t: 0, playing: false })
  syncHistory()
}

export const projectFile = (): ProjectFile => ({ app: 'cutwise', project: projectState.get(), transcripts: transcripts.get() })

function pruneSelection(p: Project): void {
  const sel = uiState.get().selection
  const kept = sel.filter((id) => p.clips.some((c) => c.id === id))
  if (kept.length !== sel.length) setUi({ selection: kept })
}

// ---------- helpers ----------

export const selectedClips = (): Clip[] => {
  const p = projectState.get()
  return uiState.get().selection.map((id) => p.clips.find((c) => c.id === id)).filter((c): c is Clip => !!c)
}

export function seek(t: number): void {
  timeState.set((s) => ({ ...s, t: Math.max(0, t) }))
}

let toastTimer: ReturnType<typeof setTimeout> | undefined
export function toast(text: string, kind: 'info' | 'error' = 'info'): void {
  setUi({ toast: { text, kind } })
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => setUi({ toast: null }), kind === 'error' ? 6000 : 3000)
}

export function flash(ids: string[]): void {
  if (!ids.length) return
  setUi({ flash: ids })
  setTimeout(() => {
    if (uiState.get().flash === ids || uiState.get().flash.every((id) => ids.includes(id))) setUi({ flash: [] })
  }, 1400)
}
