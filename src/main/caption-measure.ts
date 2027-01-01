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
  /** Share of the video in which its pixels are just as bright. */
  still: number
}

export interface Band {
  top: number // 0..1 of the picture height
  bottom: number
  /** Height of the letters, 0..1 of the picture height. */
  letters: number
}

/** First look, a few small frames a second: at which heights does text stand that keeps changing? */
export class BandFinder {
  private looks: Int16Array[] = [] // the strokes of each look: row, from, to
  private readonly lit: Uint16Array // looks in which a pixel was ink
  private readonly w: number
  private readonly h: number

  constructor(w: number, h: number) {
    this.w = w
    this.h = h
    this.lit = new Uint16Array(w * h)
  }

  push(rgb: Uint8Array): void {
    const { w, h } = this
    const ink = new Uint8Array(w * h)
    const reach = Math.max(2, Math.round(w / 90))
    const L = new Float32Array(w * h)
    for (let i = 0; i < w * h; i++) {
      const [r, g, b] = [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]
      L[i] = luma(r, g, b)
      if (isInk(r, g, b)) (ink[i] = 1), this.lit[i]++
    }
    const strokes: number[] = []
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
          if (inside - left > 60 && inside - right > 60) strokes.push(y, x, e)
        }
        x = e
      }
    }
    this.looks.push(Int16Array.from(strokes))
  }

  private lines(): Line[] {
    const { w, h, lit, looks } = this
    const out: Line[] = []
    looks.forEach((found, frame) => {
      const strokes = new Uint16Array(h)
      const still = new Float32Array(h)
      for (let i = 0; i < found.length; i += 3) {
        const [y, x, e] = [found[i], found[i + 1], found[i + 2]]
        let there = 0
        for (let k = x; k <= e; k++) there += lit[y * w + k]
        there /= (e - x + 1) * looks.length
        // what is there most of the time is a channel name, a title or a score
        if (there < 0.7) strokes[y]++, (still[y] += there)
      }
      for (let y = 0; y < h; y++) {
        if (strokes[y] < 3) continue
        let e = y
        let [sum, there, gap] = [0, 0, 0]
        for (let k = y; k < h && gap <= 2; k++) {
          if (strokes[k] >= 2) (e = k), (sum += strokes[k]), (there += still[k]), (gap = 0)
          else gap++
        }
        const tall = e - y + 1
        if (tall > h * 0.012 && tall < h * 0.13) out.push({ frame, top: y, bottom: e + 1, strokes: sum / tall, still: there / sum })
        y = e + 1
      }
    })
    return out
  }

  /** At most three places, the likeliest first; with `rows` (0..1) only what stands between them. */
  bands(rows?: [number, number]): Band[] {
    const { h, looks } = this
    const place = (l: Line): number => (l.top + l.bottom) / 2
    const lines = this.lines().filter((l) => !rows || (place(l) > rows[0] * h && place(l) < rows[1] * h))
    // where the middles of the lines pile up; large text counts more
    const votes = new Float32Array(h)
    for (const l of lines) {
      const spread = h * 0.008
      for (let y = Math.max(0, Math.floor(place(l) - 3 * spread)); y < Math.min(h, place(l) + 3 * spread); y++) votes[y] += (l.bottom - l.top) * Math.min(l.strokes, 10) * Math.exp(-(((y - place(l)) / spread) ** 2) / 2)
    }
    const out: (Band & { score: number })[] = []
    while (out.length < 6) {
      const peak = votes.indexOf(Math.max(...votes))
      if (!votes[peak]) break
      votes.fill(0, Math.max(0, Math.floor(peak - h * 0.06)), Math.ceil(peak + h * 0.06))
      const near = lines.filter((l) => Math.abs(place(l) - peak) < h * 0.03)
      const shown = new Set(near.map((l) => l.frame)).size / looks.length
      if (near.length < 4 || shown < (rows ? 0.02 : 0.12)) continue
      out.push({
        top: round(percentile(near.map((l) => l.top), 0.1) / h),
        bottom: round(percentile(near.map((l) => l.bottom), 0.9) / h),
        letters: round(median(near.map((l) => l.bottom - l.top)) / h, 4),
        // a see-through channel name is not always bright enough to count, but still far more often than a caption
        score: shown * (0.75 - median(near.map((l) => l.still)))
      })
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 3)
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
/** The middle value, where a line that stays long counts more than a few letters for a moment. */
function usual<T extends { ink: number }>(list: T[], pick: (c: T) => number): number {
  const sorted = [...list].sort((a, b) => pick(a) - pick(b))
  let left = list.reduce((n, c) => n + c.ink, 0) / 2
  return pick(sorted.find((c) => (left -= c.ink) <= 0) ?? sorted[0])
}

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

  /**
   * `top` and `scale` turn band pixels back into shares of the picture: y = top + pixels × scale. Null when these are no
   * captions; `sure`: somebody has seen that they are.
   */
  facts(top: number, scale: number, sure = false): CaptionFacts | null {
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
    const all = runs
      .filter((r) => r.frames.length >= Math.max(3, fps * 0.06))
      .map((r) => {
        const rest = r.frames.slice(Math.min(Math.floor(r.frames.length / 2), Math.round(fps * 0.15))).map((i) => blocks[i]!)
        const of = (pick: (b: Block) => number): number => median(rest.map(pick))
        return { ...r, rest, x: of(mid), y: of((b) => b.y), wide: of((b) => b.x1 - b.x0), tall: of((b) => b.tall), ink: r.frames.length * of((b) => b.letters.length) }
      })
    if (!all.length) return null
    // captions have letters of one size on one line and are as wide as words; a bright speck of the picture has one of that at most
    const [line, size] = [usual(all, (c) => c.y), usual(all, (c) => c.tall)]
    const good = all.filter((c) => c.tall > size * 0.6 && c.tall < size * 1.6 && Number(Math.abs(c.tall / size - 1) < 0.25) + Number(Math.abs(c.y - line) < size * 0.3) + Number(c.wide > size * 1.5) > 1)
    const time = (list: typeof all): number => list.reduce((n, c) => n + c.frames.length, 0)
    const enough = sure ? this.found.length * 0.03 : Math.max(time(all) * 0.5, this.found.length * 0.15)
    if (time(good) < enough || (!sure && usual(good, (c) => c.wide) < size * 1.5)) return null
    const name = (c: Rgb): Rgb => palette.reduce((a, b) => (far(b.color, c) < far(a.color, c) ? b : a)).color
    const shown = good.map((c): CaptionShown => {
      const colors = new Map<string, number>()
      for (const b of c.rest) for (const l of b.letters) colors.set(hex(name(l.color)), (colors.get(hex(name(l.color))) ?? 0) + (l.x1 - l.x0))
      return {
        start: round(c.from / fps),
        end: round((c.to + 1) / fps),
        x: round(c.x / this.w),
        y: round(top + c.y * scale),
        width: round(c.wide / this.w),
        letters: round(c.tall * scale, 4),
        count: percentile(c.rest.map((b) => b.letters.length), 0.9),
        color: [...colors].sort((a, b) => b[1] - a[1])[0][0],
        grows: c.grows.map((i) => round(i / fps))
      }
    })
    // the pop: width of a caption against its width at rest, by age. Lines that build up word by word have none
    const pop: number[] = []
    const builds = good.filter((c) => c.grows.length).length > good.length * 0.4
    const calm = good.filter((c) => !builds && c.frames.length > fps * 0.2 && !c.grows.length && blocks[c.from]!.letters.length === c.rest[0].letters.length)
    for (let age = 0; age < Math.round(fps * 0.6); age++) {
      const v = calm.filter((c) => c.frames.length > age && c.frames[age] === c.from + age).map((c) => (blocks[c.from + age]!.x1 - blocks[c.from + age]!.x0) / c.wide)
      if (v.length < 3) break
      pop.push(round(median(v), 2))
    }
    while (pop.length && Math.abs(pop[pop.length - 1] - 1) < 0.015) pop.pop()
    const popAt = (frame: number): number => {
      const i = Math.floor(frame)
      const [a, b] = [pop[i] ?? 1, pop[i + 1] ?? 1]
      return round(a + (b - a) * (frame - i), 2)
    }
    const seconds = shown.reduce((s, c) => s + c.end - c.start, 0)
    const shares = new Map<string, number>()
    for (const c of shown) shares.set(c.color, (shares.get(c.color) ?? 0) + (c.end - c.start) / seconds)
    return {
      shown,
      colors: [...shares].map(([color, share]) => ({ color, share: round(share, 2) })).sort((a, b) => b.share - a.share),
      x: round(median(shown.map((c) => c.x))),
      y: round(median(shown.map((c) => c.y))),
      letters: round(median(shown.map((c) => c.letters)), 4),
      widest: round(percentile(shown.map((c) => c.width), 0.98)),
      pop: Array.from({ length: pop.length ? Math.ceil((pop.length * 60) / fps) + 1 : 0 }, (_, k) => popAt((k * fps) / 60)),
      outline: round(percentile(blocks.flatMap((b) => (b ? [median(b.letters.map((l) => l.rim))] : [])), 0.3) / tall, 2)
    }
  }
}
