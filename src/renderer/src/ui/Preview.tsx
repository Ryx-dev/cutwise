// Program monitor: renders the composition at the playhead, lets you select, move and scale
// visual clips directly on the canvas, and holds the transport controls.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { Pause, Play, SkipBack, SkipForward, StepBack, StepForward, Upload } from 'lucide-react'
import type { Clip, Keyframe, Project } from '../../../shared/types.ts'
import { clipEnd, getClip, projectDuration } from '../../../shared/ops.ts'
import { propAt } from '../../../shared/anim.ts'
import { renderFrame } from '../engine/render.ts'
import { onMediaFrame, previewSource } from '../engine/media-pool.ts'
import { togglePlay } from '../engine/player.ts'
import { applyCase, fontString, wrapLines } from '../engine/text.ts'
import { beginGesture, commit, endGesture, projectState, seek, timeState, toast, uiState } from '../store.ts'
import { importDialog, selectClip } from '../actions.ts'

interface Box {
  cx: number
  cy: number
  w: number
  h: number
  rot: number
}

export function fmtTime(t: number, fps: number): string {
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
      const k = c.fit === 'cover' ? Math.max(p.width / a.width, p.height / a.height) : Math.min(p.width / a.width, p.height / a.height)
      w = a.width * k
      h = a.height * k
    }
    if (c.crop) {
      w *= Math.max(0.01, 1 - c.crop.left - c.crop.right)
      h *= Math.max(0.01, 1 - c.crop.top - c.crop.bottom)
    }
  } else if (c.type === 'text' && c.style) {
    const s = c.style
    measure.font = fontString(s)
    const lines = wrapLines(measure, applyCase(c.text ?? '', s), s.maxWidth * p.width)
    w = Math.max(20, ...lines.map((l) => measure.measureText(l).width))
    h = Math.max(1, lines.length) * s.fontSize * s.lineHeight
    if (s.background) {
      w += s.background.padding * 2
      h += s.background.padding * 2
    }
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
const onCorner = (b: Box, x: number, y: number, tol: number): boolean => {
  const [lx, ly] = toLocal(b, x, y)
  return CORNERS.some(([sx, sy]) => Math.abs(lx - (sx * b.w) / 2) <= tol && Math.abs(ly - (sy * b.h) / 2) <= tol)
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
    ctx.strokeStyle = '#7c5cff'
    ctx.lineWidth = 1.5 * u
    ctx.setLineDash(c.type === 'component' ? [6 * u, 4 * u] : [])
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h)
    if (sel.length === 1 && c.type !== 'component') {
      ctx.setLineDash([])
      ctx.fillStyle = '#ffffff'
      for (const [sx, sy] of CORNERS) {
        ctx.fillRect((sx * b.w) / 2 - 4 * u, (sy * b.h) / 2 - 4 * u, 8 * u, 8 * u)
        ctx.strokeRect((sx * b.w) / 2 - 4 * u, (sy * b.h) / 2 - 4 * u, 8 * u, 8 * u)
      }
    }
  }
  ctx.restore()
}

interface Drag {
  mode: 'move' | 'scale'
  id: string
  px: number
  py: number
  x0: number
  y0: number
  s0: number
  cx: number
  cy: number
  d0: number
  kx?: Keyframe[]
  ky?: Keyframe[]
  ks?: Keyframe[]
}

function Transport(): React.ReactNode {
  const { t, playing } = timeState.use()
  const p = projectState.use()
  const dur = projectDuration(p)
  const step = 1 / p.fps
  return (
    <div className="transport">
      <div className="tp-time">
        <span className="mono">{fmtTime(t, p.fps)}</span>
        <span className="muted mono"> / {fmtTime(dur, p.fps)}</span>
      </div>
      <div className="tp-buttons">
        <button className="btn ghost icon" title="Go to start (Home)" onClick={() => seek(0)}>
          <SkipBack size={16} />
        </button>
        <button className="btn ghost icon" title="Previous frame (←)" onClick={() => seek(t - step)}>
          <StepBack size={16} />
        </button>
        <button className="btn primary icon tp-play" title="Play / pause (Space)" onClick={togglePlay}>
          {playing ? <Pause size={18} /> : <Play size={18} />}
        </button>
        <button className="btn ghost icon" title="Next frame (→)" onClick={() => seek(t + step)}>
          <StepForward size={16} />
        </button>
        <button className="btn ghost icon" title="Go to end (End)" onClick={() => seek(dur)}>
          <SkipForward size={16} />
        </button>
      </div>
      <div className="tp-info muted small">
        {p.width}×{p.height} · {p.fps} fps
      </div>
    </div>
  )
}

export default function Preview(): React.ReactNode {
  const p = projectState.use()
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  // fit the canvas into the available space at the project's aspect ratio
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const fit = (): void => {
      const r = el.getBoundingClientRect()
      const k = Math.min((r.width - 24) / p.width, (r.height - 24) / p.height)
      setSize({ w: Math.max(1, Math.floor(p.width * k)), h: Math.max(1, Math.floor(p.height * k)) })
    }
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    fit()
    return () => ro.disconnect()
  }, [p.width, p.height])

  // redraw on demand: project, playhead, selection, decoded frames, fonts
  useEffect(() => {
    let raf = 0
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
      const scale = bw / proj.width
      const ctx = cv.getContext('2d')!
      renderFrame(ctx, proj, t, { scale, media: previewSource, projectDuration: projectDuration(proj) })
      drawSelection(ctx, proj, t, scale)
    }
    const invalidate = (): void => {
      if (!raf) raf = requestAnimationFrame(draw)
    }
    invalidate()
    const subs = [projectState.subscribe(invalidate), timeState.subscribe(invalidate), uiState.subscribe(invalidate), onMediaFrame(invalidate)]
    document.fonts.addEventListener('loadingdone', invalidate)
    return () => {
      subs.forEach((u) => u())
      document.fonts.removeEventListener('loadingdone', invalidate)
      cancelAnimationFrame(raf)
    }
  }, [size])

  const toProject = (e: ReactPointerEvent): [number, number, number] => {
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
    const sel = uiState.get().selection
    const locked = (c: Clip): boolean => !!proj.tracks.find((tr) => tr.id === c.trackId)?.locked
    let target: Clip | null = null
    let mode: Drag['mode'] = 'move'
    if (sel.length === 1) {
      const c = proj.clips.find((x2) => x2.id === sel[0])
      if (c && c.type !== 'audio' && c.type !== 'component' && visibleAt(c, t) && onCorner(clipBox(proj, c, t), x, y, 8 * k)) {
        target = c
        mode = 'scale'
      }
    }
    if (!target) {
      const hit = hitTest(proj, t, x, y)
      if (!hit) return selectClip(null)
      if (e.shiftKey || e.ctrlKey) return selectClip(hit.id, true)
      if (!sel.includes(hit.id)) selectClip(hit.id)
      target = hit
    }
    if (locked(target)) return toast('That clip is on a locked track')
    const b = clipBox(proj, target, t)
    drag.current = {
      mode,
      id: target.id,
      px: x,
      py: y,
      x0: target.transform.x,
      y0: target.transform.y,
      s0: target.transform.scale,
      cx: b.cx,
      cy: b.cy,
      d0: Math.max(1, Math.hypot(x - b.cx, y - b.cy)),
      kx: target.keyframes?.x,
      ky: target.keyframes?.y,
      ks: target.keyframes?.scale
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    beginGesture()
  }

  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    const d = drag.current
    if (!d) return
    const proj = projectState.get()
    const [x, y, k] = toProject(e)
    try {
      if (d.mode === 'move') {
        let nx = d.x0 + (x - d.px) / proj.width
        let ny = d.y0 + (y - d.py) / proj.height
        if (Math.abs(nx - 0.5) * proj.width < 8 * k) nx = 0.5 // snap to the canvas center lines
        if (Math.abs(ny - 0.5) * proj.height < 8 * k) ny = 0.5
        commit((pp) => {
          const c = getClip(pp, d.id)
          c.transform.x = Math.round(nx * 10000) / 10000
          c.transform.y = Math.round(ny * 10000) / 10000
          if (c.keyframes && d.kx) c.keyframes.x = d.kx.map((kf) => ({ ...kf, v: kf.v + nx - d.x0 }))
          if (c.keyframes && d.ky) c.keyframes.y = d.ky.map((kf) => ({ ...kf, v: kf.v + ny - d.y0 }))
        })
      } else {
        const s = Math.max(0.02, (d.s0 * Math.hypot(x - d.cx, y - d.cy)) / d.d0)
        commit((pp) => {
          const c = getClip(pp, d.id)
          c.transform.scale = Math.round(s * 1000) / 1000
          if (c.keyframes && d.ks) c.keyframes.scale = d.ks.map((kf) => ({ ...kf, v: (kf.v * s) / d.s0 }))
        })
      }
    } catch (err) {
      drag.current = null
      endGesture()
      toast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const onUp = (): void => {
    if (!drag.current) return
    drag.current = null
    endGesture()
  }

  const empty = p.clips.length === 0
  return (
    <main className="panel preview">
      <div className="preview-stage" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="preview-canvas"
          style={{ width: size.w, height: size.h }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onDoubleClick={togglePlay}
        />
        {empty && (
          <div className="preview-empty">
            <p>Import media or ask the AI to start an edit.</p>
            <button className="btn primary" onClick={() => void importDialog()}>
              <Upload size={15} /> Import media
            </button>
          </div>
        )}
      </div>
      <Transport />
    </main>
  )
}
