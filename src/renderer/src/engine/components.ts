// Motion-graphics components: pure Canvas2D renderers, deterministic in t
// (export renders frames out of order, so no internal state or unseeded randomness).
import { clamp, ease } from '../../../shared/anim.ts'
import { ACCENT } from '../../../shared/defaults.ts'

export type PropType = 'string' | 'text' | 'number' | 'color' | 'boolean' | 'select' | 'list'
export interface PropDef {
  type: PropType
  default: unknown
  label: string
  description?: string
  options?: string[]
  min?: number
  max?: number
  step?: number
}
export interface ComponentRenderContext {
  ctx: CanvasRenderingContext2D
  W: number // project canvas size; ctx is already scaled so drawing is in project pixels
  H: number
  t: number // seconds since the clip started
  duration: number
  progress: number // t / duration
  props: Record<string, unknown> // clip props; COMPONENTS[name].render fills missing ones from defaults
  projectTime: number
  projectDuration: number
}
export type ComponentCategory = 'Titles' | 'Lower thirds' | 'Social' | 'Data' | 'Overlays' | 'Stickers' | 'Effects'
export interface ComponentDef {
  name: string
  label: string
  category: ComponentCategory
  description: string
  defaultDuration: number
  still?: number // seconds in that show best what it is, where 60 % of the way does not (see stillAt)
  tile?: Record<string, unknown> // props for its tile in the library, where the defaults are too small to see
  props: Record<string, PropDef>
  render(rc: ComponentRenderContext): void
}

type Ctx = CanvasRenderingContext2D
type Props = Record<string, unknown>

// ---------- prop readers (props can arrive from AI agents as loosely typed JSON) ----------

const str = (p: Props, k: string): string => (p[k] === undefined || p[k] === null ? '' : String(p[k]))
const num = (p: Props, k: string, d: number): number => {
  const v = typeof p[k] === 'number' ? (p[k] as number) : parseFloat(String(p[k]))
  return Number.isFinite(v) ? v : d
}
const flag = (p: Props, k: string): boolean => p[k] === true || p[k] === 'true' || p[k] === 1
const col = (p: Props, k: string, d: string): string => (typeof p[k] === 'string' && (p[k] as string).trim() ? (p[k] as string).trim() : d)
const list = (p: Props, k: string): string[] => {
  const v = p[k]
  const arr = Array.isArray(v) ? v.map((x) => String(x)) : String(v ?? '').split(/\n|\|/)
  return arr.map((x) => x.trim()).filter(Boolean)
}

const prop = {
  str: (label: string, d: string, description?: string): PropDef => ({ type: 'string', default: d, label, description }),
  text: (label: string, d: string, description?: string): PropDef => ({ type: 'text', default: d, label, description }),
  num: (label: string, d: number, min?: number, max?: number, step = 1, description?: string): PropDef => ({ type: 'number', default: d, label, min, max, step, description }),
  color: (label: string, d: string, description?: string): PropDef => ({ type: 'color', default: d, label, description }),
  bool: (label: string, d: boolean, description?: string): PropDef => ({ type: 'boolean', default: d, label, description }),
  select: (label: string, d: string, options: string[], description?: string): PropDef => ({ type: 'select', default: d, label, options, description }),
  list: (label: string, d: string[], description?: string): PropDef => ({ type: 'list', default: d, label, description })
}

// ---------- drawing helpers ----------

/** 1 at a 1080px short side, so sizes read the same in 16:9 and 9:16. */
const unit = (W: number, H: number): number => Math.min(W, H) / 1080
const win = (t: number, start: number, dur: number): number => (dur <= 0 ? (t >= start ? 1 : 0) : clamp((t - start) / dur, 0, 1))

/** Entrance/exit envelope: ie, oe eased 0..1; a = combined visibility. */
function life(t: number, duration: number, inDur = 0.55, outDur = 0.4): { ie: number; oe: number; a: number } {
  const i = win(t, 0, Math.min(inDur, duration * 0.45))
  const od = Math.min(outDur, duration * 0.35)
  const ie = ease.out(i)
  const oe = ease.in(win(t, duration - od, od))
  return { ie, oe, a: ie * (1 - oe) }
}

function font(ctx: Ctx, size: number, weight: number, family = 'Montserrat', italic = false, letterSpacing = 0): void {
  ctx.font = `${italic ? 'italic ' : ''}${weight} ${Math.max(1, size)}px "${family}", "Segoe UI", sans-serif`
  spacing(ctx, letterSpacing)
}
function spacing(ctx: Ctx, px: number): void {
  ;(ctx as Ctx & { letterSpacing: string }).letterSpacing = `${px}px`
}
const EMOJI_FONT = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif'

/** Shadow sizes are device pixels; scale by the current transform so they match the preview scale. */
function shadow(ctx: Ctx, color: string, blur: number, x = 0, y = 0): void {
  const m = ctx.getTransform()
  const k = Math.hypot(m.a, m.b) || 1
  ctx.shadowColor = color
  ctx.shadowBlur = blur * k
  ctx.shadowOffsetX = x * k
  ctx.shadowOffsetY = y * k
}
function noShadow(ctx: Ctx): void {
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
}

function rr(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const k = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + k, y)
  ctx.arcTo(x + w, y, x + w, y + h, k)
  ctx.arcTo(x + w, y + h, x, y + h, k)
  ctx.arcTo(x, y + h, x, y, k)
  ctx.arcTo(x, y, x + w, y, k)
  ctx.closePath()
}

function wrap(ctx: Ctx, text: string, maxW: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean)
    if (!words.length) {
      out.push('')
      continue
    }
    let line = words[0]
    for (const w of words.slice(1)) {
      const test = `${line} ${w}`
      if (ctx.measureText(test).width > maxW) {
        out.push(line)
        line = w
      } else line = test
    }
    out.push(line)
  }
  return out
}
const widest = (ctx: Ctx, lines: string[]): number => Math.max(0, ...lines.map((l) => ctx.measureText(l).width))
/** Alphabetic baseline that visually centers cap-height text on cy. */
const capBase = (cy: number, size: number): number => cy + size * 0.35

const POSITIONS = ['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right', 'center']
/** Top-left corner of a w×h box anchored at a named position with margin m. */
function place(pos: string, W: number, H: number, w: number, h: number, m: number): { x: number; y: number } {
  const x = pos.endsWith('left') ? m : pos.endsWith('right') ? W - m - w : (W - w) / 2
  const y = pos.startsWith('top') ? m : pos.startsWith('bottom') ? H - m - h : (H - h) / 2
  return { x, y }
}

function rgb(color: string): [number, number, number, number] | null {
  const c = color.trim()
  const hex = /^#([0-9a-f]{3,8})$/i.exec(c)
  if (hex) {
    let h = hex[1]
    if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join('')
    if (h.length !== 6 && h.length !== 8) return null
    const v = parseInt(h.slice(0, 6), 16)
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255, h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1]
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(c)
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) return [parts[0], parts[1], parts[2], Number.isFinite(parts[3]) ? parts[3] : 1]
  }
  return null
}
/** Color with its alpha multiplied by a; unknown formats pass through (fully transparent when a is 0). */
function alpha(color: string, a: number): string {
  const v = rgb(color)
  if (!v) return a <= 0 ? 'rgba(0,0,0,0)' : color
  return `rgba(${v[0]},${v[1]},${v[2]},${clamp(v[3] * a, 0, 1)})`
}
/** Mix toward white (amt > 0) or black (amt < 0). */
function shade(color: string, amt: number): string {
  const v = rgb(color)
  if (!v) return color
  const target = amt > 0 ? 255 : 0
  const ch = (x: number): number => Math.round(x + (target - x) * Math.abs(amt))
  return `rgba(${ch(v[0])},${ch(v[1])},${ch(v[2])},${v[3]})`
}

/** Seeded PRNG (mulberry32) so particles and grain are identical on every render of a frame. */
function prng(seed: number): () => number {
  let a = Math.imul(seed | 0, 2654435761) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const GRAIN_TILE = 256
let grain: OffscreenCanvas | null = null
/** Seeded monochrome noise tile, built once: clear at the middle, white or black specks of varying strength. */
function grainTile(): OffscreenCanvas {
  if (grain) return grain
  const S = GRAIN_TILE
  const tile = new OffscreenCanvas(S, S)
  const g = tile.getContext('2d')!
  const img = g.createImageData(S, S)
  const r = prng(1337)
  for (let i = 0; i < S * S; i++) {
    const n = (r() + r() + r()) / 1.5 - 1 // -1..1, bell-shaped
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = n > 0 ? 255 : 0
    img.data[i * 4 + 3] = Math.abs(n) * 150
  }
  g.putImageData(img, 0, 0)
  return (grain = tile)
}

function bounceOut(x: number): number {
  const n1 = 7.5625
  const d1 = 2.75
  if (x < 1 / d1) return n1 * x * x
  if (x < 2 / d1) return n1 * (x - 1.5 / d1) ** 2 + 0.75
  if (x < 2.5 / d1) return n1 * (x - 2.25 / d1) ** 2 + 0.9375
  return n1 * (x - 2.625 / d1) ** 2 + 0.984375
}

/** Stroke the first fraction p (by length) of a polyline. */
function polyline(ctx: Ctx, pts: [number, number][], p: number): void {
  const segs = pts.slice(1).map((q, i) => Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1]))
  let left = segs.reduce((a, b) => a + b, 0) * clamp(p, 0, 1)
  if (left <= 0) return
  ctx.beginPath()
  ctx.moveTo(pts[0][0], pts[0][1])
  for (let i = 0; i < segs.length && left > 0; i++) {
    const k = Math.min(1, left / segs[i])
    ctx.lineTo(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * k, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * k)
    left -= segs[i]
  }
  ctx.stroke()
}

function checkMark(ctx: Ctx, cx: number, cy: number, s: number, p: number, color: string, width: number): void {
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  polyline(
    ctx,
    [
      [cx - s * 0.5, cy],
      [cx - s * 0.15, cy + s * 0.35],
      [cx + s * 0.5, cy - s * 0.38]
    ],
    p
  )
  ctx.restore()
}

/** Text with digits in fixed-width cells so counting numbers do not jitter. Returns the width. */
function tabular(ctx: Ctx, text: string, x: number, y: number, align: 'left' | 'center', draw = true): number {
  const dw = Math.max(...[...'0123456789'].map((d) => ctx.measureText(d).width))
  const chars = [...text]
  const widths = chars.map((ch) => (/\d/.test(ch) ? dw : ctx.measureText(ch).width))
  const total = widths.reduce((a, b) => a + b, 0)
  if (!draw) return total
  let cx = align === 'left' ? x : x - total / 2
  const prev = ctx.textAlign
  ctx.textAlign = 'center'
  chars.forEach((ch, i) => {
    ctx.fillText(ch, cx + widths[i] / 2, y)
    cx += widths[i]
  })
  ctx.textAlign = prev
  return total
}

/** Bell glyph drawn in a ~40-unit box centered on (x, y). */
function bell(ctx: Ctx, x: number, y: number, s: number, color: string): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(s, s)
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.moveTo(-15, 10)
  ctx.lineTo(15, 10)
  ctx.quadraticCurveTo(10, 5, 10, -4)
  ctx.bezierCurveTo(10, -14, 5, -18, 0, -18)
  ctx.bezierCurveTo(-5, -18, -10, -14, -10, -4)
  ctx.quadraticCurveTo(-10, 5, -15, 10)
  ctx.closePath()
  ctx.fill()
  ctx.beginPath()
  ctx.arc(0, 14, 4.5, 0, Math.PI * 2)
  ctx.arc(0, -20, 2.8, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
}

/** Classic arrow mouse pointer with its tip at (x, y). */
function cursor(ctx: Ctx, x: number, y: number, s: number): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(s, s)
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(0, 34)
  ctx.lineTo(8, 26.5)
  ctx.lineTo(14, 40)
  ctx.lineTo(20, 37)
  ctx.lineTo(14, 24)
  ctx.lineTo(25, 24)
  ctx.closePath()
  ctx.fillStyle = '#ffffff'
  ctx.strokeStyle = '#111111'
  ctx.lineWidth = 2.5
  ctx.lineJoin = 'round'
  ctx.fill()
  ctx.stroke()
  ctx.restore()
}

function arrowHead(ctx: Ctx, x: number, y: number, angle: number, size: number): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(angle)
  ctx.beginPath()
  ctx.moveTo(size * 0.6, 0)
  ctx.lineTo(-size * 0.5, -size * 0.55)
  ctx.lineTo(-size * 0.5, size * 0.55)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

const PLATFORM_COLORS: Record<string, string> = {
  generic: ACCENT,
  youtube: '#ff2d2d',
  instagram: '#d62976',
  tiktok: '#25c7d9',
  x: '#3a3f47',
  twitch: '#9146ff',
  linkedin: '#0a66c2',
  facebook: '#1877f2'
}

// ---------- components ----------

const defs: ComponentDef[] = [
  {
    name: 'title-card',
    label: 'Title card',
    category: 'Titles',
    description: 'Big centered title with subtitle, growing accent underline and optional full-frame background.',
    defaultDuration: 4,
    props: {
      title: prop.str('Title', 'Your Title'),
      subtitle: prop.str('Subtitle', 'A short subtitle goes here'),
      font: prop.select('Font', 'Bebas Neue', ['Bebas Neue', 'Montserrat', 'Impact', 'Segoe UI']),
      size: prop.num('Title size', 190, 40, 420, 1, 'px at 1080p'),
      color: prop.color('Title color', '#ffffff'),
      subtitleColor: prop.color('Subtitle color', '#d3d6e2'),
      accent: prop.color('Accent', ACCENT),
      background: prop.select('Background', 'none', ['none', 'solid', 'gradient'], 'none keeps the video visible'),
      bgColor: prop.color('Background color', '#0b0d12'),
      y: prop.num('Vertical position', 0.5, 0, 1, 0.01, '0 top .. 1 bottom')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.8, 0.45)
      const accent = col(props, 'accent', ACCENT)
      const bg = str(props, 'background')
      if (bg === 'solid' || bg === 'gradient') {
        ctx.save()
        ctx.globalAlpha *= win(t, 0, 0.35) * (1 - oe)
        const base = col(props, 'bgColor', '#0b0d12')
        if (bg === 'gradient') {
          const g = ctx.createLinearGradient(0, 0, W, H)
          g.addColorStop(0, base)
          g.addColorStop(1, shade(accent, -0.35))
          ctx.fillStyle = g
        } else ctx.fillStyle = base
        ctx.fillRect(0, 0, W, H)
        ctx.restore()
      }
      const family = str(props, 'font') || 'Bebas Neue'
      const size = num(props, 'size', 190) * u
      const weight = family === 'Montserrat' ? 900 : family === 'Segoe UI' ? 700 : 400
      font(ctx, size, weight, family, false, size * 0.02)
      const lines = wrap(ctx, str(props, 'title'), W * 0.88)
      const textW = widest(ctx, lines)
      const lh = size
      const sub = str(props, 'subtitle')
      const subSize = 46 * u
      const blockH = lines.length * lh + 20 * u + (sub ? 44 * u + subSize : 0)
      const top = num(props, 'y', 0.5) * H - blockH / 2
      const lift = -40 * u * oe
      ctx.globalAlpha *= 1 - oe
      ctx.textAlign = 'center'
      ctx.fillStyle = col(props, 'color', '#ffffff')
      shadow(ctx, 'rgba(0,0,0,0.35)', 24 * u, 0, 6 * u)
      lines.forEach((line, i) => {
        const p = ease.out(win(t, 0.1 * i, 0.75))
        const lineTop = top + lh * i
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, lineTop - lh * 0.2 + lift, W, lh * 1.4)
        ctx.clip()
        spacing(ctx, size * (0.02 + 0.06 * (1 - p)))
        ctx.fillText(line, W / 2, capBase(lineTop + lh / 2, size) + (1 - p) * lh * 1.3 + lift)
        ctx.restore()
      })
      noShadow(ctx)
      const barW = Math.min(textW * 0.5, W * 0.4) * ease.inOut(win(t, 0.3, 0.6))
      const barY = top + lines.length * lh + 12 * u + lift
      ctx.fillStyle = accent
      rr(ctx, W / 2 - barW / 2, barY, barW, 8 * u, 4 * u)
      ctx.fill()
      if (sub) {
        const sp = ease.out(win(t, 0.45, 0.6))
        font(ctx, subSize, 600, 'Montserrat', false, 4 * u)
        const sw = ctx.measureText(sub).width
        if (sw > W * 0.9) font(ctx, (subSize * W * 0.9) / sw, 600, 'Montserrat', false, 4 * u)
        ctx.globalAlpha *= sp
        ctx.fillStyle = col(props, 'subtitleColor', '#d3d6e2')
        shadow(ctx, 'rgba(0,0,0,0.4)', 14 * u, 0, 3 * u)
        ctx.fillText(sub, W / 2, capBase(barY + 44 * u + subSize / 2, subSize) + (1 - sp) * 24 * u)
      }
    }
  },
  {
    name: 'lower-third',
    label: 'Lower third',
    category: 'Lower thirds',
    description: 'Name and role caption with an accent bar that wipes in, for introducing a speaker.',
    defaultDuration: 5,
    props: {
      name: prop.str('Name', 'Alex Morgan'),
      role: prop.str('Role', 'Product Designer'),
      position: prop.select('Position', 'bottom-left', ['bottom-left', 'bottom-right', 'top-left', 'top-right']),
      accent: prop.color('Accent', ACCENT),
      bg: prop.color('Box color', '#0f1117'),
      bgOpacity: prop.num('Box opacity', 0.88, 0, 1, 0.01),
      textColor: prop.color('Name color', '#ffffff'),
      roleColor: prop.color('Role color', '#b9bfd3'),
      size: prop.num('Name size', 54, 24, 120, 1, 'px at 1080p')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const name = str(props, 'name')
      const role = str(props, 'role').toUpperCase()
      const nameSize = num(props, 'size', 54) * u
      const roleSize = nameSize * 0.56
      font(ctx, nameSize, 800)
      const nameW = ctx.measureText(name).width
      font(ctx, roleSize, 600, 'Montserrat', false, 3 * u)
      const roleW = role ? ctx.measureText(role).width : 0
      const padX = 34 * u
      const padY = 24 * u
      const barW = 10 * u
      const gap = roleSize * 0.45
      const boxW = Math.max(nameW, roleW) + padX * 2
      const boxH = padY * 2 + nameSize + (role ? gap + roleSize : 0)
      const pos = str(props, 'position') || 'bottom-left'
      const right = pos.endsWith('right')
      const { x, y } = place(pos, W, H, boxW + barW, boxH, 80 * u)
      const od = Math.min(0.55, duration * 0.35)
      const o = win(t, duration - od, od)
      const textIn = ease.out(win(t, 0.4, 0.45))
      const textA = textIn * (1 - clamp(o / 0.4, 0, 1))
      const boxP = ease.inOut(win(t, 0.15, 0.5)) * (1 - ease.inOut(clamp((o - 0.2) / 0.6, 0, 1)))
      const barP = ease.out(win(t, 0, 0.3)) * (1 - ease.in(clamp((o - 0.6) / 0.4, 0, 1)))
      const bw = boxW * boxP
      const bx = right ? x + boxW - bw : x + barW
      shadow(ctx, 'rgba(0,0,0,0.35)', 22 * u, 0, 8 * u)
      ctx.fillStyle = alpha(col(props, 'bg', '#0f1117'), num(props, 'bgOpacity', 0.88))
      ctx.fillRect(bx, y, bw, boxH)
      ctx.fillStyle = col(props, 'accent', ACCENT)
      const bh = boxH * barP
      ctx.fillRect(right ? x + boxW : x, y + (boxH - bh) / 2, barW, bh)
      noShadow(ctx)
      ctx.beginPath()
      ctx.rect(bx, y, bw, boxH)
      ctx.clip()
      ctx.globalAlpha *= textA
      ctx.textAlign = right ? 'right' : 'left'
      const tx = right ? x + boxW - padX : x + barW + padX
      const slide = (1 - textIn) * 40 * u * (right ? 1 : -1)
      font(ctx, nameSize, 800)
      ctx.fillStyle = col(props, 'textColor', '#ffffff')
      ctx.fillText(name, tx + slide, capBase(y + padY + nameSize / 2, nameSize))
      if (role) {
        font(ctx, roleSize, 600, 'Montserrat', false, 3 * u)
        ctx.fillStyle = col(props, 'roleColor', '#b9bfd3')
        ctx.fillText(role, tx + slide * 1.4, capBase(y + padY + nameSize + gap + roleSize / 2, roleSize))
      }
    }
  },
  {
    name: 'chapter-title',
    label: 'Chapter title',
    category: 'Titles',
    description: 'Minimal chapter heading: small spaced label, thin accent line and a large title.',
    defaultDuration: 3.5,
    props: {
      label: prop.str('Label', 'Chapter 01'),
      title: prop.str('Title', 'The Beginning'),
      position: prop.select('Position', 'center', ['center', 'bottom-left', 'top-left']),
      size: prop.num('Title size', 100, 30, 260, 1, 'px at 1080p'),
      color: prop.color('Title color', '#ffffff'),
      accent: prop.color('Accent', '#ff9f5a')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.8, 0.45)
      const size = num(props, 'size', 100) * u
      const labelSize = 32 * u
      const label = str(props, 'label').toUpperCase()
      const accent = col(props, 'accent', '#ff9f5a')
      font(ctx, size, 800)
      const lines = wrap(ctx, str(props, 'title'), W * 0.8)
      const titleW = widest(ctx, lines)
      font(ctx, labelSize, 800, 'Montserrat', false, 10 * u)
      const blockW = Math.max(titleW, ctx.measureText(label).width)
      const lh = size * 1.1
      const titleTop = labelSize + 60 * u
      const pos = str(props, 'position') || 'center'
      const center = pos === 'center'
      const { x, y } = place(pos, W, H, blockW, titleTop + lines.length * lh, 100 * u)
      const ax = center ? x + blockW / 2 : x
      const lift = -30 * u * oe
      ctx.globalAlpha *= 1 - oe
      ctx.textAlign = center ? 'center' : 'left'
      shadow(ctx, 'rgba(0,0,0,0.55)', 14 * u, 0, 3 * u)
      const lp = ease.out(win(t, 0, 0.7))
      ctx.save()
      ctx.globalAlpha *= lp
      spacing(ctx, (10 + 14 * (1 - lp)) * u) // spacing settles while it fades in
      ctx.fillStyle = accent
      ctx.fillText(label, ax, capBase(y + labelSize / 2, labelSize) + lift)
      ctx.restore()
      const lineW = Math.max(blockW * 0.35, 120 * u) * ease.inOut(win(t, 0.2, 0.6))
      ctx.fillStyle = accent
      ctx.fillRect(center ? ax - lineW / 2 : ax, y + labelSize + 26 * u + lift, lineW, 4 * u)
      font(ctx, size, 800)
      ctx.fillStyle = col(props, 'color', '#ffffff')
      lines.forEach((line, i) => {
        const p = ease.out(win(t, 0.35 + i * 0.1, 0.6))
        ctx.save()
        ctx.globalAlpha *= p
        ctx.fillText(line, ax, capBase(y + titleTop + lh * i + lh / 2, size) + (1 - p) * 30 * u + lift)
        ctx.restore()
      })
    }
  },
  {
    name: 'kinetic-text',
    label: 'Kinetic text',
    category: 'Titles',
    description: 'Big words that pop in one by one; wrap words in *asterisks* to highlight them.',
    defaultDuration: 4,
    props: {
      text: prop.text('Text', 'Make *every* word count'),
      font: prop.select('Font', 'Montserrat', ['Montserrat', 'Bebas Neue', 'Impact']),
      size: prop.num('Size', 130, 40, 300, 1, 'px at 1080p'),
      color: prop.color('Color', '#ffffff'),
      highlight: prop.color('Highlight color', '#ffe14d', 'Color of *highlighted* words'),
      uppercase: prop.bool('Uppercase', true),
      outline: prop.bool('Outline', false, 'Black outline for busy footage'),
      interval: prop.num('Word interval', 0.28, 0.05, 1.5, 0.01, 'Seconds between words')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.3, 0.4)
      const family = str(props, 'font') || 'Montserrat'
      const size = num(props, 'size', 130) * u
      font(ctx, size, family === 'Montserrat' ? 900 : 400, family)
      let hi = false
      const words = str(props, 'text')
        .split(/\s+/)
        .filter(Boolean)
        .map((raw) => {
          const ends = raw.length > 1 && raw.endsWith('*')
          if (raw.startsWith('*')) hi = true
          const text = raw.replace(/\*/g, '')
          const word = { text: flag(props, 'uppercase') ? text.toUpperCase() : text, hi }
          if (ends) hi = false
          return word
        })
        .filter((w) => w.text)
      const space = ctx.measureText(' ').width
      const lineWidths: number[] = [0]
      const placed = words.map((w) => {
        const ww = ctx.measureText(w.text).width
        let line = lineWidths.length - 1
        if (lineWidths[line] > 0 && lineWidths[line] + space + ww > W * 0.86) {
          lineWidths.push(0)
          line++
        }
        const x = lineWidths[line] + (lineWidths[line] > 0 ? space : 0)
        lineWidths[line] = x + ww
        return { ...w, w: ww, line, x }
      })
      const lh = size * 1.12
      const top = H / 2 - (lineWidths.length * lh) / 2
      const step = Math.min(num(props, 'interval', 0.28), Math.max(0.06, (duration - 0.9) / Math.max(1, placed.length)))
      ctx.textAlign = 'center'
      ctx.lineJoin = 'round'
      shadow(ctx, 'rgba(0,0,0,0.45)', 20 * u, 0, 6 * u)
      placed.forEach((w, i) => {
        const p = win(t, 0.05 + i * step, 0.32)
        if (p <= 0) return
        const s = (0.45 + 0.55 * ease.outBack(p)) * (1 - 0.15 * oe)
        ctx.save()
        ctx.globalAlpha *= clamp(p * 3, 0, 1) * (1 - oe)
        ctx.translate((W - lineWidths[w.line]) / 2 + w.x + w.w / 2, top + lh * w.line + lh / 2)
        ctx.scale(s, s)
        if (flag(props, 'outline')) {
          ctx.strokeStyle = '#000000'
          ctx.lineWidth = size * 0.12
          ctx.strokeText(w.text, 0, size * 0.35)
        }
        ctx.fillStyle = w.hi ? col(props, 'highlight', '#ffe14d') : col(props, 'color', '#ffffff')
        ctx.fillText(w.text, 0, size * 0.35)
        ctx.restore()
      })
    }
  },
  {
    name: 'quote',
    label: 'Quote',
    category: 'Titles',
    description: 'Elegant quote card with a large quotation mark and an author line.',
    defaultDuration: 6,
    props: {
      quote: prop.text('Quote', 'Simplicity is the ultimate sophistication.'),
      author: prop.str('Author', 'Leonardo da Vinci'),
      size: prop.num('Text size', 60, 24, 140, 1, 'px at 1080p'),
      color: prop.color('Text color', '#ffffff'),
      accent: prop.color('Accent', '#ff9f5a'),
      card: prop.bool('Card background', true),
      cardColor: prop.color('Card color', '#11131a'),
      cardOpacity: prop.num('Card opacity', 0.85, 0, 1, 0.01)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.6, 0.45)
      const size = num(props, 'size', 60) * u
      const accent = col(props, 'accent', '#ff9f5a')
      const card = flag(props, 'card')
      font(ctx, size, 400, 'Georgia', true)
      const lines = wrap(ctx, str(props, 'quote'), Math.min(W * 0.72, 1250 * u))
      const lh = size * 1.32
      const author = str(props, 'author')
      const pad = 72 * u
      const markRoom = 60 * u
      const cardW = Math.max(widest(ctx, lines), 300 * u) + pad * 2
      const cardH = pad * 2 + markRoom + lines.length * lh + (author ? 70 * u : 0)
      const x = (W - cardW) / 2
      const y = (H - cardH) / 2
      const sc = 0.94 + 0.06 * ie
      ctx.globalAlpha *= 1 - oe
      ctx.translate(W / 2, H / 2)
      ctx.scale(sc, sc)
      ctx.translate(-W / 2, -H / 2)
      if (card) {
        ctx.save()
        ctx.globalAlpha *= ie
        shadow(ctx, 'rgba(0,0,0,0.45)', 40 * u, 0, 16 * u)
        ctx.fillStyle = alpha(col(props, 'cardColor', '#11131a'), num(props, 'cardOpacity', 0.85))
        rr(ctx, x, y, cardW, cardH, 30 * u)
        ctx.fill()
        ctx.restore()
      }
      const qp = win(t, 0.1, 0.5)
      ctx.save()
      ctx.globalAlpha *= ease.out(qp)
      font(ctx, 260 * u, 700, 'Georgia')
      ctx.fillStyle = accent
      ctx.textAlign = 'left'
      // glyph top sits pad/2 below the card top, whatever the font's metrics
      const markTop = y + pad * 0.5 + ctx.measureText('“').actualBoundingBoxAscent
      ctx.fillText('“', x + pad * 0.45, markTop - (1 - ease.outBack(qp)) * 40 * u)
      ctx.restore()
      font(ctx, size, 400, 'Georgia', true)
      ctx.fillStyle = col(props, 'color', '#ffffff')
      ctx.textAlign = 'left'
      if (!card) shadow(ctx, 'rgba(0,0,0,0.6)', 16 * u, 0, 3 * u)
      lines.forEach((line, i) => {
        const p = ease.out(win(t, 0.25 + i * 0.12, 0.55))
        ctx.save()
        ctx.globalAlpha *= p
        ctx.fillText(line, x + pad, y + pad + markRoom + lh * i + lh * 0.75 + (1 - p) * 18 * u)
        ctx.restore()
      })
      if (author) {
        const p = ease.out(win(t, 0.35 + lines.length * 0.12, 0.5))
        font(ctx, 32 * u, 700, 'Montserrat', false, 2 * u)
        ctx.globalAlpha *= p
        ctx.fillStyle = accent
        ctx.fillText(`— ${author}`, x + pad - (1 - p) * 30 * u, y + pad + markRoom + lines.length * lh + 52 * u)
      }
    }
  },
  {
    name: 'subscribe',
    label: 'Subscribe button',
    category: 'Social',
    description: 'Generic red subscribe button with a bell; an animated cursor clicks it and it turns to "subscribed".',
    defaultDuration: 3.5,
    still: 0.8, // before the click, which turns it gray
    props: {
      label: prop.str('Label', 'SUBSCRIBE'),
      doneLabel: prop.str('Clicked label', 'SUBSCRIBED'),
      color: prop.color('Button color', '#e62e2e'),
      position: prop.select('Position', 'bottom-center', POSITIONS),
      bell: prop.bool('Bell button', true),
      cursor: prop.bool('Animated cursor', true),
      scale: prop.num('Size', 1, 0.4, 2.5, 0.05)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H) * num(props, 'scale', 1)
      const label = str(props, 'label') || 'SUBSCRIBE'
      const done = str(props, 'doneLabel') || 'SUBSCRIBED'
      const h = 96 * u
      const fs = 38 * u
      font(ctx, fs, 800, 'Montserrat', false, 2 * u)
      const doneW = ctx.measureText(done).width
      const pillW = Math.max(ctx.measureText(label).width, doneW + 46 * u) + 96 * u
      const hasBell = flag(props, 'bell')
      const gap = 18 * u
      const totalW = pillW + (hasBell ? gap + h : 0)
      const { x, y } = place(str(props, 'position') || 'bottom-center', W, H, totalW, h, 90 * unit(W, H))
      const tClick = clamp(duration * 0.4, 0.9, 1.6)
      const clicked = t >= tClick + 0.06
      const press = t >= tClick && t < tClick + 0.16 ? 0.93 : 1
      const pop = ease.outBack(win(t, 0, 0.45))
      const { oe } = life(t, duration, 0.3, 0.4)
      const cy = y + h / 2
      const scale = pop * (1 - 0.2 * oe)
      ctx.globalAlpha *= clamp(t / 0.15, 0, 1) * (1 - oe)
      ctx.translate(x + totalW / 2, cy)
      ctx.scale(scale, scale)
      ctx.translate(-(x + totalW / 2), -cy)
      const pcx = x + pillW / 2
      const tx = x + pillW * 0.62
      const ty = cy + h * 0.15
      ctx.save()
      ctx.translate(pcx, cy)
      ctx.scale(press, press)
      ctx.translate(-pcx, -cy)
      shadow(ctx, 'rgba(0,0,0,0.4)', 26 * u, 0, 8 * u)
      ctx.fillStyle = clicked ? '#3a3d46' : col(props, 'color', '#e62e2e')
      rr(ctx, x, y, pillW, h, h / 2)
      ctx.fill()
      noShadow(ctx)
      const rp = win(t, tClick, 0.5)
      if (rp > 0 && rp < 1) {
        ctx.save()
        rr(ctx, x, y, pillW, h, h / 2)
        ctx.clip()
        ctx.fillStyle = `rgba(255,255,255,${0.35 * (1 - rp)})`
        ctx.beginPath()
        ctx.arc(tx, ty, rp * pillW, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
      ctx.fillStyle = '#ffffff'
      if (clicked) {
        const left = pcx - (doneW + 46 * u) / 2
        checkMark(ctx, left + 14 * u, cy, 26 * u, win(t, tClick + 0.06, 0.25), '#ffffff', 6 * u)
        ctx.textAlign = 'left'
        ctx.fillText(done, left + 46 * u, capBase(cy, fs))
      } else {
        ctx.textAlign = 'center'
        ctx.fillText(label, pcx, capBase(cy, fs))
      }
      ctx.restore()
      if (hasBell) {
        const bx = x + pillW + gap + h / 2
        ctx.save()
        shadow(ctx, 'rgba(0,0,0,0.4)', 22 * u, 0, 6 * u)
        ctx.fillStyle = '#1d2027'
        ctx.beginPath()
        ctx.arc(bx, cy, h / 2, 0, Math.PI * 2)
        ctx.fill()
        noShadow(ctx)
        const since = t - tClick - 0.15
        const ring = since > 0 ? Math.sin(since * 28) * 0.35 * Math.max(0, 1 - since / 0.9) : 0
        ctx.translate(bx, cy)
        ctx.rotate(ring)
        bell(ctx, 0, 0, h / 84, '#ffffff')
        ctx.restore()
      }
      if (flag(props, 'cursor')) {
        const k1 = ease.inOut(win(t, tClick - 0.75, 0.75))
        const k2 = ease.in(win(t, tClick + 0.3, 0.6))
        ctx.save()
        ctx.globalAlpha *= win(t, tClick - 0.8, 0.2) * (1 - k2)
        cursor(ctx, tx + (1 - k1) * 260 * u + k2 * 140 * u, ty + (1 - k1) * 220 * u + k2 * 180 * u, 1.7 * u * press)
        ctx.restore()
      }
    }
  },
  {
    name: 'social-handle',
    label: 'Social handle',
    category: 'Social',
    description: 'Pill with an @ icon and your handle that expands in; platform only sets the icon color (no logos).',
    defaultDuration: 4,
    props: {
      handle: prop.str('Handle', '@yourhandle'),
      platform: prop.select('Platform color', 'generic', Object.keys(PLATFORM_COLORS)),
      position: prop.select('Position', 'bottom-left', POSITIONS),
      textColor: prop.color('Text color', '#ffffff'),
      bg: prop.color('Pill color', '#101218'),
      bgOpacity: prop.num('Pill opacity', 0.9, 0, 1, 0.01),
      scale: prop.num('Size', 1, 0.4, 2.5, 0.05)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H) * num(props, 'scale', 1)
      const handle = str(props, 'handle')
      const d = 84 * u
      const fs = 40 * u
      font(ctx, fs, 700)
      const fullW = d + 22 * u + ctx.measureText(handle).width + 40 * u
      const { x, y } = place(str(props, 'position') || 'bottom-left', W, H, fullW, d, 80 * unit(W, H))
      const od = Math.min(0.5, duration * 0.35)
      const o = win(t, duration - od, od)
      const iconP = ease.outBack(win(t, 0, 0.4)) * (1 - ease.in(clamp((o - 0.55) / 0.45, 0, 1)))
      const expand = ease.inOut(win(t, 0.25, 0.5)) * (1 - ease.inOut(clamp((o - 0.15) / 0.55, 0, 1)))
      const textP = ease.out(win(t, 0.45, 0.4)) * (1 - clamp(o / 0.35, 0, 1))
      const cy = y + d / 2
      shadow(ctx, 'rgba(0,0,0,0.35)', 22 * u, 0, 6 * u)
      if (expand > 0) {
        ctx.fillStyle = alpha(col(props, 'bg', '#101218'), num(props, 'bgOpacity', 0.9))
        rr(ctx, x, y, d + (fullW - d) * expand, d, d / 2)
        ctx.fill()
      }
      if (iconP > 0) {
        ctx.save()
        ctx.translate(x + d / 2, cy)
        ctx.scale(iconP, iconP)
        ctx.fillStyle = PLATFORM_COLORS[str(props, 'platform')] ?? PLATFORM_COLORS.generic
        ctx.beginPath()
        ctx.arc(0, 0, d / 2, 0, Math.PI * 2)
        ctx.fill()
        noShadow(ctx)
        ctx.fillStyle = '#ffffff'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        font(ctx, 46 * u, 800)
        ctx.fillText('@', 0, 0)
        ctx.restore()
      }
      noShadow(ctx)
      ctx.beginPath()
      ctx.rect(x + d, y, (fullW - d) * expand, d)
      ctx.clip()
      ctx.globalAlpha *= textP
      font(ctx, fs, 700)
      ctx.fillStyle = col(props, 'textColor', '#ffffff')
      ctx.textAlign = 'left'
      ctx.fillText(handle, x + d + 22 * u - (1 - textP) * 24 * u, capBase(cy, fs))
    }
  },
  {
    name: 'cta-banner',
    label: 'Call to action',
    category: 'Social',
    description: 'Rounded call-to-action banner (e.g. "Link in bio") with optional emoji icon and gentle pulse.',
    defaultDuration: 4,
    props: {
      text: prop.str('Text', 'Link in bio'),
      subtext: prop.str('Subtext', '', 'Optional second line'),
      icon: prop.str('Emoji icon', '👉', 'Empty for none'),
      bg: prop.color('Color', ACCENT),
      textColor: prop.color('Text color', '#ffffff'),
      position: prop.select('Position', 'bottom-center', POSITIONS),
      pulse: prop.bool('Pulse', true),
      scale: prop.num('Size', 1, 0.4, 2.5, 0.05)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H) * num(props, 'scale', 1)
      const text = str(props, 'text')
      const sub = str(props, 'subtext')
      const icon = str(props, 'icon')
      const ts = 50 * u
      const ss = 30 * u
      font(ctx, ts, 800)
      const tw = ctx.measureText(text).width
      font(ctx, ss, 600)
      const sw = sub ? ctx.measureText(sub).width : 0
      const iconS = icon ? 58 * u : 0
      const padX = 44 * u
      const h = sub ? 132 * u : 104 * u
      const w = padX * 2 + (icon ? iconS + 22 * u : 0) + Math.max(tw, sw)
      const { x, y } = place(str(props, 'position') || 'bottom-center', W, H, w, h, 90 * unit(W, H))
      const { ie, oe, a } = life(t, duration, 0.55, 0.4)
      const pulse = flag(props, 'pulse') ? 1 + 0.03 * Math.sin((t - 0.55) * Math.PI * 2.2) * win(t, 0.55, 0.3) : 1
      const cx = x + w / 2
      const cy = y + h / 2
      ctx.globalAlpha *= a
      ctx.translate(cx, cy + (1 - ie + oe) * 70 * u)
      ctx.scale(pulse, pulse)
      ctx.translate(-cx, -cy)
      const base = col(props, 'bg', ACCENT)
      const g = ctx.createLinearGradient(0, y, 0, y + h)
      g.addColorStop(0, shade(base, 0.14))
      g.addColorStop(1, shade(base, -0.12))
      shadow(ctx, alpha(base, 0.55), 34 * u, 0, 10 * u)
      ctx.fillStyle = g
      rr(ctx, x, y, w, h, sub ? 30 * u : h / 2)
      ctx.fill()
      noShadow(ctx)
      let tx = x + padX
      if (icon) {
        ctx.font = `${iconS}px ${EMOJI_FONT}`
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(icon, tx + Math.sin(t * 6) * 6 * u, cy)
        ctx.textBaseline = 'alphabetic'
        tx += iconS + 22 * u
      }
      ctx.fillStyle = col(props, 'textColor', '#ffffff')
      ctx.textAlign = 'left'
      font(ctx, ts, 800)
      if (sub) {
        ctx.fillText(text, tx, capBase(y + h * 0.36, ts))
        font(ctx, ss, 600)
        ctx.globalAlpha *= 0.85
        ctx.fillText(sub, tx, capBase(y + h * 0.7, ss))
      } else ctx.fillText(text, tx, capBase(cy, ts))
    }
  },
  {
    name: 'progress-bar',
    label: 'Progress bar',
    category: 'Data',
    description: 'Thin bar on the top or bottom edge that fills with video progress (whole project or this clip).',
    defaultDuration: 10,
    tile: { thickness: 60 },
    props: {
      mode: prop.select('Fills over', 'project', ['project', 'clip'], 'project: whole video; clip: this clip'),
      position: prop.select('Edge', 'bottom', ['bottom', 'top']),
      color: prop.color('Color', ACCENT),
      trackColor: prop.color('Track color', '#ffffff'),
      trackOpacity: prop.num('Track opacity', 0.2, 0, 1, 0.01),
      thickness: prop.num('Thickness', 10, 2, 60, 1, 'px at 1080p'),
      glow: prop.bool('Glow', true)
    },
    render({ ctx, W, H, t, duration, progress, props, projectTime, projectDuration }) {
      const u = unit(W, H)
      const th = num(props, 'thickness', 10) * u
      const p = str(props, 'mode') === 'clip' || projectDuration <= 0 ? progress : clamp(projectTime / projectDuration, 0, 1)
      const y = str(props, 'position') === 'top' ? 0 : H - th
      ctx.globalAlpha *= win(t, 0, 0.3) * (1 - win(t, duration - 0.3, 0.3))
      ctx.fillStyle = alpha(col(props, 'trackColor', '#ffffff'), num(props, 'trackOpacity', 0.2))
      ctx.fillRect(0, y, W, th)
      const c = col(props, 'color', ACCENT)
      const g = ctx.createLinearGradient(0, 0, W, 0)
      g.addColorStop(0, shade(c, -0.15))
      g.addColorStop(1, shade(c, 0.25))
      if (flag(props, 'glow')) shadow(ctx, alpha(c, 0.8), 18 * u)
      ctx.fillStyle = g
      ctx.fillRect(0, y, W * p, th)
    }
  },
  {
    name: 'countdown',
    label: 'Countdown',
    category: 'Data',
    description: '3-2-1 countdown with a sweeping ring, ending on optional text like "GO!"; steps split the clip evenly.',
    defaultDuration: 4,
    still: 0.26, // the first number, popped in
    props: {
      from: prop.num('Count from', 3, 1, 10, 1),
      endText: prop.str('End text', 'GO!', 'Shown after 1; empty for none'),
      color: prop.color('Number color', '#ffffff'),
      accent: prop.color('Ring color', ACCENT),
      ring: prop.bool('Ring', true),
      disc: prop.bool('Dark disc', true, 'Translucent disc behind the number'),
      scale: prop.num('Size', 1, 0.3, 2.5, 0.05)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H) * num(props, 'scale', 1)
      const from = Math.max(1, Math.round(num(props, 'from', 3)))
      const end = str(props, 'endText')
      const steps = from + (end ? 1 : 0)
      const seg = duration / steps
      const k = Math.min(steps - 1, Math.floor(t / seg))
      const local = clamp((t - k * seg) / seg, 0, 1)
      const isEnd = k >= from
      const label = isEnd ? end : String(from - k)
      const R = 230 * u
      const cx = W / 2
      const cy = H / 2
      const { oe } = life(t, duration, 0.2, 0.35)
      ctx.globalAlpha *= 1 - oe
      if (flag(props, 'disc')) {
        ctx.fillStyle = 'rgba(8,9,12,0.45)'
        ctx.beginPath()
        ctx.arc(cx, cy, R + 30 * u, 0, Math.PI * 2)
        ctx.fill()
      }
      if (flag(props, 'ring')) {
        ctx.lineWidth = 16 * u
        ctx.strokeStyle = 'rgba(255,255,255,0.16)'
        ctx.beginPath()
        ctx.arc(cx, cy, R, 0, Math.PI * 2)
        ctx.stroke()
        const accent = col(props, 'accent', ACCENT)
        const sweep = Math.PI * 2 * (isEnd ? ease.out(clamp(local / 0.4, 0, 1)) : 1 - local)
        if (sweep > 0.001) {
          ctx.strokeStyle = accent
          ctx.lineCap = 'round'
          shadow(ctx, alpha(accent, 0.8), 24 * u)
          ctx.beginPath()
          ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + sweep)
          ctx.stroke()
          noShadow(ctx)
        }
      }
      const size = (isEnd ? 260 : 360) * u
      font(ctx, size, 400, 'Bebas Neue')
      const fit = Math.min(1, (R * 1.6) / Math.max(1, ctx.measureText(label).width))
      const pop = ease.outBack(clamp(local / 0.25, 0, 1)) * fit
      ctx.globalAlpha *= isEnd ? 1 : 1 - clamp((local - 0.8) / 0.2, 0, 1)
      ctx.translate(cx, cy)
      ctx.scale(pop, pop)
      ctx.textAlign = 'center'
      ctx.fillStyle = col(props, 'color', '#ffffff')
      shadow(ctx, 'rgba(0,0,0,0.4)', 20 * u, 0, 6 * u)
      ctx.fillText(label, 0, size * 0.35)
    }
  },
  {
    name: 'counter',
    label: 'Number counter',
    category: 'Data',
    description: 'Animated count-up to a number with prefix/suffix and a label, e.g. "1,000,000+ views".',
    defaultDuration: 4,
    props: {
      from: prop.num('From', 0),
      to: prop.num('To', 10000),
      prefix: prop.str('Prefix', ''),
      suffix: prop.str('Suffix', '+'),
      decimals: prop.num('Decimals', 0, 0, 3, 1),
      label: prop.str('Label', 'Subscribers'),
      countTime: prop.num('Count time', 2, 0.2, 15, 0.1, 'Seconds to reach the target'),
      font: prop.select('Font', 'Montserrat', ['Montserrat', 'Bebas Neue', 'Impact']),
      size: prop.num('Size', 180, 40, 400, 1, 'px at 1080p'),
      color: prop.color('Number color', '#ffffff'),
      accent: prop.color('Label pill color', ACCENT)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.5, 0.4)
      const dec = clamp(Math.round(num(props, 'decimals', 0)), 0, 3)
      const from = num(props, 'from', 0)
      const v = from + (num(props, 'to', 10000) - from) * ease.out(win(t, 0.15, num(props, 'countTime', 2)))
      const text = `${str(props, 'prefix')}${v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}${str(props, 'suffix')}`
      const family = str(props, 'font') || 'Montserrat'
      const weight = family === 'Montserrat' ? 900 : 400
      const size = num(props, 'size', 180) * u
      const label = str(props, 'label').toUpperCase()
      const labelSize = 40 * u
      const pillH = labelSize + 30 * u
      const top = H / 2 - (size + (label ? 30 * u + pillH : 0)) / 2
      const s = 0.85 + 0.15 * ie
      ctx.globalAlpha *= ie * (1 - oe)
      ctx.translate(W / 2, H / 2)
      ctx.scale(s, s)
      ctx.translate(-W / 2, -H / 2)
      font(ctx, size, weight, family)
      const tw = tabular(ctx, text, 0, 0, 'left', false)
      if (tw > W * 0.9) font(ctx, (size * W * 0.9) / tw, weight, family)
      ctx.fillStyle = col(props, 'color', '#ffffff')
      shadow(ctx, 'rgba(0,0,0,0.4)', 24 * u, 0, 6 * u)
      tabular(ctx, text, W / 2, capBase(top + size / 2, size), 'center')
      if (label) {
        // label on a solid pill so it reads over any footage
        font(ctx, labelSize, 800, 'Montserrat', false, 6 * u)
        const pw = ctx.measureText(label).width + 60 * u
        const py = top + size + 30 * u
        ctx.fillStyle = col(props, 'accent', ACCENT)
        rr(ctx, W / 2 - pw / 2, py, pw, pillH, pillH / 2)
        ctx.fill()
        noShadow(ctx)
        ctx.textAlign = 'center'
        ctx.fillStyle = '#ffffff'
        ctx.fillText(label, W / 2 + 3 * u, capBase(py + pillH / 2, labelSize)) // +half the letter spacing, which trails the last letter
      }
    }
  },
  {
    name: 'bar-chart',
    label: 'Bar chart',
    category: 'Data',
    description: 'Animated bar chart from label and value lists, with count-up values on a card.',
    defaultDuration: 6,
    props: {
      title: prop.str('Title', 'Monthly growth'),
      labels: prop.list('Labels', ['Jan', 'Feb', 'Mar', 'Apr', 'May']),
      values: prop.list('Values', ['12', '19', '27', '35', '48'], 'Numbers in the same order as labels'),
      suffix: prop.str('Value suffix', '', 'e.g. % or k'),
      color: prop.color('Bar color', ACCENT),
      color2: prop.color('Bar top color', '#ffb15c'),
      textColor: prop.color('Text color', '#ffffff'),
      card: prop.bool('Card background', true),
      cardColor: prop.color('Card color', '#11131a'),
      cardOpacity: prop.num('Card opacity', 0.88, 0, 1, 0.01)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.5, 0.4)
      const labels = list(props, 'labels')
      const values = list(props, 'values').map((v) => parseFloat(v.replace(/[^0-9.+-]/g, '')) || 0)
      const n = Math.max(1, values.length, labels.length)
      const hi = Math.max(0, ...values)
      const lo = Math.min(0, ...values)
      const span = Math.max(1e-9, hi - lo)
      const portrait = H > W
      const cw = W * (portrait ? 0.9 : 0.68)
      const ch = H * (portrait ? 0.42 : 0.6)
      const x0 = (W - cw) / 2
      const y0 = (H - ch) / 2
      const s = 0.96 + 0.04 * ie
      ctx.globalAlpha *= ie * (1 - oe)
      ctx.translate(W / 2, H / 2)
      ctx.scale(s, s)
      ctx.translate(-W / 2, -H / 2)
      if (flag(props, 'card')) {
        ctx.save()
        shadow(ctx, 'rgba(0,0,0,0.45)', 40 * u, 0, 14 * u)
        ctx.fillStyle = alpha(col(props, 'cardColor', '#11131a'), num(props, 'cardOpacity', 0.88))
        rr(ctx, x0, y0, cw, ch, 32 * u)
        ctx.fill()
        ctx.restore()
      }
      const pad = 56 * u
      const title = str(props, 'title')
      const titleSize = 44 * u
      const valueSize = 30 * u
      const textColor = col(props, 'textColor', '#ffffff')
      if (title) {
        font(ctx, titleSize, 800)
        ctx.fillStyle = textColor
        ctx.textAlign = 'left'
        ctx.fillText(title, x0 + pad, capBase(y0 + pad + titleSize / 2, titleSize))
      }
      const slot = (cw - pad * 2) / n
      font(ctx, 28 * u, 600)
      const labelW = widest(ctx, labels)
      const labelSize = labelW > slot * 0.92 ? (28 * u * slot * 0.92) / labelW : 28 * u
      const ax = x0 + pad
      const ay = y0 + pad + (title ? titleSize + 40 * u : 0) + valueSize + 12 * u
      const negRoom = lo < 0 ? valueSize + 12 * u : 0 // value labels of negative bars sit below them
      const ah = y0 + ch - pad - labelSize - 18 * u - negRoom - ay
      // the zero line moves up when there are negative values; those bars hang below it
      const zeroY = ay + ah * (hi / span)
      ctx.fillStyle = alpha(textColor, 0.25)
      ctx.fillRect(ax, zeroY, cw - pad * 2, 2 * u)
      const bw = slot * 0.62
      ctx.textAlign = 'center'
      for (let i = 0; i < n; i++) {
        const v = values[i] ?? 0
        const p = ease.out(win(t, 0.35 + i * 0.12, 0.7))
        const bh = ah * (Math.abs(v) / span) * p
        const bx = ax + slot * i + (slot - bw) / 2
        const by = v >= 0 ? zeroY - bh : zeroY
        if (bh > 0.5) {
          const g = ctx.createLinearGradient(0, v >= 0 ? by : by + bh, 0, zeroY)
          g.addColorStop(0, col(props, 'color2', '#ffb15c'))
          g.addColorStop(1, col(props, 'color', ACCENT))
          ctx.fillStyle = g
          rr(ctx, bx, by, bw, bh, Math.min(12 * u, bw / 2))
          ctx.fill()
        }
        if (p > 0) {
          ctx.save()
          ctx.globalAlpha *= p
          font(ctx, valueSize, 700)
          ctx.fillStyle = textColor
          const shown = Number.isInteger(v) ? Math.round(v * p).toLocaleString('en-US') : (v * p).toFixed(1)
          ctx.fillText(`${shown}${str(props, 'suffix')}`, bx + bw / 2, v >= 0 ? by - 14 * u : by + bh + valueSize * 0.85 + 8 * u)
          ctx.restore()
        }
        font(ctx, labelSize, 600)
        ctx.fillStyle = alpha(textColor, 0.7)
        ctx.fillText(labels[i] ?? '', bx + bw / 2, ay + ah + negRoom + 18 * u + labelSize * 0.8)
      }
    }
  },
  {
    name: 'bullet-list',
    label: 'Bullet list',
    category: 'Data',
    description: 'Title plus list items revealed one by one with animated check, dot or number markers.',
    defaultDuration: 6,
    props: {
      title: prop.str('Title', 'Key points'),
      items: prop.list('Items', ['Plan the story', 'Cut the slow parts', 'Add captions and music']),
      marker: prop.select('Marker', 'check', ['check', 'dot', 'number']),
      interval: prop.num('Item interval', 0.6, 0.1, 3, 0.05, 'Seconds between items'),
      size: prop.num('Text size', 52, 24, 110, 1, 'px at 1080p'),
      color: prop.color('Text color', '#ffffff'),
      accent: prop.color('Accent', ACCENT),
      card: prop.bool('Card background', true),
      cardColor: prop.color('Card color', '#11131a'),
      cardOpacity: prop.num('Card opacity', 0.86, 0, 1, 0.01)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.5, 0.4)
      const fs = num(props, 'size', 52) * u
      const title = str(props, 'title').toUpperCase()
      const md = fs * 0.95
      const lh = fs * 1.25
      const rowGap = fs * 0.5
      font(ctx, fs, 600)
      const wrapped = list(props, 'items').map((it) => wrap(ctx, it, W * (H > W ? 0.7 : 0.62)))
      const itemsW = Math.max(0, ...wrapped.map((ls) => widest(ctx, ls)))
      const titleSize = 34 * u
      font(ctx, titleSize, 800, 'Montserrat', false, 4 * u)
      const titleW = title ? ctx.measureText(title).width : 0
      const pad = 56 * u
      const titleH = title ? titleSize + 34 * u : 0
      const itemsH = wrapped.reduce((a, ls) => a + ls.length * lh, 0) + rowGap * Math.max(0, wrapped.length - 1)
      const cw = Math.max(titleW, md + 26 * u + itemsW) + pad * 2
      const ch = titleH + itemsH + pad * 2
      const x0 = (W - cw) / 2
      const y0 = (H - ch) / 2
      const accent = col(props, 'accent', ACCENT)
      ctx.globalAlpha *= 1 - oe
      if (flag(props, 'card')) {
        ctx.save()
        ctx.globalAlpha *= ie
        shadow(ctx, 'rgba(0,0,0,0.45)', 40 * u, 0, 14 * u)
        ctx.fillStyle = alpha(col(props, 'cardColor', '#11131a'), num(props, 'cardOpacity', 0.86))
        rr(ctx, x0, y0, cw, ch, 30 * u)
        ctx.fill()
        ctx.restore()
      }
      ctx.textAlign = 'left'
      if (title) {
        ctx.save()
        ctx.globalAlpha *= ie
        ctx.fillStyle = accent
        ctx.fillText(title, x0 + pad, capBase(y0 + pad + titleSize / 2, titleSize))
        ctx.restore()
      }
      const marker = str(props, 'marker')
      const step = num(props, 'interval', 0.6)
      let y = y0 + pad + titleH
      wrapped.forEach((ls, i) => {
        const ti = 0.4 + i * step
        const p = ease.out(win(t, ti, 0.45))
        if (p > 0) {
          ctx.save()
          ctx.globalAlpha *= p
          const dx = -(1 - p) * 30 * u
          const mx = x0 + pad + md / 2 + dx
          const my = y + lh / 2
          const mp = ease.outBack(win(t, ti, 0.35))
          ctx.fillStyle = accent
          ctx.beginPath()
          ctx.arc(mx, my, (marker === 'dot' ? md * 0.22 : md / 2) * mp, 0, Math.PI * 2)
          ctx.fill()
          if (marker === 'number') {
            font(ctx, md * 0.55, 800)
            ctx.fillStyle = '#ffffff'
            ctx.textAlign = 'center'
            ctx.fillText(String(i + 1), mx, capBase(my, md * 0.55))
            ctx.textAlign = 'left'
          } else if (marker !== 'dot') checkMark(ctx, mx, my, md * 0.5, win(t, ti + 0.15, 0.3), '#ffffff', md * 0.11)
          font(ctx, fs, 600)
          ctx.fillStyle = col(props, 'color', '#ffffff')
          ls.forEach((line, j) => ctx.fillText(line, x0 + pad + md + 26 * u + dx, capBase(y + lh * j + lh / 2, fs)))
          ctx.restore()
        }
        y += ls.length * lh + rowGap
      })
    }
  },
  {
    name: 'callout',
    label: 'Callout arrow',
    category: 'Overlays',
    description: 'Label box with an arrow pointing at a target point, plus a pulsing target ring.',
    defaultDuration: 4,
    props: {
      text: prop.str('Text', 'Look here!'),
      x: prop.num('Target x', 0.62, 0, 1, 0.01, 'Arrow target, 0..1 of width'),
      y: prop.num('Target y', 0.45, 0, 1, 0.01, 'Arrow target, 0..1 of height'),
      side: prop.select('Label side', 'top-left', ['top-left', 'top-right', 'bottom-left', 'bottom-right'], 'Where the label sits relative to the target'),
      distance: prop.num('Distance', 260, 80, 800, 1, 'px at 1080p from label to target'),
      bg: prop.color('Label color', ACCENT),
      color: prop.color('Text color', '#ffffff'),
      size: prop.num('Text size', 44, 20, 100, 1, 'px at 1080p')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.4, 0.4)
      const tx = num(props, 'x', 0.62) * W
      const ty = num(props, 'y', 0.45) * H
      const side = str(props, 'side') || 'top-left'
      const dist = num(props, 'distance', 260) * u
      const fs = num(props, 'size', 44) * u
      font(ctx, fs, 800)
      const lines = wrap(ctx, str(props, 'text'), W * 0.4)
      const padX = 30 * u
      const padY = 22 * u
      const bw = widest(ctx, lines) + padX * 2
      const bh = lines.length * fs * 1.2 + padY * 2
      const m = 24 * u
      const bcx = clamp(tx + (side.endsWith('left') ? -1 : 1) * dist * 0.8, bw / 2 + m, W - bw / 2 - m)
      const bcy = clamp(ty + (side.startsWith('top') ? -1 : 1) * dist * 0.6, bh / 2 + m, H - bh / 2 - m)
      const bg = col(props, 'bg', ACCENT)
      ctx.globalAlpha *= 1 - oe
      const dx = tx - bcx
      const dy = ty - bcy
      const len = Math.hypot(dx, dy) || 1
      // where the ray from the label center to the target leaves the label box
      const exit = Math.min(1, Math.abs(dx) > 1e-6 ? bw / 2 / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? bh / 2 / Math.abs(dy) : Infinity)
      const sx = bcx + dx * exit
      const sy = bcy + dy * exit
      const ring = 22 * u
      const ex = tx - (dx / len) * ring * 1.3
      const ey = ty - (dy / len) * ring * 1.3
      const lp = ease.inOut(win(t, 0.25, 0.45))
      ctx.strokeStyle = bg
      ctx.fillStyle = bg
      ctx.lineWidth = 6 * u
      ctx.lineCap = 'round'
      shadow(ctx, 'rgba(0,0,0,0.35)', 12 * u, 0, 3 * u)
      if (lp > 0 && exit < 1) {
        ctx.beginPath()
        ctx.moveTo(sx, sy)
        ctx.lineTo(sx + (ex - sx) * lp, sy + (ey - sy) * lp)
        ctx.stroke()
        if (lp > 0.9) arrowHead(ctx, sx + (ex - sx) * lp, sy + (ey - sy) * lp, Math.atan2(dy, dx), 26 * u)
      }
      const tp = ease.outBack(win(t, 0.55, 0.35))
      if (tp > 0) {
        const since = t - 0.55
        for (let k = 0; k < 2; k++) {
          const ph = (((since * 1.1 + k * 0.5) % 1) + 1) % 1
          ctx.save()
          ctx.globalAlpha *= (1 - ph) * 0.8 * clamp(since * 3, 0, 1)
          ctx.lineWidth = 4 * u
          ctx.beginPath()
          ctx.arc(tx, ty, ring * (0.6 + ph * 1.6), 0, Math.PI * 2)
          ctx.stroke()
          ctx.restore()
        }
        ctx.beginPath()
        ctx.arc(tx, ty, ring * 0.45 * tp, 0, Math.PI * 2)
        ctx.fill()
      }
      const bp = ease.outBack(win(t, 0, 0.4))
      ctx.translate(bcx, bcy)
      ctx.scale(bp, bp)
      rr(ctx, -bw / 2, -bh / 2, bw, bh, 18 * u)
      ctx.fill()
      noShadow(ctx)
      ctx.fillStyle = col(props, 'color', '#ffffff')
      ctx.textAlign = 'center'
      lines.forEach((l, i) => ctx.fillText(l, 0, capBase(-bh / 2 + padY + fs * 1.2 * i + fs * 0.6, fs)))
    }
  },
  {
    name: 'highlight-box',
    label: 'Highlight box',
    category: 'Overlays',
    description: 'Outline rectangle or circle that draws itself around a region to focus attention, optionally dimming the rest.',
    defaultDuration: 3,
    props: {
      x: prop.num('Center x', 0.5, 0, 1, 0.01, '0..1 of width'),
      y: prop.num('Center y', 0.5, 0, 1, 0.01, '0..1 of height'),
      w: prop.num('Width', 0.32, 0.02, 1, 0.01, 'Fraction of canvas width'),
      h: prop.num('Height', 0.22, 0.02, 1, 0.01, 'Fraction of canvas height'),
      shape: prop.select('Shape', 'rect', ['rect', 'circle']),
      color: prop.color('Color', '#ffe14d'),
      thickness: prop.num('Thickness', 8, 1, 40, 1, 'px at 1080p'),
      radius: prop.num('Corner radius', 18, 0, 200, 1, 'px at 1080p (rect)'),
      dim: prop.num('Dim outside', 0, 0, 0.9, 0.01, 'Darkness outside the region')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.3, 0.35)
      const rw = num(props, 'w', 0.32) * W
      const rh = num(props, 'h', 0.22) * H
      const rx = num(props, 'x', 0.5) * W - rw / 2
      const ry = num(props, 'y', 0.5) * H - rh / 2
      const circle = str(props, 'shape') === 'circle'
      const path = (): void => {
        if (circle) {
          ctx.beginPath()
          ctx.ellipse(rx + rw / 2, ry + rh / 2, rw / 2, rh / 2, 0, 0, Math.PI * 2)
        } else rr(ctx, rx, ry, rw, rh, num(props, 'radius', 18) * u)
      }
      ctx.globalAlpha *= 1 - oe
      const dim = num(props, 'dim', 0)
      if (dim > 0) {
        ctx.fillStyle = `rgba(0,0,0,${clamp(dim, 0, 1) * ease.out(win(t, 0, 0.4))})`
        path()
        ctx.rect(0, 0, W, H)
        ctx.fill('evenodd')
      }
      const p = ease.inOut(win(t, 0.05, 0.7))
      if (p <= 0) return
      const a = rw / 2
      const b = rh / 2
      const per = circle ? Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b))) : 2 * (rw + rh)
      const c = col(props, 'color', '#ffe14d')
      ctx.lineWidth = num(props, 'thickness', 8) * u
      ctx.strokeStyle = c
      ctx.lineCap = 'round'
      ctx.setLineDash([per * p, per])
      shadow(ctx, alpha(c, 0.7), (14 + 8 * Math.sin(t * 4) * win(t, 0.75, 0.3)) * u)
      path()
      ctx.stroke()
    }
  },
  {
    name: 'spotlight',
    label: 'Spotlight',
    category: 'Overlays',
    description: 'Darkens the frame except a soft circle at a target point, closing in like a spotlight.',
    defaultDuration: 3,
    props: {
      x: prop.num('Center x', 0.5, 0, 1, 0.01),
      y: prop.num('Center y', 0.45, 0, 1, 0.01),
      radius: prop.num('Radius', 0.22, 0.03, 1, 0.01, 'Fraction of the shorter canvas side'),
      darkness: prop.num('Darkness', 0.72, 0, 1, 0.01),
      softness: prop.num('Edge softness', 0.35, 0, 1, 0.01),
      color: prop.color('Color', '#000000')
    },
    render({ ctx, W, H, t, duration, props }) {
      const cx = num(props, 'x', 0.5) * W
      const cy = num(props, 'y', 0.45) * H
      const base = num(props, 'radius', 0.22) * Math.min(W, H)
      const maxR = Math.hypot(W, H)
      const pin = ease.inOut(win(t, 0, 0.7))
      const pout = ease.inOut(win(t, duration - 0.5, 0.5))
      const r1 = maxR + (base - maxR) * pin
      const r = Math.max(2, r1 + (maxR - r1) * pout)
      const dark = clamp(num(props, 'darkness', 0.72), 0, 1) * pin * (1 - pout)
      const soft = clamp(num(props, 'softness', 0.35), 0.01, 1) // r0 must differ from r or the gradient paints nothing
      const c = col(props, 'color', '#000000')
      const g = ctx.createRadialGradient(cx, cy, r * (1 - soft), cx, cy, r)
      g.addColorStop(0, alpha(c, 0))
      g.addColorStop(1, alpha(c, dark))
      ctx.fillStyle = g
      ctx.fillRect(0, 0, W, H)
    }
  },
  {
    name: 'emoji',
    label: 'Emoji sticker',
    category: 'Stickers',
    description: 'Large emoji sticker with pop, bounce, wiggle, float or spin animation; position it with the clip x/y.',
    defaultDuration: 2.5,
    props: {
      emoji: prop.str('Emoji', '🔥'),
      size: prop.num('Size', 260, 40, 900, 1, 'px at 1080p'),
      animation: prop.select('Animation', 'pop', ['pop', 'bounce', 'wiggle', 'float', 'spin']),
      shadow: prop.bool('Shadow', true)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const od = Math.min(0.35, duration * 0.3)
      const o = win(t, duration - od, od)
      let sc = 1
      let rot = 0
      let dy = 0
      switch (str(props, 'animation')) {
        case 'bounce':
          dy = -(1 - bounceOut(win(t, 0, 0.9))) * H * 0.45 - Math.max(0, Math.sin((t - 0.9) * 4.5)) * 26 * u * win(t, 0.9, 0.2)
          break
        case 'wiggle':
          sc = ease.outBack(win(t, 0, 0.35))
          rot = Math.sin(t * 14) * 0.2
          break
        case 'float':
          sc = ease.out(win(t, 0, 0.5))
          dy = Math.sin(t * 2.2) * 18 * u
          rot = Math.sin(t * 1.7) * 0.1
          break
        case 'spin': {
          const p = win(t, 0, 0.7)
          sc = ease.out(p)
          rot = -(1 - ease.out(p)) * Math.PI * 2 + Math.sin(t * 2) * 0.08
          break
        }
        default:
          sc = ease.outBack(win(t, 0, 0.45)) * (1 + 0.04 * Math.sin(t * 3.2) * win(t, 0.45, 0.3))
      }
      sc *= 1 - ease.in(o)
      if (sc <= 0.001) return
      ctx.globalAlpha *= clamp(t / 0.12, 0, 1) * (1 - o)
      ctx.translate(W / 2, H / 2 + dy)
      ctx.rotate(rot)
      ctx.scale(sc, sc)
      if (flag(props, 'shadow')) shadow(ctx, 'rgba(0,0,0,0.35)', 30 * u, 0, 12 * u)
      ctx.font = `${num(props, 'size', 260) * u}px ${EMOJI_FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(str(props, 'emoji') || '🔥', 0, 0)
    }
  },
  {
    name: 'speech-bubble',
    label: 'Speech bubble',
    category: 'Overlays',
    description: 'Comic speech bubble with outline and tail; the text types on.',
    defaultDuration: 3,
    props: {
      text: prop.text('Text', 'Wait, what?!'),
      x: prop.num('Center x', 0.5, 0, 1, 0.01),
      y: prop.num('Center y', 0.3, 0, 1, 0.01),
      tail: prop.select('Tail', 'bottom-left', ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'none']),
      font: prop.select('Font', 'Montserrat', ['Montserrat', 'Comic Sans MS', 'Segoe UI', 'Impact']),
      size: prop.num('Text size', 56, 20, 140, 1, 'px at 1080p'),
      fill: prop.color('Fill', '#ffffff'),
      textColor: prop.color('Text color', '#111111'),
      stroke: prop.color('Outline', '#111111'),
      strokeWidth: prop.num('Outline width', 6, 0, 24, 1, 'px at 1080p')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { oe } = life(t, duration, 0.4, 0.3)
      const fs = num(props, 'size', 56) * u
      const family = str(props, 'font') || 'Montserrat'
      const weight = family === 'Impact' ? 400 : family === 'Comic Sans MS' ? 700 : 800
      font(ctx, fs, weight, family)
      const lines = wrap(ctx, str(props, 'text'), W * 0.42)
      const lh = fs * 1.2
      const padX = 44 * u
      const padY = 32 * u
      const bw = widest(ctx, lines) + padX * 2
      const bh = lines.length * lh + padY * 2
      const cx = num(props, 'x', 0.5) * W
      const cy = num(props, 'y', 0.3) * H
      const bx = cx - bw / 2
      const by = cy - bh / 2
      const tail = str(props, 'tail') || 'bottom-left'
      const hasTail = tail !== 'none'
      const top = tail.startsWith('top')
      const left = tail.endsWith('left')
      const sw = num(props, 'strokeWidth', 6) * u
      const inset = Math.max(2 * u, sw) // tail base sits inside the bubble so fills hide the seam
      const baseY = top ? by + inset : by + bh - inset
      const b1 = bx + bw * (left ? 0.2 : 0.66)
      const b2 = bx + bw * (left ? 0.34 : 0.8)
      const tipX = left ? bx + bw * 0.1 : bx + bw * 0.9
      const tipY = top ? by - 90 * u : by + bh + 90 * u
      const pop = ease.outBack(win(t, 0, 0.4)) * (1 - 0.3 * oe)
      const ox = hasTail ? tipX : cx
      const oy = hasTail ? tipY : cy
      ctx.globalAlpha *= clamp(t / 0.1, 0, 1) * (1 - oe)
      ctx.translate(ox, oy)
      ctx.scale(pop, pop)
      ctx.translate(-ox, -oy)
      const bubble = (): void => rr(ctx, bx, by, bw, bh, Math.min(bh / 2, 60 * u))
      const tailPath = (): void => {
        ctx.beginPath()
        ctx.moveTo(b1, baseY)
        ctx.lineTo(tipX, tipY)
        ctx.lineTo(b2, baseY)
        ctx.closePath()
      }
      shadow(ctx, 'rgba(0,0,0,0.3)', 24 * u, 0, 8 * u)
      if (sw > 0) {
        // stroke both shapes first, then fill both: the fills cover the inner seam
        ctx.lineWidth = sw * 2
        ctx.lineJoin = 'round'
        ctx.strokeStyle = col(props, 'stroke', '#111111')
        bubble()
        ctx.stroke()
        if (hasTail) {
          tailPath()
          ctx.stroke()
        }
        noShadow(ctx)
      }
      ctx.fillStyle = col(props, 'fill', '#ffffff')
      bubble()
      ctx.fill()
      if (hasTail) {
        tailPath()
        ctx.fill()
      }
      noShadow(ctx)
      // type on by code point so emoji are never cut in half
      const chars = lines.map((l) => [...l])
      const total = chars.reduce((a, l) => a + l.length, 0)
      let left2 = Math.floor(total * win(t, 0.2, clamp(total * 0.03, 0.25, 1.2)))
      ctx.fillStyle = col(props, 'textColor', '#111111')
      ctx.textAlign = 'left'
      lines.forEach((l, i) => {
        if (left2 <= 0) return
        ctx.fillText(chars[i].slice(0, left2).join(''), cx - ctx.measureText(l).width / 2, capBase(by + padY + lh * i + lh / 2, fs))
        left2 -= chars[i].length
      })
    }
  },
  {
    name: 'news-ticker',
    label: 'News ticker',
    category: 'Overlays',
    description: 'Edge bar with a label block and continuously scrolling text.',
    defaultDuration: 10,
    tile: { height: 200 },
    props: {
      label: prop.str('Label', 'BREAKING'),
      text: prop.text('Text', 'Your scrolling headline goes here   •   Add more items separated by bullets'),
      speed: prop.num('Speed', 160, 20, 800, 5, 'px per second at 1080p'),
      position: prop.select('Edge', 'bottom', ['bottom', 'top']),
      height: prop.num('Height', 76, 30, 200, 1, 'px at 1080p'),
      bg: prop.color('Bar color', '#11131a'),
      labelBg: prop.color('Label color', '#e63946'),
      textColor: prop.color('Text color', '#ffffff')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.45, 0.4)
      const h = num(props, 'height', 76) * u
      const top = str(props, 'position') === 'top'
      const y = (top ? 0 : H - h) + (1 - ie + oe) * h * 1.3 * (top ? -1 : 1)
      ctx.fillStyle = col(props, 'bg', '#11131a')
      shadow(ctx, 'rgba(0,0,0,0.4)', 20 * u, 0, (top ? 6 : -6) * u)
      ctx.fillRect(0, y, W, h)
      noShadow(ctx)
      ctx.fillStyle = col(props, 'labelBg', '#e63946')
      ctx.fillRect(0, top ? y + h - 3 * u : y, W, 3 * u)
      const label = str(props, 'label').toUpperCase()
      const fs = h * 0.4
      font(ctx, fs, 900, 'Montserrat', false, 3 * u)
      const lw = label ? ctx.measureText(label).width + 56 * u : 0
      const slant = label ? h * 0.35 : 0
      if (label) {
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(lw + slant, y)
        ctx.lineTo(lw, y + h)
        ctx.lineTo(0, y + h)
        ctx.closePath()
        ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.textAlign = 'left'
        ctx.fillText(label, 28 * u, capBase(y + h / 2, fs))
      }
      const text = str(props, 'text')
      font(ctx, fs, 600)
      const tw = ctx.measureText(text).width
      const period = tw + 120 * u
      const startX = lw + slant + 20 * u
      ctx.beginPath()
      ctx.rect(startX, y, W - startX, h)
      ctx.clip()
      ctx.fillStyle = col(props, 'textColor', '#ffffff')
      ctx.textAlign = 'left'
      // copies enter from the right edge and repeat every `period`
      const base = W - t * num(props, 'speed', 160) * u
      for (let k = Math.max(0, Math.ceil((startX - tw - base) / period)); base + k * period < W; k++) ctx.fillText(text, base + k * period, capBase(y + h / 2, fs))
    }
  },
  {
    name: 'gradient-bg',
    label: 'Gradient',
    category: 'Effects',
    description: 'Full-frame animated gradient background (soft moving blobs, linear or radial) for intros and titles.',
    defaultDuration: 5,
    props: {
      style: prop.select('Style', 'blobs', ['blobs', 'linear', 'radial']),
      color1: prop.color('Base color', '#1f1410'),
      color2: prop.color('Color 2', '#c2410c'),
      color3: prop.color('Color 3', '#e9a23b'),
      angle: prop.num('Angle', 135, 0, 360, 1, 'Degrees (linear)'),
      speed: prop.num('Motion speed', 0.15, 0, 2, 0.01)
    },
    render({ ctx, W, H, t, duration, props }) {
      ctx.globalAlpha *= win(t, 0, 0.4) * (1 - win(t, duration - 0.4, 0.4))
      const c1 = col(props, 'color1', '#1f1410')
      const c2 = col(props, 'color2', '#c2410c')
      const c3 = col(props, 'color3', '#e9a23b')
      const T = t * num(props, 'speed', 0.15) * Math.PI * 2
      const style = str(props, 'style') || 'blobs'
      if (style === 'linear') {
        const ang = ((num(props, 'angle', 135) + Math.sin(T) * 20) * Math.PI) / 180
        const L = Math.hypot(W, H) / 2
        const g = ctx.createLinearGradient(W / 2 - Math.cos(ang) * L, H / 2 - Math.sin(ang) * L, W / 2 + Math.cos(ang) * L, H / 2 + Math.sin(ang) * L)
        g.addColorStop(0, c1)
        g.addColorStop(0.55, c2)
        g.addColorStop(1, c3)
        ctx.fillStyle = g
        ctx.fillRect(0, 0, W, H)
        return
      }
      if (style === 'radial') {
        const cx = W / 2 + Math.cos(T) * W * 0.15
        const cy = H / 2 + Math.sin(T * 0.8) * H * 0.15
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(W, H) * 0.7)
        g.addColorStop(0, c3)
        g.addColorStop(0.35, c2)
        g.addColorStop(1, c1)
        ctx.fillStyle = g
        ctx.fillRect(0, 0, W, H)
        return
      }
      ctx.fillStyle = c1
      ctx.fillRect(0, 0, W, H)
      const R = Math.max(W, H) * 0.65
      const blobs: [string, number, number, number][] = [
        [c2, 0.9, 1.3, 0],
        [c3, 1.2, 0.7, 2.1],
        [c2, 0.6, 1.1, 4.2]
      ]
      for (const [c, fx, fy, ph] of blobs) {
        const bx = W * (0.5 + 0.38 * Math.sin(T * fx + ph))
        const by = H * (0.5 + 0.38 * Math.cos(T * fy + ph * 1.3))
        const g = ctx.createRadialGradient(bx, by, 0, bx, by, R)
        g.addColorStop(0, alpha(c, 0.75))
        g.addColorStop(1, alpha(c, 0))
        ctx.fillStyle = g
        ctx.fillRect(0, 0, W, H)
      }
    }
  },
  {
    name: 'vignette',
    label: 'Vignette',
    category: 'Effects',
    description: 'Darkened soft edges that pull focus to the center of the frame.',
    defaultDuration: 10,
    props: {
      strength: prop.num('Strength', 0.6, 0, 1, 0.01),
      size: prop.num('Clear center', 0.55, 0, 0.95, 0.01, 'Fraction of the frame left untouched'),
      color: prop.color('Color', '#000000')
    },
    render({ ctx, W, H, t, duration, props }) {
      ctx.globalAlpha *= win(t, 0, 0.4) * (1 - win(t, duration - 0.4, 0.4))
      const R = (W / 2) * Math.SQRT2
      const c = col(props, 'color', '#000000')
      const strength = clamp(num(props, 'strength', 0.6), 0, 1)
      // squash a circle into the frame's aspect so corners get equal falloff
      ctx.translate(W / 2, H / 2)
      ctx.scale(1, H / W)
      const g = ctx.createRadialGradient(0, 0, R * clamp(num(props, 'size', 0.55), 0, 0.95), 0, 0, R)
      g.addColorStop(0, alpha(c, 0))
      g.addColorStop(0.5, alpha(c, strength * 0.35))
      g.addColorStop(1, alpha(c, strength))
      ctx.fillStyle = g
      ctx.fillRect(-W / 2, -W / 2, W, W)
    }
  },
  {
    name: 'letterbox',
    label: 'Letterbox bars',
    category: 'Effects',
    description: 'Cinematic bars that slide in to crop the frame to a wide aspect ratio.',
    defaultDuration: 10,
    props: {
      ratio: prop.select('Aspect ratio', '2.39', ['2.39', '2.0', '1.85', '1.0']),
      color: prop.color('Color', '#000000')
    },
    render({ ctx, W, H, t, duration, props }) {
      const bar = Math.max(0, (H - W / (parseFloat(str(props, 'ratio')) || 2.39)) / 2)
      const p = ease.inOut(win(t, 0, 0.7)) * (1 - ease.inOut(win(t, duration - 0.6, 0.6)))
      ctx.fillStyle = col(props, 'color', '#000000')
      ctx.fillRect(0, 0, W, bar * p)
      ctx.fillRect(0, H - bar * p, W, bar * p)
    }
  },
  {
    name: 'flash',
    label: 'Flash',
    category: 'Effects',
    description: 'A short hit of light or color over everything below it, for a beat, a reaction or a key word. Put it at the moment of the hit.',
    defaultDuration: 0.42,
    still: 0.12,
    props: {
      color: prop.color('Color', '#ffffff', 'White lights the picture up, a strong color tints it'),
      strength: prop.num('Strength', 2.1, 0, 4, 0.05, 'How many times brighter that color gets at the peak. The other modes: opacity, up to 1'),
      rise: prop.num('Rise', 0.12, 0, 1, 0.01, 'Seconds to the peak'),
      mode: prop.select('Mode', 'light', ['light', 'cover', 'add', 'overlay'], 'light = like a lamp in the scene, cover = paint, add = glow, overlay = colored contrast')
    },
    render({ ctx, W, H, t, duration, props }) {
      const rise = clamp(num(props, 'rise', 0.12), 0, duration)
      const e = t < rise ? t / rise : 1 - win(t, rise, duration - rise)
      const strength = Math.max(0, num(props, 'strength', 2.1))
      const mode = str(props, 'mode')
      const color = (rgb(col(props, 'color', '#ffffff')) ?? [255, 255, 255]).slice(0, 3)
      const blend = ({ cover: 'source-over', add: 'lighter', overlay: 'overlay' } as Record<string, GlobalCompositeOperation>)[mode]
      if (blend) {
        ctx.globalCompositeOperation = blend
        ctx.globalAlpha *= Math.min(1, strength) * e
        ctx.fillStyle = `rgb(${color.join(',')})`
        ctx.fillRect(0, 0, W, H)
        return
      }
      // the picture times a gain per color channel: multiply can only darken, color-dodge divides by 1 - source
      const gain = color.map((c) => 1 + ((c / 255) * strength - 1) * e)
      const pass = (op: GlobalCompositeOperation, f: (g: number) => number): void => {
        const c = gain.map((g) => Math.round(f(g) * 255))
        ctx.globalCompositeOperation = op
        ctx.fillStyle = `rgb(${c.join(',')})`
        ctx.fillRect(0, 0, W, H)
      }
      if (gain.some((g) => g < 1)) pass('multiply', (g) => Math.min(1, g))
      if (gain.some((g) => g > 1)) pass('color-dodge', (g) => 1 - 1 / Math.max(1, g))
    }
  },
  {
    name: 'film-grain',
    label: 'Film grain',
    category: 'Effects',
    description: 'Subtle animated film grain with optional exposure flicker and scratches for a vintage look.',
    defaultDuration: 10,
    props: {
      amount: prop.num('Amount', 0.35, 0, 1, 0.01),
      size: prop.num('Grain size', 2, 1, 6, 0.5, 'px at 1080p'),
      fps: prop.num('Grain rate', 24, 6, 60, 1, 'New grain pattern per second'),
      flicker: prop.bool('Flicker', true),
      scratches: prop.bool('Scratches', false)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const amount = clamp(num(props, 'amount', 0.35), 0, 1)
      ctx.globalAlpha *= win(t, 0, 0.3) * (1 - win(t, duration - 0.3, 0.3))
      const r = prng(Math.floor(t * num(props, 'fps', 24)) * 7919 + 101)
      const gs = num(props, 'size', 2) * u
      const pattern = ctx.createPattern(grainTile(), 'repeat')
      if (pattern) {
        // a fresh random offset into the same noise tile on every grain frame reads as new grain
        const ox = Math.floor(r() * GRAIN_TILE)
        const oy = Math.floor(r() * GRAIN_TILE)
        ctx.save()
        ctx.globalAlpha *= amount
        ctx.scale(gs, gs)
        ctx.translate(-ox, -oy)
        ctx.fillStyle = pattern
        ctx.fillRect(ox, oy, W / gs + 1, H / gs + 1)
        ctx.restore()
      }
      if (flag(props, 'flicker')) {
        const v = r()
        ctx.save()
        ctx.globalAlpha *= Math.abs(v - 0.5) * 0.12 * amount
        ctx.fillStyle = v > 0.5 ? '#ffffff' : '#000000'
        ctx.fillRect(0, 0, W, H)
        ctx.restore()
      }
      if (flag(props, 'scratches')) {
        ctx.strokeStyle = 'rgba(255,255,255,0.35)'
        const lines = Math.floor(r() * 3)
        for (let i = 0; i < lines; i++) {
          const x = r() * W
          ctx.lineWidth = (0.6 + r()) * u
          ctx.beginPath()
          ctx.moveTo(x, 0)
          ctx.lineTo(x + (r() - 0.5) * 30 * u, H)
          ctx.stroke()
        }
      }
    }
  },
  {
    name: 'confetti',
    label: 'Confetti',
    category: 'Stickers',
    description: 'Celebration confetti that bursts from a point or rains from the top.',
    defaultDuration: 3.5,
    props: {
      mode: prop.select('Mode', 'burst', ['burst', 'rain']),
      count: prop.num('Pieces', 140, 10, 500, 1),
      colors: prop.list('Colors', ['#e5531a', '#ffd43b', '#2f9e8f', '#f06595', '#4c9be8']),
      x: prop.num('Burst x', 0.5, 0, 1, 0.01, 'Burst origin, 0..1 of width'),
      y: prop.num('Burst y', 0.62, 0, 1, 0.01, 'Burst origin, 0..1 of height'),
      gravity: prop.num('Gravity', 1, 0.1, 3, 0.05),
      seed: prop.num('Seed', 7, 0, 9999, 1, 'Change for a different pattern')
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const colors = list(props, 'colors')
      const palette = colors.length ? colors : [ACCENT, '#ffe14d']
      const count = clamp(Math.round(num(props, 'count', 140)), 1, 800)
      const gravity = num(props, 'gravity', 1)
      const seed = Math.round(num(props, 'seed', 7))
      const burst = str(props, 'mode') !== 'rain'
      const ox = num(props, 'x', 0.5) * W
      const oy = num(props, 'y', 0.62) * H
      ctx.globalAlpha *= 1 - win(t, duration - 0.5, 0.5)
      for (let i = 0; i < count; i++) {
        const r = prng(seed * 100003 + i * 7919 + 1)
        const [r1, r2, r3, r4, r5, r6, r7, r8] = [r(), r(), r(), r(), r(), r(), r(), r()]
        let x: number
        let y: number
        let tt: number
        if (burst) {
          tt = t - r1 * 0.12
          if (tt < 0) continue
          const ang = -Math.PI / 2 + (r2 - 0.5) * Math.PI * 1.1
          const spd = (900 + r3 * 1400) * u
          const k = 1.4 + r4 // air drag
          const ex = 1 - Math.exp(-k * tt)
          const vt = (700 * u * gravity) / k // terminal velocity: paper drifts down slowly
          x = ox + (Math.cos(ang) * spd * ex) / k + Math.sin(tt * (3 + r5 * 3) + r6 * 6) * 18 * u * Math.min(1, tt)
          y = oy + vt * tt + ((Math.sin(ang) * spd - vt) * ex) / k
        } else {
          tt = t - r1 * Math.max(0.1, duration * 0.6)
          if (tt < 0) continue
          x = r2 * W + Math.sin(tt * (1.5 + r5 * 2) + r6 * 6) * 40 * u
          y = -40 * u + (280 + r3 * 380) * u * gravity * tt
        }
        if (y > H + 60 * u || x < -60 * u || x > W + 60 * u) continue
        const w = (14 + r4 * 14) * u
        ctx.save()
        ctx.translate(x, y)
        ctx.rotate(r7 * Math.PI * 2 + tt * (r8 - 0.5) * 14)
        ctx.scale(1, Math.abs(Math.cos(tt * (4 + r6 * 6) + r7 * 3)) * 0.85 + 0.15) // paper flip
        ctx.fillStyle = palette[Math.floor(r8 * palette.length) % palette.length]
        if (r3 < 0.28) {
          ctx.beginPath()
          ctx.arc(0, 0, w * 0.4, 0, Math.PI * 2)
          ctx.fill()
        } else {
          const h = w * (0.45 + r5 * 0.4)
          ctx.fillRect(-w / 2, -h / 2, w, h)
        }
        ctx.restore()
      }
    }
  },
  {
    name: 'timer-clock',
    label: 'Timer',
    category: 'Data',
    description: 'mm:ss timer counting down to zero or up over the clip, in a pill with a progress line.',
    defaultDuration: 10,
    still: 0.6,
    props: {
      mode: prop.select('Mode', 'down', ['down', 'up']),
      startAt: prop.num('Start at', 0, 0, 86400, 1, 'Seconds; 0 = clip length when counting down'),
      label: prop.str('Label', '', 'Optional small text above, e.g. TIME LEFT'),
      position: prop.select('Position', 'top-right', POSITIONS),
      size: prop.num('Size', 84, 30, 300, 1, 'px at 1080p'),
      color: prop.color('Text color', '#ffffff'),
      accent: prop.color('Accent', ACCENT),
      bg: prop.bool('Pill background', true)
    },
    render({ ctx, W, H, t, duration, props }) {
      const u = unit(W, H)
      const { ie, oe } = life(t, duration, 0.4, 0.35)
      const down = str(props, 'mode') !== 'up'
      const startAt = num(props, 'startAt', 0)
      const total = down ? (startAt > 0 ? startAt : duration) : startAt + duration
      const secs = down ? Math.max(0, total - t) : startAt + t
      const whole = down ? Math.ceil(secs - 1e-6) : Math.floor(secs + 1e-6)
      const two = (v: number): string => String(v).padStart(2, '0')
      const hh = Math.floor(whole / 3600)
      const text = hh > 0 ? `${hh}:${two(Math.floor((whole % 3600) / 60))}:${two(whole % 60)}` : `${two(Math.floor(whole / 60))}:${two(whole % 60)}`
      const fs = num(props, 'size', 84) * u
      font(ctx, fs, 800)
      const tw = tabular(ctx, text, 0, 0, 'left', false)
      const label = str(props, 'label').toUpperCase()
      const ls = fs * 0.3
      const padX = fs * 0.45
      const padY = fs * 0.28
      const labelH = label ? ls + fs * 0.15 : 0
      const w = tw + padX * 2
      const h = fs + padY * 2 + labelH + fs * 0.12
      const { x, y } = place(str(props, 'position') || 'top-right', W, H, w, h, 60 * u)
      const s = 0.9 + 0.1 * ie
      const accent = col(props, 'accent', ACCENT)
      ctx.globalAlpha *= ie * (1 - oe)
      ctx.translate(x + w / 2, y + h / 2)
      ctx.scale(s, s)
      ctx.translate(-(x + w / 2), -(y + h / 2))
      if (flag(props, 'bg')) {
        ctx.save()
        shadow(ctx, 'rgba(0,0,0,0.4)', 24 * u, 0, 8 * u)
        ctx.fillStyle = 'rgba(12,14,20,0.8)'
        rr(ctx, x, y, w, h, Math.min(h / 2, 28 * u))
        ctx.fill()
        ctx.restore()
      }
      if (label) {
        font(ctx, ls, 700, 'Montserrat', false, 3 * u)
        ctx.fillStyle = accent
        ctx.textAlign = 'center'
        ctx.fillText(label, x + w / 2, capBase(y + padY + ls / 2, ls))
      }
      font(ctx, fs, 800)
      ctx.fillStyle = col(props, 'color', '#ffffff')
      tabular(ctx, text, x + w / 2, capBase(y + padY + labelH + fs / 2, fs), 'center')
      const frac = clamp(down ? secs / Math.max(1e-6, total) : t / Math.max(1e-6, duration), 0, 1)
      const lineW = w - padX * 2
      ctx.fillStyle = 'rgba(255,255,255,0.15)'
      rr(ctx, x + padX, y + h - padY * 0.9, lineW, 6 * u, 3 * u)
      ctx.fill()
      ctx.fillStyle = accent
      rr(ctx, x + padX, y + h - padY * 0.9, lineW * frac, 6 * u, 3 * u)
      ctx.fill()
    }
  }
]

/**
 * Each render runs inside save/restore so no component leaks canvas state into the next clip.
 * Props come from users and AI agents: missing or null ones fall back to defaults, and numbers are
 * clamped to their declared range (a negative size would make arc() throw and break the frame).
 */
export const COMPONENTS: Record<string, ComponentDef> = Object.fromEntries(
  defs.map((d) => [
    d.name,
    {
      ...d,
      render(rc: ComponentRenderContext): void {
        const props: Props = {}
        for (const [k, p] of Object.entries(d.props)) {
          const v = rc.props?.[k] ?? p.default
          if (p.type !== 'number') props[k] = v
          else {
            const n = typeof v === 'number' ? v : parseFloat(String(v))
            props[k] = Number.isFinite(n) ? clamp(n, p.min ?? -Infinity, p.max ?? Infinity) : p.default
          }
        }
        rc.ctx.save()
        try {
          d.render({ ...rc, props })
        } finally {
          rc.ctx.restore()
        }
      }
    }
  ])
)

/** The moment that stands for a component in a still picture: past its entrance, before its exit. */
export const stillAt = (name: string, duration = COMPONENTS[name].defaultDuration): number => COMPONENTS[name].still ?? duration * 0.6

export function componentDefaults(name: string): Record<string, unknown> {
  const def = COMPONENTS[name]
  if (!def) return {}
  return Object.fromEntries(Object.entries(def.props).map(([k, p]) => [k, Array.isArray(p.default) ? [...p.default] : p.default]))
}

export function componentCatalog(): string {
  const blocks = defs.map((d) => {
    const props = Object.entries(d.props).map(([k, p]) => {
      const range = p.options ? p.options.join('|') : p.min !== undefined && p.max !== undefined ? `${p.min}..${p.max}` : ''
      return `  ${k} (${p.type}, ${JSON.stringify(p.default)}${range ? `, ${range}` : ''})${p.description ? `: ${p.description}` : ''}`
    })
    return `${d.name} [${d.category}, ${d.defaultDuration}s] ${d.description}\n${props.join('\n')}`
  })
  return `Components draw on the whole canvas. The clip's x/y (default 0.5) shift the graphic and scale resizes it; props below place things inside the frame. Colors are hex.\n${blocks.join('\n')}`
}
