// Frame compositor shared by preview, AI snapshots and export.
import type { AnimationType, Asset, CaptionWord, Clip, Filters, Project, ShapeProps } from '../../../shared/types.ts'
import { clipEnd } from '../../../shared/ops.ts'
import { clamp, ease, propAt } from '../../../shared/anim.ts'
import { COMPONENTS, componentDefaults, stillAt } from './components.ts'
import { chromaKey } from './chroma.ts'
import { applyCase, drawTextBlock, evenLines, paintText, roundRectPath, setupFont, wrapLines } from './text.ts'

export type Drawable = HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement

export interface RenderOptions {
  scale: number // output pixels per project pixel
  media: (clip: Clip, asset: Asset) => Drawable | null
  projectDuration: number
  /** Clips being edited: on their first frame they show without the entrance, which starts from nothing. */
  editing?: string[]
}

interface Mods {
  alpha: number
  dx: number
  dy: number
  scale: number
  rot: number
  blur: number
  clipX?: [number, number] // visible horizontal band (0..1 of canvas) for wipes
  chars: number // typewriter reveal 0..1
  still?: boolean // show a component past its own entrance
}
const none = (): Mods => ({ alpha: 1, dx: 0, dy: 0, scale: 1, rot: 0, blur: 0, chars: 1 })

const ADJACENT = 0.02

/** Clip on the same track that ends where `c` starts (a transition partner). */
export function previousAdjacent(p: Project, c: Clip): Clip | undefined {
  return p.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && Math.abs(clipEnd(o) - c.start) < ADJACENT)
}

/** How long a clip keeps rendering past its end because the next clip transitions over it. */
export function handleAfter(p: Project, c: Clip): number {
  const next = p.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && Math.abs(o.start - clipEnd(c)) < ADJACENT && o.animIn && o.animIn.type !== 'typewriter')
  return next?.animIn ? next.animIn.duration : 0
}

function entrance(type: AnimationType, k: number, W: number, H: number): Mods {
  const m = none()
  const e = ease.out(k)
  switch (type) {
    case 'slide-left':
      m.dx = (1 - e) * 0.25 * W
      m.alpha = Math.min(1, k * 2)
      break
    case 'slide-right':
      m.dx = -(1 - e) * 0.25 * W
      m.alpha = Math.min(1, k * 2)
      break
    case 'slide-up':
      m.dy = (1 - e) * 0.25 * H
      m.alpha = Math.min(1, k * 2)
      break
    case 'slide-down':
      m.dy = -(1 - e) * 0.25 * H
      m.alpha = Math.min(1, k * 2)
      break
    case 'zoom-in':
      m.scale = 0.6 + 0.4 * e
      m.alpha = e
      break
    case 'zoom-out':
      m.scale = 1.4 - 0.4 * e
      m.alpha = e
      break
    case 'pop':
      m.scale = Math.max(0, ease.outBack(k))
      m.alpha = Math.min(1, k * 3)
      break
    case 'wipe-left':
      m.clipX = [1 - e, 1]
      break
    case 'wipe-right':
      m.clipX = [0, e]
      break
    case 'blur':
      m.blur = (1 - e) * 24
      m.alpha = e
      break
    case 'spin':
      m.rot = (1 - e) * -180
      m.scale = 0.3 + 0.7 * e
      m.alpha = e
      break
    case 'typewriter':
      m.chars = k
      break
    default:
      m.alpha = e
  }
  return m
}

function exit(type: AnimationType, k: number, W: number, H: number): Mods {
  const m = none()
  const e = ease.in(k)
  switch (type) {
    case 'slide-left':
      m.dx = -e * 0.25 * W
      m.alpha = 1 - e
      break
    case 'slide-right':
      m.dx = e * 0.25 * W
      m.alpha = 1 - e
      break
    case 'slide-up':
      m.dy = -e * 0.25 * H
      m.alpha = 1 - e
      break
    case 'slide-down':
      m.dy = e * 0.25 * H
      m.alpha = 1 - e
      break
    case 'zoom-in':
      m.scale = 1 + 0.4 * e
      m.alpha = 1 - e
      break
    case 'zoom-out':
      m.scale = 1 - 0.4 * e
      m.alpha = 1 - e
      break
    case 'pop':
      m.scale = Math.max(0, 1 - ease.in(k) * 1.0)
      break
    case 'wipe-left':
      m.clipX = [0, 1 - e]
      break
    case 'wipe-right':
      m.clipX = [e, 1]
      break
    case 'blur':
      m.blur = e * 24
      m.alpha = 1 - e
      break
    case 'spin':
      m.rot = e * 180
      m.scale = 1 - 0.7 * e
      m.alpha = 1 - e
      break
    case 'typewriter':
      m.chars = 1 - k
      break
    default:
      m.alpha = 1 - e
  }
  return m
}

/** Render the composited frame at timeline time t. */
export function renderFrame(ctx: CanvasRenderingContext2D, p: Project, t: number, o: RenderOptions): void {
  const W = p.width
  const H = p.height
  ctx.save()
  ctx.setTransform(o.scale, 0, 0, o.scale, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  ctx.fillStyle = p.background
  ctx.fillRect(0, 0, W, H)
  const visual = p.tracks.filter((tr) => tr.kind === 'visual')
  for (let i = visual.length - 1; i >= 0; i--) {
    const track = visual[i]
    if (track.hidden) continue
    const clips = p.clips.filter((c) => c.trackId === track.id && t >= c.start && t < clipEnd(c)).sort((a, b) => a.start - b.start)
    for (const c of clips) drawWithAnimation(ctx, p, c, t, o)
  }
  ctx.restore()
}

function drawWithAnimation(ctx: CanvasRenderingContext2D, p: Project, c: Clip, t: number, o: RenderOptions): void {
  const local = t - c.start
  const W = p.width
  const H = p.height
  const still = local < 1 / p.fps && o.editing?.includes(c.id) ? { ...none(), still: true } : undefined
  if (c.animIn && local < c.animIn.duration) {
    const k = clamp(local / Math.max(0.001, c.animIn.duration), 0, 1)
    const prev = c.animIn.type !== 'typewriter' ? previousAdjacent(p, c) : undefined
    if (prev) return drawTransition(ctx, p, prev, c, t, c.animIn.type, k, o)
    return drawClip(ctx, p, c, t, o, still ?? entrance(c.animIn.type, k, W, H))
  }
  if (c.animOut && local > c.duration - c.animOut.duration) {
    const k = clamp((local - (c.duration - c.animOut.duration)) / Math.max(0.001, c.animOut.duration), 0, 1)
    return drawClip(ctx, p, c, t, o, exit(c.animOut.type, k, W, H))
  }
  drawClip(ctx, p, c, t, o, still ?? none())
}

function drawTransition(ctx: CanvasRenderingContext2D, p: Project, a: Clip, b: Clip, t: number, type: AnimationType, k: number, o: RenderOptions): void {
  const W = p.width
  const H = p.height
  const e = ease.inOut(k)
  const A = none()
  const B = none()
  switch (type) {
    case 'dip-black':
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, W, H)
      if (k < 0.5) {
        A.alpha = 1 - k * 2
        drawClip(ctx, p, a, t, o, A)
      } else {
        B.alpha = k * 2 - 1
        drawClip(ctx, p, b, t, o, B)
      }
      return
    case 'slide-left':
      A.dx = -e * W
      B.dx = (1 - e) * W
      break
    case 'slide-right':
      A.dx = e * W
      B.dx = -(1 - e) * W
      break
    case 'slide-up':
      A.dy = -e * H
      B.dy = (1 - e) * H
      break
    case 'slide-down':
      A.dy = e * H
      B.dy = -(1 - e) * H
      break
    case 'wipe-left':
      B.clipX = [1 - e, 1]
      break
    case 'wipe-right':
      B.clipX = [0, e]
      break
    case 'zoom-in':
      A.scale = 1 + 0.5 * e
      A.alpha = 1 - e
      B.scale = 0.85 + 0.15 * e
      B.alpha = e
      break
    case 'zoom-out':
      A.scale = 1 - 0.3 * e
      A.alpha = 1 - e
      B.scale = 1.3 - 0.3 * e
      B.alpha = e
      break
    case 'blur':
      A.blur = e * 30
      B.blur = (1 - e) * 30
      B.alpha = e
      break
    case 'pop':
      Object.assign(B, entrance('pop', k, W, H))
      break
    case 'spin':
      Object.assign(B, entrance('spin', k, W, H))
      break
    default:
      B.alpha = e
  }
  drawClip(ctx, p, a, t, o, A)
  drawClip(ctx, p, b, t, o, B)
}

const sharpeners = new Set<string>()
/** The picture minus a soft copy of it (3 project px), as an SVG filter in this page: the filter of a canvas can point to it. */
function sharpener(amount: number, pxScale: number): string {
  const radius = Math.max(3, Math.round(30 * pxScale)) // tenths of a px
  const strength = Math.round(amount * 100)
  const id = `sharpen-${strength}-${radius}`
  if (!sharpeners.has(id)) {
    sharpeners.add(id)
    // `over` fills the soft copy where it fades out at the edges, which would get a bright rim otherwise
    document.body.insertAdjacentHTML(
      'beforeend',
      `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${radius / 10}" result="soft"/><feComposite in="soft" in2="SourceGraphic" operator="over" result="full"/><feComposite in="SourceGraphic" in2="full" operator="arithmetic" k2="${1 + strength / 100}" k3="${-strength / 100}"/></filter></svg>`
    )
  }
  return id
}

export function filterString(f: Partial<Filters> | undefined, extraBlur: number, pxScale: number): string {
  const parts: string[] = []
  if (f) {
    if (f.sharpen) parts.push(`url(#${sharpener(f.sharpen, pxScale)})`)
    if (f.brightness !== undefined && f.brightness !== 1) parts.push(`brightness(${f.brightness})`)
    if (f.contrast !== undefined && f.contrast !== 1) parts.push(`contrast(${f.contrast})`)
    if (f.saturation !== undefined && f.saturation !== 1) parts.push(`saturate(${f.saturation})`)
    if (f.hue) parts.push(`hue-rotate(${f.hue}deg)`)
    if (f.grayscale) parts.push(`grayscale(${f.grayscale})`)
    if (f.sepia) parts.push(`sepia(${f.sepia})`)
    if (f.invert) parts.push(`invert(${f.invert})`)
  }
  const blur = (f?.blur ?? 0) + extraBlur
  if (blur > 0.05) parts.push(`blur(${(blur * pxScale).toFixed(2)}px)`)
  return parts.length ? parts.join(' ') : 'none'
}

function drawClip(ctx: CanvasRenderingContext2D, p: Project, c: Clip, t: number, o: RenderOptions, m: Mods): void {
  const W = p.width
  const H = p.height
  const local = t - c.start
  const alpha = clamp(propAt(c, 'opacity', local) * m.alpha, 0, 1)
  if (alpha <= 0.002) return
  const x = propAt(c, 'x', local) * W + m.dx
  const y = propAt(c, 'y', local) * H + m.dy
  const scale = propAt(c, 'scale', local) * m.scale
  const rot = ((propAt(c, 'rotation', local) + m.rot) * Math.PI) / 180
  ctx.save()
  ctx.globalAlpha *= alpha
  if (c.blend && c.blend !== 'source-over') ctx.globalCompositeOperation = c.blend as GlobalCompositeOperation
  const pxScale = o.scale * Math.abs(scale)
  ctx.filter = filterString(c.filters, m.blur, o.scale)
  if (m.clipX) {
    ctx.beginPath()
    ctx.rect(m.clipX[0] * W, 0, (m.clipX[1] - m.clipX[0]) * W, H)
    ctx.clip()
  }
  ctx.translate(x, y)
  ctx.rotate(rot)
  ctx.scale(scale * (c.transform.flipH ? -1 : 1), scale * (c.transform.flipV ? -1 : 1))
  try {
    switch (c.type) {
      case 'video':
      case 'image':
        drawMedia(ctx, p, c, o, W, H)
        break
      case 'text':
        if (c.text && c.style) drawTextBlock(ctx, c.text, c.style, W, pxScale, m.chars)
        break
      case 'shape':
        if (c.shape) drawShape(ctx, c.shape)
        break
      case 'captions':
        drawCaptions(ctx, c, local, W, pxScale)
        break
      case 'component': {
        const def = c.component ? COMPONENTS[c.component] : undefined
        if (def) {
          const at = m.still ? stillAt(def.name, c.duration) : local
          ctx.translate(-W / 2, -H / 2)
          def.render({
            ctx,
            W,
            H,
            t: at,
            duration: c.duration,
            progress: clamp(at / Math.max(0.001, c.duration), 0, 1),
            props: { ...componentDefaults(def.name), ...(c.props ?? {}) },
            projectTime: t,
            projectDuration: o.projectDuration
          })
        }
        break
      }
    }
  } catch (e) {
    console.warn('draw failed for clip', c.id, e)
  }
  ctx.restore()
}

function sourceSize(src: Drawable, asset: Asset): [number, number] {
  if (src instanceof HTMLVideoElement) return [src.videoWidth, src.videoHeight]
  if (src instanceof HTMLImageElement) return [src.naturalWidth || asset.width, src.naturalHeight || asset.height]
  return [src.width, src.height]
}

function drawMedia(ctx: CanvasRenderingContext2D, p: Project, c: Clip, o: RenderOptions, W: number, H: number): void {
  const asset = p.assets.find((a) => a.id === c.assetId)
  if (!asset) return
  let src: Drawable | null = o.media(c, asset)
  if (!src) return
  const [sw, sh] = sourceSize(src, asset)
  if (!sw || !sh) return
  const cr = c.crop ?? { left: 0, top: 0, right: 0, bottom: 0 }
  let sx = cr.left * sw
  let sy = cr.top * sh
  let cw = Math.max(1, sw * (1 - cr.left - cr.right))
  let ch = Math.max(1, sh * (1 - cr.top - cr.bottom))
  let dw: number
  let dh: number
  const fit = c.fit ?? 'contain'
  if (fit === 'fill') {
    dw = W
    dh = H
  } else {
    const s = fit === 'cover' ? Math.max(W / cw, H / ch) : Math.min(W / cw, H / ch)
    dw = cw * s
    dh = ch * s
  }
  if (c.chromaKey) {
    const keyed = chromaKey(src as TexImageSource, sw, sh, c.chromaKey)
    if (keyed) {
      const kx = keyed.width / sw
      const ky = keyed.height / sh
      sx *= kx
      sy *= ky
      cw *= kx
      ch *= ky
      src = keyed
    }
  }
  ctx.drawImage(src, sx, sy, cw, ch, -dw / 2, -dh / 2, dw, dh)
}

function drawShape(ctx: CanvasRenderingContext2D, s: ShapeProps): void {
  const w = s.width
  const h = s.height
  ctx.beginPath()
  switch (s.kind) {
    case 'rect':
      ctx.roundRect(-w / 2, -h / 2, w, h, Math.max(0, Math.min(s.radius, w / 2, h / 2)))
      break
    case 'ellipse':
      ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2)
      break
    case 'line':
      ctx.roundRect(-w / 2, -h / 2, w, h, h / 2)
      break
    case 'arrow': {
      const head = Math.min(h * 1.1, w * 0.45)
      const shaft = h * 0.34
      ctx.moveTo(-w / 2, -shaft / 2)
      ctx.lineTo(w / 2 - head, -shaft / 2)
      ctx.lineTo(w / 2 - head, -h / 2)
      ctx.lineTo(w / 2, 0)
      ctx.lineTo(w / 2 - head, h / 2)
      ctx.lineTo(w / 2 - head, shaft / 2)
      ctx.lineTo(-w / 2, shaft / 2)
      ctx.closePath()
      break
    }
    case 'triangle':
      ctx.moveTo(0, -h / 2)
      ctx.lineTo(w / 2, h / 2)
      ctx.lineTo(-w / 2, h / 2)
      ctx.closePath()
      break
    case 'star':
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 0.5 : 0.21
        const a = -Math.PI / 2 + (i * Math.PI) / 5
        const px = Math.cos(a) * r * w
        const py = Math.sin(a) * r * h
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
      ctx.closePath()
      break
  }
  if (s.fill) {
    ctx.fillStyle = s.fill
    ctx.fill()
  }
  if (s.stroke && s.strokeWidth > 0) {
    ctx.lineWidth = s.strokeWidth
    ctx.strokeStyle = s.stroke
    ctx.lineJoin = 'round'
    ctx.stroke()
  }
}

/** Words of a segment; segments without timings get evenly spread words. */
export function segmentWords(seg: { start: number; end: number; text: string; words?: CaptionWord[] }): CaptionWord[] {
  if (seg.words && seg.words.length) return seg.words
  const parts = seg.text.split(/\s+/).filter(Boolean)
  const step = (seg.end - seg.start) / Math.max(1, parts.length)
  return parts.map((text, i) => ({ text, start: seg.start + i * step, end: seg.start + (i + 1) * step }))
}

function drawCaptions(ctx: CanvasRenderingContext2D, c: Clip, local: number, W: number, pxScale: number): void {
  const cap = c.captions
  if (!cap) return
  const seg = cap.segments.find((s) => local >= s.start && local < s.end)
  if (!seg) return
  const s = cap.style
  if (cap.mode === 'phrase') {
    const pop = cap.pop?.[Math.floor((local - seg.start) * 60 + 1e-3)] ?? 1
    ctx.scale(pop, pop)
    pxScale *= pop
    if (s.background || !seg.words?.some((w) => w.color)) {
      drawTextBlock(ctx, seg.text, s, W, pxScale)
      return
    }
  }
  const words = segmentWords(seg)
  let active = words.findIndex((w) => local >= w.start && local < w.end)
  if (active < 0) active = words.reduce((acc, w, i) => (w.start <= local ? i : acc), 0)
  if (cap.mode === 'word') {
    const w = words[active]
    const since = local - w.start
    const pop = cap.pop ? (cap.pop[Math.floor(since * 60 + 1e-3)] ?? 1) : since < 0.12 ? 0.75 + (since / 0.12) * 0.33 : since < 0.2 ? 1.08 - ((since - 0.12) / 0.08) * 0.08 : 1
    // a long word gets smaller instead of running out of the picture
    setupFont(ctx, s)
    const size = pop * Math.min(1, (s.maxWidth * W) / Math.max(1, ctx.measureText(applyCase(w.text, s)).width + 2 * (s.stroke?.width ?? 0)))
    ctx.save()
    ctx.scale(size, size)
    drawTextBlock(ctx, w.text, { ...s, maxWidth: Infinity, color: w.color ?? (cap.highlightColor || s.color) }, W, pxScale * size)
    ctx.restore()
    return
  }
  // karaoke: whole phrase, active word highlighted and slightly enlarged. build: words fade in and stay. phrase: words have colors
  setupFont(ctx, s)
  const texts = words.map((w) => applyCase(w.text, s))
  const lines = (cap.mode === 'build' ? evenLines : wrapLines)(ctx, texts.join(' '), s.maxWidth * W)
  const lineH = s.fontSize * s.lineHeight
  const space = ctx.measureText(' ').width
  let wi = 0
  const top = (-lines.length * lineH) / 2
  lines.forEach((line, li) => {
    const lineWords = line.split(' ').filter(Boolean)
    const widths = lineWords.map((lw) => ctx.measureText(lw).width)
    const total = widths.reduce((a, b) => a + b, 0) + space * (lineWords.length - 1)
    let x = s.align === 'left' ? -s.maxWidth * W * 0.5 : s.align === 'right' ? s.maxWidth * W * 0.5 - total : -total / 2
    const y = top + lineH * (li + 0.5)
    lineWords.forEach((lw, k) => {
      const word = words[wi]
      const isActive = cap.mode === 'karaoke' && wi === active
      const cx = x + widths[k] / 2
      ctx.save()
      ctx.translate(cx, y)
      if (isActive) ctx.scale(1.08, 1.08)
      if (cap.mode === 'build' && word) ctx.globalAlpha *= clamp((local - word.start) / Math.max(0.001, cap.fade ?? 0.11), 0, 1)
      ctx.textAlign = 'center'
      if (s.background) {
        ctx.fillStyle = s.background.color
        roundRectPath(ctx, -widths[k] / 2 - s.background.padding, -lineH / 2, widths[k] + s.background.padding * 2, lineH, s.background.radius)
        ctx.fill()
      }
      paintText(ctx, lw, 0, 0, s, isActive ? cap.highlightColor : (word?.color ?? s.color), pxScale)
      ctx.restore()
      x += widths[k] + space
      wi++
    })
  })
}
