// UI-level actions shared by panels, the timeline, keyboard shortcuts and AI tools.
import type { AnimationType, Asset, Clip, ShapeKind, ShapeProps } from '../../shared/types.ts'
import { ACCENT, LOOKS, SHAPE_NAMES, TEXT_PRESETS, defaultShape, defaultTextStyle, newProject, uid } from '../../shared/defaults.ts'
import * as ops from '../../shared/ops.ts'
import { mediaUrl, type ImportedSource } from '../../shared/api.ts'
import { COMPONENTS, componentDefaults } from './engine/components.ts'
import { fileExists, retryFailed } from './engine/media-pool.ts'
import { WAVE_RATE, ask, commit, loadProject, mediaCache, projectFile, projectState, seek, selectedClips, setBusy, setUi, timeState, toast, uiState } from './store.ts'

const basename = (p: string): string => p.split(/[\\/]/).pop() ?? p
const playhead = (): number => timeState.get().t

export function selectClip(id: string | null, additive = false): void {
  if (!id) return setUi({ selection: [] })
  const sel = uiState.get().selection
  if (additive) setUi({ selection: sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id] })
  else setUi({ selection: [id] })
}

// ---------- media ----------

const toAsset = (path: string, r: ImportedSource, probe: NonNullable<ImportedSource['probe']>): Asset => ({
  id: uid('a'),
  name: basename(path),
  path,
  proxyPath: r.proxyPath ?? null,
  kind: probe.kind,
  duration: probe.duration,
  width: probe.width,
  height: probe.height,
  fps: probe.fps,
  hasAudio: probe.hasAudio
})

/** Import files/URLs, register assets, and start thumbnail/waveform generation. Returns new asset ids. */
export async function importSources(sources: string[]): Promise<{ ids: string[]; errors: string[] }> {
  setBusy('import', 'Importing…')
  const results = await window.api.importSources(sources).finally(() => setBusy('import', null))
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
    assets.push(toAsset(r.path, r, r.probe))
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

/** Import the files dropped on the window. */
export async function importDropped(files: FileList): Promise<string[]> {
  const paths = [...files].map((f) => window.api.getPathForFile(f)).filter(Boolean)
  if (!paths.length) return []
  setUi({ leftTab: 'media' })
  return (await importSources(paths)).ids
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

/** Load previews for all media of the project, and mark the files that are gone. */
export async function checkMedia(): Promise<Asset[]> {
  const { assets } = projectState.get()
  const there = await Promise.all(assets.map((a) => fileExists(a.path)))
  const gone = assets.filter((_, i) => !there[i])
  mediaCache.set((m) => {
    const next = { ...m }
    assets.forEach((a, i) => {
      if (!there[i]) next[a.id] = { missing: true }
      else if (m[a.id]?.missing) delete next[a.id]
    })
    return next
  })
  retryFailed()
  for (const a of assets) void ensureMediaInfo(a)
  return gone
}

/** For a project that was just opened. */
export async function loadMedia(): Promise<void> {
  const gone = await checkMedia()
  if (!gone.length) return
  setUi({ leftTab: 'media' })
  toast(gone.length > 1 ? `${gone.length} media files were not found. Click one in Media to find it.` : `${gone[0].name} was not found. Click it in Media to find it.`, 'error')
}

/**
 * Ask where the file of an asset is now, and take other missing files from the same folder along.
 * Clips keep their cuts and effects.
 */
export async function findMedia(asset: Asset): Promise<void> {
  const [path] = await window.api.openMediaDialog()
  if (!path) return
  const dir = path.slice(0, -basename(path).length)
  const old = [asset]
  for (const a of projectState.get().assets) if (a.id !== asset.id && mediaCache.get()[a.id]?.missing && (await fileExists(dir + basename(a.path)))) old.push(a)
  setBusy('import', 'Importing…')
  const files = await window.api.importSources(old.map((a, i) => (i ? dir + basename(a.path) : path))).finally(() => setBusy('import', null))
  commit((p) => {
    files.forEach((r, i) => {
      const was = old[i]
      const clips = p.clips.filter((c) => c.assetId === was.id)
      const end = Math.max(0, ...clips.filter(ops.hasTime).map((c) => ops.timelineToSource(c, ops.clipEnd(c))))
      if (!r.path || !r.probe || r.probe.kind !== was.kind || end > r.probe.duration + 0.1) {
        if (i) return // only came along; it stays marked as missing
        throw new Error(`${basename(path)} ${r.error ? `could not be read: ${r.error}` : `does not fit the clips of ${was.name}. They need ${was.kind === 'image' ? 'an image' : `${was.kind} of at least ${Math.ceil(end)} s`}.`}`)
      }
      const have = p.assets.find((a) => a.path === r.path)
      if (have?.id === was.id) return // it is back where it was
      const now = have ?? toAsset(r.path, r, r.probe)
      for (const c of clips) c.assetId = now.id
      p.assets.splice(p.assets.findIndex((a) => a.id === was.id), 1, ...(have ? [] : [now]))
    })
  })
  await checkMedia()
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
export const shapeFor = (kind: ShapeKind): ShapeProps => defaultShape({ kind, ...SHAPE_DIMS[kind], fill: kind === 'line' || kind === 'arrow' ? '#ffffff' : ACCENT })

export function addShapeClip(kind: ShapeKind): string {
  let id = ''
  commit((p) => {
    const c = ops.addGenericClip(p, 'shape', { name: SHAPE_NAMES[kind], shape: shapeFor(kind) }, { start: playhead(), duration: 4 })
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

/** Move the playhead by whole frames, staying inside the project. */
export function stepFrames(n: number): void {
  const p = projectState.get()
  seek(Math.min(ops.projectDuration(p), (Math.round(playhead() * p.fps) + n) / p.fps))
}

/** Select the clip that starts before or after the selected one (or the playhead) and go to it. */
export function stepClip(dir: 1 | -1): void {
  const p = projectState.get()
  const lane = new Map(p.tracks.map((t, i) => [t.id, i]))
  const all = [...p.clips].sort((a, b) => a.start - b.start || lane.get(a.trackId)! - lane.get(b.trackId)!)
  const at = all.findIndex((c) => c.id === uiState.get().selection[0])
  const t = playhead()
  const next = at >= 0 ? all[at + dir] : dir > 0 ? (all.find((c) => c.start >= t) ?? all.at(-1)) : (all.findLast((c) => c.start <= t) ?? all[0])
  if (!next) return
  setUi({ selection: [next.id] })
  seek(next.start)
}

/** The clips among `ids` that are not on a locked track; says so when none is left. */
export function editable(ids: string[]): string[] {
  const p = projectState.get()
  const locked = new Set(p.tracks.filter((t) => t.locked).map((t) => t.id))
  const free = p.clips.filter((c) => ids.includes(c.id) && !locked.has(c.trackId)).map((c) => c.id)
  if (ids.length && !free.length) toast(ids.length > 1 ? 'Those clips are on locked tracks' : 'That clip is on a locked track')
  return free
}
const withPicture = (ids: string[]): string[] => projectState.get().clips.filter((c) => ids.includes(c.id) && c.type !== 'audio').map((c) => c.id)

export function applyAnimation(sel: string[], type: AnimationType | null, which: 'in' | 'out' = 'in', duration = 0.5): void {
  if (!withPicture(sel).length) return toast('Select a clip with a picture or text first')
  const ids = editable(withPicture(sel))
  if (!ids.length) return
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      const anim = type ? { type, duration: Math.min(duration, c.duration / 2) } : null
      if (which === 'in') c.animIn = anim
      else c.animOut = anim
    }
  })
}

export function applyLook(sel: string[], look: string): void {
  if (!withPicture(sel).length) return toast('Select a clip with a picture or text first')
  const ids = editable(withPicture(sel))
  if (!ids.length) return
  commit((p) => {
    for (const id of ids) ops.getClip(p, id).filters = { ...(LOOKS[look] ?? {}) }
  })
}

/** Unlocked clips under the playhead with room on both sides: the selected ones, else all of them. */
function cuttable(): Clip[] {
  const t = playhead()
  const p = projectState.get()
  const sel = uiState.get().selection
  const locked = new Set(p.tracks.filter((tr) => tr.locked).map((tr) => tr.id))
  const under = p.clips.filter((c) => !locked.has(c.trackId) && c.start + ops.MIN_CLIP < t && ops.clipEnd(c) - ops.MIN_CLIP > t)
  const picked = under.filter((c) => sel.includes(c.id))
  return picked.length ? picked : under
}

/** Split selected clips under the playhead, or every clip under it when none of them is selected. */
export function splitAtPlayhead(): void {
  const t = playhead()
  const targets = cuttable()
  if (!targets.length) return toast('Nothing to split under the playhead')
  const rights: string[] = []
  commit((d) => {
    for (const c of targets) rights.push(ops.splitClip(d, c.id, t)[1])
  })
  setUi({ selection: rights })
}

/** Move the start or end of the clips under the playhead to it. */
export function trimToPlayhead(edge: 'start' | 'end'): void {
  const t = playhead()
  const targets = cuttable()
  if (!targets.length) return toast('Nothing to trim under the playhead')
  commit((p) => {
    for (const c of targets) ops.trimClip(p, c.id, edge === 'start' ? t : undefined, edge === 'end' ? t : undefined)
  })
}

export function deleteSelection(ripple = false): void {
  const ids = editable(uiState.get().selection)
  if (!ids.length) return
  commit((p) => ops.deleteClips(p, ids, ripple))
  setUi({ selection: [] })
}

export function duplicateSelection(): void {
  const ids = editable(uiState.get().selection)
  if (!ids.length) return
  const copies: string[] = []
  commit((p) => {
    const clips = ids.map((id) => ops.getClip(p, id))
    // several clips are copied as a group, after the last one
    const span = Math.max(...clips.map(ops.clipEnd)) - Math.min(...clips.map((c) => c.start))
    for (const c of clips) copies.push(ops.duplicateClip(p, c.id, c.start + span).id)
  })
  setUi({ selection: copies })
}

// clips keep the media they use, so they can be pasted into another project
let clipboard: { clips: Clip[]; assets: Asset[] } = { clips: [], assets: [] }
export function copySelection(): void {
  const clips = structuredClone(selectedClips())
  if (!clips.length) return
  clipboard = { clips, assets: projectState.get().assets.filter((a) => clips.some((c) => c.assetId === a.id)) }
  toast(`Copied ${clips.length} clip${clips.length > 1 ? 's' : ''}`)
}
export function pasteAtPlayhead(): void {
  const { clips, assets } = clipboard
  if (!clips.length) return toast('Copy a clip first')
  const t0 = Math.min(...clips.map((c) => c.start))
  const ids: string[] = []
  const added: Asset[] = []
  commit((p) => {
    const assetId = new Map<string, string>()
    for (const a of assets) {
      const have = p.assets.find((x) => x.id === a.id || x.path === a.path)
      if (!have) added.push(a)
      assetId.set(a.id, (have ?? a).id)
    }
    p.assets.push(...structuredClone(added))
    for (const src of clips) {
      const c: Clip = { ...structuredClone(src), id: uid('c'), start: ops.round(playhead() + (src.start - t0)) }
      if (c.assetId) c.assetId = assetId.get(c.assetId)
      const track = p.tracks.find((t) => t.id === c.trackId)
      if (!track || track.locked || !ops.isFree(p, c.trackId, c.start, ops.clipEnd(c))) c.trackId = ops.pickTrack(p, c.type, c.start, c.duration).id
      p.clips.push(c)
      ids.push(c.id)
    }
  })
  for (const a of added) void ensureMediaInfo(a)
  setUi({ selection: ids })
}

export function nudgeSelection(by: number): void {
  const ids = editable(uiState.get().selection)
  if (!ids.length) return
  commit((p) => {
    const clips = ids.map((id) => ops.getClip(p, id))
    // stop at the neighbours instead of sliding over them
    let dt = Math.max(by, -Math.min(...clips.map((c) => c.start)))
    for (const c of clips)
      for (const o of p.clips) {
        if (o.trackId !== c.trackId || ids.includes(o.id)) continue
        const after = o.start - ops.clipEnd(c)
        const before = ops.clipEnd(o) - c.start
        if (by > 0 && after > -1e-6) dt = Math.min(dt, Math.max(0, after))
        if (by < 0 && before < 1e-6) dt = Math.max(dt, Math.min(0, before))
      }
    for (const c of clips) c.start = ops.round(c.start + dt)
  }, `nudge:${ids.join(',')}`)
}

// ---------- project files ----------

const discardChanges = async (next: string): Promise<boolean> =>
  !uiState.get().dirty || (await ask({ title: 'Discard unsaved changes?', body: `“${projectState.get().name}” has edits that are not saved. ${next} drops them.`, action: 'Discard changes', danger: true })) === true

export async function newProjectAction(): Promise<void> {
  if (!(await discardChanges('Starting a new project'))) return
  loadProject({ app: 'cutwise', project: newProject(), transcripts: {} }, null)
  mediaCache.set({})
}

export async function openProjectAction(): Promise<void> {
  if (!(await discardChanges('Opening another project'))) return
  const res = await window.api.openProjectDialog()
  if (!res) return
  loadProject(res.data, res.path)
  mediaCache.set({})
  await loadMedia()
}

export async function saveProjectAction(saveAs = false): Promise<void> {
  let path = uiState.get().projectPath
  if (!path || saveAs) path = await window.api.saveProjectDialog(projectState.get().name)
  if (!path) return
  const saved = projectFile()
  await window.api.writeProject(path, saved)
  // edits made while the file was being written are still unsaved
  setUi({ projectPath: path, dirty: projectState.get() !== saved.project })
  toast(`Saved ${basename(path)}`)
}

export const componentNames = (): string[] => Object.keys(COMPONENTS)
