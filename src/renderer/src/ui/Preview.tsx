// Program monitor: renders the composition at the playhead, lets you select, move and scale
// visual clips directly on the canvas, and holds the transport controls.
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { ChevronDown, Maximize, Pause, Play, Plus, SkipBack, SkipForward, StepBack, StepForward } from 'lucide-react'
import type { Clip, Keyframe, Project } from '../../../shared/types.ts'
import { RESOLUTION_PRESETS } from '../../../shared/defaults.ts'
import { clipEnd, getClip, projectDuration, round } from '../../../shared/ops.ts'
import { propAt } from '../../../shared/anim.ts'
import { renderFrame } from '../engine/render.ts'
import { onMediaFrame, previewSource } from '../engine/media-pool.ts'
import { pictureLate, togglePlay } from '../engine/player.ts'
import { applyCase, setupFont, wrapLines } from '../engine/text.ts'
import { attempt, beginGesture, commit, endGesture, errText, projectState, seek, timeState, toast, uiState } from '../store.ts'
import { importDialog, selectClip, stepFrames } from '../actions.ts'
import { IconButton, openMenu } from './common.tsx'
import { editText } from './Inspector.tsx'

interface Box {
  cx: number
  cy: number
  w: number
  h: number
  rot: number
}

function fmtTime(t: number, fps: number): string {
  const v = Math.max(0, t)
  const f = Math.floor((v % 1) * fps + 1e-6)
  return `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, '0')}:${String(f).padStart(2, '0')}`
}

const measure = document.createElement('canvas').getContext('2d')!

/** Approximate on-canvas box of a clip in project pixels (for selection and dragging). */
function clipBox(p: Project, c: Clip, t: number): Box {
  const local = t - c.start
  let w = p.width
  let h = p.height
  if ((c.type === 'video' || c.type === 'image') && c.assetId) {
    const a = p.assets.find((x) => x.id === c.assetId)
    if (a?.width && a.height && c.fit !== 'fill') {
      // like the renderer: crop first, then fit what is left
      const cr = c.crop ?? { left: 0, top: 0, right: 0, bottom: 0 }
      const cw = a.width * Math.max(0.01, 1 - cr.left - cr.right)
      const ch = a.height * Math.max(0.01, 1 - cr.top - cr.bottom)
      const k = c.fit === 'cover' ? Math.max(p.width / cw, p.height / ch) : Math.min(p.width / cw, p.height / ch)
      w = cw * k
      h = ch * k
    }
  } else if (c.type === 'text' && c.style) {
    const s = c.style
    const pad = s.background?.padding ?? 0
    setupFont(measure, s)
    const lines = wrapLines(measure, applyCase(c.text ?? '', s), s.maxWidth * p.width)
    w = Math.max(20, ...lines.map((l) => measure.measureText(l).width)) + pad * 2
    h = Math.max(1, lines.length) * s.fontSize * s.lineHeight + pad * 1.2
  } else if (c.type === 'shape' && c.shape) {
    w = c.shape.width
    h = Math.max(c.shape.height, 8)
  } else if (c.type === 'captions' && c.captions) {
    w = p.width * (c.captions.style.maxWidth || 0.8)
    h = c.captions.style.fontSize * c.captions.style.lineHeight * 2
  }
  const scale = propAt(c, 'scale', local)
  return { cx: propAt(c, 'x', local) * p.width, cy: propAt(c, 'y', local) * p.height, w: w * scale, h: h * scale, rot: propAt(c, 'rotation', local) }
}

function toLocal(b: Box, x: number, y: number): [number, number] {
  const a = (-b.rot * Math.PI) / 180
  const dx = x - b.cx
  const dy = y - b.cy
  return [dx * Math.cos(a) - dy * Math.sin(a), dx * Math.sin(a) + dy * Math.cos(a)]
}
const inside = (b: Box, x: number, y: number): boolean => {
  const [lx, ly] = toLocal(b, x, y)
  return Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2
}
const CORNERS = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1]
] as const
const cornerAt = (b: Box, x: number, y: number, tol: number): (typeof CORNERS)[number] | undefined => {
  const [lx, ly] = toLocal(b, x, y)
  return CORNERS.find(([sx, sy]) => Math.abs(lx - (sx * b.w) / 2) <= tol && Math.abs(ly - (sy * b.h) / 2) <= tol)
}

const visibleAt = (c: Clip, t: number): boolean => t >= c.start && t < clipEnd(c)

/** Topmost clip under a point; full-canvas components only when nothing else is hit. */
function hitTest(p: Project, t: number, x: number, y: number): Clip | null {
  let fallback: Clip | null = null
  for (const tr of p.tracks) {
    if (tr.kind !== 'visual' || tr.hidden) continue
    const clips = p.clips.filter((c) => c.trackId === tr.id && visibleAt(c, t)).reverse()
    for (const c of clips) {
      if (c.type === 'component') fallback ??= c
      else if (inside(clipBox(p, c, t), x, y)) return c
    }
  }
  return fallback
}

/** The one selected clip when it shows corner handles at time t. */
function scalable(p: Project, t: number): Clip | undefined {
  const sel = uiState.get().selection
  const c = sel.length === 1 ? p.clips.find((x) => x.id === sel[0]) : undefined
  return c && c.type !== 'audio' && c.type !== 'component' && visibleAt(c, t) ? c : undefined
}

const LINE = '#5fd9d2'

/** Outline of the selected clips, with a dark edge so it shows on any footage. */
function drawSelection(ctx: CanvasRenderingContext2D, p: Project, t: number, scale: number): void {
  const sel = uiState.get().selection
  if (!sel.length) return
  const u = devicePixelRatio / scale // project units per CSS pixel
  ctx.save()
  for (const id of sel) {
    const c = p.clips.find((x) => x.id === id)
    if (!c || c.type === 'audio' || !visibleAt(c, t)) continue
    const b = clipBox(p, c, t)
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.translate(b.cx, b.cy)
    ctx.rotate((b.rot * Math.PI) / 180)
    ctx.setLineDash(c.type === 'component' ? [6 * u, 4 * u] : [])
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
    ctx.lineWidth = 3.5 * u
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h)
    ctx.strokeStyle = LINE
    ctx.lineWidth = 1.5 * u
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h)
    if (sel.length === 1 && c.type !== 'component') {
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
      ctx.lineWidth = u
      ctx.fillStyle = '#ffffff'
      for (const [sx, sy] of CORNERS) {
        ctx.beginPath()
        ctx.arc((sx * b.w) / 2, (sy * b.h) / 2, 5 * u, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()
      }
    }
  }
  ctx.restore()
}

interface Drag {
  mode: 'move' | 'scale'
  moved: boolean // false until the pointer leaves the click slop
  sx: number // client px
  sy: number
  px: number // project px
  py: number
  cx: number
  cy: number
  d0: number
  clips: Clip[] // as they were when the drag started, the grabbed one first
  center: { x: boolean; y: boolean } // snapped to the middle of the canvas
}

const shifted = (kfs: Keyframe[], by: number): Keyframe[] => kfs.map((k) => ({ ...k, v: k.v + by }))

// ---------- transport ----------

function TimeCode(): ReactNode {
  const fps = projectState.use((p) => p.fps)
  const now = timeState.use((s) => fmtTime(s.t, fps))
  const total = projectState.use((p) => fmtTime(projectDuration(p), p.fps))
  return (
    <div className="tp-time">
      <b>{now}</b> / {total}
    </div>
  )
}

function PlayButton(): ReactNode {
  const playing = timeState.use((s) => s.playing)
  return <IconButton icon={playing ? Pause : Play} size={20} className="tp-play" label={playing ? 'Pause' : 'Play'} shortcut="Space" onClick={togglePlay} />
}

const ratioName = (w: number, h: number): string => RESOLUTION_PRESETS.find((r) => r.width * h === r.height * w)?.id.split('-')[0] ?? `${w}×${h}`

function RatioButton(): ReactNode {
  const w = projectState.use((p) => p.width)
  const h = projectState.use((p) => p.height)
  return (
    <button
      type="button"
      className="btn ghost small num"
      aria-haspopup="menu"
      aria-label={`Video size: ${ratioName(w, h)}`}
      title={`Video size: ${w}×${h}`}
      onClick={(e) =>
        openMenu(
          e,
          RESOLUTION_PRESETS.map((r) => ({
            label: r.label,
            checked: r.width === w && r.height === h,
            run: () =>
              commit((p) => {
                p.width = r.width
                p.height = r.height
              })
          }))
        )
      }
    >
      {ratioName(w, h)} <ChevronDown size={14} />
    </button>
  )
}

function Transport({ onFullscreen }: { onFullscreen: () => void }): ReactNode {
  return (
    <div className="transport">
      <div className="tp-row">
        <TimeCode />
        <div className="tp-buttons">
          <IconButton icon={SkipBack} className="tp-skip" label="Go to start" shortcut="Home" onClick={() => seek(0)} />
          <IconButton icon={StepBack} label="Previous frame" shortcut="←" onClick={() => stepFrames(-1)} />
          <PlayButton />
          <IconButton icon={StepForward} label="Next frame" shortcut="→" onClick={() => stepFrames(1)} />
          <IconButton icon={SkipForward} className="tp-skip" label="Go to end" shortcut="End" onClick={() => seek(projectDuration(projectState.get()))} />
        </div>
        <div className="tp-view">
          <RatioButton />
          <IconButton icon={Maximize} label="Full screen" onClick={onFullscreen} />
        </div>
      </div>
    </div>
  )
}

// ---------- monitor ----------

export default function Preview(): ReactNode {
  const width = projectState.use((p) => p.width)
  const height = projectState.use((p) => p.height)
  const empty = projectState.use((p) => p.clips.length === 0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const redraw = useRef(() => {})
  const [size, setSize] = useState({ w: 0, h: 0 })

  // fit the canvas into the available space at the project's aspect ratio
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const fit = (): void => {
      const r = el.getBoundingClientRect()
      const margin = document.fullscreenElement === el ? 0 : 24
      const k = Math.min((r.width - margin) / width, (r.height - margin) / height)
      setSize({ w: Math.max(1, Math.floor(width * k)), h: Math.max(1, Math.floor(height * k)) })
    }
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    fit()
    return () => ro.disconnect()
  }, [width, height])

  // redraw on demand: project, playhead, selection, decoded frames, fonts
  useEffect(() => {
    let raf = 0
    let keeps = 0 // since when the last picture stays
    const draw = (): void => {
      raf = 0
      const cv = canvasRef.current
      if (!cv || !size.w) return
      const bw = Math.round(size.w * devicePixelRatio)
      const bh = Math.round(size.h * devicePixelRatio)
      if (cv.width !== bw) cv.width = bw
      if (cv.height !== bh) cv.height = bh
      const proj = projectState.get()
      const t = timeState.get().t
      // the last picture stays until the new one is there, instead of black; for 4 s, in case the file hangs
      keeps = pictureLate(t) ? keeps || performance.now() : 0
      if (keeps && performance.now() - keeps < 4000) return
      const scale = bw / proj.width
      const ctx = cv.getContext('2d')!
      const editing = !timeState.get().playing && !document.fullscreenElement
      renderFrame(ctx, proj, t, { scale, media: previewSource, projectDuration: projectDuration(proj), editing: editing ? uiState.get().selection : undefined })
      const center = drag.current?.center
      ctx.fillStyle = LINE
      if (center?.x) ctx.fillRect(Math.round(bw / 2) - 1, 0, 2, bh)
      if (center?.y) ctx.fillRect(0, Math.round(bh / 2) - 1, bw, 2)
      if (editing) drawSelection(ctx, proj, t, scale)
    }
    const invalidate = (): void => {
      if (!raf) raf = requestAnimationFrame(draw)
    }
    redraw.current = invalidate
    invalidate()
    let selection = uiState.get().selection
    const onUi = (): void => {
      if (uiState.get().selection === selection) return
      selection = uiState.get().selection
      invalidate()
    }
    const subs = [projectState.subscribe(invalidate), timeState.subscribe(invalidate), uiState.subscribe(onUi), onMediaFrame(invalidate)]
    document.fonts.addEventListener('loadingdone', invalidate)
    return () => {
      subs.forEach((u) => u())
      document.fonts.removeEventListener('loadingdone', invalidate)
      cancelAnimationFrame(raf)
    }
  }, [size])

  const toProject = (e: { clientX: number; clientY: number }): [number, number, number] => {
    const r = canvasRef.current!.getBoundingClientRect()
    const proj = projectState.get()
    const k = proj.width / r.width // project px per CSS px
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k, k]
  }

  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0) return
    const proj = projectState.get()
    const t = timeState.get().t
    const [x, y, k] = toProject(e)
    const locked = (c: Clip): boolean => !!proj.tracks.find((tr) => tr.id === c.trackId)?.locked
    const single = scalable(proj, t)
    let target = single && cornerAt(clipBox(proj, single, t), x, y, 8 * k) ? single : null
    const mode: Drag['mode'] = target ? 'scale' : 'move'
    if (!target) {
      const hit = hitTest(proj, t, x, y)
      if (!hit) return selectClip(null)
      if (e.shiftKey || e.ctrlKey) return selectClip(hit.id, true)
      if (!uiState.get().selection.includes(hit.id)) selectClip(hit.id)
      target = hit
    }
    if (locked(target)) return toast('That clip is on a locked track')
    const b = clipBox(proj, target, t)
    const others = mode === 'move' ? proj.clips.filter((c) => c !== target && c.type !== 'audio' && uiState.get().selection.includes(c.id) && !locked(c)) : []
    drag.current = {
      mode,
      moved: false,
      sx: e.clientX,
      sy: e.clientY,
      px: x,
      py: y,
      cx: b.cx,
      cy: b.cy,
      d0: Math.max(1, Math.hypot(x - b.cx, y - b.cy)),
      clips: [target, ...others],
      center: { x: false, y: false }
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    beginGesture()
  }

  /** Show what a press at the pointer would do to the selected clip. */
  const hover = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    const proj = projectState.get()
    const t = timeState.get().t
    const c = scalable(proj, t)
    let cursor = ''
    if (c) {
      const [x, y, k] = toProject(e)
      const b = clipBox(proj, c, t)
      const corner = cornerAt(b, x, y, 8 * k)
      if (corner) cursor = corner[0] === corner[1] ? 'nwse-resize' : 'nesw-resize'
      else if (inside(b, x, y)) cursor = 'move'
    }
    e.currentTarget.style.cursor = cursor
  }

  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    const d = drag.current
    if (!d) return hover(e)
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 3) return
    d.moved = true
    const proj = projectState.get()
    const [x, y, k] = toProject(e)
    const grabbed = d.clips[0].transform
    try {
      if (d.mode === 'move') {
        let dx = (x - d.px) / proj.width
        let dy = (y - d.py) / proj.height
        d.center = { x: Math.abs(grabbed.x + dx - 0.5) * proj.width < 8 * k, y: Math.abs(grabbed.y + dy - 0.5) * proj.height < 8 * k }
        if (d.center.x) dx = 0.5 - grabbed.x
        if (d.center.y) dy = 0.5 - grabbed.y
        commit((pp) => {
          for (const from of d.clips) {
            const c = getClip(pp, from.id)
            c.transform.x = round(from.transform.x + dx, 4)
            c.transform.y = round(from.transform.y + dy, 4)
            if (c.keyframes && from.keyframes?.x) c.keyframes.x = shifted(from.keyframes.x, dx)
            if (c.keyframes && from.keyframes?.y) c.keyframes.y = shifted(from.keyframes.y, dy)
          }
        })
      } else {
        const s = Math.max(0.02, (grabbed.scale * Math.hypot(x - d.cx, y - d.cy)) / d.d0)
        const from = d.clips[0]
        commit((pp) => {
          const c = getClip(pp, from.id)
          c.transform.scale = round(s)
          if (c.keyframes && from.keyframes?.scale) c.keyframes.scale = from.keyframes.scale.map((kf) => ({ ...kf, v: (kf.v * s) / grabbed.scale }))
        })
      }
    } catch (err) {
      drag.current = null
      endGesture()
      toast(errText(err), 'error')
    }
  }

  const onUp = (): void => {
    if (!drag.current) return
    drag.current = null
    endGesture()
    redraw.current() // without the center lines
  }

  const onDoubleClick = (e: ReactMouseEvent): void => {
    const [x, y] = toProject(e)
    const hit = hitTest(projectState.get(), timeState.get().t, x, y)
    if (hit?.type === 'text') editText(hit.id)
    else togglePlay()
  }

  const fullscreen = (): void => attempt(() => (document.fullscreenElement ? document.exitFullscreen() : wrapRef.current?.requestFullscreen()))

  return (
    <main className="panel preview">
      <div
        className="preview-stage"
        ref={wrapRef}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget) return
          // full screen is for watching: the picture lets clicks through to here
          if (!document.fullscreenElement) selectClip(null)
          else if (e.button === 0) togglePlay()
        }}
      >
        <canvas
          ref={canvasRef}
          role="img"
          aria-label="Video preview"
          className="preview-canvas"
          style={{ width: size.w, height: size.h }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onDoubleClick={onDoubleClick}
        />
        {empty && (
          <div className="preview-empty">
            <p>Import a video, photo or sound to start.</p>
            <button type="button" className="btn primary" onClick={() => attempt(importDialog)}>
              <Plus size={16} /> Import media
            </button>
          </div>
        )}
      </div>
      <Transport onFullscreen={fullscreen} />
    </main>
  )
}
