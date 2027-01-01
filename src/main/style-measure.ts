// Measures how a finished video is edited: cuts, zooms, flashes and captions, frame by frame.
// Pure (no Electron imports, no files): the measurer feeds it small decoded frames, node:test can load it.
import type { Flash, Look, Shot } from '../shared/measured.ts'

/** Where the picture of frame A sits in frame B: grown by `scale`, moved by `dx`, `dy` (small-frame pixels). */
interface Motion {
  scale: number
  rot: number
  dx: number
  dy: number
  /** Share of the points that follow this motion, 0..1. Low after a cut. */
  fit: number
}

const still: Motion = { scale: 1, rot: 0, dx: 0, dy: 0, fit: 1 }
export const median = (v: number[]): number => {
  if (!v.length) return 0
  const s = [...v].sort((a, b) => a - b)
  return s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2
}
export const percentile = (v: number[], p: number): number => {
  if (!v.length) return 0
  const s = [...v].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)))]
}
const round = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d

// ---------- one small grey picture ----------

interface Grey {
  w: number
  h: number
  px: Float32Array
}

/** Box blur, twice, which is close enough to a Gaussian. */
function blur(g: Grey, r: number): Grey {
  const { w, h } = g
  let a = g.px
  for (let pass = 0; pass < 2; pass++) {
    const b = new Float32Array(w * h)
    for (let y = 0; y < h; y++) {
      let sum = 0
      let n = 0
      for (let x = -r; x < w; x++) {
        if (x + r < w) (sum += a[y * w + x + r]), n++
        if (x - r - 1 >= 0) (sum -= a[y * w + x - r - 1]), n--
        if (x >= 0) b[y * w + x] = sum / n
      }
    }
    const c = new Float32Array(w * h)
    for (let x = 0; x < w; x++) {
      let sum = 0
      let n = 0
      for (let y = -r; y < h; y++) {
        if (y + r < h) (sum += b[(y + r) * w + x]), n++
        if (y - r - 1 >= 0) (sum -= b[(y - r - 1) * w + x]), n--
        if (y >= 0) c[y * w + x] = sum / n
      }
    }
    a = c
  }
  return { w, h, px: a }
}

function half(g: Grey): Grey {
  const w = g.w >> 1
  const h = g.h >> 1
  const px = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = (g.px[2 * y * g.w + 2 * x] + g.px[2 * y * g.w + 2 * x + 1] + g.px[(2 * y + 1) * g.w + 2 * x] + g.px[(2 * y + 1) * g.w + 2 * x + 1]) / 4
  return { w, h, px }
}

/** Solve A x = b for a small symmetric system (n × n, row major). Null when it has no answer. */
function solve(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  for (let i = 0; i < n; i++) {
    let p = i
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r * n + i]) > Math.abs(A[p * n + i])) p = r
    if (Math.abs(A[p * n + i]) < 1e-9) return null
    if (p !== i) {
      for (let c = 0; c < n; c++) [A[i * n + c], A[p * n + c]] = [A[p * n + c], A[i * n + c]]
      ;[b[i], b[p]] = [b[p], b[i]]
    }
    for (let r = i + 1; r < n; r++) {
      const f = A[r * n + i] / A[i * n + i]
      for (let c = i; c < n; c++) A[r * n + c] -= f * A[i * n + c]
      b[r] -= f * b[i]
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let c = i + 1; c < n; c++) b[i] -= A[i * n + c] * b[c]
    b[i] /= A[i * n + i]
  }
  return b
}

const bins = new Uint32Array(1024)
/** Value below which `share` of `n` positive values lie, to a quarter: sorting them in the inner loop would be slow. */
function quick(v: Float32Array, n: number, share: number): number {
  bins.fill(0)
  for (let i = 0; i < n; i++) bins[Math.min(1023, (v[i] * 4) | 0)]++
  let k = 0
  for (let seen = 0; k < 1023 && (seen += bins[k]) < n * share; k++);
  return (k + 0.5) / 4
}

/** Pixels of A worth following: the strongest edges, spread over the picture. `skip` hides rows that hold captions. */
function points(a: Grey, skip: [number, number] | null, max = 1200): Int32Array {
  const { w, h, px } = a
  const mag = new Float32Array(w * h)
  const at = new Int32Array(w * h)
  let n = 0
  for (let y = 2; y < h - 2; y++) {
    if (skip && y / h > skip[0] && y / h < skip[1]) continue
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x
      mag[n] = Math.abs(px[i + 1] - px[i - 1]) + Math.abs(px[i + w] - px[i - w])
      at[n++] = i
    }
  }
  const cut = Math.max(2, quick(mag, n, 0.6))
  let strong = 0
  for (let k = 0; k < n; k++) if (mag[k] >= cut) at[strong++] = at[k]
  const step = Math.max(1, strong / max)
  return Int32Array.from({ length: Math.min(max, strong) }, (_, k) => at[Math.floor(k * step)])
}

/**
 * The move, turn and zoom that carry A onto B (Lucas-Kanade on edge points, outliers such as a moving person
 * down-weighted, brightness changes solved for as well because a flash must not look like a zoom).
 */
function track(a: Grey, b: Grey, from: Motion, skip: [number, number] | null, rounds = 6): Motion {
  const { w, h } = a
  const pts = points(a, skip)
  if (pts.length < 60) return { ...still, fit: 0 }
  const cx = (w - 1) / 2
  const cy = (h - 1) / 2
  let { scale, rot, dx, dy } = from
  let gain = 1
  let lift = 0
  let sigma = 0
  let inside = 0
  const res = new Float32Array(pts.length)
  const abs = new Float32Array(pts.length)
  const N = 6
  for (let it = 0; it < rounds; it++) {
    const A = new Float64Array(N * N)
    const v = new Float64Array(N)
    const J = new Float64Array(N)
    inside = 0
    for (let k = 0; k < pts.length; k++) {
      const x = (pts[k] % w) - cx
      const y = Math.floor(pts[k] / w) - cy
      const u = scale * x - rot * y + dx + cx
      const t = rot * x + scale * y + dy + cy
      res[k] = NaN
      if (u < 1 || t < 1 || u >= w - 2 || t >= h - 2) continue
      const iu = Math.floor(u)
      const it2 = Math.floor(t)
      const fu = u - iu
      const ft = t - it2
      const i = it2 * w + iu
      const p = b.px
      const s = (p[i] * (1 - fu) + p[i + 1] * fu) * (1 - ft) + (p[i + w] * (1 - fu) + p[i + w + 1] * fu) * ft
      const r = s - gain * a.px[pts[k]] - lift
      res[k] = r
      abs[inside++] = Math.abs(r)
      const wt = sigma ? Math.max(0, 1 - (r / (4.7 * sigma)) ** 2) ** 2 : 1
      if (!wt) continue
      const gx = ((p[i + 1] - p[i - 1]) * (1 - fu) + (p[i + 2] - p[i]) * fu) / 2
      const gy = ((p[i + w] - p[i - w]) * (1 - ft) + (p[i + 2 * w] - p[i]) * ft) / 2
      J[0] = gx * x + gy * y
      J[1] = -gx * y + gy * x
      J[2] = gx
      J[3] = gy
      J[4] = -a.px[pts[k]] / 100
      J[5] = -1
      for (let q = 0; q < N; q++) {
        v[q] -= wt * J[q] * r
        for (let c = q; c < N; c++) A[q * N + c] += wt * J[q] * J[c]
      }
    }
    if (inside < 50) return { ...still, fit: 0 }
    for (let q = 0; q < N; q++) {
      A[q * N + q] *= 1 + 1e-6
      for (let c = 0; c < q; c++) A[q * N + c] = A[c * N + q]
    }
    sigma = Math.max(0.6, 1.4826 * quick(abs, inside, 0.5))
    const d = solve(A, v, N)
    if (!d) return { ...still, fit: 0 }
    scale += d[0]
    rot += d[1]
    dx += d[2]
    dy += d[3]
    gain += d[4] / 100
    lift += d[5]
    if (Math.abs(scale - 1) > 0.35 || Math.abs(rot) > 0.35 || Math.hypot(dx, dy) > w * 0.6) return { ...still, fit: 0 }
  }
  let ok = 0
  for (const r of res) if (Math.abs(r) < 8) ok++
  return { scale, rot, dx, dy, fit: ok / pts.length }
}

/** The same from coarse to fine, so that fast zooms are followed too. */
function motion(a: Grey[], b: Grey[], from: Motion, skip: [number, number] | null): Motion {
  const c = track(a[1], b[1], { ...from, dx: from.dx / 2, dy: from.dy / 2 }, skip)
  const start = c.fit ? { ...c, dx: c.dx * 2, dy: c.dy * 2 } : still
  return track(a[0], b[0], start, skip, 4)
}

// ---------- the whole video ----------

/** Light and colour of one RGB frame. */
export function lookOf(rgb: Uint8Array): Look {
  const n = rgb.length / 3
  const hist = new Uint32Array(256)
  let saturation = 0
  let lit = 0
  for (let i = 0; i < rgb.length; i += 3) {
    const [r, g, b] = [rgb[i], rgb[i + 1], rgb[i + 2]]
    hist[Math.round(0.299 * r + 0.587 * g + 0.114 * b)]++
    const hi = Math.max(r, g, b)
    if (hi > 40) (saturation += 1 - Math.min(r, g, b) / hi), lit++
  }
  const at = (share: number): number => {
    let k = 0
    for (let seen = 0; k < 255 && (seen += hist[k]) < n * share; k++);
    return k / 255
  }
  return { black: at(0.02), white: at(0.98), saturation: lit ? saturation / lit : 0 }
}
/** Fine against medium detail of a grey picture: what its pixels add to blocks of 2, over what blocks of 4 add to blocks of 8. */
export function detailOf(grey: Uint8Array, width: number, height: number): number {
  const energy: number[] = []
  let [g, w, h]: [ArrayLike<number>, number, number] = [grey, width, height]
  for (let k = 0; k < 3; k++) {
    const [w2, h2] = [w >> 1, h >> 1]
    const half = new Float32Array(w2 * h2)
    let sum = 0
    for (let y = 0; y < h2; y++)
      for (let x = 0; x < w2; x++) {
        const i = 2 * (y * w + x)
        const four = [g[i], g[i + 1], g[i + w], g[i + w + 1]]
        const mean = (half[y * w2 + x] = (four[0] + four[1] + four[2] + four[3]) / 4)
        for (const v of four) sum += Math.abs(v - mean)
      }
    energy.push(sum / (w2 * h2))
    ;[g, w, h] = [half, w2, h2]
  }
  return energy[0] / Math.max(0.01, energy[2])
}
export const middleLook = (all: Look[]): Look => ({
  black: round(median(all.map((l) => l.black))),
  white: round(median(all.map((l) => l.white))),
  saturation: round(median(all.map((l) => l.saturation)))
})

const FOLLOWED = 0.3 // Motion.fit
/** Log of the zoom of a motion, NaN where the picture could not be followed. */
const zoomOf = (m: Motion): number => (m.fit > FOLLOWED ? Math.log(Math.hypot(m.scale, m.rot)) : NaN)
const PUNCH = 0.077 // log of 8 %, see statsOf

/** Where the picture begins to grow (1) or shrink (-1) by PUNCH or more within 0.2 s. `zoom`: steps of `seconds`, as logs. */
function punches(zoom: number[], seconds: number): [step: number, way: number][] {
  const out: [number, number][] = []
  const window = Math.round(0.2 / seconds)
  for (let k = 0, e = 0; k < zoom.length; k = Math.max(e, k + 1)) {
    const way = Math.sign(zoom[k])
    for (e = k; e < zoom.length && zoom[e] * way > 0.01; e++);
    const run = zoom.slice(k, e).map((v) => v * way)
    if (run.some((_, i) => run.slice(i, i + window).reduce((n, v) => n + v, 0) > PUNCH)) out.push([k, way])
  }
  return out
}

const CELLS = 4 // the picture is divided into CELLS × CELLS parts, to tell a flash from something bright moving by

/** Collects small frames of a video and says how it is cut, zoomed and lit. */
export class PictureMeter {
  private pyramid: Grey[][] = []
  private cells: Float32Array[] = []
  private looks: Look[] = []
  private jumps?: Float32Array // change from the frame before
  private readonly w: number
  private readonly h: number
  readonly fps: number

  constructor(w: number, h: number, fps: number) {
    this.w = w
    this.h = h
    this.fps = fps
  }

  get frames(): number {
    return this.cells.length
  }

  /** One RGB frame of w × h pixels. */
  push(rgb: Uint8Array): void {
    const { w, h } = this
    const px = new Float32Array(w * h)
    const sum = new Float32Array(CELLS * CELLS * 3)
    const n = new Float32Array(CELLS * CELLS)
    for (let y = 0, i = 0; y < h; y++) {
      const row = Math.min(CELLS - 1, Math.floor((y * CELLS) / h)) * CELLS
      for (let x = 0; x < w; x++, i++) {
        const r = rgb[i * 3]
        const g = rgb[i * 3 + 1]
        const b = rgb[i * 3 + 2]
        px[i] = 0.299 * r + 0.587 * g + 0.114 * b
        const c = row + Math.min(CELLS - 1, Math.floor((x * CELLS) / w))
        sum[c * 3] += r
        sum[c * 3 + 1] += g
        sum[c * 3 + 2] += b
        n[c]++
      }
    }
    for (let c = 0; c < n.length; c++) for (let k = 0; k < 3; k++) sum[c * 3 + k] /= n[c]
    if (this.cells.length % Math.round(this.fps / 2) === 0) this.looks.push(lookOf(rgb))
    const fine = blur({ w, h, px }, 1)
    this.pyramid.push([fine, blur(half(fine), 1)])
    this.cells.push(sum)
  }

  /** Usual light and colour of the picture, from two frames a second. */
  look(): Look {
    return middleLook(this.looks)
  }

  /** 1 - correlation of two frames: 0 for the same picture, whatever its brightness. */
  private change(i: number, j: number): number {
    const a = this.pyramid[i][1].px
    const b = this.pyramid[j][1].px
    let [sa, sb, saa, sbb, sab] = [0, 0, 0, 0, 0]
    for (let k = 0; k < a.length; k++) {
      sa += a[k]
      sb += b[k]
      saa += a[k] * a[k]
      sbb += b[k] * b[k]
      sab += a[k] * b[k]
    }
    const n = a.length
    const va = saa - (sa * sa) / n
    const vb = sbb - (sb * sb) / n
    if (va < n || vb < n) return va < n && vb < n ? 0 : 1 // a flat picture
    return 1 - (sab - (sa * sb) / n) / Math.sqrt(va * vb)
  }

  /**
   * First frames of new shots: a jump that stands out from the movement around it, or the last of a few when black,
   * burnt or torn frames lie between two shots. Those change the whole picture at once, which movement does not.
   * `plain`: only the first kind.
   */
  cuts(plain = false): number[] {
    const n = this.frames
    if (this.jumps?.length !== n) this.jumps = Float32Array.from({ length: n }, (_, i) => (i ? this.change(i - 1, i) : 0))
    const d = this.jumps
    const out: number[] = []
    const reach = Math.max(3, Math.round(this.fps / 12))
    for (let i = 1; i < n; i++) {
      if (d[i] <= 0.03) continue
      // with the jumps close to it that are nearly as high
      let [first, last] = [i, i]
      for (let j = i - 1; j > 0 && j >= first - reach; j--) if (d[j] >= d[i] / 2.2) first = j
      for (let j = i + 1; j < n && j <= last + reach; j++) if (d[j] >= d[i] / 2.2) last = j
      if (first === last || (!plain && d[i] > 0.5 && last - first < this.fps * 0.35 && this.change(first - 1, last) > 0.2)) out.push(last)
    }
    // the jumps of one group may disagree on its end
    return out.sort((p, q) => p - q).filter((c, k) => !(out[k + 1] - c <= reach))
  }

  /** How the picture moves from frame `a` to `b`, `by` frames at a time. */
  private follow(a: number, b: number, by: number, skip: [number, number] | null): Motion[] {
    const out: Motion[] = []
    let last = still
    for (let i = a; i + by < b; i += by) {
      last = motion(this.pyramid[i], this.pyramid[i + by], last, skip)
      out.push(last)
      if (last.fit <= FOLLOWED) last = still
    }
    return out
  }

  /**
   * Shots with the zoom inside each. A zoom punch in a running take starts a new shot like a cut does: talking heads
   * are kept moving that way. `skip`: rows (0..1) that hold captions.
   */
  shots(cuts: number[], skip: [number, number] | null = null): Shot[] {
    const { fps } = this
    const step = Math.max(1, Math.round(fps / 20))
    const quarter = Math.max(2, Math.round(fps * 0.2))
    const takes = [0, ...cuts, this.frames]
    const out: Shot[] = []
    for (let s = 0; s + 1 < takes.length; s++) {
      const [a, b] = [takes[s], takes[s + 1]]
      const rates = this.follow(a, b, step, skip).map(zoomOf)
      const usual = (from: number, to: number): number => {
        const seen = rates.slice(from, to).filter((v) => !Number.isNaN(v))
        return seen.length > 2 ? median(seen) / step : 0
      }
      const all = usual(0, rates.length)
      const starts = [a]
      for (const [k, way] of punches(rates.map((v) => v - all * step || 0), step / fps)) {
        // to the frame; what goes the other way first is the jump to where the punch starts
        const from = a + Math.max(0, k - 1) * step
        const near = this.follow(from, Math.min(b, from + quarter + 2 * step), 1, skip)
        const grown = near.map((m) => way * (zoomOf(m) - all) || 0)
        const at = grown.findIndex((v) => v > Math.max(...grown) / 4)
        const sum = (i: number, n: number): number => grown.slice(i, i + n).reduce((p, v) => p + v, 0)
        // a camera moves slower than that, or turns the picture as well
        const fast = grown.some((_, i) => sum(i, step) > (1.15 * step) / fps) && near.slice(at, at + quarter).every((m) => Math.abs(m.rot) < 0.01)
        if (fast && sum(at, quarter) > PUNCH && from + at - starts[starts.length - 1] > quarter && b - from - at > quarter) starts.push(from + at)
      }
      starts.forEach((from, k) => {
        const to = starts[k + 1] ?? b
        const drift = usual(Math.ceil((from + quarter - a) / step), Math.floor((to - a) / step))
        const jump = this.follow(from, Math.min(to, from + quarter + 1), 1, skip).reduce((n, m) => n + (zoomOf(m) || 0) - drift, 0)
        out.push({ start: round(from / fps), end: round(to / fps), punch: round(Math.exp(jump)), drift: round(Math.exp(drift * fps) - 1) })
      })
    }
    return out
  }

  /**
   * How bright each colour of the picture is, as the log of a gain that starts at 0 in every shot. It adds up the
   * median change of the parts from frame to frame, so what moves through the picture does not count.
   */
  private exposure(cut: Set<number>): Float32Array[] {
    const out = [0, 1, 2].map(() => new Float32Array(this.frames))
    for (let i = 1; i < this.frames; i++) {
      if (cut.has(i)) continue
      const a = this.cells[i - 1]
      const b = this.cells[i]
      for (let k = 0; k < 3; k++) {
        const all: number[] = []
        const mid: number[] = [] // parts with room to get brighter and darker
        for (let c = k; c < a.length; c += 3) {
          const step = Math.log((b[c] + 2) / (a[c] + 2))
          all.push(step)
          if (a[c] > 14 && Math.max(a[c], b[c]) < 170) mid.push(step)
        }
        out[k][i] = out[k][i - 1] + median(mid.length > 3 ? mid : all)
      }
    }
    return out
  }

  /** Moments where the whole picture lights up or takes a colour and then goes back. */
  flashes(cuts: number[]): Flash[] {
    const f = this.fps
    const E = this.exposure(new Set(cuts))
    const edges = [0, ...cuts, this.frames]
    const out: (Flash & { from: number; to: number; open: boolean; left: number })[] = []
    for (let s = 0; s + 1 < edges.length; s++) {
      const [a, b] = [edges[s], edges[s + 1]]
      if (b - a < 0.1 * f) continue
      // the normal picture: where the light rests, near this frame
      const rest = (i: number): number[] => {
        const [lo, hi] = [Math.max(a, i - Math.round(0.9 * f)), Math.min(b, i + Math.round(0.9 * f))]
        return E.map((e) => {
          const v: [number, number][] = []
          for (let j = lo; j < hi; j++) v.push([e[j], 1 / (0.003 + Math.abs(e[Math.min(hi - 1, j + 1)] - e[Math.max(lo, j - 1)]))])
          return weightedMedian(v)
        })
      }
      const above: number[][] = []
      let base = rest(a)
      for (let i = a; i < b; i++) {
        if ((i - a) % 6 === 0) base = rest(i)
        above.push(E.map((e, k) => e[i] - base[k]))
      }
      const strength = above.map((d) => Math.max(Math.max(...d), Math.max(...d) - Math.min(...d)))
      for (let i = 0; i < strength.length; i++) {
        if (strength[i] < 0.07) continue
        let j = i
        let top = i
        for (; j < strength.length && strength[j] >= 0.07; j++) if (strength[j] > strength[top]) top = j
        const lasts = (j - i) / f
        const rises = (top - i) / f
        if (strength[top] > 0.28 && lasts > 0.06 && lasts < 0.8 && rises < 0.3) {
          const gain = above[top].map((v) => round(Math.exp(v), 2)) as [number, number, number]
          const flash = { t: round((a + i) / f), peak: round((top - i) / f), gone: round(lasts), gain, color: colorName(gain), from: a + i, to: a + j, open: a + j === b, left: strength[j - 1] }
          // a cut in the middle of a flash splits it in two
          const prev = out[out.length - 1]
          if (prev?.open && prev.to === flash.from && prev.color === flash.color && strength[i] < prev.left * 1.5) Object.assign(prev, { gone: round((flash.to - prev.from) / f), to: flash.to, open: flash.open, left: flash.left })
          else out.push(flash)
        }
        i = j
      }
    }
    return out.map(({ t, peak, gone, gain, color }) => ({ t, peak, gone, gain, color }))
  }
}

function weightedMedian(v: [number, number][]): number {
  v.sort((x, y) => x[0] - y[0])
  const half = v.reduce((n, x) => n + x[1], 0) / 2
  let n = 0
  for (const [x, w] of v) if ((n += w) >= half) return x
  return 0
}

/** Name of the tint a gain gives the picture. */
export function colorName([r, g, b]: [number, number, number]): string {
  const hi = Math.max(r, g, b)
  if (hi / Math.min(r, g, b) < 1.35) return hi >= 1 ? 'white' : 'black'
  const on = [r, g, b].map((v) => v > hi * 0.72)
  return ({ '100': 'red', '010': 'green', '001': 'blue', '110': 'yellow', '101': 'magenta', '011': 'cyan' } as Record<string, string>)[on.map(Number).join('')] ?? 'white'
}
