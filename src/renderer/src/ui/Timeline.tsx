// Timeline: the editing toolbar, ruler, tracks and clips.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as RDragEvent, MouseEvent as RMouseEvent, PointerEvent as RPointerEvent, ReactNode, RefObject } from 'react'
import { CopyPlus, Delete, Eye, EyeOff, FileQuestionMark, Flag, Lock, LockOpen, Magnet, Maximize2, Plus, Redo2, Snowflake, SquareSplitHorizontal, Trash2, Undo2, Volume2, VolumeX, ZoomIn, ZoomOut } from 'lucide-react'
import type { Clip, Marker, Project, Track } from '../../../shared/types.ts'
import { clamp } from '../../../shared/anim.ts'
import * as ops from '../../../shared/ops.ts'
import { WAVE_RATE, ask, attempt, beginGesture, commit, endGesture, historyState, mediaCache, projectState, redo, seek, setUi, slice, timeState, uiState, undo } from '../store.ts'
import {
  addAssetToTimeline,
  addComponentClip,
  applyAnimation,
  copySelection,
  deleteSelection,
  duplicateSelection,
  importDropped,
  pasteAtPlayhead,
  selectClip,
  splitAtPlayhead,
  trimToPlayhead
} from '../actions.ts'
import { IconButton, Slider, TrimEnd, TrimStart, openMenu, type MenuItem } from './common.tsx'
import { editText } from './Inspector.tsx'
import './timeline.css'

const HEADER_W = 140
const LANE_PAD = 8 // left of time 0, so the playhead shows whole there
const LANE_X = HEADER_W + LANE_PAD
const RULER_H = 26
const SNAP_PX = 8
const EDGE_PX = 36 // holding a drag this close to an edge scrolls
const MIN_ZOOM = 5
const MAX_ZOOM = 600
const LOG_SPAN = Math.log(MAX_ZOOM / MIN_ZOOM)
const CHUNK = 256
const DND_TYPES = ['application/x-cutwise-asset', 'application/x-cutwise-component', 'Files']

type DragMode = 'move' | 'trim-l' | 'trim-r'
interface Row {
  track: Track
  top: number
  h: number
}

/** Visible lane window (px) so clip canvases only draw what is on screen. */
const viewState = slice({ left: 0, width: 1200 })

const fmt = (t: number): string => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`

function rulerLabel(t: number, step: number): string {
  const m = Math.floor(t / 60 + 1e-9)
  const s = Math.max(0, t - m * 60)
  return `${m}:${step < 1 ? s.toFixed(1).padStart(4, '0') : String(Math.round(s)).padStart(2, '0')}`
}

// [major step seconds, minor divisions]
const STEPS: [number, number][] = [
  [0.1, 2],
  [0.2, 4],
  [0.5, 5],
  [1, 5],
  [2, 4],
  [5, 5],
  [10, 5],
  [15, 3],
  [30, 6],
  [60, 6],
  [120, 4],
  [300, 5],
  [600, 5],
  [1800, 6],
  [3600, 6]
]
const pickStep = (zoom: number): [number, number] => STEPS.find(([m]) => m * zoom >= 72) ?? STEPS[STEPS.length - 1]

function snapTargets(p: Project, exclude: string[]): number[] {
  const out = [0, timeState.get().t, ...p.markers.map((m) => m.time)]
  for (const c of p.clips) if (!exclude.includes(c.id)) out.push(c.start, ops.clipEnd(c))
  return out
}

/** Smallest shift that lands one of `edges` on a target, within `thr` seconds. */
function bestSnap(edges: number[], targets: number[], thr: number): { delta: number; at: number } | null {
  let best: { delta: number; at: number } | null = null
  for (const e of edges)
    for (const t of targets) {
      const d = t - e
      if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: t }
    }
  return best
}

/** Tracks that only hold text, graphics or captions need less height than footage. */
function rowHeight(track: Track, clips: Clip[]): number {
  if (track.kind === 'audio') return 48
  const on = clips.filter((c) => c.trackId === track.id)
  return on.length && !on.some((c) => c.type === 'video' || c.type === 'image') ? 34 : 68
}

function clipLabel(c: Clip): string {
  if (c.type === 'text') return (c.text ?? '').split('\n')[0] || c.name
  if (c.type === 'captions') return c.captions?.segments[0]?.text ?? c.name
  return c.name
}

// ---------- canvases ----------

const imgCache = new Map<string, HTMLImageElement>()
function cachedImage(src: string): HTMLImageElement {
  let img = imgCache.get(src)
  if (!img) {
    const inUse = new Set(Object.values(mediaCache.get()).map((m) => m.filmstrip))
    for (const k of imgCache.keys()) if (!inUse.has(k)) imgCache.delete(k)
    img = new Image()
    img.src = src
    imgCache.set(src, img)
  }
  return img
}

function useImage(src: string): HTMLImageElement | null {
  const img = cachedImage(src)
  const [, force] = useState(0)
  useEffect(() => {
    if (img.complete) return
    const on = (): void => force((n) => n + 1)
    img.addEventListener('load', on)
    return () => img.removeEventListener('load', on)
  }, [img])
  return img.complete && img.naturalWidth > 0 ? img : null
}

/** Visible [a, b) px span inside a clip, in steps of CHUNK so scrolling rarely forces a redraw. */
function useVisibleSpan(clipLeft: number, clipWidth: number): [number, number] {
  const a = viewState.use((v) => clamp(Math.floor((v.left - CHUNK - clipLeft) / CHUNK) * CHUNK, 0, clipWidth))
  const b = viewState.use((v) => clamp(Math.ceil((v.left + v.width + CHUNK - clipLeft) / CHUNK) * CHUNK, 0, clipWidth))
  return [a, Math.max(a, b)]
}

function prepCanvas(cv: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D {
  const dpr = window.devicePixelRatio || 1
  cv.width = Math.max(1, Math.round(w * dpr))
  cv.height = Math.max(1, Math.round(h * dpr))
  const ctx = cv.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return ctx
}

interface StripProps {
  zoom: number
  clipStart: number
  clipWidth: number
  srcIn: number
  speed: number
  height: number
}

function Filmstrip({ src, count, assetDuration, freeze, ...s }: StripProps & { src: string; count: number; assetDuration: number; freeze: boolean }): ReactNode {
  const img = useImage(src)
  const ref = useRef<HTMLCanvasElement>(null)
  const [a, b] = useVisibleSpan(s.clipStart * s.zoom, s.clipWidth)
  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv || !img) return
    const ctx = prepCanvas(cv, b - a, s.height)
    const n = Math.max(1, count)
    const fw = img.naturalWidth / n
    const fh = img.naturalHeight
    const tileW = Math.max(8, (fw * s.height) / fh)
    for (let i = Math.floor(a / tileW); i * tileW < b; i++) {
      const local = (i * tileW + tileW / 2) / s.zoom
      const at = freeze ? s.srcIn : s.srcIn + local * s.speed
      const k = Math.min(n - 1, Math.max(0, Math.floor((at / Math.max(0.001, assetDuration)) * n)))
      ctx.drawImage(img, k * fw, 0, fw, fh, i * tileW - a, 0, tileW, s.height)
    }
  }, [img, a, b, count, assetDuration, freeze, s.height, s.srcIn, s.speed, s.zoom])
  if (!img || b <= a) return null
  return <canvas ref={ref} className="tl-film" style={{ left: a, width: b - a, height: s.height }} />
}

function Waveform({ peaks, volume, ...s }: StripProps & { peaks: number[]; volume: number }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const [a, b] = useVisibleSpan(s.clipStart * s.zoom, s.clipWidth)
  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv) return
    const w = b - a
    const ctx = prepCanvas(cv, w, s.height)
    ctx.fillStyle = 'rgba(255,255,255,0.72)'
    const gain = Math.min(1.6, Math.max(0.15, volume))
    const mid = s.height / 2
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor((s.srcIn + ((a + x) / s.zoom) * s.speed) * WAVE_RATE)
      const i1 = Math.max(i0 + 1, Math.ceil((s.srcIn + ((a + x + 1) / s.zoom) * s.speed) * WAVE_RATE))
      let m = 0
      for (let i = Math.max(0, i0); i < i1 && i < peaks.length; i++) if (peaks[i] > m) m = peaks[i]
      const bh = Math.max(1, Math.min(s.height, m * gain * s.height))
      ctx.fillRect(x, mid - bh / 2, 1, bh)
    }
  }, [a, b, peaks, volume, s.height, s.srcIn, s.speed, s.zoom])
  if (b <= a) return null
  return <canvas ref={ref} className="tl-wave" style={{ left: a, width: b - a, height: s.height }} />
}

// ---------- clip ----------

const LABEL_H = 16
const WAVE_H = 14

interface ClipItemProps {
  clip: Clip
  zoom: number
  top: number
  height: number
  dim: boolean
  locked: boolean
  onDown: (e: RPointerEvent<HTMLElement>, clip: Clip, mode: DragMode) => void
  onMenu: (e: RMouseEvent, clip: Clip) => void
}

const ClipItem = memo(function ClipItem({ clip, zoom, top, height, dim, locked, onDown, onMenu }: ClipItemProps): ReactNode {
  const asset = projectState.use((p) => (clip.assetId ? p.assets.find((a) => a.id === clip.assetId) : undefined))
  const media = mediaCache.use((m) => (clip.assetId ? m[clip.assetId] : undefined))
  const selected = uiState.use((u) => u.selection.includes(clip.id))
  const flashing = uiState.use((u) => u.flash.includes(clip.id))
  // one pixel less than its time, so cuts between touching clips show
  const width = Math.max(3, clip.duration * zoom - 1)
  const speed = clip.speed ?? 1
  const audible = !!asset?.hasAudio && !!media?.waveform && (clip.type === 'audio' || (clip.type === 'video' && !clip.muted))
  const waveH = !audible ? 0 : clip.type === 'audio' ? height - LABEL_H : WAVE_H
  const strip = { zoom, clipStart: clip.start, clipWidth: width, srcIn: clip.srcIn ?? 0, speed }
  const keys = useMemo(() => [...new Set(Object.values(clip.keyframes ?? {}).flatMap((k) => k.map((x) => x.t)))], [clip.keyframes])
  const animW = (d: number): number => Math.min(width / 2, d * zoom)
  const time = `${fmt(clip.start)} – ${fmt(ops.clipEnd(clip))}`
  const cls = ['tl-clip', `t-${clip.type}`, media?.missing && 'missing', selected && 'sel', flashing && 'flash', dim && 'dim', locked && 'locked'].filter(Boolean).join(' ')
  return (
    <div
      id={`clip-${clip.id}`}
      role="option"
      aria-selected={selected}
      aria-label={`${clip.type}: ${clipLabel(clip)}, ${time}`}
      className={cls}
      style={{ left: clip.start * zoom, width, top, height }}
      title={`${clip.name}\n${time} (${clip.duration.toFixed(2)} s)${media?.missing ? '\nThe file was not found' : ''}`}
      onPointerDown={(e) => onDown(e, clip, 'move')}
      onDoubleClick={() => clip.type === 'text' && editText(clip.id)}
      onContextMenu={(e) => onMenu(e, clip)}
    >
      {clip.type === 'video' && media?.filmstrip && asset && (
        <Filmstrip {...strip} src={media.filmstrip} count={media.filmCount ?? 1} assetDuration={asset.duration} freeze={!!clip.freeze} height={height - LABEL_H - waveH} />
      )}
      {clip.type === 'image' && media?.thumb && <div className="tl-imgstrip" style={{ backgroundImage: `url("${media.thumb}")` }} />}
      {audible && <Waveform {...strip} peaks={media!.waveform!} volume={clip.volume ?? 1} height={waveH} />}
      {clip.animIn && <div className="tl-anim in" style={{ width: animW(clip.animIn.duration) }} />}
      {clip.animOut && <div className="tl-anim out" style={{ width: animW(clip.animOut.duration) }} />}
      <div className="tl-label">
        {media?.missing && <FileQuestionMark size={12} />}
        {clip.muted && ops.hasTime(clip) && <VolumeX size={12} />}
        {clip.freeze && <Snowflake size={12} />}
        {Math.abs(speed - 1) > 1e-3 && <b>{Number(speed.toFixed(2))}×</b>}
        {/* a narrower clip would show a sliver of the first letter */}
        {width > 33 && <span>{clipLabel(clip)}</span>}
      </div>
      {keys.map((t) => (
        <i key={t} className="tl-key" style={{ left: t * zoom }} />
      ))}
      {!locked && width > 14 && (
        <>
          <div className="tl-trim l" onPointerDown={(e) => onDown(e, clip, 'trim-l')} />
          <div className="tl-trim r" onPointerDown={(e) => onDown(e, clip, 'trim-r')} />
        </>
      )}
    </div>
  )
})

// ---------- ruler and playhead ----------

const at = (x: number): { transform: string } => ({ transform: `translateX(${x}px)` })

function PlayheadHandle({ zoom }: { zoom: number }): ReactNode {
  const x = timeState.use((s) => s.t) * zoom
  return (
    <div className="tl-playhead" style={at(x)}>
      <i />
    </div>
  )
}

function PlayheadLine({ zoom, scrollRef }: { zoom: number; scrollRef: RefObject<HTMLDivElement | null> }): ReactNode {
  const t = timeState.use((s) => s.t)
  const x = t * zoom
  const playing = timeState.use((s) => s.playing)
  // Keep it in view: page along while playing, and follow keys, markers and the AI. Zooming alone does not scroll here.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const w = el.clientWidth - LANE_X
    const end = el.scrollLeft + w + (playing ? -30 : 1)
    if (x < el.scrollLeft - 1 || x > end) el.scrollLeft = Math.max(0, x - w * (playing ? 0.15 : 0.5))
  }, [t, playing, scrollRef])
  return <div className="tl-ph-line" style={at(LANE_X + x)} />
}

const removeMarker = (id: string): void => commit((p) => void (p.markers = p.markers.filter((m) => m.id !== id)))

function MarkerFlag({ marker: m, zoom }: { marker: Marker; zoom: number }): ReactNode {
  return (
    <button
      type="button"
      className="tl-marker"
      style={{ left: m.time * zoom, background: m.color }}
      aria-label={`Marker ${m.label} at ${fmt(m.time)}`}
      title={`${m.label || 'Marker'}, ${fmt(m.time)}\nRight-click to delete`}
      onPointerDown={(e) => e.stopPropagation()} // the ruler would start scrubbing
      onClick={() => seek(m.time)}
      onContextMenu={(e) =>
        openMenu(e, [
          { label: 'Go to marker', run: () => seek(m.time) },
          { label: 'Delete marker', danger: true, run: () => removeMarker(m.id) }
        ])
      }
    >
      {m.label}
    </button>
  )
}

function Ruler({ zoom, width, markers, onDown }: { zoom: number; width: number; markers: Marker[]; onDown: (e: RPointerEvent<HTMLElement>) => void }): ReactNode {
  const view = viewState.use()
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv) return
    const w = Math.max(1, view.width)
    const ctx = prepCanvas(cv, w, RULER_H)
    const [major, div] = pickStep(zoom)
    const minor = major / div
    ctx.font = '11px "Segoe UI Variable Text", "Segoe UI", sans-serif'
    ctx.textBaseline = 'top'
    ctx.lineWidth = 1
    for (let i = Math.max(0, Math.floor(view.left / zoom / minor)); i * minor * zoom <= view.left + w; i++) {
      const t = i * minor
      const x = Math.round(t * zoom - view.left) + 0.5
      const isMajor = i % div === 0
      ctx.strokeStyle = isMajor ? '#4a4a52' : '#333338'
      ctx.beginPath()
      ctx.moveTo(x, isMajor ? RULER_H - 12 : RULER_H - 5)
      ctx.lineTo(x, RULER_H)
      ctx.stroke()
      if (isMajor) {
        ctx.fillStyle = '#8f8f98'
        ctx.fillText(rulerLabel(t, major), x + 4, 5)
      }
    }
  }, [view, zoom])
  return (
    <div className="tl-ruler" style={{ width }} onPointerDown={onDown}>
      <canvas ref={ref} style={{ left: view.left, width: view.width, height: RULER_H }} />
      {markers.map((m) => (
        <MarkerFlag key={m.id} marker={m} zoom={zoom} />
      ))}
      <PlayheadHandle zoom={zoom} />
    </div>
  )
}

// ---------- tracks ----------

async function deleteTrack(track: Track): Promise<void> {
  const n = projectState.get().clips.filter((c) => c.trackId === track.id).length
  if (n && !(await ask({ title: `Delete “${track.name}”?`, body: `The ${n === 1 ? 'clip' : `${n} clips`} on it will be deleted too. You can undo this.`, action: 'Delete track', danger: true }))) return
  commit((p) => ops.removeTrack(p, track.id))
}

function TrackHeader({ track }: { track: Track }): ReactNode {
  const [renaming, setRenaming] = useState(false)
  const cancelled = useRef(false)
  const set = (patch: Partial<Track>): void => commit((p) => void Object.assign(ops.getTrack(p, track.id), patch))
  const finish = (value: string): void => {
    const v = value.trim()
    if (!cancelled.current && v && v !== track.name) set({ name: v })
    cancelled.current = false
    setRenaming(false)
  }
  const onMenu = (e: RMouseEvent): void =>
    openMenu(e, [
      { label: 'Rename', run: () => setRenaming(true) },
      { label: 'Close gaps', disabled: track.locked, run: () => commit((p) => ops.closeGaps(p, track.id)) },
      'sep',
      { label: 'Delete track', danger: true, run: () => deleteTrack(track) }
    ])
  const off = track.kind === 'visual' ? track.hidden : track.muted
  return (
    <div className="tl-head" onContextMenu={onMenu}>
      {renaming ? (
        <input
          className="input tl-rename"
          autoFocus
          aria-label="Track name"
          autoComplete="off"
          spellCheck={false}
          defaultValue={track.name}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => finish(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') cancelled.current = true
            if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
          }}
        />
      ) : (
        <button type="button" className="tl-head-name" aria-haspopup="menu" title={`${track.name}: rename, close gaps, delete`} onClick={onMenu}>
          {track.name}
        </button>
      )}
      {track.kind === 'visual' ? (
        <IconButton icon={off ? EyeOff : Eye} size={14} className="small" label={off ? 'Show track' : 'Hide track'} aria-pressed={off} onClick={() => set({ hidden: !off })} />
      ) : (
        <IconButton icon={off ? VolumeX : Volume2} size={14} className="small" label={off ? 'Unmute track' : 'Mute track'} aria-pressed={off} onClick={() => set({ muted: !off })} />
      )}
      <IconButton icon={track.locked ? Lock : LockOpen} size={14} className="small" label={track.locked ? 'Unlock track' : 'Lock track'} aria-pressed={track.locked} onClick={() => set({ locked: !track.locked })} />
    </div>
  )
}

// ---------- toolbar ----------

function Tools({ zoom, onZoom, onFit }: { zoom: number; onZoom: (z: number) => void; onFit: () => void }): ReactNode {
  const { canUndo, canRedo } = historyState.use()
  const none = uiState.use((u) => u.selection.length === 0)
  const snap = uiState.use((u) => u.snap)
  return (
    <div className="tl-tools" role="toolbar" aria-label="Edit">
      <IconButton icon={Undo2} label="Undo" shortcut="Ctrl+Z" disabled={!canUndo} onClick={() => undo()} />
      <IconButton icon={Redo2} label="Redo" shortcut="Ctrl+Y" disabled={!canRedo} onClick={() => redo()} />
      <span className="tl-sep" />
      <IconButton icon={SquareSplitHorizontal} label="Split" shortcut="S" onClick={() => attempt(splitAtPlayhead)} />
      <IconButton icon={TrimStart} label="Trim start to playhead" shortcut="Q" onClick={() => attempt(() => trimToPlayhead('start'))} />
      <IconButton icon={TrimEnd} label="Trim end to playhead" shortcut="W" onClick={() => attempt(() => trimToPlayhead('end'))} />
      <IconButton icon={Trash2} label="Delete" shortcut="Del" disabled={none} onClick={() => attempt(() => deleteSelection())} />
      <IconButton icon={Delete} label="Delete and close the gap" shortcut="Shift+Del" disabled={none} onClick={() => attempt(() => deleteSelection(true))} />
      <IconButton icon={CopyPlus} label="Duplicate" shortcut="Ctrl+D" disabled={none} onClick={() => attempt(duplicateSelection)} />
      <span className="tl-sep" />
      <IconButton icon={Flag} label="Add marker" shortcut="M" onClick={() => commit((p) => void ops.addMarker(p, timeState.get().t))} />
      <span className="grow" />
      <IconButton icon={Magnet} label="Snapping" shortcut="N" aria-pressed={snap} onClick={() => setUi({ snap: !snap })} />
      <span className="tl-sep" />
      <IconButton icon={ZoomOut} label="Zoom out" shortcut="Ctrl+wheel" onClick={() => onZoom(zoom / 1.4)} />
      <Slider
        className="tl-zoom"
        aria-label="Timeline zoom"
        min={0}
        max={1000}
        value={Math.round((Math.log(zoom / MIN_ZOOM) / LOG_SPAN) * 1000)}
        onChange={(e) => onZoom(MIN_ZOOM * Math.exp((Number(e.target.value) / 1000) * LOG_SPAN))}
      />
      <IconButton icon={ZoomIn} label="Zoom in" shortcut="Ctrl+wheel" onClick={() => onZoom(zoom * 1.4)} />
      <IconButton icon={Maximize2} size={14} label="Fit project in view" onClick={onFit} />
    </div>
  )
}

const addTrackMenu = (e: RMouseEvent): void =>
  openMenu(e, [
    { label: 'Add video track', run: () => commit((p) => void ops.addTrack(p, 'visual')) },
    { label: 'Add audio track', run: () => commit((p) => void ops.addTrack(p, 'audio')) }
  ])

// ---------- timeline ----------

export default function Timeline(): ReactNode {
  const tracks = projectState.use((p) => p.tracks)
  const clips = projectState.use((p) => p.clips)
  const markers = projectState.use((p) => p.markers)
  const zoom = uiState.use((u) => u.zoom)
  const active = uiState.use((u) => u.selection[0])
  // Clips out of sight are not in the page, so long projects stay quick. In steps of CHUNK, like the canvases.
  const near = viewState.use((v) => Math.floor(v.left / CHUNK) - 1) * CHUNK
  const far = viewState.use((v) => Math.ceil((v.left + v.width) / CHUNK) + 1) * CHUNK
  const scrollRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 1000, h: 240 })
  const [guide, setGuide] = useState<number | null>(null)
  const [dropHint, setDropHint] = useState<{ time: number; trackId: string | null } | null>(null)
  // rows keep their height while a clip is dragged across them
  const [frozen, setFrozen] = useState<Map<string, number> | null>(null)
  const pendingScroll = useRef<number | null>(null)

  const duration = useMemo(() => ops.projectDuration(projectState.get()), [clips])
  const laneW = duration * zoom + Math.max(30 * zoom, box.w - LANE_X)
  const rows = useMemo<Row[]>(() => {
    let top = 0
    return tracks.map((track) => {
      const h = frozen?.get(track.id) ?? rowHeight(track, clips)
      const r = { track, top, h }
      top += h
      return r
    })
  }, [tracks, clips, frozen])
  const totalH = rows.reduce((s, r) => s + r.h, 0)
  const rowById = useMemo(() => new Map(rows.map((r) => [r.track.id, r])), [rows])
  const liveRows = useRef(rows)
  liveRows.current = rows

  const updateView = useCallback(() => {
    const el = scrollRef.current
    if (el) viewState.set({ left: el.scrollLeft - LANE_PAD, width: Math.max(1, el.clientWidth - HEADER_W) })
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    const onScroll = (): void => {
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0
          updateView()
        })
    }
    const ro = new ResizeObserver(() => {
      setBox({ w: el.clientWidth, h: el.clientHeight })
      updateView()
    })
    ro.observe(el)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(raf)
    }
  }, [updateView])

  const geo = useMemo(
    () => ({
      timeAt(clientX: number): number {
        const el = scrollRef.current
        if (!el) return 0
        return Math.max(0, (clientX - el.getBoundingClientRect().left - LANE_X + el.scrollLeft) / uiState.get().zoom)
      },
      trackAt(clientY: number): Track | null {
        const el = scrollRef.current
        if (!el) return null
        const y = clientY - el.getBoundingClientRect().top + el.scrollTop - RULER_H
        return liveRows.current.find((r) => y >= r.top && y < r.top + r.h)?.track ?? null
      },
      /** Follow the pointer until it is released; held near the left or right edge, it scrolls. */
      follow(e: RPointerEvent<HTMLElement>, onMove: (e: { clientX: number; clientY: number }) => void, onEnd: (moved: boolean) => void): void {
        const el = scrollRef.current
        if (!el) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const r = el.getBoundingClientRect()
        const { clientX: x0, clientY: y0 } = e
        let last = { clientX: x0, clientY: y0 }
        let moved = false
        let raf = 0
        const scroll = (): void => {
          raf = requestAnimationFrame(scroll)
          const by = Math.max(0, last.clientX - (r.right - EDGE_PX)) + Math.min(0, last.clientX - (r.left + HEADER_W + EDGE_PX))
          const from = el.scrollLeft
          el.scrollLeft += clamp(by, -EDGE_PX, EDGE_PX) / 3
          if (el.scrollLeft !== from) onMove(last)
        }
        const move = (ev: PointerEvent): void => {
          last = ev
          if (!moved) {
            if (Math.abs(ev.clientX - x0) < 3 && Math.abs(ev.clientY - y0) < 3) return
            moved = true
            raf = requestAnimationFrame(scroll)
          }
          onMove(ev)
        }
        const end = (): void => {
          cancelAnimationFrame(raf)
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', end)
          window.removeEventListener('pointercancel', end)
          onEnd(moved)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', end)
        window.addEventListener('pointercancel', end)
      }
    }),
    []
  )

  // ---- zoom ----
  /** Zoom and scroll together, so the clips are laid out once. */
  const zoomTo = useCallback((z: number, scrollLeft: number) => {
    pendingScroll.current = scrollLeft
    viewState.set((v) => ({ ...v, left: scrollLeft - LANE_PAD }))
    setUi({ zoom: z })
  }, [])

  /** Zoom, keeping what is under the pointer (or the playhead when it is on screen) in place. */
  const zoomAround = useCallback((z: number, clientX?: number) => {
    const el = scrollRef.current
    const nz = clamp(z, MIN_ZOOM, MAX_ZOOM)
    const oz = uiState.get().zoom
    if (!el || Math.abs(nz - oz) < 1e-6) return
    const w = el.clientWidth - LANE_X
    const ph = timeState.get().t * oz - el.scrollLeft
    const ax = clientX !== undefined ? Math.max(0, clientX - el.getBoundingClientRect().left - LANE_X) : ph >= 0 && ph <= w ? ph : w / 2
    zoomTo(nz, Math.max(0, ((el.scrollLeft + ax) / oz) * nz - ax))
  }, [zoomTo])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && pendingScroll.current !== null) {
      el.scrollLeft = pendingScroll.current
      pendingScroll.current = null
    }
    updateView()
  }, [zoom, updateView])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        zoomAround(uiState.get().zoom * Math.exp(-e.deltaY * 0.0015), e.clientX)
      } else if (!e.shiftKey && !e.deltaX && el.scrollHeight <= el.clientHeight) {
        // nothing to scroll up or down, so the wheel moves through time
        e.preventDefault()
        el.scrollLeft += e.deltaY
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAround])

  const fit = (): void => {
    const el = scrollRef.current
    if (!el) return
    el.scrollLeft = 0
    zoomTo(clamp((el.clientWidth - HEADER_W - 40) / Math.max(1, duration), MIN_ZOOM, MAX_ZOOM), 0)
  }

  // ---- scrubbing (ruler, empty lanes) ----
  const scrub = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const el = scrollRef.current
      if (e.button !== 0 || !el || e.clientX < el.getBoundingClientRect().left + HEADER_W) return
      const { left, right } = el.getBoundingClientRect()
      const go = (at: { clientX: number }): void => seek(geo.timeAt(clamp(at.clientX, left + HEADER_W, right)))
      go(e)
      geo.follow(e, go, () => {})
    },
    [geo]
  )
  const onLaneDown = (e: RPointerEvent<HTMLElement>): void => {
    if (e.button === 0) setUi({ selection: [] })
    scrub(e)
  }

  // ---- clip drag (move / trim) ----
  const onClipDown = useCallback(
    (e: RPointerEvent<HTMLElement>, clip: Clip, mode: DragMode) => {
      if (e.button !== 0) return
      e.stopPropagation()
      const p = projectState.get()
      const before = uiState.get().selection
      const additive = e.shiftKey || e.ctrlKey || e.metaKey
      if (additive || !before.includes(clip.id)) selectClip(clip.id, additive)
      const sel = uiState.get().selection
      const locked = new Set(p.tracks.filter((t) => t.locked).map((t) => t.id))
      if (!sel.includes(clip.id) || locked.has(clip.trackId)) return
      // the clips as they are now: every step of the drag starts from these, so nothing adds up or gets lost
      const orig = p.clips.filter((c) => (mode === 'move' ? sel.includes(c.id) : c === clip) && !locked.has(c.trackId))
      const ids = orig.map((c) => c.id)
      const start = Math.min(...orig.map((c) => c.start))
      const end = Math.max(...orig.map(ops.clipEnd))
      const t0 = geo.timeAt(e.clientX)
      const heights = new Map(liveRows.current.map((r) => [r.track.id, r.h]))

      const move = (dt: number, over: Track | null): void => {
        const lane = orig.length === 1 && over && !over.locked && over.kind === ops.trackKindFor(clip.type) ? over.id : undefined
        commit((d) => {
          for (const c of orig) ops.moveClip(d, c.id, c.start + dt, lane)
        })
      }
      const trim = (dt: number): void => {
        const others = projectState.get().clips.filter((c) => c.trackId === clip.trackId && c.id !== clip.id)
        commit((d) => {
          d.clips[d.clips.findIndex((c) => c.id === clip.id)] = structuredClone(clip)
          if (mode === 'trim-l') {
            const wall = Math.max(0, ...others.map(ops.clipEnd).filter((t) => t <= start + 1e-6))
            ops.trimClip(d, clip.id, Math.min(Math.max(start + dt, wall), end - ops.MIN_CLIP))
          } else {
            const wall = Math.min(Infinity, ...others.map((c) => c.start).filter((t) => t >= end - 1e-6))
            ops.trimClip(d, clip.id, undefined, Math.max(Math.min(end + dt, wall), start + ops.MIN_CLIP))
          }
        })
      }
      geo.follow(
        e,
        (to) => {
          beginGesture()
          setFrozen((f) => f ?? heights)
          let dt = geo.timeAt(to.clientX) - t0
          if (mode === 'move') dt = Math.max(dt, -start)
          const edges = mode === 'move' ? [start + dt, end + dt] : mode === 'trim-l' ? [start + dt] : [end + dt]
          const snap = uiState.get().snap ? bestSnap(edges, snapTargets(projectState.get(), ids), SNAP_PX / uiState.get().zoom) : null
          if (snap) dt += snap.delta
          try {
            if (mode === 'move') move(Math.max(dt, -start), geo.trackAt(to.clientY))
            else trim(dt)
          } catch {
            // too short to be a clip: keep the last valid state
          }
          const now = projectState.get().clips.filter((c) => ids.includes(c.id))
          // footage may run out before the edge gets there
          setGuide(snap && now.some((c) => Math.abs(c.start - snap.at) < 0.002 || Math.abs(ops.clipEnd(c) - snap.at) < 0.002) ? snap.at : null)
        },
        (moved) => {
          setGuide(null)
          setFrozen(null)
          if (!moved) {
            if (!additive && before.length > 1) selectClip(clip.id)
            return
          }
          // clips dropped onto occupied space hop to the nearest free track of the same kind
          if (mode === 'move') attempt(() => commit((d) => ids.forEach((id) => ops.settleClip(d, id, ids))))
          endGesture()
        }
      )
    },
    [geo]
  )

  // ---- context menus ----
  const onClipMenu = useCallback((e: RMouseEvent, clip: Clip) => {
    e.stopPropagation()
    if (!uiState.get().selection.includes(clip.id)) selectClip(clip.id)
    const ids = uiState.get().selection
    const p = projectState.get()
    const copy: MenuItem = { label: 'Copy', kbd: 'Ctrl+C', run: copySelection }
    if (p.tracks.find((tr) => tr.id === clip.trackId)?.locked) return openMenu(e, [copy])
    const t = timeState.get().t
    const inside = t > clip.start + ops.MIN_CLIP && t < ops.clipEnd(clip) - ops.MIN_CLIP
    const hasAudio = p.assets.find((a) => a.id === clip.assetId)?.hasAudio
    const picture: MenuItem[] = [
      'sep',
      { label: 'Fade in', run: () => applyAnimation(ids, 'fade', 'in') },
      { label: 'Fade out', run: () => applyAnimation(ids, 'fade', 'out') },
      {
        label: 'Remove animations',
        disabled: !clip.animIn && !clip.animOut,
        run: () => {
          beginGesture()
          applyAnimation(ids, null, 'in')
          applyAnimation(ids, null, 'out')
          endGesture()
        }
      }
    ]
    const video: MenuItem[] = [
      'sep',
      { label: 'Detach audio', disabled: !hasAudio || !!clip.muted, run: () => commit((d) => void ops.detachAudio(d, clip.id)) },
      { label: 'Freeze frame for 2 s', disabled: !inside, run: () => commit((d) => void ops.freezeFrame(d, clip.id, t, 2)) }
    ]
    openMenu(e, [
      { label: 'Split', kbd: 'S', disabled: !inside, run: splitAtPlayhead },
      { label: 'Trim start to playhead', kbd: 'Q', disabled: !inside, run: () => trimToPlayhead('start') },
      { label: 'Trim end to playhead', kbd: 'W', disabled: !inside, run: () => trimToPlayhead('end') },
      'sep',
      copy,
      { label: 'Duplicate', kbd: 'Ctrl+D', run: duplicateSelection },
      ...(clip.type === 'audio' ? [] : picture),
      ...(clip.type === 'video' ? video : []),
      'sep',
      { label: 'Delete', kbd: 'Del', danger: true, run: () => deleteSelection() },
      { label: 'Delete and close the gap', kbd: 'Shift+Del', danger: true, run: () => deleteSelection(true) }
    ])
  }, [])

  const onLaneMenu = (e: RMouseEvent, track: Track): void => {
    const time = geo.timeAt(e.clientX)
    openMenu(e, [
      {
        label: 'Paste here',
        kbd: 'Ctrl+V',
        run: () => {
          seek(time)
          pasteAtPlayhead()
        }
      },
      { label: 'Close gaps on this track', disabled: track.locked, run: () => commit((p) => ops.closeGaps(p, track.id)) }
    ])
  }

  // ---- drag and drop ----
  const dropTime = (clientX: number): number => {
    const time = geo.timeAt(clientX)
    const s = uiState.get().snap ? bestSnap([time], snapTargets(projectState.get(), []), SNAP_PX / uiState.get().zoom) : null
    return ops.round(Math.max(0, time + (s?.delta ?? 0)))
  }

  const placeAsset = (assetId: string, start: number, track: Track | null): string | null => {
    const p = projectState.get()
    const a = ops.getAsset(p, assetId)
    const end = start + (a.kind === 'image' ? 5 : a.duration)
    const here = track && track.kind === ops.trackKindFor(a.kind) && !track.locked && ops.isFree(p, track.id, start, end)
    return addAssetToTimeline(assetId, { start, trackId: here ? track.id : undefined })
  }

  const placeComponent = (name: string, start: number, track: Track | null): void => {
    beginGesture() // add + move is one undo step
    try {
      const id = addComponentClip(name)
      commit((p) => {
        const c = ops.getClip(p, id)
        const here = track && track.kind === 'visual' && !track.locked && ops.isFree(p, track.id, start, start + c.duration, [id])
        ops.moveClip(p, id, start, here ? track.id : undefined)
        ops.settleClip(p, id)
      })
    } finally {
      endGesture()
    }
  }

  const accepts = (e: RDragEvent): boolean => e.dataTransfer.types.some((t) => DND_TYPES.includes(t))
  const onDragOver = (e: RDragEvent<HTMLDivElement>): void => {
    if (!accepts(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    const time = dropTime(e.clientX)
    const trackId = geo.trackAt(e.clientY)?.id ?? null
    setDropHint((h) => (h && h.time === time && h.trackId === trackId ? h : { time, trackId }))
  }
  const onDrop = (e: RDragEvent<HTMLDivElement>): void => {
    if (!accepts(e)) return
    e.preventDefault()
    setDropHint(null)
    const time = dropTime(e.clientX)
    const track = geo.trackAt(e.clientY)
    const assetId = e.dataTransfer.getData('application/x-cutwise-asset')
    const component = e.dataTransfer.getData('application/x-cutwise-component')
    const { files } = e.dataTransfer
    attempt(async () => {
      if (assetId) placeAsset(assetId, time, track)
      else if (component) placeComponent(component, time, track)
      else {
        let cursor = time
        for (const id of await importDropped(files)) {
          const placed = placeAsset(id, cursor, track)
          const clip = projectState.get().clips.find((c) => c.id === placed)
          if (clip) cursor = ops.clipEnd(clip)
        }
      }
    })
  }

  return (
    <div className="tl">
      <Tools zoom={zoom} onZoom={zoomAround} onFit={fit} />
      <div
        className="tl-scroll"
        ref={scrollRef}
        onDragOver={onDragOver}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropHint(null)}
        onDrop={onDrop}
      >
        <div className="tl-inner" style={{ width: LANE_X + laneW }}>
          <div className="tl-ruler-row">
            <div className="tl-corner">
              <button type="button" className="btn ghost small" aria-haspopup="menu" title="Add a track" onClick={addTrackMenu}>
                <Plus size={14} /> Track
              </button>
            </div>
            <Ruler zoom={zoom} width={laneW} markers={markers} onDown={scrub} />
          </div>

          {rows.map(({ track, h }) => (
            <div key={track.id} className={`tl-row${track.locked ? ' locked' : ''}${dropHint?.trackId === track.id ? ' drop' : ''}`} style={{ height: h }}>
              <TrackHeader track={track} />
              <div className="tl-lane" style={{ width: LANE_PAD + laneW }} onPointerDown={onLaneDown} onContextMenu={(e) => onLaneMenu(e, track)} />
            </div>
          ))}
          <div className="tl-rest" style={{ height: Math.max(24, box.h - RULER_H - totalH) }} onPointerDown={onLaneDown}>
            <div className="tl-head" />
          </div>

          <div
            className="tl-clips"
            style={{ left: LANE_X, top: RULER_H, width: laneW, height: totalH }}
            role="listbox"
            aria-label="Clips"
            aria-multiselectable
            aria-activedescendant={active && `clip-${active}`}
            tabIndex={0}
            onContextMenu={(e) => {
              // the menu key, while the list has focus
              const clip = clips.find((c) => c.id === active)
              if (clip) onClipMenu(e, clip)
            }}
          >
            {clips.map((c) => {
              const row = rowById.get(c.trackId)
              if (c.id !== active && (c.start * zoom > far || ops.clipEnd(c) * zoom < near)) return null
              return row && <ClipItem key={c.id} clip={c} zoom={zoom} top={row.top + 2} height={row.h - 5} dim={row.track.hidden || row.track.muted} locked={row.track.locked} onDown={onClipDown} onMenu={onClipMenu} />
            })}
          </div>
          {clips.length === 0 && (
            <p className="tl-empty" style={{ left: LANE_X + 12, top: RULER_H, height: rows[0]?.h }}>
              Drag media here
            </p>
          )}

          {markers.map((m) => (
            <div key={m.id} className="tl-marker-line" style={{ left: LANE_X + m.time * zoom, borderLeftColor: m.color }} />
          ))}
          {guide !== null && <div className="tl-guide" style={at(LANE_X + guide * zoom)} />}
          {dropHint && <div className="tl-guide drop" style={at(LANE_X + dropHint.time * zoom)} />}
          <PlayheadLine zoom={zoom} scrollRef={scrollRef} />
        </div>
      </div>
    </div>
  )
}
