// Finds the captions of a finished video and measures them: place, size, colours, timing and the pop of new words.
// Pure (no Electron imports, no files), like style-measure.ts.
import type { CaptionFacts, CaptionShown } from '../shared/measured.ts'
import { median, percentile } from './style-measure.ts'

export type Rgb = [number, number, number]
const round = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d
const luma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b

/** Caption colours are close to white, or strong and bright. */
const isInk = (r: number, g: number, b: number): boolean => {
  const hi = Math.max(r, g, b)
  const lo = Math.min(r, g, b)
  return hi >= 205 && (lo >= 195 || hi - lo >= 110)
}

interface Line {
  frame: number
  top: number
  bottom: number
  strokes: number
}

export interface Band {
  top: number // 0..1 of the picture height
  bottom: number
  /** Height of the letters, 0..1 of the picture height. */
  letters: number
  /** Share of the looked-at frames that show text there. */
  shown: number
}

/** First look, a few small frames a second: at which height does text that keeps changing stand? */
export class BandFinder {
  private lines: Line[] = []
  private before: Uint8Array | null = null
  private n = 0
  private readonly w: number
  private readonly h: number

  constructor(w: number, h: number) {
    this.w = w
    this.h = h
  }

  push(rgb: Uint8Array): void {
    const { w, h } = this
    const ink = new Uint8Array(w * h)
    const reach = Math.max(2, Math.round(w / 90))
    const L = new Float32Array(w * h)
    for (let i = 0; i < w * h; i++) {
      const [r, g, b] = [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]
      L[i] = luma(r, g, b)
      ink[i] = isInk(r, g, b) ? 1 : 0
    }
    const strokes = new Float32Array(h)
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x
        if (!ink[i] || ink[i - 1]) continue
        let e = x
        while (e < w - 1 && ink[y * w + e + 1]) e++
        // a stroke of a letter is narrow and has something much darker on both sides
        if (e - x < w * 0.12) {
          const inside = L[y * w + ((x + e) >> 1)]
          let left = 255
          let right = 255
          for (let k = 1; k <= reach; k++) {
            if (x - k >= 0) left = Math.min(left, L[i - k])
            if (e + k < w) right = Math.min(right, L[y * w + e + k])
          }
          if (inside - left > 60 && inside - right > 60) {
            // text that was in the same place in the last look does not count: a sign or a watermark
            let same = 0
            if (this.before) for (let k = x; k <= e; k++) same += this.before[y * w + k]
            strokes[y] += same > (e - x + 1) * 0.8 ? 0.25 : 1
          }
        }
        x = e
      }
    }
    for (let y = 0; y < h; y++) {
      if (strokes[y] < 2.5) continue
      let e = y
      let sum = 0
      let gap = 0
      for (let k = y; k < h && gap <= 2; k++) {
        if (strokes[k] >= 1.5) (e = k), (sum += strokes[k]), (gap = 0)
        else gap++
      }
      const tall = e - y + 1
      if (tall > h * 0.012 && tall < h * 0.13) this.lines.push({ frame: this.n, top: y, bottom: e + 1, strokes: sum / tall })
      y = e + 1
    }
    this.before = ink
    this.n++
  }

  band(): Band | null {
    const { h, lines, n } = this
    if (lines.length < 4) return null
    // where the middles of the lines pile up
    const votes = new Float32Array(h)
    for (const l of lines) {
      const c = (l.top + l.bottom) / 2
      const spread = h * 0.008
      for (let y = Math.max(0, Math.floor(c - 3 * spread)); y < Math.min(h, c + 3 * spread); y++) votes[y] += Math.min(l.strokes, 10) * Math.exp(-(((y - c) / spread) ** 2) / 2)
    }
    const peak = votes.indexOf(Math.max(...votes))
    const near = lines.filter((l) => Math.abs((l.top + l.bottom) / 2 - peak) < h * 0.03)
    const shown = new Set(near.map((l) => l.frame)).size / n
    if (shown < 0.12) return null
    const tall = median(near.map((l) => l.bottom - l.top))
    return {
      top: round(percentile(near.map((l) => l.top), 0.1) / h),
      bottom: round(percentile(near.map((l) => l.bottom), 0.9) / h),
      letters: round(tall / h, 4),
      shown: round(shown, 2)
    }
  }
}

// ---------- the band, every frame ----------

const GRID = 8 // a letter is remembered as GRID × GRID fill values, whatever its size

interface Letter {
  x0: number
  x1: number
  y0: number
  y1: number
  color: Rgb
  /** Dark pixels next to it, the outline. */
  rim: number
  shape: Uint8Array
}

/** What stands on one line or in one block, in one frame. */
interface Block {
  letters: Letter[]
  x0: number
  x1: number
  y: number
  tall: number
}

const hex = (c: Rgb): string => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
const far = (a: Rgb, b: Rgb): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const mid = (l: { x0: number; x1: number }): number => (l.x0 + l.x1) / 2

/** Second look: only the rows with the captions, but every frame. */
export class CaptionMeter {
  private found: Letter[][] = []
  private readonly w: number
  private readonly h: number
  private readonly fps: number
  private readonly tall: number

  /** `tall`: expected height of the letters in pixels of these frames. */
  constructor(w: number, h: number, fps: number, tall: number) {
    this.w = w
    this.h = h
    this.fps = fps
    this.tall = tall
  }

  /** One RGB frame of the band. */
  push(rgb: Uint8Array): void {
    const { w, h, tall } = this
    // runs of ink per row, joined with the runs they touch in the row above
    const X0: number[] = []
    const X1: number[] = []
    const Y: number[] = []
    const up: number[] = []
    const root = (i: number): number => {
      while (up[i] !== i) i = up[i] = up[up[i]]
      return i
    }
    let [prev, end] = [0, 0]
    for (let y = 0; y < h; y++) {
      const first = X0.length
      for (let x = 0, i = y * w * 3; x < w; x++, i += 3) {
        if (!isInk(rgb[i], rgb[i + 1], rgb[i + 2])) continue
        let e = x
        for (let k = i + 3; e < w - 1 && isInk(rgb[k], rgb[k + 1], rgb[k + 2]); k += 3) e++
        const id = X0.length
        X0.push(x)
        X1.push(e)
        Y.push(y)
        up.push(id)
        for (let q = prev; q < end; q++) if (X0[q] <= e + 1 && X1[q] >= x - 1) up[root(id)] = root(q)
        x = e
        i = (y * w + e) * 3
      }
      prev = first
      end = X0.length
    }
    const groups = new Map<number, number[]>()
    for (let i = 0; i < X0.length; i++) {
      const r = root(i)
      const g = groups.get(r)
      if (g) g.push(i)
      else groups.set(r, [i])
    }
    const letters: Letter[] = []
    for (const runs of groups.values()) {
      const y0 = Y[runs[0]]
      const y1 = Y[runs[runs.length - 1]] + 1
      const high = y1 - y0
      if (high < tall * 0.5 || high > tall * 1.6) continue
      let [x0, x1, n] = [w, 0, 0]
      for (const r of runs) {
        x0 = Math.min(x0, X0[r])
        x1 = Math.max(x1, X1[r] + 1)
        n += X1[r] - X0[r] + 1
      }
      const wide = x1 - x0
      const fill = n / (wide * high)
      if (wide > tall * 1.5 || x0 < 2 || x1 > w - 2 || y0 < 1 || y1 > h - 1 || fill < 0.18) continue
      const sum: Rgb = [0, 0, 0]
      const shape = new Float32Array(GRID * GRID)
      let edge = 0
      let dark = 0
      const rims: number[] = []
      for (const r of runs) {
        const y = Y[r]
        const gy = Math.floor(((y - y0) * GRID) / high) * GRID
        for (let x = X0[r]; x <= X1[r]; x++) {
          const i = (y * w + x) * 3
          sum[0] += rgb[i]
          sum[1] += rgb[i + 1]
          sum[2] += rgb[i + 2]
          shape[gy + Math.floor(((x - x0) * GRID) / wide)]++
        }
        // what is just outside: letters sit on something much darker, at least all around most of them
        const here = luma(rgb[(y * w + X0[r]) * 3], rgb[(y * w + X0[r]) * 3 + 1], rgb[(y * w + X0[r]) * 3 + 2])
        for (const [from, dir] of [[X0[r], -1], [X1[r], 1]]) {
          edge++
          let low = 255
          for (let k = 1; k <= 3; k++) {
            const x = from + dir * k
            if (x < 0 || x >= w) break
            const i = (y * w + x) * 3
            low = Math.min(low, luma(rgb[i], rgb[i + 1], rgb[i + 2]))
          }
          if (here - low > 55) dark++
          // the thickness of the outline, on the outer sides
          if (dir < 0 ? from === x0 : from === x1 - 1) {
            let k = 1
            for (; k < tall; k++) {
              const x = from + dir * k
              if (x < 0 || x >= w) break
              const i = (y * w + x) * 3
              if (luma(rgb[i], rgb[i + 1], rgb[i + 2]) > 70 && k > 1) break
            }
            rims.push(k - 1)
          }
        }
      }
      if (dark < edge * 0.75) continue
      const cell = (wide * high) / (GRID * GRID)
      letters.push({ x0, x1, y0, y1, color: [sum[0] / n, sum[1] / n, sum[2] / n], rim: median(rims), shape: Uint8Array.from(shape, (v) => Math.min(100, (v / cell) * 100)) })
    }
    this.found.push(letters)
  }

  /** Main colours of the letters: grouped by likeness, the common ones only. */
  private palette(): { color: Rgb; share: number }[] {
    const groups: { sum: Rgb; n: number }[] = []
    for (const frame of this.found) {
      for (const l of frame) {
        const g = groups.find((c) => far([c.sum[0] / c.n, c.sum[1] / c.n, c.sum[2] / c.n], l.color) < 60)
        if (g) l.color.forEach((v, k) => (g.sum[k] += v)), g.n++
        else groups.push({ sum: [...l.color], n: 1 })
      }
    }
    const all = groups.reduce((n, g) => n + g.n, 0)
    return groups.map((g) => ({ color: g.sum.map((v) => v / g.n) as Rgb, share: g.n / all })).filter((g) => g.share > 0.04).sort((a, b) => b.share - a.share)
  }

  /** The letters of one frame that stand together, nearest to where captions stand. */
  private block(letters: Letter[], palette: { color: Rgb }[], centre: number): Block | null {
    const ok = letters.filter((l) => palette.some((p) => far(p.color, l.color) < 75)).sort((a, b) => a.x0 - b.x0)
    let best: Letter[] = []
    let score = 0
    for (const l of ok) {
      const row = ok.filter((o) => Math.abs((o.y0 + o.y1) / 2 - (l.y0 + l.y1) / 2) < this.tall * 0.3 && o.y1 - o.y0 > (l.y1 - l.y0) * 0.6 && o.y1 - o.y0 < (l.y1 - l.y0) * 1.5)
      // drop what stands apart from the rest of the line
      const line: Letter[] = [l]
      for (let k = row.indexOf(l) + 1; k < row.length; k++) if (row[k].x0 - line[line.length - 1].x1 < this.tall * 1.1) line.push(row[k])
      for (let k = row.indexOf(l) - 1; k >= 0; k--) if (line[0].x0 - row[k].x1 < this.tall * 1.1) line.unshift(row[k])
      const off = Math.abs((l.y0 + l.y1) / 2 - centre) / this.tall
      const s = line.length / (1 + off)
      if (s > score) (score = s), (best = line)
    }
    if (!best.length) return null
    // a second line right above or below belongs to it
    const all = ok.filter((o) => best.includes(o) || best.some((b) => Math.abs((b.y0 + b.y1) / 2 - (o.y0 + o.y1) / 2) < this.tall * 1.9 && Math.abs(mid(b) - mid(o)) < this.tall * 1.5))
    const tall = median(all.map((l) => l.y1 - l.y0))
    return { letters: all, x0: Math.min(...all.map((l) => l.x0)), x1: Math.max(...all.map((l) => l.x1)), y: median(all.map((l) => (l.y0 + l.y1) / 2)), tall }
  }

  /** `top` and `scale` turn band pixels back into shares of the picture: y = top + pixels × scale. */
  facts(top: number, scale: number): CaptionFacts | null {
    const { fps, tall } = this
    const palette = this.palette()
    if (!palette.length) return null
    const rows = this.found.flat().map((l) => (l.y0 + l.y1) / 2)
    const centre = median(rows)
    const blocks = this.found.map((f) => this.block(f, palette, centre))
    const like = (a: Letter, b: Letter): boolean => {
      let d = 0
      for (let k = 0; k < a.shape.length; k++) d += Math.abs(a.shape[k] - b.shape[k])
      return d / a.shape.length < 16 && Math.abs(mid(a) - mid(b)) < tall * 0.8
    }
    const runs: { from: number; to: number; frames: number[]; grows: number[] }[] = []
    let last = -99 // frame of the block that came before
    blocks.forEach((b, i) => {
      if (!b) return
      const run = runs[runs.length - 1]
      const old = i - last <= Math.max(3, fps * 0.07) ? blocks[last] : null
      const kept = old ? b.letters.filter((l) => old.letters.some((o) => like(l, o))).length : 0
      const stayed = old ? old.letters.filter((o) => b.letters.some((l) => like(l, o))).length / old.letters.length : 0
      if (!run || !old || (kept < b.letters.length * 0.5 && stayed < 0.7)) runs.push({ from: i, to: i, frames: [i], grows: [] })
      else {
        if (b.letters.length > old.letters.length && stayed > 0.8 && b.x1 - b.x0 + b.letters.length * 0.01 > (old.x1 - old.x0) * 1.12) run.grows.push(i)
        run.to = i
        run.frames.push(i)
      }
      last = i
    })
    const good = runs.filter((r) => r.frames.length >= Math.max(3, fps * 0.06))
    if (!good.length) return null
    const rest = (r: { frames: number[] }): Block[] => r.frames.slice(Math.min(Math.floor(r.frames.length / 2), Math.round(fps * 0.15))).map((i) => blocks[i]!)
    const name = (c: Rgb): Rgb => palette.reduce((a, b) => (far(b.color, c) < far(a.color, c) ? b : a)).color
    const shown = good.map((r): CaptionShown => {
      const at = rest(r)
      const colors = new Map<string, number>()
      for (const b of at) for (const l of b.letters) colors.set(hex(name(l.color)), (colors.get(hex(name(l.color))) ?? 0) + (l.x1 - l.x0))
      return {
        start: round(r.from / fps),
        end: round((r.to + 1) / fps),
        x: round(median(at.map((b) => mid(b))) / this.w),
        y: round(top + median(at.map((b) => b.y)) * scale),
        width: round(median(at.map((b) => b.x1 - b.x0)) / this.w),
        letters: round(median(at.map((b) => b.tall)) * scale, 4),
        color: [...colors].sort((a, b) => b[1] - a[1])[0][0],
        grows: r.grows.map((i) => round(i / fps))
      }
    })
    // the pop: width of a caption against its width at rest, by age
    const pop: number[] = []
    const calm = good.filter((r) => r.frames.length > fps * 0.2 && !r.grows.length && blocks[r.from]!.letters.length === rest(r)[0].letters.length)
    for (let age = 0; age < Math.round(fps * 0.6); age++) {
      const v = calm.filter((r) => r.frames.length > age && r.frames[age] === r.from + age).map((r) => (blocks[r.from + age]!.x1 - blocks[r.from + age]!.x0) / median(rest(r).map((b) => b.x1 - b.x0)))
      if (v.length < 3) break
      pop.push(round(median(v), 2))
    }
    let n = pop.length
    while (n > 0 && Math.abs(pop[n - 1] - 1) < 0.015) n--
    const time = shown.reduce((s, c) => s + c.end - c.start, 0)
    const shares = new Map<string, number>()
    for (const c of shown) shares.set(c.color, (shares.get(c.color) ?? 0) + (c.end - c.start) / time)
    return {
      shown,
      colors: [...shares].map(([color, share]) => ({ color, share: round(share, 2) })).sort((a, b) => b.share - a.share),
      x: round(median(shown.map((c) => c.x))),
      y: round(median(shown.map((c) => c.y))),
      letters: round(median(shown.map((c) => c.letters)), 4),
      widest: round(percentile(shown.map((c) => c.width), 0.98)),
      pop: n ? [...pop.slice(0, n), 1] : [],
      outline: round(percentile(blocks.flatMap((b) => (b ? [median(b.letters.map((l) => l.rim))] : [])), 0.3) / tall, 2)
    }
  }
}
