// Puts a style on footage: drafts an edit list from the spoken words, frames the shots on faces, and turns the list into
// ordinary clips on the timeline. The list is what Claude reads, corrects and applies again.
import { defaultTextStyle } from './defaults.ts'
import type { Face, Studied } from './measured.ts'
import { CRISP, type MimicFlash, type MimicStyle } from './mimic.ts'
import * as ops from './ops.ts'
import type { AnimationType, Asset, CaptionSegment, Clip, Crop, Filters, Keyframe, Project, Range, TranscriptWord } from './types.ts'

/** Times are seconds of the footage, places and sizes 0..1 of its picture. */
export interface EditShot {
  in: number
  out: number
  assetId?: string // other footage than the edit's own
  layout?: 'face' | 'wide' | 'split'
  x?: number // the point to look at
  y?: number
  w?: number // width of the crop; smaller = closer
  panels?: { x: number; y: number; w: number }[] // split: top, bottom
  punch?: 'in' | 'out' | 'none'
  drift?: number
  follow?: boolean // stay on the face, default true
  gain?: number // dB for this shot's sound
  enter?: AnimationType // a transition instead of a plain cut
}
export interface EditWord {
  t: number
  text: string
  assetId?: string
  who?: number // 1 = first speaker, 2, 3; 0 = not spoken (white)
  color?: string
  new?: boolean // starts a new caption line
}
export interface EditFlash {
  t: number
  color: string // name of a flash of the style
  assetId?: string
  sound?: string | null
}
export interface MimicEdit {
  style: string
  assetId: string
  shots: EditShot[]
  words: EditWord[]
  flashes: EditFlash[]
  text?: string // joke line on the frozen last picture
  music?: { assetId: string; from?: number; db?: number }
}

const r = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
export const plain = (s: string): string => s.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '')

// ---------- draft ----------

/** At the start of a word: Yamashita, Scunthorpe and Dickens are fine. */
const SWEAR = /\b(?:mother|bull|horse|dip)?(fuck|shit|bitch|asshole|dumbass|cunt|dick(?!en|in|ie|er|son)|pussy|whore|slut)/i

/** A spoken word the way the style writes it. */
export function spell(word: string, s: MimicStyle['captions']): string {
  let t = word.trim()
  if (s.marks !== 'all') {
    const end = t.endsWith('...') ? '...' : /\?\W*$/.test(t) ? '?' : /!\W*$/.test(t) ? '!' : /\.\W*$/.test(t) && s.marks === 'shout' ? '!' : ''
    // 3.5, 10,000, 7:30 and 24/7 keep what is inside them
    t = t.replace(/(?![.,:/]\d)[^\p{L}\p{M}\p{N}\p{Sc}'’%&+#@-]/gu, '') + (s.marks === 'none' && end !== '!' ? '' : end)
  }
  const bad = SWEAR.exec(t)
  if (bad) {
    const vowel = bad.index + bad[0].length - bad[1].length + bad[1].search(/[aeiou]/i)
    t = `${t.slice(0, vowel)}*${t.slice(vowel + 1)}`
  }
  return s.upper ? t.toUpperCase() : t
}

/** Speech recognition starts a word too early after a pause: move it to where the voice really begins. */
export function snapWords(words: TranscriptWord[], voice: Studied['voice']): TranscriptWord[] {
  const at = (sorted: number[], p: number): number => sorted[Math.round((sorted.length - 1) * p)]
  return words.map((w, n) => {
    const part = voice.find((v) => w.start >= v.start && w.start < v.start + v.levels.length / 100)
    if (!part) return w
    const e = part.levels
    const level = (i: number): number => ((e[i - 1] ?? e[i]) + e[i] + (e[i + 1] ?? e[i])) / 3
    const i = Math.floor((w.start - part.start) * 100)
    const near = e.slice(Math.max(0, i - 300), i + 300).sort((a, b) => a - b)
    const [low, high] = [at(near, 0.1), at(near, 0.9)]
    const bursts: { from: number; to: number }[] = []
    for (let k = i; k < Math.min(e.length, Math.floor((w.end - part.start) * 100) + 3); k++) {
      if (level(k) <= low + 0.5 * (high - low)) continue
      const last = bursts[bursts.length - 1]
      if (last && last.to === k) last.to = k + 1
      else bursts.push({ from: k, to: k + 1 })
    }
    if (!bursts.length) return w
    // a short sound and then a real pause: that was the end of the word before
    let k = 0
    const quiet = (a: number, b: number): boolean => at(e.slice(a, b).sort((x, y) => x - y), 0.5) < low + 0.3 * (high - low)
    while (bursts[k + 1] && bursts[k].to - bursts[k].from <= 15 && bursts[k + 1].from - bursts[k].to >= 12 && quiet(bursts[k].to, bursts[k + 1].from)) k++
    const start = r(part.start + bursts[k].from / 100)
    return start - w.start >= 0.04 && start < (words[n + 1]?.start ?? Infinity) - 0.02 ? { ...w, start, end: Math.max(w.end, start + 0.05) } : w
  })
}

/** Speech without its long pauses, as ranges of the footage. */
function speech(words: TranscriptWord[], pause: number): Range[] {
  const out: Range[] = []
  for (const w of words) {
    const last = out[out.length - 1]
    if (last && w.start - last.end < pause) last.end = Math.max(last.end, w.end)
    else out.push({ start: w.start, end: w.end })
  }
  return out
}

/** The part of long footage to start with: the stretch with the most talk, exclamations and key words, from the start of a sentence. */
export function bestPart(words: TranscriptWord[], style: MimicStyle): TranscriptWord[] {
  const longest = style.length[1]
  const all = speech(words, 0.8).reduce((n, x) => n + x.end - x.start, 0)
  if (all <= longest) return words
  const goal = style.length[0] + (longest - style.length[0]) * 0.4
  const hot = new Set(style.flashes.flatMap((f) => f.words))
  let best = words.slice(0, 1)
  let score = -1
  words.forEach((w, i) => {
    if (i && w.start - words[i - 1].end < 0.5 && !/[.!?]$/.test(words[i - 1].text)) return
    const part: TranscriptWord[] = []
    let time = 0
    let points = 0
    for (let k = i; k < words.length; k++) {
      if (part.length && words[k].start - words[k - 1].end > 4) break // another moment
      time += Math.min(0.8, words[k].end - (part.length ? words[k - 1].end : words[k].start))
      if (time > goal && /[.!?]$/.test(words[k - 1]?.text ?? '')) break
      if (time > longest) break
      part.push(words[k])
      points += 1 + (/[!?]$/.test(words[k].text) ? 2 : 0) + (hot.has(plain(words[k].text)) ? 2 : 0)
    }
    const s = points / Math.max(time, style.length[0]) // short parts lose
    if (s > score) (score = s), (best = part)
  })
  return best
}

/** A first edit without anybody's judgement: cuts on the words, punches in turn, flashes on the style's key words. */
export function draftEdit(style: MimicStyle, assetId: string, duration: number, spoken: TranscriptWord[]): MimicEdit {
  const words = bestPart(spoken, style)
  const c = style.captions
  const keep = words.length
    ? speech(words, 0.9).map((x, i, all) => ({ start: r(Math.max(0, x.start - (i ? 0.08 : 0.02))), end: r(Math.min(duration, x.end + (i === all.length - 1 ? 0.45 : 0.18))) }))
    : [{ start: 0, end: Math.min(duration, style.length[1]) }]
  const shots: EditShot[] = []
  for (const k of keep) {
    const cuts = [k.start]
    const at = [...words.filter((w) => w.start > k.start && w.start < k.end).map((w) => w.start - 0.03), ...Array.from({ length: Math.floor((k.end - k.start) / style.cuts.every) }, (_, i) => k.start + (i + 1) * style.cuts.every)].sort((a, b) => a - b)
    for (const t of at) if (t - cuts[cuts.length - 1] >= Math.max(style.cuts.min, style.cuts.every * 0.62) && k.end - t >= Math.min(0.5, style.cuts.min)) cuts.push(r(t))
    cuts.forEach((a, i) => shots.push({ in: a, out: cuts[i + 1] ?? k.end }))
  }
  const both = style.punch.in !== 1 && style.punch.out !== 1
  shots.forEach((s, i) => {
    s.punch = both ? (i % 2 ? 'out' : 'in') : style.punch.in !== 1 ? 'in' : style.punch.out !== 1 ? 'out' : 'none'
    s.drift = r(style.drift * [1, 0, -0.8][i % 3], 3)
  })
  const said: EditWord[] = []
  for (let i = 0; i < words.length; i++) {
    let text = spell(words[i].text, c)
    if (!text) continue
    const t = words[i].start
    // tiny words that follow each other at once share a caption
    if (c.mode === 'word' && words[i + 1] && words[i + 1].start - t < 0.1 && text.length + words[i + 1].text.length <= 10 && !/[?!.]$/.test(text)) text += ` ${spell(words[++i].text, c)}`
    said.push({ t: r(t), text, who: 1 })
  }
  const flashes: EditFlash[] = []
  if (style.opener && shots.length) flashes.push({ t: shots[0].in, color: style.opener.flash, sound: style.opener.sound })
  for (const w of said) {
    const f = style.flashes.find((x) => w.text.split(' ').some((p) => x.words.includes(plain(p))))
    if (f && w.t - (flashes[flashes.length - 1]?.t ?? -99) >= style.flashGap) flashes.push({ t: w.t, color: f.name })
  }
  return { style: style.id, assetId, shots, words: c.mode === 'none' ? [] : said, flashes }
}

// ---------- framing ----------

/** Share of the footage's width that fills the frame (or a panel of it) at its full height. */
export const widest = (a: { width: number; height: number }, frameAspect: number): number => Math.min(1, frameAspect / (a.width / a.height))

/** The face to frame in a shot: large, there for most of it, and surely a face (carvings and prints score below .8). */
function mainFace(s: EditShot, seen: Studied | undefined): { x: number; y: number; width: number } | null {
  const looks = (seen?.faces ?? []).filter((f) => f.t >= s.in - 0.05 && f.t <= s.out + 0.05)
  const people: { t: number; f: Face }[][] = []
  for (const { t, faces } of looks)
    for (const f of faces) {
      const near = people.find((p) => Math.hypot(p[p.length - 1].f[0] - f[0], p[p.length - 1].f[1] - f[1]) < 0.08)
      if (near) near.push({ t, f })
      else people.push([{ t, f }])
    }
  const middle = (p: { f: Face }[], k: number): number => p.map((q) => q.f[k]).sort((a, b) => a - b)[p.length >> 1]
  const worth = (p: { f: Face }[]): number => middle(p, 2) * clamp((middle(p, 3) - 0.65) / 0.2, 0.05, 1) ** 2 * Math.min(1, p.length / looks.length / 0.7)
  const [best] = people.sort((a, b) => worth(b) - worth(a))
  if (!best) return null
  const half = (s.in + s.out) / 2
  const { f } = best.reduce((a, b) => (Math.abs(b.t - half) < Math.abs(a.t - half) ? b : a))
  return { x: f[0], y: f[1], width: middle(best, 2) }
}

/** Fill in x, y and w where they are missing. */
export function frameShots(edit: MimicEdit, style: MimicStyle, assets: Record<string, Asset>, seen: Record<string, Studied>): void {
  for (const s of edit.shots) {
    const id = s.assetId ?? edit.assetId
    const max = widest(assets[id], style.canvas.width / style.canvas.height)
    // a punch in starts wider than the crop and needs footage around it
    const room = max * (s.punch === 'in' ? Math.min(0.95, 1 / style.punch.in) : 0.95)
    if (s.x === undefined && s.layout !== 'split') {
      const face = mainFace(s, seen[id])
      if (face) Object.assign(s, { x: face.x, y: face.y, w: s.w ?? r(clamp(face.width / style.face.width, max * 0.54, room)) })
      else Object.assign(s, { x: 0.5, y: 0.45, follow: false })
    }
    s.y ??= 0.45
    s.w ??= r(room)
  }
}

/** Where to look during a shot: the path of the face nearest to (x, y), smoothed; the point itself when it is lost. */
export function facePath(s: EditShot, x: number, y: number, seen: Studied | undefined, aspect: number): { t: number; x: number; y: number }[] {
  const still = [{ t: 0, x, y }]
  const looks = (seen?.faces ?? []).filter((f) => f.t >= s.in - 0.02 && f.t <= s.out + 0.02)
  if (s.follow === false || looks.length < 3) return still
  const far = (q: Face, a: number, b: number): number => Math.hypot(q[0] - a, (q[1] - b) / aspect)
  const nearest = (f: Studied['faces'][number], a: number, b: number): Face | undefined => [...f.faces].sort((p, q) => far(p, a, b) - far(q, a, b))[0]
  // the point may be from any moment of the shot: start where it fits best and go both ways
  let first = -1
  let best = 0.1
  looks.forEach((f, i) => {
    const q = nearest(f, x, y)
    if (q && far(q, x, y) < best) (best = far(q, x, y)), (first = i)
  })
  if (first < 0) return still
  const got: { t: number; x: number; y: number }[] = []
  for (const step of [1, -1]) {
    let [a, b] = [x, y]
    for (let i = step > 0 ? first : first - 1; i >= 0 && i < looks.length; i += step) {
      const q = nearest(looks[i], a, b)
      if (!q || far(q, a, b) > 0.1) continue
      ;[a, b] = [q[0], q[1]]
      got.push({ t: looks[i].t - s.in, x: a, y: b })
    }
  }
  got.sort((p, q) => p.t - q.t)
  const soft = 0.15 // seconds, the width of the smoothing
  const out: typeof got = []
  const end = s.out - s.in
  for (let t = 0; t < end + 0.19; t += 0.2) {
    const at = Math.min(t, end)
    let [n, sx, sy] = [0, 0, 0]
    // mirrored around the ends, so that the path does not stop short there
    for (const p of got) {
      for (const [pt, px, py] of [[p.t, p.x, p.y], [2 * got[0].t - p.t, 2 * got[0].x - p.x, 2 * got[0].y - p.y], [2 * got[got.length - 1].t - p.t, 2 * got[got.length - 1].x - p.x, 2 * got[got.length - 1].y - p.y]]) {
        const w = Math.exp(-(((pt - at) / soft) ** 2) / 2)
        n += w
        sx += w * px
        sy += w * py
      }
    }
    if (n > 1e-3) out.push({ t: at, x: sx / n, y: sy / n })
  }
  return out.length ? out : still
}

// ---------- clips ----------

export interface PlaceContext {
  assets: Record<string, Asset>
  seen: Record<string, Studied>
  /** Sound effects by name, with the volume that suits the style. */
  sounds: Record<string, { asset: Asset; volume: number }>
  /** Middle of the capitals above the middle of the text line, in px (depends on the font). */
  rise: number
  /** Volume of the footage by asset, and of the music. */
  volume: Record<string, number>
}

/** Volume that brings shots to a loudness, with their own gains counted in: `seen.lufs` is of all that was studied. */
export function volumeFor(shots: EditShot[], seen: Studied, lufs: number): number {
  if (seen.lufs === null) return 1
  const mean = (v: number[]): number => 10 * Math.log10(v.reduce((n, x) => n + 10 ** (x / 10), 0) / Math.max(1, v.length) + 1e-9)
  // like a loudness meter: pauses, which are 10 dB below the rest, do not count
  const level = (v: number[]): number => {
    const gate = mean(v) - 10
    return mean(v.filter((x) => x > gate))
  }
  const all = seen.voice.flatMap((v) => v.levels)
  const used = shots.flatMap((s) => seen.voice.flatMap(({ start, levels }) => levels.slice(Math.max(0, Math.round((s.in - start) * 100)), Math.max(0, Math.round((s.out - start) * 100))).map((x) => x + (s.gain ?? 0))))
  return 10 ** ((lufs - seen.lufs - (used.length ? level(used) - level(all) : 0)) / 20)
}

/** Brightness, contrast, saturation and sharpening that move the picture of the footage to the look of the style. */
export function gradeFor({ look: from, detail }: Pick<Studied, 'look' | 'detail'>, to: MimicStyle['look']): Partial<Filters> {
  const black = clamp(from.black, 0, to.black + 0.12)
  const slope = clamp((to.white - to.black) / Math.max(0.3, from.white - black), 0.85, 1.25)
  // in: x -> slope * (x - black) + to.black, written as brightness, then contrast around the middle
  const contrast = clamp(1 - 2 * (to.black - slope * black), 0.8, 1.35)
  return { brightness: r(clamp(slope / contrast, 0.75, 1.3), 2), contrast: r(contrast, 2), saturation: r(clamp(to.saturation / Math.max(0.05, from.saturation), 0.9, 1.2), 2), sharpen: r(clamp(to.sharpen + (CRISP.plain - detail) / CRISP.sharpened, 0, 1), 2) }
}

/** Times on the new timeline of a moment of the footage, one for each shot that shows it. */
function timeline(edit: MimicEdit, starts: number[]): (t: number, assetId?: string) => number[] {
  return (t, assetId = edit.assetId) => {
    const within = (early: number): number[] => edit.shots.flatMap((s, i) => ((s.assetId ?? edit.assetId) === assetId && t >= s.in - early && t < s.out ? [starts[i] + Math.max(0, t - s.in)] : []))
    const shown = within(0)
    // a shot may start a moment after its first word
    return shown.length ? shown : within(0.06)
  }
}

/** The footage is cut anew: what showed it before goes, and captions that no longer fit. Titles, music and the like stay. */
export function replacedBy(p: Project, footage: string[], old: string[]): (c: Clip) => boolean {
  const main = ops.mainTrack(p).id
  return (c) => old.includes(c.id) || c.trackId === main || c.type === 'captions' || (!!c.assetId && footage.includes(c.assetId))
}

/** Tracks a mimic makes; empty ones from the last time are removed. */
const LAYERS = ['Layout', 'Flashes', 'Captions', 'Hits', 'Music']
const PUNCH_FRAMES = [0, 1, 2, 3, 4, 6, 8, 11].map((f) => f / 11)

/** Replace what the last mimic put on the timeline (`old`) by this edit. Returns the new clips and what could not be placed. */
export function placeEdit(p: Project, style: MimicStyle, edit: MimicEdit, ctx: PlaceContext, old: string[]): { ids: string[]; lost: string[] } {
  const main = ops.mainTrack(p)
  const goes = replacedBy(p, [edit.assetId, ...edit.shots.map((s) => s.assetId ?? edit.assetId)], old)
  p.clips = p.clips.filter((c) => !goes(c))
  p.tracks = p.tracks.filter((t) => t.id === main.id || p.clips.some((c) => c.trackId === t.id) || !LAYERS.includes(t.name))
  p.width = style.canvas.width
  p.height = style.canvas.height
  p.fps = style.canvas.fps
  const W = p.width
  const H = p.height
  // on a frame, in the full milliseconds that clips are stored in: shots must meet exactly, or one leaves the track
  const grid = (t: number): number => r(Math.round(t * p.fps) / p.fps)
  const starts: number[] = []
  let total = 0
  for (const s of edit.shots) {
    starts.push(grid(total))
    total += s.out - s.in
  }
  total = grid(total)
  const ids: string[] = []
  const lost: string[] = []
  const add = (c: Clip): Clip => (ids.push(c.id), c)
  let below = main.id // each new layer lies right above the one before, under the user's own titles
  const layer = (kind: 'visual' | 'audio', name: (typeof LAYERS)[number]): string => {
    const t = ops.addTrack(p, kind, name)
    if (kind === 'visual') {
      p.tracks = p.tracks.filter((x) => x !== t)
      p.tracks.splice(p.tracks.findIndex((x) => x.id === below), 0, t)
      below = t.id
    }
    return t.id
  }
  // a clip stops at twice its own volume: what quiet footage needs on top comes from the track
  const loud = (s: EditShot): number => (ctx.volume[s.assetId ?? edit.assetId] ?? 1) * 10 ** ((s.gain ?? 0) / 20)
  main.volume = r(clamp(Math.max(0, ...edit.shots.map(loud)) / 2, 1, 2))
  let second = '' // track above the main one, for the box of a wide shot and the lower half of a split one
  const above = (): string => (second ||= layer('visual', 'Layout'))
  let from: Clip | undefined // the last shot on the main track

  edit.shots.forEach((s, i) => {
    const id = s.assetId ?? edit.assetId
    const asset = ctx.assets[id]
    const start = starts[i]
    const duration = (starts[i + 1] ?? total) - start
    const base: ops.NewClipOptions & { srcIn: number } = { trackId: main.id, start, duration, srcIn: s.in, name: `${i + 1} ${asset.name}` }
    const look = ctx.seen[id] ? gradeFor(ctx.seen[id], style.look) : {}
    const volume = r(clamp(loud(s) / main.volume, 0, 2))
    const aspect = asset.width / asset.height
    const clip = (from = add(ops.addMediaClip(p, asset, base)))
    const enter = s.enter ? { animIn: { type: s.enter, duration: Math.min(0.3, duration / 2) } } : {}
    Object.assign(clip, { filters: { ...look }, volume, ...enter })

    if (s.layout === 'wide') {
      // the whole picture in a box over a soft copy of itself
      Object.assign(clip, { fit: 'cover', filters: { ...look, sharpen: 0, blur: Math.round(W * 0.013) }, transform: { ...clip.transform, scale: 1.06 } })
      const box = add(ops.addMediaClip(p, asset, { ...base, trackId: above() }))
      const share = Math.min(1, W / (0.63 * H) / aspect)
      const left = clamp((s.x ?? 0.5) - share / 2, 0, 1 - share)
      Object.assign(box, { ...enter, muted: true, filters: { ...look }, crop: { left: r(left, 4), right: r(1 - share - left, 4), top: 0, bottom: 0 } })
      return
    }
    if (s.layout === 'split' && s.panels?.length === 2) {
      s.panels.forEach((q, k) => {
        const half = k ? add(ops.addMediaClip(p, asset, { ...base, trackId: above() })) : clip
        Object.assign(half, { ...enter, filters: { ...look }, muted: k > 0, crop: cropAround(q.x, q.y, Math.min(q.w, widest(asset, W / (H / 2))), aspect, W / (H / 2), style.face.y) })
        half.transform.y = k ? 0.75 : 0.25
      })
      return
    }
    // one crop that fills the frame, punched and moved by keyframes
    const frame = W / H
    const max = widest(asset, frame)
    const rest = Math.min(s.w ?? max, max)
    const path = facePath(s, s.x ?? 0.5, s.y ?? 0.45, ctx.seen[id], aspect)
    const k = s.punch === 'in' ? style.punch.in : s.punch === 'out' ? style.punch.out : 1
    const punchTime = Math.min(style.punch.seconds, duration)
    const times = [...(k !== 1 ? PUNCH_FRAMES.map((u) => u * punchTime) : [0]), ...path.map((q) => q.t), ...(style.sway ? Array.from({ length: Math.ceil(duration * 5) }, (_, j) => j / 5) : []), duration]
    const spots = [...new Set(times.map((t) => r(clamp(t, 0, duration))))].sort((a, b) => a - b)
    const extra = style.sway ? 1.06 : 1
    const kf = { x: [] as Keyframe[], y: [] as Keyframe[], scale: [] as Keyframe[], rotation: [] as Keyframe[] }
    for (const t of spots) {
      const u = punchTime ? Math.min(1, t / punchTime) : 1
      const zoom = (k + (1 - k) * (1 - (1 - u) ** 1.6)) * (1 - (s.drift ?? 0) * t)
      const w = clamp(rest * zoom, max * 0.2, max)
      const h = (w * aspect) / frame
      const j = path.findIndex((q) => q.t >= t)
      const [a, b] = j < 0 ? [path[path.length - 1], path[path.length - 1]] : [path[Math.max(0, j - 1)], path[j]]
      const m = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0
      const left = clamp(a.x + (b.x - a.x) * m - w / 2, 0, 1 - w)
      const top = clamp(a.y + (b.y - a.y) * m - style.face.y * h, 0, Math.max(0, 1 - h))
      // the hand: two slow waves that never line up
      const wave = style.sway ? ((start + t) * Math.PI) / style.sway.seconds : 0
      const [sx, sy, turn] = style.sway ? [(Math.sin(wave) * style.sway.px) / W, (Math.sin(wave * 0.77 + 1) * style.sway.px * 0.6) / H, Math.sin(wave * 0.9 + 2) * style.sway.degrees] : [0, 0, 0]
      kf.scale.push({ t, v: r((max / w) * extra, 4) })
      kf.x.push({ t, v: r(0.5 + ((0.5 - left) / w - 0.5) * extra + sx, 4) })
      kf.y.push({ t, v: r(0.5 + ((0.5 - top) / h - 0.5) * extra + sy, 4) })
      kf.rotation.push({ t, v: r(turn, 3) })
    }
    clip.fit = 'cover'
    for (const prop of ['scale', 'x', 'y', 'rotation'] as const) {
      clip.transform[prop] = kf[prop][0].v
      if (kf[prop].some((q) => Math.abs(q.v - kf[prop][0].v) > 1e-4)) ops.setKeyframes(p, clip.id, prop, kf[prop])
    }
  })

  const at = timeline(edit, starts)
  // on a frame, and early enough to be seen: nothing that starts in the last moment makes the edit longer
  const place = (t: number): number => Math.min(grid(t), Math.max(0, grid(total - 0.1)))
  const flashOf = (name: string): MimicFlash | undefined => style.flashes.find((f) => f.name === name)

  // light, above the picture and below the captions
  const hits = edit.flashes.flatMap((f) => {
    const times = at(f.t, f.assetId)
    const kind = flashOf(f.color)
    if (!times.length || !kind) return lost.push(`flash ${f.color} at ${f.t}`), []
    return times.map((t) => ({ t: place(t), kind, sound: f.sound === undefined ? kind.sound : f.sound }))
  })
  const lanes = { Flashes: [] as string[], Hits: [] as string[] }
  /** Where a flash or its sound goes; what overlaps gets one more track of the same name. */
  const lane = (name: 'Flashes' | 'Hits', start: number, duration: number): ops.NewClipOptions => {
    let trackId = lanes[name].find((t) => ops.isFree(p, t, start, start + duration))
    if (!trackId) lanes[name].push((trackId = layer(name === 'Hits' ? 'audio' : 'visual', name)))
    return { trackId, start, duration }
  }
  for (const x of hits) {
    const { name, color, strength, mode, rise, fall } = x.kind
    add(ops.addGenericClip(p, 'component', { component: 'flash', props: { color, strength, rise, mode } }, { ...lane('Flashes', x.t, Math.min(rise + fall, total + style.freeze - x.t)), name: `${name} flash` }))
    const s = x.sound ? ctx.sounds[x.sound] : undefined
    if (!s) continue
    const clip = add(ops.addMediaClip(p, s.asset, { ...lane('Hits', x.t + 0.02, Math.min(s.asset.duration, 1.6, total + style.freeze - x.t - 0.02)), name: s.asset.name }))
    Object.assign(clip, { volume: r(clamp(s.volume, 0, 2)), fadeOut: Math.min(0.25, clip.duration / 3) })
  }

  // the last picture stands still, warm, with a line under it
  if (style.freeze && from) {
    const last = edit.shots[edit.shots.length - 1]
    const id = last.assetId ?? edit.assetId
    const asset = ctx.assets[id]
    const still = add(ops.addMediaClip(p, asset, { trackId: main.id, start: total, duration: style.freeze, srcIn: Math.max(0, last.out - 0.06), name: 'Frozen ending' }))
    let pose = { x: lastOf(from, 'x'), y: lastOf(from, 'y'), scale: lastOf(from, 'scale') }
    if (last.layout === 'wide' || last.layout === 'split') {
      // a box or two halves cannot be held as one picture: the same place, filling the frame
      const { x = 0.5, y = 0.45 } = last.layout === 'split' ? (last.panels?.[0] ?? {}) : last
      const c = cropAround(x, y, widest(asset, W / H), asset.width / asset.height, W / H, style.face.y)
      pose = { x: 0.5 + (c.right - c.left) / 2 / (1 - c.left - c.right), y: 0.5 + (c.bottom - c.top) / 2 / (1 - c.top - c.bottom), scale: 1 }
    }
    const look = ctx.seen[id] ? gradeFor(ctx.seen[id], style.look) : {}
    // a picture that stands still lasts longer than the footage that is left
    Object.assign(still, { duration: style.freeze, freeze: true, muted: true, fit: 'cover', filters: { ...look, sepia: 0.35, contrast: 1.15, saturation: 1.1 }, transform: { ...still.transform, x: r(pose.x, 4), y: r(pose.y, 4), scale: r(pose.scale, 4) }, animIn: { type: 'blur', duration: 0.26 } })
    ops.setKeyframes(p, still.id, 'scale', [{ t: 0, v: pose.scale }, { t: style.freeze, v: r(pose.scale * 1.08, 4) }])
    if (edit.text) {
      const c = style.captions
      const line = c.upper ? edit.text.toUpperCase() : edit.text
      add(ops.addGenericClip(p, 'text', { text: line.startsWith('*') ? line : `*${line}*`, style: defaultTextStyle({ ...captionStyle(style), maxWidth: 0.98, color: c.accents[1]?.color ?? c.color }), animIn: { type: 'fade', duration: 0.2 } }, { start: total, duration: style.freeze, name: 'Ending line' })).transform.y = 0.62
    }
  }

  const caps = segments(style, edit.words.flatMap((w) => {
    const times = at(w.t, w.assetId)
    if (!times.length) lost.push(`word "${w.text}" at ${w.t}`)
    return times.map((t) => ({ ...w, t: grid(t) < 3 / p.fps ? 0 : place(t) }))
  }).sort((a, b) => a.t - b.t), total)
  if (caps.length && style.captions.mode !== 'none') {
    const start = caps[0].start
    const rel = (t: number): number => r(t - start)
    const c = add(
      ops.addGenericClip(
        p,
        'captions',
        {
          name: `${style.name} captions`,
          captions: {
            segments: caps.map((s) => ({ ...s, start: rel(s.start), end: rel(s.end), words: s.words!.map((w) => ({ ...w, start: rel(w.start), end: rel(w.end) })) })),
            preset: '',
            mode: style.captions.mode,
            style: defaultTextStyle(captionStyle(style)),
            highlightColor: style.captions.color,
            ...(style.captions.pop.length ? { pop: style.captions.pop } : {}),
            ...(style.captions.fade ? { fade: style.captions.fade } : {})
          }
        },
        { trackId: layer('visual', 'Captions'), start, duration: caps[caps.length - 1].end - start }
      )
    )
    c.transform.y = r(style.captions.y + ctx.rise / H, 4)
  }

  if (edit.music) {
    const m = ctx.assets[edit.music.assetId]
    const bed = add(ops.addMediaClip(p, m, { trackId: layer('audio', 'Music'), start: 0, duration: total + style.freeze, srcIn: edit.music.from ?? 0, name: m.name }))
    Object.assign(bed, { volume: r(clamp(ctx.volume[edit.music.assetId] ?? 0.2, 0, 2)), fadeOut: 0.1 })
  }
  return { ids, lost }
}

const lastOf = (c: Clip, prop: 'x' | 'y' | 'scale'): number => {
  const k = c.keyframes?.[prop]
  return k?.length ? k[k.length - 1].v : c.transform[prop]
}

function cropAround(x: number, y: number, w: number, aspect: number, frame: number, faceY: number): Crop {
  const h = Math.min(1, (w * aspect) / frame)
  const left = clamp(x - w / 2, 0, 1 - w)
  const top = clamp(y - faceY * h, 0, 1 - h)
  return { left: r(left, 4), right: r(1 - w - left, 4), top: r(top, 4), bottom: r(1 - h - top, 4) }
}

export function captionStyle(style: MimicStyle): Partial<ReturnType<typeof defaultTextStyle>> {
  const c = style.captions
  return {
    fontFamily: c.font,
    fontSize: c.size,
    fontWeight: c.weight,
    italic: c.italic,
    color: c.color,
    letterSpacing: c.spacing,
    lineHeight: 1.16,
    maxWidth: c.width,
    uppercase: c.upper,
    stroke: c.outline,
    shadow: c.shadow ? { color: 'rgba(0,0,0,0.6)', blur: Math.round(c.size * 0.28), x: 0, y: Math.round(c.size * 0.04) } : null,
    ...(c.glow ? { glow: c.glow } : {})
  }
}

/** Words on the timeline to captions: single words that stay until the next, or lines of a few words. */
export function segments(style: MimicStyle, words: EditWord[], total: number): CaptionSegment[] {
  const c = style.captions
  /** Only a color that differs from the captions' own: that one stays a single setting of the clip. */
  const paint = (w: EditWord): { color?: string } => {
    const key = c.accents.find((a) => w.text.split(' ').some((x) => a.words.includes(plain(x))))
    const color = w.color ?? (w.who === 0 ? '#ffffff' : (key?.color ?? [c.color, ...c.colors][(w.who ?? 1) - 1] ?? c.color))
    return color === c.color ? {} : { color }
  }
  const groups: EditWord[][] = []
  for (const w of words) {
    const g = groups[groups.length - 1]
    const last = g?.[g.length - 1]
    const joins = c.mode !== 'word' && last && !w.new && g.length < c.words && w.t - last.t < 1.1 && !/[!?]$/.test(last.text) && w.who === last.who
    if (joins) g.push(w)
    else groups.push([w])
  }
  return groups.map((g, i) => {
    const start = g[0].t
    const end = r(Math.max(start + 0.02, Math.min(groups[i + 1]?.[0].t ?? total, g[g.length - 1].t + 1.2, total)))
    // a building line needs one entry per drawn word
    const parts = c.mode === 'word' ? g.map((w) => ({ ...w })) : g.flatMap((w) => w.text.split(/\s+/).map((text) => ({ ...w, text })))
    return { start, end, text: parts.map((w) => w.text).join(' '), words: parts.map((w, k) => ({ start: w.t, end: parts[k + 1]?.t ?? end, text: w.text, ...paint(w) })) }
  })
}
