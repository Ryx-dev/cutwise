import { useSyncExternalStore } from 'react'
import type { Clip, Project, ProjectFile, Transcript } from '../../shared/types.ts'
import { newProject } from '../../shared/defaults.ts'

export interface Slice<T> {
  get(): T
  set(v: T | ((prev: T) => T)): void
  subscribe(f: () => void): () => void
  use(): T
  /** Re-render only when the selected part changes. Select primitives or stored references, never a new object. */
  use<R>(select: (v: T) => R): R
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
      const next = typeof v === 'function' ? (v as (p: T) => T)(value) : v
      if (Object.is(next, value)) return
      value = next
      subs.forEach((f) => f())
    },
    use: <R,>(select?: (v: T) => R) => useSyncExternalStore(subscribe, select ? () => select(value) : (get as () => T & R))
  }
}

/** Copy of `patch` onto `obj`, or `obj` itself when it already has those values. */
const merged = <T extends object>(obj: T, patch: Partial<T>): T => ((Object.keys(patch) as (keyof T)[]).every((k) => Object.is(obj[k], patch[k])) ? obj : { ...obj, ...patch })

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
  leftTab: 'media' | 'text' | 'elements' | 'shapes' | 'captions' | 'transitions' | 'effects' | 'mimic'
  projectPath: string | null
  dirty: boolean
  exportJob: ExportJobState | null
  flash: string[] // clip ids recently changed by AI
  busy: Record<string, string> // asset id (or 'import') -> work in progress ("Transcribing…")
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
  missing?: boolean // the file was moved, renamed or deleted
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

export const setUi = (patch: Partial<UiState>): void => uiState.set((u) => merged(u, patch))

// ---------- history ----------

const past: Project[] = []
const future: Project[] = []
let lastKey: string | null = null
let lastAt = 0
let gestureBase: Project | null = null
export const historyState = slice({ canUndo: false, canRedo: false })
const syncHistory = (): void => historyState.set((h) => merged(h, { canUndo: past.length > 0, canRedo: future.length > 0 }))

function pushPast(p: Project): void {
  past.push(p)
  if (past.length > 200) past.shift()
  future.length = 0
}

/**
 * `next` with every part that equals the same part of `prev` replaced by the old object, so memoized
 * views skip what an edit did not touch. Items with an id are matched by id, others by position.
 */
export function share<T>(prev: T, next: T): T {
  if (Object.is(prev, next) || typeof prev !== 'object' || typeof next !== 'object' || !prev || !next) return next
  if (Array.isArray(prev) !== Array.isArray(next)) return next
  if (Array.isArray(prev) && Array.isArray(next)) {
    const byId = new Map<unknown, unknown>()
    for (const v of prev) if (v?.id !== undefined) byId.set(v.id, v)
    const out = next.map((v, i) => share(byId.size ? byId.get(v?.id) : prev[i], v))
    return out.length === prev.length && out.every((v, i) => Object.is(v, prev[i])) ? prev : (out as T)
  }
  const a = prev as Record<string, unknown>
  const b = next as Record<string, unknown>
  const keys = Object.keys(b)
  const out = Object.fromEntries(keys.map((k) => [k, share(a[k], b[k])]))
  return keys.length === Object.keys(a).length && keys.every((k) => k in a && Object.is(out[k], a[k])) ? prev : (out as T)
}

/**
 * Apply an edit as one undo step. `fn` mutates a clone; if it throws, nothing changes.
 * Edits sharing a coalesceKey within 1.2s merge into one step (slider drags).
 */
export function commit(fn: (p: Project) => void, coalesceKey?: string): void {
  const prev = projectState.get()
  const draft = structuredClone(prev)
  fn(draft)
  const next = share(prev, draft)
  if (next === prev) return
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
  if (n) afterHistoryStep()
  return n
}
export function redo(steps = 1): number {
  let n = 0
  while (n < steps && future.length) {
    past.push(projectState.get())
    projectState.set(future.pop()!)
    n++
  }
  if (n) afterHistoryStep()
  return n
}
function afterHistoryStep(): void {
  lastKey = null
  pruneSelection(projectState.get())
  setUi({ dirty: true })
  syncHistory()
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
  timeState.set((s) => merged(s, { t: Math.max(0, t) }))
}

/** Say what is being done in the background for an asset; null when it is finished. */
export function setBusy(id: string, label: string | null): void {
  const busy = { ...uiState.get().busy }
  if (label) busy[id] = label
  else delete busy[id]
  setUi({ busy })
}

let toastTimer: ReturnType<typeof setTimeout> | undefined
export function toast(text: string, kind: 'info' | 'error' = 'info'): void {
  setUi({ toast: { text, kind } })
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => setUi({ toast: null }), kind === 'error' ? 6000 : 3000)
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))

/** Run what a click or key asked for; a failure shows as a toast instead of vanishing. */
export function attempt(f: () => unknown): void {
  const fail = (e: unknown): void => toast(errText(e), 'error')
  try {
    const r = f()
    if (r instanceof Promise) r.catch(fail)
  } catch (e) {
    fail(e)
  }
}

export interface Question {
  title: string
  body?: string
  action: string // label of the button that answers yes
  cancel?: string // label of the button that answers no
  danger?: boolean // yes loses work
}
export const questionState = slice<(Question & { answer: (yes: boolean | null) => void }) | null>(null)
/** Ask in the app window. Resolves true for `action`, false for `cancel`, null when dismissed. */
export function ask(q: Question): Promise<boolean | null> {
  questionState.get()?.answer(null)
  return new Promise((resolve) =>
    questionState.set({
      ...q,
      answer: (yes) => {
        questionState.set(null)
        resolve(yes)
      }
    })
  )
}

export function flash(ids: string[]): void {
  if (!ids.length) return
  setUi({ flash: ids })
  setTimeout(() => {
    if (uiState.get().flash === ids || uiState.get().flash.every((id) => ids.includes(id))) setUi({ flash: [] })
  }, 1400)
}
