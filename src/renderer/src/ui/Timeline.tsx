import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as RDragEvent, MouseEvent as RMouseEvent, PointerEvent as RPointerEvent, RefObject } from 'react'
import {
  ArrowLeftToLine,
  AudioLines,
  Captions,
  Copy,
  Eye,
  EyeOff,
  Film,
  Flag,
  Image as ImageIcon,
  Lock,
  LockOpen,
  Magnet,
  Maximize2,
  Music,
  Plus,
  Scissors,
  Shapes,
  Snowflake,
  Sparkles,
  Trash2,
  Type,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Asset, Clip, ClipType, Marker, Project, Track } from '../../../shared/types.ts'
import * as ops from '../../../shared/ops.ts'
import { WAVE_RATE, beginGesture, commit, endGesture, mediaCache, projectState, seek, setUi, slice, timeState, toast, uiState } from '../store.ts'
import type { MediaInfo } from '../store.ts'
import {
  addAssetToTimeline,
  addComponentClip,
  applyAnimation,
  copySelection,
  deleteSelection,
  duplicateSelection,
  importSources,
  pasteAtPlayhead,
  selectClip,
  splitAtPlayhead
} from '../actions.ts'
import './timeline.css'

const HEADER_W = 150
const RULER_H = 26
const ROW_H = { visual: 58, audio: 50 } as const
const SNAP_PX = 8
const MIN_ZOOM = 5
const MAX_ZOOM = 600
const LOG_SPAN = Math.log(MAX_ZOOM / MIN_ZOOM)
const CHUNK = 256
const DND_TYPES = ['application/x-cutwise-asset', 'application/x-cutwise-component', 'Files']

type DragMode = 'move' | 'trim-l' | 'trim-r'
type MenuItem = { label: string; kbd?: string; disabled?: boolean; danger?: boolean; run: () => void } | 'sep'
interface MenuState {
  x: number
  y: number
  items: MenuItem[]
}
interface DragState {
  mode: DragMode
  ids: string[]
  anchor: string
  x0: number
  y0: number
  orig: Map<string, { start: number; end: number; trackId: string }>
  moved: boolean
  deferSelect: boolean
}
interface Row {
  track: Track
  top: number
  h: number
}

/** Visible lane window (px) so clip canvases only draw what is on screen. */
const viewState = slice({ left: 0, width: 1200 })

const clampZoom = (z: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
function safe(fn: () => void): void {
  try {
    fn()
  } catch (e) {
    toast(errText(e), 'error')
  }
}

function fmtTime(t: number, fps: number): string {
  const v = Math.max(0, t)
  const m = Math.floor(v / 60)
  const s = Math.floor(v - m * 60)
  const f = Math.max(0, Math.min(Math.round(fps) - 1, Math.floor((v - Math.floor(v)) * fps + 1e-6)))
  return `${m}:${String(s).padStart(2, '0')}.${String(f).padStart(2, '0')}`
}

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

const TYPE_ICON: Record<ClipType, LucideIcon> = {
  video: Film,
  audio: AudioLines,
  image: ImageIcon,
  text: Type,
  shape: Shapes,
  component: Sparkles,
  captions: Captions
}

function clipLabel(c: Clip): string {
  if (c.type === 'text') return (c.text ?? '').split('\n')[0] || c.name
  if (c.type === 'captions') return `CC  ${c.captions?.segments[0]?.text ?? ''}`
  return c.name
}

// ---------- canvases ----------

const imgCache = new Map<string, HTMLImageElement>()
function cachedImage(src: string): HTMLImageElement {
  let img = imgCache.get(src)
  if (!img) {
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

/** Visible [a, b) px span inside a clip, snapped to CHUNK so scrolling rarely forces a redraw. */
function useVisibleSpan(clipLeft: number, clipWidth: number): [number, number] {
  const view = viewState.use()
  const a = Math.max(0, Math.floor((view.left - CHUNK - clipLeft) / CHUNK) * CHUNK)
  const b = Math.min(clipWidth, Math.ceil((view.left + view.width + CHUNK - clipLeft) / CHUNK) * CHUNK)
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

function Filmstrip({ src, count, assetDuration, freeze, ...s }: StripProps & { src: string; count: number; assetDuration: number; freeze: boolean }) {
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

function Waveform({ peaks, volume, top, ...s }: StripProps & { peaks: number[]; volume: number; top: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [a, b] = useVisibleSpan(s.clipStart * s.zoom, s.clipWidth)
  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv) return
    const w = b - a
    const ctx = prepCanvas(cv, w, s.height)
    ctx.fillStyle = 'rgba(255,255,255,0.8)'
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
  return <canvas ref={ref} className="tl-wave" style={{ left: a, top, width: b - a, height: s.height }} />
}

// ---------- clip ----------

interface ClipItemProps {
  clip: Clip
  asset?: Asset
  media?: MediaInfo
  zoom: number
  top: number
  height: number
  selected: boolean
  flashing: boolean
  dim: boolean
  locked: boolean
  onDown: (e: RPointerEvent<HTMLElement>, clip: Clip, mode: DragMode) => void
  onMenu: (e: RMouseEvent, clip: Clip) => void
}

const ClipItem = memo(function ClipItem({ clip, asset, media, zoom, top, height, selected, flashing, dim, locked, onDown, onMenu }: ClipItemProps) {
  const width = Math.max(3, clip.duration * zoom)
  const speed = clip.speed ?? 1
  const srcIn = clip.srcIn ?? 0
  const audible = !!asset?.hasAudio && !!media?.waveform && (clip.type === 'audio' || (clip.type === 'video' && !clip.muted))
  const waveTop = clip.type === 'audio' ? 16 : height - 14
  const waveH = height - waveTop
  const filmH = audible ? waveTop : height
  const hasKf = !!clip.keyframes && Object.values(clip.keyframes).some((k) => !!k && k.length > 0)
  const animW = (d: number): number => Math.max(6, Math.min(width / 2, d * zoom))
  const Icon = TYPE_ICON[clip.type]
  const strip = { zoom, clipStart: clip.start, clipWidth: width, srcIn, speed }
  const cls = ['tl-clip', `t-${clip.type}`, selected && 'sel', flashing && 'flash', dim && 'dim', locked && 'locked'].filter(Boolean).join(' ')
  const tip = `${clip.name}\n${clip.start.toFixed(2)}s → ${ops.clipEnd(clip).toFixed(2)}s (${clip.duration.toFixed(2)}s)`
  return (
    <div className={cls} style={{ left: clip.start * zoom, width, top, height }} title={tip} onPointerDown={(e) => onDown(e, clip, 'move')} onContextMenu={(e) => onMenu(e, clip)}>
      {clip.type === 'video' && media?.filmstrip && asset && (
        <Filmstrip {...strip} src={media.filmstrip} count={media.filmCount ?? 1} assetDuration={asset.duration} freeze={!!clip.freeze} height={filmH} />
      )}
      {clip.type === 'image' && media?.thumb && <div className="tl-imgstrip" style={{ backgroundImage: `url("${media.thumb}")` }} />}
      {audible && <Waveform {...strip} peaks={media!.waveform!} volume={clip.volume ?? 1} top={waveTop} height={waveH} />}
      {clip.animIn && <div className="tl-anim in" style={{ width: animW(clip.animIn.duration) }} />}
      {clip.animOut && <div className="tl-anim out" style={{ width: animW(clip.animOut.duration) }} />}
      <div className="tl-label">
        <Icon size={11} className="tl-label-icon" />
        <span className="txt">{clipLabel(clip)}</span>
        {Math.abs(speed - 1) > 1e-3 && <span className="tl-badge">{Number(speed.toFixed(2))}×</span>}
        {clip.freeze && <Snowflake size={11} className="tl-label-icon" />}
        {clip.muted && (clip.type === 'video' || clip.type === 'audio') && <VolumeX size={11} className="tl-label-icon" />}
        {hasKf && <span className="tl-badge kf">◆</span>}
      </div>
      {!locked && (
        <>
          <div
            className="tl-trim l"
            onPointerDown={(e) => {
              e.stopPropagation()
              onDown(e, clip, 'trim-l')
            }}
          />
          <div
            className="tl-trim r"
            onPointerDown={(e) => {
              e.stopPropagation()
              onDown(e, clip, 'trim-r')
            }}
          />
        </>
      )}
    </div>
  )
})

// ---------- small pieces ----------

function TimeReadout({ fps, duration }: { fps: number; duration: number }) {
  const { t } = timeState.use()
  return (
    <span className="tl-time">
      <b>{fmtTime(t, fps)}</b> / {fmtTime(duration, fps)}
    </span>
  )
}

function PlayheadHandle({ zoom }: { zoom: number }) {
  const { t } = timeState.use()
  return <div className="tl-ph-handle" style={{ left: t * zoom }} />
}

function PlayheadLine({ zoom, scrollRef }: { zoom: number; scrollRef: RefObject<HTMLDivElement | null> }) {
  const { t, playing } = timeState.use()
  const x = t * zoom
  useEffect(() => {
    const el = scrollRef.current
    if (!playing || !el) return
    const w = el.clientWidth - HEADER_W
    if (x < el.scrollLeft || x > el.scrollLeft + w - 30) el.scrollLeft = Math.max(0, x - w * 0.15)
  }, [x, playing, scrollRef])
  return <div className="tl-ph-line" style={{ left: HEADER_W + x }} />
}

function Ruler({ zoom, width, markers, onDown }: { zoom: number; width: number; markers: Marker[]; onDown: (e: RPointerEvent<HTMLDivElement>) => void }) {
  const view = viewState.use()
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const cv = ref.current
    if (!cv) return
    const w = Math.max(1, view.width)
    const h = RULER_H - 1
    const ctx = prepCanvas(cv, w, h)
    const [major, div] = pickStep(zoom)
    const minor = major / div
    ctx.font = '10px "Segoe UI", sans-serif'
    ctx.textBaseline = 'top'
    ctx.lineWidth = 1
    for (let i = Math.max(0, Math.floor(view.left / zoom / minor)); i * minor * zoom <= view.left + w; i++) {
      const t = i * minor
      const x = Math.round(t * zoom - view.left) + 0.5
      const isMajor = i % div === 0
      ctx.strokeStyle = isMajor ? '#59627a' : '#363d4c'
      ctx.beginPath()
      ctx.moveTo(x, isMajor ? h - 11 : h - 5)
      ctx.lineTo(x, h)
      ctx.stroke()
      if (isMajor) {
        ctx.fillStyle = '#8a91a3'
        ctx.fillText(rulerLabel(t, major), x + 4, 4)
      }
    }
  }, [view, zoom])
  return (
    <div className="tl-ruler" style={{ width }} onPointerDown={onDown}>
      <canvas ref={ref} style={{ left: view.left, width: view.width, height: RULER_H - 1 }} />
      {markers.map((m) => (
        <div
          key={m.id}
          className="tl-marker"
          style={{ left: m.time * zoom, borderLeftColor: m.color }}
          title={`${m.label || 'Marker'} · ${m.time.toFixed(2)}s (double-click to delete)`}
          onPointerDown={(e) => {
            // keep the ruler from capturing the pointer, which would swallow the double-click
            e.stopPropagation()
            if (e.button === 0) seek(m.time)
          }}
          onDoubleClick={() => commit((p) => void (p.markers = p.markers.filter((x) => x.id !== m.id)))}
        >
          <span style={{ background: m.color }}>{m.label}</span>
        </div>
      ))}
      <PlayheadHandle zoom={zoom} />
    </div>
  )
}

function ContextMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x: menu.x, y: menu.y })
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect()
    if (r) setPos({ x: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 4)) })
  }, [menu])
  useEffect(() => {
    const down = (e: PointerEvent): void => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  return (
    <div ref={ref} className="context-menu" style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {menu.items.map((it, i) =>
        it === 'sep' ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            disabled={it.disabled}
            className={it.danger ? 'danger' : undefined}
            onClick={() => {
              onClose()
              safe(it.run)
            }}
          >
            <span>{it.label}</span>
            {it.kbd && <kbd>{it.kbd}</kbd>}
          </button>
        )
      )}
    </div>
  )
}

function TrackHeader({ track, renaming, onRenameDone, onStartRename, onMenu }: { track: Track; renaming: boolean; onRenameDone: () => void; onStartRename: () => void; onMenu: (e: RMouseEvent) => void }) {
  const cancelled = useRef(false)
  const set = (patch: Partial<Track>): void => commit((p) => void Object.assign(ops.getTrack(p, track.id), patch))
  const finish = (value: string): void => {
    const v = value.trim()
    if (!cancelled.current && v && v !== track.name) commit((p) => void (ops.getTrack(p, track.id).name = v))
    cancelled.current = false
    onRenameDone()
  }
  return (
    <div className="tl-head" onContextMenu={onMenu}>
      <span className="tl-head-icon">{track.kind === 'visual' ? <Film size={13} /> : <Music size={13} />}</span>
      {renaming ? (
        <input
          className="input tl-rename"
          autoFocus
          defaultValue={track.name}
          onBlur={(e) => finish(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              cancelled.current = true
              e.currentTarget.blur()
            }
            e.stopPropagation()
          }}
        />
      ) : (
        <span className="tl-head-name" title={`${track.name} (double-click to rename)`} onDoubleClick={onStartRename}>
          {track.name}
        </span>
      )}
      {track.kind === 'visual' ? (
        <button className={`btn ghost small icon${track.hidden ? ' off' : ''}`} title={track.hidden ? 'Show track' : 'Hide track'} onClick={() => set({ hidden: !track.hidden })}>
          {track.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
        </button>
      ) : (
        <button className={`btn ghost small icon${track.muted ? ' off' : ''}`} title={track.muted ? 'Unmute track' : 'Mute track'} onClick={() => set({ muted: !track.muted })}>
          {track.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>
      )}
      <button className={`btn ghost small icon${track.locked ? ' off' : ''}`} title={track.locked ? 'Unlock track' : 'Lock track'} onClick={() => set({ locked: !track.locked })}>
        {track.locked ? <Lock size={13} /> : <LockOpen size={13} />}
      </button>
    </div>
  )
}

// ---------- timeline ----------

export default function Timeline() {
  const project = projectState.use()
  const ui = uiState.use()
  const media = mediaCache.use()
  const zoom = ui.zoom
  const scrollRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 1000, h: 240 })
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [guide, setGuide] = useState<number | null>(null)
  const [dropHint, setDropHint] = useState<{ time: number; trackId: string | null } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const pendingScroll = useRef<number | null>(null)
  const drag = useRef<DragState | null>(null)

  const duration = ops.projectDuration(project)
  const viewLaneW = Math.max(200, box.w - HEADER_W)
  const laneW = Math.max((duration + 30) * zoom, duration * zoom + viewLaneW)
  const rows = useMemo<Row[]>(() => {
    let top = 0
    return project.tracks.map((track) => {
      const r = { track, top, h: ROW_H[track.kind] }
      top += r.h
      return r
    })
  }, [project.tracks])
  const totalH = rows.reduce((s, r) => s + r.h, 0)
  const rowById = useMemo(() => new Map(rows.map((r) => [r.track.id, r])), [rows])
  const assets = useMemo(() => new Map(project.assets.map((a) => [a.id, a])), [project.assets])
  const selSet = useMemo(() => new Set(ui.selection), [ui.selection])
  const flashSet = useMemo(() => new Set(ui.flash), [ui.flash])

  const live = useRef({ project, zoom, rows })
  live.current = { project, zoom, rows }

  const updateView = useCallback(() => {
    const el = scrollRef.current
    if (el) viewState.set({ left: el.scrollLeft, width: Math.max(1, el.clientWidth - HEADER_W) })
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
        const r = el.getBoundingClientRect()
        return Math.max(0, (clientX - r.left - HEADER_W + el.scrollLeft) / live.current.zoom)
      },
      trackAt(clientY: number): Track | null {
        const el = scrollRef.current
        if (!el) return null
        const y = clientY - el.getBoundingClientRect().top + el.scrollTop - RULER_H
        return live.current.rows.find((r) => y >= r.top && y < r.top + r.h)?.track ?? null
      }
    }),
    []
  )

  // ---- zoom ----
  const zoomAround = useCallback((z: number, clientX?: number) => {
    const el = scrollRef.current
    const nz = clampZoom(z)
    const oz = live.current.zoom
    if (!el || Math.abs(nz - oz) < 1e-6) return
    const ax = clientX !== undefined ? Math.max(0, clientX - el.getBoundingClientRect().left - HEADER_W) : (el.clientWidth - HEADER_W) / 2
    pendingScroll.current = Math.max(0, ((el.scrollLeft + ax) / oz) * nz - ax)
    setUi({ zoom: nz })
  }, [])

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
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomAround(live.current.zoom * Math.exp(-e.deltaY * 0.0015), e.clientX)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAround])

  const fit = (): void => {
    const el = scrollRef.current
    if (!el) return
    pendingScroll.current = 0
    el.scrollLeft = 0
    setUi({ zoom: clampZoom((el.clientWidth - HEADER_W - 40) / Math.max(1, duration)) })
  }

  // ---- scrubbing (ruler, empty lanes) ----
  const scrub = useCallback(
    (e: RPointerEvent<HTMLDivElement>, clearSelection: boolean) => {
      const box = scrollRef.current?.getBoundingClientRect()
      if (e.button !== 0 || (box && e.clientX < box.left + HEADER_W)) return
      if (clearSelection) setUi({ selection: [] })
      const el = e.currentTarget
      el.setPointerCapture(e.pointerId)
      seek(geo.timeAt(e.clientX))
      const mv = (ev: PointerEvent): void => seek(geo.timeAt(ev.clientX))
      const up = (): void => {
        el.removeEventListener('pointermove', mv)
        el.removeEventListener('pointerup', up)
        el.removeEventListener('pointercancel', up)
      }
      el.addEventListener('pointermove', mv)
      el.addEventListener('pointerup', up)
      el.addEventListener('pointercancel', up)
    },
    [geo]
  )
  const onRulerDown = useCallback((e: RPointerEvent<HTMLDivElement>) => scrub(e, false), [scrub])

  // ---- clip drag (move / trim) ----
  const dragFns = useMemo(() => {
    const move = (e: PointerEvent): void => {
      const d = drag.current
      if (!d) return
      const dx = e.clientX - d.x0
      const dy = e.clientY - d.y0
      if (!d.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
      if (!d.moved) {
        d.moved = true
        beginGesture()
      }
      const { project: p, zoom: z } = live.current
      const snapOn = uiState.get().snap
      const targets = snapOn ? snapTargets(p, d.ids) : []
      const thr = SNAP_PX / z
      let dt = dx / z
      let hit: number | null = null
      try {
        if (d.mode === 'move') {
          const o = [...d.orig.values()]
          const gStart = Math.min(...o.map((v) => v.start))
          const gEnd = Math.max(...o.map((v) => v.end))
          dt = Math.max(dt, -gStart)
          const s = snapOn ? bestSnap([gStart + dt, gEnd + dt], targets, thr) : null
          if (s) {
            dt = Math.max(dt + s.delta, -gStart)
            hit = s.at
          }
          let toTrack: string | undefined
          if (d.ids.length === 1) {
            const from = p.tracks.find((t) => t.id === o[0].trackId)
            const over = geo.trackAt(e.clientY)
            if (over && from && over.kind === from.kind && !over.locked) toTrack = over.id
          }
          commit((draft) => {
            for (const [id, v] of d.orig) {
              const c = draft.clips.find((x) => x.id === id)
              if (!c) continue
              c.start = ops.round(v.start + dt)
              if (toTrack) c.trackId = toTrack
            }
          })
        } else {
          const v = d.orig.get(d.anchor)!
          const others = p.clips.filter((x) => x.trackId === v.trackId && x.id !== d.anchor)
          if (d.mode === 'trim-l') {
            let ns = v.start + dt
            const s = snapOn ? bestSnap([ns], targets, thr) : null
            if (s) {
              ns += s.delta
              hit = s.at
            }
            const prevEnd = Math.max(0, ...others.filter((x) => ops.clipEnd(x) <= v.start + 1e-6).map(ops.clipEnd))
            ns = Math.min(Math.max(ns, prevEnd), v.end - ops.MIN_CLIP)
            commit((draft) => ops.trimClip(draft, d.anchor, ns, undefined))
          } else {
            let ne = v.end + dt
            const s = snapOn ? bestSnap([ne], targets, thr) : null
            if (s) {
              ne += s.delta
              hit = s.at
            }
            const nextStart = Math.min(Infinity, ...others.filter((x) => x.start >= v.end - 1e-6).map((x) => x.start))
            ne = Math.max(Math.min(ne, nextStart), v.start + ops.MIN_CLIP)
            commit((draft) => ops.trimClip(draft, d.anchor, undefined, ne))
          }
        }
      } catch {
        // invalid intermediate position (e.g. trim past source bounds): keep the last valid state
      }
      setGuide(hit)
    }

    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      const d = drag.current
      drag.current = null
      setGuide(null)
      if (!d) return
      if (!d.moved) {
        if (d.deferSelect) selectClip(d.anchor)
        return
      }
      if (d.mode === 'move') {
        // clips dropped onto occupied space hop to the nearest free track of the same kind
        const p = projectState.get()
        const clash = d.ids.filter((id) => {
          const c = p.clips.find((x) => x.id === id)
          return c && !ops.isFree(p, c.trackId, c.start, ops.clipEnd(c), d.ids)
        })
        if (clash.length)
          safe(() =>
            commit((draft) => {
              for (const id of clash) {
                const c = ops.getClip(draft, id)
                const from = ops.getTrack(draft, c.trackId)
                const idx = draft.tracks.indexOf(from)
                const free = draft.tracks
                  .filter((t) => t.kind === from.kind && !t.locked && t.id !== from.id)
                  .sort((a, b) => Math.abs(draft.tracks.indexOf(a) - idx) - Math.abs(draft.tracks.indexOf(b) - idx))
                  .find((t) => ops.isFree(draft, t.id, c.start, ops.clipEnd(c), [c.id]))
                c.trackId = (free ?? ops.addTrack(draft, from.kind)).id
              }
            })
          )
      }
      endGesture()
    }
    return { move, up }
  }, [geo])

  const onClipDown = useCallback(
    (e: RPointerEvent<HTMLElement>, clip: Clip, mode: DragMode) => {
      if (e.button !== 0) return
      e.stopPropagation()
      const p = live.current.project
      const additive = e.shiftKey || e.ctrlKey || e.metaKey
      let sel = uiState.get().selection
      let deferSelect = false
      if (additive) {
        selectClip(clip.id, true)
        sel = uiState.get().selection
        if (!sel.includes(clip.id)) return
      } else if (!sel.includes(clip.id)) {
        selectClip(clip.id)
        sel = [clip.id]
      } else if (sel.length > 1) deferSelect = true
      const locked = new Set(p.tracks.filter((t) => t.locked).map((t) => t.id))
      if (locked.has(clip.trackId)) return
      const ids = (mode === 'move' ? sel : [clip.id]).filter((id) => {
        const c = p.clips.find((x) => x.id === id)
        return !!c && !locked.has(c.trackId)
      })
      const orig = new Map(
        ids.map((id) => {
          const c = p.clips.find((x) => x.id === id)!
          return [id, { start: c.start, end: ops.clipEnd(c), trackId: c.trackId }] as const
        })
      )
      drag.current = { mode, ids, anchor: clip.id, x0: e.clientX, y0: e.clientY, orig, moved: false, deferSelect }
      e.currentTarget.setPointerCapture(e.pointerId)
      window.addEventListener('pointermove', dragFns.move)
      window.addEventListener('pointerup', dragFns.up)
      window.addEventListener('pointercancel', dragFns.up)
    },
    [dragFns]
  )

  // ---- context menus ----
  const closeMenu = useCallback(() => setMenu(null), [])

  const onClipMenu = useCallback((e: RMouseEvent, clip: Clip) => {
    e.preventDefault()
    if (!uiState.get().selection.includes(clip.id)) selectClip(clip.id)
    const ids = uiState.get().selection
    const t = timeState.get().t
    const inside = t >= clip.start && t < ops.clipEnd(clip)
    const canSplit = t > clip.start + ops.MIN_CLIP && t < ops.clipEnd(clip) - ops.MIN_CLIP
    const p = projectState.get()
    const asset = clip.assetId ? p.assets.find((a) => a.id === clip.assetId) : undefined
    if (p.tracks.find((tr) => tr.id === clip.trackId)?.locked) {
      setMenu({ x: e.clientX, y: e.clientY, items: [{ label: 'Copy', kbd: 'Ctrl+C', run: copySelection }] })
      return
    }
    const items: MenuItem[] = [
      { label: 'Split at playhead', disabled: !canSplit, run: splitAtPlayhead },
      { label: 'Duplicate', kbd: 'Ctrl+D', run: duplicateSelection },
      { label: 'Copy', kbd: 'Ctrl+C', run: copySelection },
      'sep',
      { label: 'Fade in', run: () => applyAnimation(ids, 'fade', 'in') },
      { label: 'Fade out', run: () => applyAnimation(ids, 'fade', 'out') },
      {
        label: 'Remove animations',
        run: () =>
          commit((p) => {
            for (const id of ids) {
              const c = ops.getClip(p, id)
              c.animIn = null
              c.animOut = null
            }
          })
      }
    ]
    if (clip.type === 'video')
      items.push(
        'sep',
        { label: 'Detach audio', disabled: !asset?.hasAudio || !!clip.muted, run: () => commit((p) => void ops.detachAudio(p, clip.id)) },
        { label: 'Freeze frame at playhead (2s)', disabled: !inside, run: () => commit((p) => void ops.freezeFrame(p, clip.id, t, 2)) }
      )
    items.push('sep', { label: 'Delete', kbd: 'Del', danger: true, run: () => deleteSelection(false) }, { label: 'Ripple delete', danger: true, run: () => deleteSelection(true) })
    setMenu({ x: e.clientX, y: e.clientY, items })
  }, [])

  const onLaneMenu = (e: RMouseEvent, track: Track): void => {
    e.preventDefault()
    const time = geo.timeAt(e.clientX)
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: 'Paste here',
          kbd: 'Ctrl+V',
          run: () => {
            seek(time)
            pasteAtPlayhead()
          }
        },
        { label: 'Close gaps on this track', disabled: track.locked, run: () => commit((p) => ops.closeGaps(p, track.id)) }
      ]
    })
  }

  const onHeaderMenu = (e: RMouseEvent, track: Track): void => {
    e.preventDefault()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: 'Rename', run: () => setRenaming(track.id) },
        { label: 'Close gaps', disabled: track.locked, run: () => commit((p) => ops.closeGaps(p, track.id)) },
        'sep',
        {
          label: 'Delete track',
          danger: true,
          run: () => {
            const n = projectState.get().clips.filter((c) => c.trackId === track.id).length
            if (n && !confirm(`Delete track "${track.name}" and its ${n} clip${n > 1 ? 's' : ''}?`)) return
            commit((p) => ops.removeTrack(p, track.id))
          }
        }
      ]
    })
  }

  // ---- drag and drop ----
  const dropTime = (clientX: number): number => {
    let time = geo.timeAt(clientX)
    if (uiState.get().snap) {
      const s = bestSnap([time], snapTargets(projectState.get(), []), SNAP_PX / live.current.zoom)
      if (s) time += s.delta
    }
    return Math.max(0, time)
  }

  const placeAsset = (assetId: string, start: number, track: Track | null): string | null => {
    const p = projectState.get()
    const a = p.assets.find((x) => x.id === assetId)
    if (!a) return null
    const kind = a.kind === 'audio' ? 'audio' : 'visual'
    const dur = a.kind === 'image' ? 5 : a.duration
    const trackId = track && track.kind === kind && !track.locked && ops.isFree(p, track.id, start, start + dur) ? track.id : undefined
    try {
      return addAssetToTimeline(assetId, { start, trackId })
    } catch (e) {
      toast(errText(e), 'error')
      return null
    }
  }

  const placeComponent = (name: string, start: number, track: Track | null): void => {
    beginGesture() // add + move is one undo step
    safe(() => {
      const id = addComponentClip(name)
      commit((p) => {
        const c = ops.getClip(p, id)
        const onLane = track && track.kind === 'visual' && !track.locked && ops.isFree(p, track.id, start, start + c.duration, [id])
        ops.moveClip(p, id, start, onLane ? track.id : undefined)
        if (!ops.isFree(p, c.trackId, c.start, ops.clipEnd(c), [id])) c.trackId = ops.pickTrack(p, 'component', c.start, c.duration).id
      })
    })
    endGesture()
  }

  const onDragOver = (e: RDragEvent<HTMLDivElement>): void => {
    if (![...e.dataTransfer.types].some((t) => DND_TYPES.includes(t))) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    const time = dropTime(e.clientX)
    const trackId = geo.trackAt(e.clientY)?.id ?? null
    setDropHint((h) => (h && Math.abs(h.time - time) < 1e-4 && h.trackId === trackId ? h : { time, trackId }))
  }

  const onDragLeave = (e: RDragEvent<HTMLDivElement>): void => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropHint(null)
  }

  const onDrop = async (e: RDragEvent<HTMLDivElement>): Promise<void> => {
    if (![...e.dataTransfer.types].some((t) => DND_TYPES.includes(t))) return
    e.preventDefault()
    setDropHint(null)
    const time = dropTime(e.clientX)
    const track = geo.trackAt(e.clientY)
    const assetId = e.dataTransfer.getData('application/x-cutwise-asset')
    const component = e.dataTransfer.getData('application/x-cutwise-component')
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => window.api.getPathForFile(f))
      .filter(Boolean)
    if (assetId) placeAsset(assetId, time, track)
    else if (component) placeComponent(component, time, track)
    else if (paths.length) {
      const { ids } = await importSources(paths)
      let cursor = time
      for (const id of ids) {
        const clipId = placeAsset(id, cursor, track)
        const c = clipId ? projectState.get().clips.find((x) => x.id === clipId) : undefined
        if (c) cursor = ops.clipEnd(c)
      }
    }
  }

  // ---- toolbar actions ----
  const hasSel = ui.selection.length > 0
  const addTrackOf = (kind: Track['kind']): void => commit((p) => void ops.addTrack(p, kind))
  const addMarker = (): void => commit((p) => void ops.addMarker(p, timeState.get().t))

  const fillerH = Math.max(40, box.h - RULER_H - totalH)

  return (
    <div className="tl">
      <div className="tl-tools">
        <button className="btn ghost small icon" title="Split at playhead" onClick={() => safe(splitAtPlayhead)}>
          <Scissors size={15} />
        </button>
        <button className="btn ghost small icon" title="Delete (Del)" disabled={!hasSel} onClick={() => safe(() => deleteSelection(false))}>
          <Trash2 size={15} />
        </button>
        <button className="btn ghost small icon" title="Ripple delete: remove and close the gap" disabled={!hasSel} onClick={() => safe(() => deleteSelection(true))}>
          <ArrowLeftToLine size={15} />
        </button>
        <button className="btn ghost small icon" title="Duplicate (Ctrl+D)" disabled={!hasSel} onClick={() => safe(duplicateSelection)}>
          <Copy size={15} />
        </button>
        <span className="tl-sep" />
        <button className={`btn ghost small icon${ui.snap ? ' active' : ''}`} title={`Snapping ${ui.snap ? 'on' : 'off'}`} onClick={() => setUi({ snap: !ui.snap })}>
          <Magnet size={15} />
        </button>
        <button className="btn ghost small icon" title="Add marker at playhead" onClick={addMarker}>
          <Flag size={15} />
        </button>
        <span className="tl-sep" />
        <button className="btn ghost small tl-add" title="Add video track" onClick={() => addTrackOf('visual')}>
          <Plus size={13} />
          <Film size={13} />
        </button>
        <button className="btn ghost small tl-add" title="Add audio track" onClick={() => addTrackOf('audio')}>
          <Plus size={13} />
          <Music size={13} />
        </button>
        <div className="grow" />
        <TimeReadout fps={project.fps} duration={duration} />
        <span className="tl-sep" />
        <button className="btn ghost small icon" title="Zoom out (Ctrl+wheel)" onClick={() => zoomAround(zoom / 1.4)}>
          <ZoomOut size={15} />
        </button>
        <input
          className="tl-zoom"
          type="range"
          min={0}
          max={1000}
          value={Math.round((Math.log(zoom / MIN_ZOOM) / LOG_SPAN) * 1000)}
          onChange={(e) => zoomAround(MIN_ZOOM * Math.exp((Number(e.target.value) / 1000) * LOG_SPAN))}
          title="Zoom"
        />
        <button className="btn ghost small icon" title="Zoom in (Ctrl+wheel)" onClick={() => zoomAround(zoom * 1.4)}>
          <ZoomIn size={15} />
        </button>
        <button className="btn ghost small icon" title="Fit project to view" onClick={fit}>
          <Maximize2 size={14} />
        </button>
      </div>

      <div className="tl-scroll" ref={scrollRef} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={(e) => void onDrop(e)}>
        <div className="tl-inner" style={{ width: HEADER_W + laneW }}>
          <div className="tl-ruler-row">
            <div className="tl-corner">Tracks</div>
            <Ruler zoom={zoom} width={laneW} markers={project.markers} onDown={onRulerDown} />
          </div>

          {rows.map(({ track, h }) => (
            <div key={track.id} className={`tl-row k-${track.kind}${track.locked ? ' locked' : ''}${dropHint?.trackId === track.id ? ' drop' : ''}`} style={{ height: h }}>
              <TrackHeader
                track={track}
                renaming={renaming === track.id}
                onStartRename={() => setRenaming(track.id)}
                onRenameDone={() => setRenaming(null)}
                onMenu={(e) => onHeaderMenu(e, track)}
              />
              <div className="tl-lane" style={{ width: laneW }} onPointerDown={(e) => scrub(e, true)} onContextMenu={(e) => onLaneMenu(e, track)} />
            </div>
          ))}
          <div className="tl-filler" style={{ height: fillerH, width: HEADER_W + laneW }} onPointerDown={(e) => scrub(e, true)} />

          <div className="tl-clips" style={{ left: HEADER_W, top: RULER_H, width: laneW, height: totalH }}>
            {project.clips.map((c) => {
              const row = rowById.get(c.trackId)
              if (!row) return null
              return (
                <ClipItem
                  key={c.id}
                  clip={c}
                  asset={c.assetId ? assets.get(c.assetId) : undefined}
                  media={c.assetId ? media[c.assetId] : undefined}
                  zoom={zoom}
                  top={row.top + 3}
                  height={row.h - 7}
                  selected={selSet.has(c.id)}
                  flashing={flashSet.has(c.id)}
                  dim={row.track.hidden || row.track.muted}
                  locked={row.track.locked}
                  onDown={onClipDown}
                  onMenu={onClipMenu}
                />
              )
            })}
          </div>
          {project.clips.length === 0 && (
            <div className="tl-empty" style={{ left: HEADER_W + 24, top: RULER_H + Math.min(totalH, 120) / 2 }}>
              Drag media here, or ask the AI to build an edit.
            </div>
          )}

          {project.markers.map((m) => (
            <div key={m.id} className="tl-marker-line" style={{ left: HEADER_W + m.time * zoom, borderLeftColor: m.color }} />
          ))}
          {guide !== null && <div className="tl-guide" style={{ left: HEADER_W + guide * zoom }} />}
          {dropHint && <div className="tl-drop-line" style={{ left: HEADER_W + dropHint.time * zoom }} />}
          <PlayheadLine zoom={zoom} scrollRef={scrollRef} />
        </div>
      </div>
      {menu && <ContextMenu menu={menu} onClose={closeMenu} />}
    </div>
  )
}
