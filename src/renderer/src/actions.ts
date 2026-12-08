// UI-level actions shared by panels, the timeline, keyboard shortcuts and AI tools.
import type { AnimationType, Asset, Clip, ShapeKind, ShapeProps } from '../../shared/types.ts'
import { LOOKS, TEXT_PRESETS, defaultShape, defaultTextStyle, newProject, uid } from '../../shared/defaults.ts'
import * as ops from '../../shared/ops.ts'
import { mediaUrl } from '../../shared/api.ts'
import { COMPONENTS, componentDefaults } from './engine/components.ts'
import { WAVE_RATE, commit, loadProject, mediaCache, projectFile, projectState, selectedClips, setUi, timeState, toast, uiState } from './store.ts'

const basename = (p: string): string => p.split(/[\\/]/).pop() ?? p
const playhead = (): number => timeState.get().t

export function selectClip(id: string | null, additive = false): void {
  if (!id) return setUi({ selection: [] })
  const sel = uiState.get().selection
  if (additive) setUi({ selection: sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id] })
  else setUi({ selection: [id] })
}

// ---------- media ----------

/** Import files/URLs, register assets, and start thumbnail/waveform generation. Returns new asset ids. */
export async function importSources(sources: string[]): Promise<{ ids: string[]; errors: string[] }> {
  const results = await window.api.importSources(sources)
  const assets: Asset[] = []
  const errors: string[] = []
  for (const r of results) {
    if (!r.path || !r.probe) {
      errors.push(`${r.source}: ${r.error ?? 'import failed'}`)
      continue
    }
    const existing = projectState.get().assets.find((a) => a.path === r.path)
    if (existing) {
      assets.push(existing)
      continue
    }
    assets.push({
      id: uid('a'),
      name: basename(r.path),
      path: r.path,
      proxyPath: r.proxyPath ?? null,
      kind: r.probe.kind,
      duration: r.probe.duration,
      width: r.probe.width,
      height: r.probe.height,
      fps: r.probe.fps,
      hasAudio: r.probe.hasAudio
    })
  }
  const fresh = assets.filter((a) => !projectState.get().assets.some((x) => x.id === a.id))
  if (fresh.length) commit((p) => p.assets.push(...fresh))
  for (const a of fresh) void ensureMediaInfo(a)
  if (errors.length) toast(errors.join('\n'), 'error')
  return { ids: assets.map((a) => a.id), errors }
}

export async function importDialog(): Promise<void> {
  const paths = await window.api.openMediaDialog()
  if (paths.length) await importSources(paths)
}

const pending = new Set<string>()
/** Generate thumbnail, filmstrip and waveform once per asset (cached in mediaCache). */
export async function ensureMediaInfo(a: Asset): Promise<void> {
  if (pending.has(a.id) || mediaCache.get()[a.id]) return
  pending.add(a.id)
  const set = (patch: object): void => mediaCache.set((m) => ({ ...m, [a.id]: { ...m[a.id], ...patch } }))
  try {
    if (a.kind === 'image') {
      set({ thumb: mediaUrl(a.path) })
      return
    }
    if (a.kind === 'video') {
      const count = Math.max(1, Math.min(40, Math.ceil(a.duration / 2)))
      const strip = await window.api.thumbnails(a.path, a.duration, count, 64)
      set({ filmstrip: strip ?? undefined, filmCount: count, thumb: strip ?? undefined })
    }
    if (a.hasAudio) set({ waveform: await window.api.waveform(a.path, WAVE_RATE) })
    else set({})
  } catch (e) {
    console.warn('media info failed', a.path, e)
    set({})
  } finally {
    pending.delete(a.id)
  }
}

export function addAssetToTimeline(assetId: string, opts: { start?: number; trackId?: string } = {}): string | null {
  let id: string | null = null
  commit((p) => {
    const clip = ops.addMediaClip(p, ops.getAsset(p, assetId), opts)
    id = clip.id
  })
  if (id) setUi({ selection: [id] })
  return id
}

// ---------- overlays ----------

export function addTextClip(presetId = 'title', text?: string): string {
  const preset = TEXT_PRESETS[presetId] ?? TEXT_PRESETS.title
  let id = ''
  commit((p) => {
    const c = ops.addGenericClip(p, 'text', { name: 'Text', text: text ?? preset.text, style: defaultTextStyle(preset.style), animIn: { type: 'fade', duration: 0.4 } }, { start: playhead(), duration: 4 })
    c.transform.y = preset.y ?? 0.5
    id = c.id
  })
  setUi({ selection: [id] })
  return id
}

const SHAPE_DIMS: Partial<Record<ShapeKind, { width: number; height: number }>> = {
  line: { width: 600, height: 12 },
  arrow: { width: 420, height: 90 },
  ellipse: { width: 320, height: 320 },
  star: { width: 320, height: 320 },
  triangle: { width: 320, height: 280 }
}
export const shapeFor = (kind: ShapeKind): ShapeProps => defaultShape({ kind, ...SHAPE_DIMS[kind], fill: kind === 'line' || kind === 'arrow' ? '#ffffff' : '#7c5cff' })

export function addShapeClip(kind: ShapeKind): string {
  let id = ''
  commit((p) => {
    const c = ops.addGenericClip(p, 'shape', { name: kind, shape: shapeFor(kind) }, { start: playhead(), duration: 4 })
    id = c.id
  })
  setUi({ selection: [id] })
  return id
}

export function addComponentClip(name: string, props: Record<string, unknown> = {}): string {
  const def = COMPONENTS[name]
  if (!def) throw new Error(`Unknown component "${name}"`)
  let id = ''
  commit((p) => {
    const c = ops.addGenericClip(p, 'component', { name: def.label, component: name, props: { ...componentDefaults(name), ...props } }, { start: playhead(), duration: def.defaultDuration })
    id = c.id
  })
  setUi({ selection: [id] })
  return id
}

// ---------- clip edits ----------

export function applyAnimation(ids: string[], type: AnimationType | null, which: 'in' | 'out' = 'in', duration = 0.5): void {
  if (!ids.length) return toast('Select a clip first')
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      const anim = type ? { type, duration: Math.min(duration, c.duration / 2) } : null
      if (which === 'in') c.animIn = anim
      else c.animOut = anim
    }
  })
}

export function applyLook(ids: string[], look: string): void {
  if (!ids.length) return toast('Select a clip first')
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      if (c.type === 'audio') continue
      c.filters = { ...(LOOKS[look] ?? {}) }
    }
  })
}

/** Split selected clips under the playhead, or every clip under it when nothing is selected. */
export function splitAtPlayhead(): void {
  const t = playhead()
  const p = projectState.get()
  const sel = uiState.get().selection
  const locked = new Set(p.tracks.filter((tr) => tr.locked).map((tr) => tr.id))
  const under = p.clips.filter((c) => !locked.has(c.trackId) && c.start + ops.MIN_CLIP < t && ops.clipEnd(c) - ops.MIN_CLIP > t)
  const targets = sel.length ? under.filter((c) => sel.includes(c.id)) : under
  if (!targets.length) return toast('Nothing to split under the playhead')
  const rights: string[] = []
  commit((d) => {
    for (const c of targets) rights.push(ops.splitClip(d, c.id, t)[1])
  })
  setUi({ selection: rights })
}

export function deleteSelection(ripple = false): void {
  const ids = uiState.get().selection
  if (!ids.length) return
  commit((p) => ops.deleteClips(p, ids, ripple))
  setUi({ selection: [] })
}

export function duplicateSelection(): void {
  const ids = uiState.get().selection
  if (!ids.length) return
  const copies: string[] = []
  commit((p) => {
    for (const id of ids) copies.push(ops.duplicateClip(p, id).id)
  })
  setUi({ selection: copies })
}

let clipboard: Clip[] = []
export function copySelection(): void {
  clipboard = structuredClone(selectedClips())
  if (clipboard.length) toast(`Copied ${clipboard.length} clip${clipboard.length > 1 ? 's' : ''}`)
}
export function pasteAtPlayhead(): void {
  if (!clipboard.length) return
  const t0 = Math.min(...clipboard.map((c) => c.start))
  const ids: string[] = []
  commit((p) => {
    for (const src of clipboard) {
      const c: Clip = { ...structuredClone(src), id: uid('c'), start: playhead() + (src.start - t0) }
      if (!p.tracks.some((t) => t.id === c.trackId) || !ops.isFree(p, c.trackId, c.start, ops.clipEnd(c))) c.trackId = ops.pickTrack(p, c.type, c.start, c.duration).id
      p.clips.push(c)
      ids.push(c.id)
    }
  })
  setUi({ selection: ids })
}

export function nudgeSelection(dt: number): void {
  const ids = uiState.get().selection
  if (!ids.length) return
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      c.start = Math.max(0, ops.round(c.start + dt))
    }
  }, `nudge:${ids.join(',')}`)
}

// ---------- project files ----------

export function newProjectAction(): void {
  if (uiState.get().dirty && !confirm('Discard unsaved changes and start a new project?')) return
  loadProject({ app: 'cutwise', project: newProject(), transcripts: {} }, null)
  mediaCache.set({})
}

export async function openProjectAction(): Promise<void> {
  if (uiState.get().dirty && !confirm('Discard unsaved changes and open another project?')) return
  const res = await window.api.openProjectDialog()
  if (!res) return
  loadProject(res.data, res.path)
  mediaCache.set({})
  for (const a of res.data.project.assets) void ensureMediaInfo(a)
}

export async function saveProjectAction(saveAs = false): Promise<void> {
  let path = uiState.get().projectPath
  if (!path || saveAs) path = await window.api.saveProjectDialog(projectState.get().name)
  if (!path) return
  await window.api.writeProject(path, projectFile())
  setUi({ projectPath: path, dirty: false })
  toast(`Saved ${basename(path)}`)
}

export const componentNames = (): string[] => Object.keys(COMPONENTS)
