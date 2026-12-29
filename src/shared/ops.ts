// Pure editing operations on a Project. Every function mutates the project passed in;
// callers clone first (the store does this so each command is one undo step).
import type { AnimProp, Asset, Clip, ClipType, Easing, Keyframe, Marker, Project, Track, TrackKind } from './types.ts'
import { evalKeyframes } from './anim.ts'
import { defaultTransform, newTrack, uid } from './defaults.ts'

export const MIN_CLIP = 0.05
const EPS = 1e-6

export const clipEnd = (c: Clip): number => c.start + c.duration
export const round = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d

export function projectDuration(p: Project): number {
  let end = 0
  for (const c of p.clips) end = Math.max(end, clipEnd(c))
  return end
}

export function getClip(p: Project, id: string): Clip {
  const c = p.clips.find((x) => x.id === id)
  if (!c) throw new Error(`Clip "${id}" not found. Call get_project to see clip ids.`)
  return c
}
export function getTrack(p: Project, id: string): Track {
  const t = p.tracks.find((x) => x.id === id)
  if (!t) throw new Error(`Track "${id}" not found.`)
  return t
}
export function getAsset(p: Project, id: string): Asset {
  const a = p.assets.find((x) => x.id === id)
  if (!a) throw new Error(`Asset "${id}" not found. Call get_project to see media ids.`)
  return a
}

export const trackKindFor = (type: ClipType): TrackKind => (type === 'audio' ? 'audio' : 'visual')
export const isMedia = (c: Clip): boolean => c.type === 'video' || c.type === 'audio' || c.type === 'image'
export const hasTime = (c: Clip): boolean => c.type === 'video' || c.type === 'audio'

/** Source seconds shown at timeline time t. */
export function timelineToSource(c: Clip, t: number): number {
  if (c.freeze) return c.srcIn ?? 0
  return (c.srcIn ?? 0) + (t - c.start) * (c.speed ?? 1)
}
/** Timeline time where source second s plays (may fall outside the clip). */
export function sourceToTimeline(c: Clip, s: number): number {
  return c.start + (s - (c.srcIn ?? 0)) / (c.speed ?? 1)
}

/** Keep visual tracks above audio tracks. */
export function normalizeTracks(p: Project): void {
  p.tracks = [...p.tracks.filter((t) => t.kind === 'visual'), ...p.tracks.filter((t) => t.kind === 'audio')]
}

export function addTrack(p: Project, kind: TrackKind, name?: string, position: 'top' | 'bottom' = kind === 'visual' ? 'top' : 'bottom'): Track {
  const n = p.tracks.filter((t) => t.kind === kind).length + 1
  const track = newTrack(kind, name ?? (kind === 'visual' ? `Video ${n}` : `Audio ${n}`))
  if (position === 'top') p.tracks.unshift(track)
  else p.tracks.push(track)
  normalizeTracks(p)
  return track
}

export function removeTrack(p: Project, trackId: string): void {
  getTrack(p, trackId)
  p.clips = p.clips.filter((c) => c.trackId !== trackId)
  p.tracks = p.tracks.filter((t) => t.id !== trackId)
}

export function isFree(p: Project, trackId: string, start: number, end: number, ignore: string[] = []): boolean {
  return !p.clips.some((c) => c.trackId === trackId && !ignore.includes(c.id) && c.start < end - EPS && clipEnd(c) > start + EPS)
}

export function trackEnd(p: Project, trackId: string): number {
  let end = 0
  for (const c of p.clips) if (c.trackId === trackId) end = Math.max(end, clipEnd(c))
  return end
}

/** Bottom-most visual track: the "main" storyline track. */
export function mainTrack(p: Project): Track {
  const visual = p.tracks.filter((t) => t.kind === 'visual')
  return visual[visual.length - 1] ?? addTrack(p, 'visual', 'Video 1')
}

/**
 * Choose a track for a new clip. Video/images go on the main track when free; overlays
 * (text, shapes, components, captions) prefer upper tracks; a new track is created when needed.
 */
export function pickTrack(p: Project, type: ClipType, start: number, duration: number): Track {
  const kind = trackKindFor(type)
  const end = start + duration
  const candidates = p.tracks.filter((t) => t.kind === kind && !t.locked)
  if (kind === 'audio') {
    return candidates.find((t) => isFree(p, t.id, start, end)) ?? addTrack(p, 'audio')
  }
  const main = mainTrack(p)
  if (type === 'video' || type === 'image') {
    for (let i = candidates.length - 1; i >= 0; i--) if (isFree(p, candidates[i].id, start, end)) return candidates[i]
    return addTrack(p, 'visual')
  }
  for (const t of candidates) if (t.id !== main.id && isFree(p, t.id, start, end)) return t
  return addTrack(p, 'visual')
}

export interface NewClipOptions {
  trackId?: string
  start?: number
  duration?: number
  name?: string
}

function placeClip(p: Project, clip: Clip, o: NewClipOptions): Clip {
  if (o.trackId) {
    const t = getTrack(p, o.trackId)
    if (t.kind !== trackKindFor(clip.type)) throw new Error(`Track "${t.name}" holds ${t.kind} clips; a ${clip.type} clip needs a ${trackKindFor(clip.type)} track.`)
    clip.trackId = t.id
    if (o.start === undefined) clip.start = trackEnd(p, t.id)
  } else {
    if (o.start === undefined) {
      const main = clip.type === 'audio' ? null : mainTrack(p)
      clip.start = main && (clip.type === 'video' || clip.type === 'image') ? trackEnd(p, main.id) : 0
    }
    clip.trackId = pickTrack(p, clip.type, clip.start, clip.duration).id
  }
  clip.start = Math.max(0, round(clip.start))
  clip.duration = Math.max(MIN_CLIP, round(clip.duration))
  p.clips.push(clip)
  settleClip(p, clip.id)
  return clip
}

/**
 * A clip left on occupied space hops to the nearest free track of its kind, or a new one.
 * `together`: clips that moved along with it and may not count as occupying the space.
 */
export function settleClip(p: Project, clipId: string, together: string[] = [clipId]): void {
  const c = getClip(p, clipId)
  if (isFree(p, c.trackId, c.start, clipEnd(c), [clipId, ...together])) return
  const from = getTrack(p, c.trackId)
  const distance = (t: Track): number => Math.abs(p.tracks.indexOf(t) - p.tracks.indexOf(from))
  const free = p.tracks
    .filter((t) => t.kind === from.kind && !t.locked && t !== from)
    .sort((a, b) => distance(a) - distance(b))
    .find((t) => isFree(p, t.id, c.start, clipEnd(c)))
  c.trackId = (free ?? addTrack(p, from.kind)).id
}

export function addMediaClip(p: Project, asset: Asset, o: NewClipOptions & { srcIn?: number } = {}): Clip {
  const type: ClipType = asset.kind
  const srcIn = Math.max(0, Math.min(o.srcIn ?? 0, Math.max(0, asset.duration - MIN_CLIP)))
  const maxDur = asset.kind === 'image' ? Infinity : asset.duration - srcIn
  const duration = Math.min(o.duration ?? (asset.kind === 'image' ? 5 : maxDur), maxDur)
  const clip: Clip = {
    id: uid('c'),
    trackId: '',
    type,
    name: o.name ?? asset.name,
    start: o.start ?? 0,
    duration,
    transform: defaultTransform(),
    assetId: asset.id,
    fit: 'contain'
  }
  if (type !== 'image') Object.assign(clip, { srcIn, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0 })
  return placeClip(p, clip, o)
}

export function addGenericClip(p: Project, type: ClipType, fields: Partial<Clip>, o: NewClipOptions = {}): Clip {
  const clip: Clip = {
    id: uid('c'),
    trackId: '',
    type,
    name: o.name ?? fields.name ?? type,
    start: o.start ?? 0,
    duration: o.duration ?? 4,
    transform: defaultTransform(),
    ...fields
  }
  clip.start = o.start ?? clip.start
  clip.duration = o.duration ?? clip.duration
  return placeClip(p, clip, o)
}

// ---------- keyframes ----------

/**
 * Easing for the part of an eased segment that survives a cut at progress k (0..1).
 * shortcut: the part of a curve no easing matches becomes linear, add bezier easings if that shows.
 */
function partEase(ease: Easing | undefined, k: number, side: 'head' | 'tail'): Easing | undefined {
  if (!ease || ease === 'linear' || ease === 'hold') return ease
  if (side === 'head' ? k > 0.75 : k < 0.25) return ease // nearly the whole curve is left
  if (ease === 'ease-in-out') return side === 'head' ? 'ease-in' : 'ease-out'
  return (ease === 'ease-in') === (side === 'head') ? ease : 'linear'
}

/** Keep the part of every keyframe track between clip-local times `from` and `to`, so motion looks the same after a cut. */
function cutKeyframes(c: Clip, from: number, to: number): void {
  if (!c.keyframes) return
  for (const prop of Object.keys(c.keyframes) as AnimProp[]) {
    const all = c.keyframes[prop] ?? []
    if (!all.length || to < all[0].t - EPS || from > all[all.length - 1].t + EPS) {
      // only the constant stretch before the first or after the last keyframe is left
      const v = all.length ? evalKeyframes(all, from) : null
      if (prop === 'volume' && v !== null) c.keyframes[prop] = [{ t: 0, v }]
      else {
        if (prop !== 'volume' && v !== null) c.transform[prop] = v
        delete c.keyframes[prop]
      }
      continue
    }
    let list = all
    for (const [t, side] of [[to, 'head'], [from, 'tail']] as const) {
      const i = list.findIndex((k) => k.t > t + EPS)
      const a = list[i - 1]
      const b = list[i]
      const kept = list.filter((k) => (side === 'head' ? k.t <= t + EPS : k.t >= t - EPS))
      if (a && b && t - a.t > EPS) {
        const ease = partEase(a.ease, (t - a.t) / (b.t - a.t), side)
        const v = evalKeyframes(all, t)
        if (side === 'head') kept.splice(-1, 1, { ...a, ease }, { t, v })
        else kept.unshift({ t, v, ease })
      }
      list = kept
    }
    c.keyframes[prop] = list.map((k) => ({ ...k, t: round(k.t - from) }))
  }
}

export function setKeyframes(p: Project, clipId: string, prop: AnimProp, kfs: Keyframe[]): void {
  const c = getClip(p, clipId)
  c.keyframes = c.keyframes ?? {}
  const list = [...kfs].map((k) => ({ ...k, t: round(Math.max(0, Math.min(c.duration, k.t))) })).sort((a, b) => a.t - b.t)
  if (list.length) c.keyframes[prop] = list
  else delete c.keyframes[prop]
}

// ---------- captions ----------

function shiftCaptions(c: Clip, dt: number, from: number, to: number): void {
  if (!c.captions) return
  c.captions.segments = c.captions.segments
    .map((s) => ({
      ...s,
      start: round(s.start + dt),
      end: round(s.end + dt),
      words: s.words?.map((w) => ({ ...w, start: round(w.start + dt), end: round(w.end + dt) }))
    }))
    .filter((s) => s.end > from + EPS && s.start < to - EPS)
}

// ---------- split / trim / move ----------

/** Split a clip at timeline time t. Returns [leftId, rightId]. */
export function splitClip(p: Project, clipId: string, t: number): [string, string] {
  const c = getClip(p, clipId)
  const local = t - c.start
  if (local < MIN_CLIP - EPS || c.duration - local < MIN_CLIP - EPS) throw new Error(`Split time ${round(t)}s is outside clip ${c.id} (${round(c.start)}–${round(clipEnd(c))}s).`)
  const right: Clip = structuredClone(c)
  right.id = uid('c')
  right.start = round(t)
  right.duration = round(c.duration - local)
  if (hasTime(c) && !c.freeze) right.srcIn = round((c.srcIn ?? 0) + local * (c.speed ?? 1), 4)
  c.duration = round(local)
  // the cut point gets no entrance/exit animation or audio fade
  right.animIn = null
  c.animOut = null
  if (hasTime(c)) {
    right.fadeIn = 0
    c.fadeOut = 0
  }
  cutKeyframes(right, local, right.duration + local)
  cutKeyframes(c, 0, local)
  shiftCaptions(c, 0, 0, local)
  shiftCaptions(right, -local, 0, right.duration)
  p.clips.splice(p.clips.indexOf(c) + 1, 0, right)
  return [c.id, right.id]
}

/** Move clip edges to new timeline times (either or both). */
export function trimClip(p: Project, clipId: string, newStart?: number, newEnd?: number): void {
  const c = getClip(p, clipId)
  const asset = c.assetId ? p.assets.find((a) => a.id === c.assetId) : undefined
  const speed = c.speed ?? 1
  let start = newStart ?? c.start
  let end = newEnd ?? clipEnd(c)
  if (hasTime(c) && !c.freeze && asset) {
    // cannot reveal source before 0 or after its end
    const srcIn = c.srcIn ?? 0
    const earliest = c.start - srcIn / speed
    const latest = sourceToTimeline(c, asset.duration)
    start = Math.max(start, earliest)
    end = Math.min(end, latest)
  }
  start = Math.max(0, start)
  if (end - start < MIN_CLIP) throw new Error('Trim would make the clip shorter than 0.05s.')
  const dStart = start - c.start
  if (hasTime(c) && !c.freeze) c.srcIn = round(Math.max(0, (c.srcIn ?? 0) + dStart * speed), 4)
  cutKeyframes(c, dStart, dStart + end - start)
  shiftCaptions(c, -dStart, 0, end - start)
  c.start = round(start)
  c.duration = round(end - start)
}

export function moveClip(p: Project, clipId: string, start: number, trackId?: string): void {
  const c = getClip(p, clipId)
  if (trackId && trackId !== c.trackId) {
    const t = getTrack(p, trackId)
    if (t.kind !== trackKindFor(c.type)) throw new Error(`Cannot move a ${c.type} clip onto ${t.kind} track "${t.name}".`)
    c.trackId = trackId
  }
  c.start = round(Math.max(0, start))
}

export function setSpeed(p: Project, clipId: string, speed: number): void {
  const c = getClip(p, clipId)
  if (!hasTime(c)) throw new Error('Only video and audio clips have speed.')
  const s = Math.max(0.1, Math.min(16, speed))
  const ratio = (c.speed ?? 1) / s
  c.duration = round(Math.max(MIN_CLIP, c.duration * ratio))
  if (c.keyframes) for (const prop of Object.keys(c.keyframes) as AnimProp[]) c.keyframes[prop] = c.keyframes[prop]!.map((k) => ({ ...k, t: round(k.t * ratio) }))
  c.speed = s
  // a slower clip is longer: push the clips after it just far enough
  let end = clipEnd(c)
  for (const o of p.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id && x.start >= c.start).sort((a, b) => a.start - b.start)) {
    if (o.start >= end - EPS) break
    o.start = round(end)
    end = clipEnd(o)
  }
}

// ---------- delete / ripple ----------

export function deleteClips(p: Project, ids: string[], ripple = false): void {
  for (const id of ids) getClip(p, id)
  const removed = p.clips.filter((c) => ids.includes(c.id))
  p.clips = p.clips.filter((c) => !ids.includes(c.id))
  if (!ripple) return
  // close each gap on its own track, latest first so earlier shifts stay valid
  for (const r of removed.sort((a, b) => b.start - a.start)) {
    const gapStart = r.start
    const gapEnd = clipEnd(r)
    const blockers = p.clips.some((c) => c.trackId === r.trackId && c.start < gapEnd - EPS && clipEnd(c) > gapStart + EPS)
    if (blockers) continue
    for (const c of p.clips) if (c.trackId === r.trackId && c.start >= gapEnd - EPS) c.start = round(c.start - r.duration)
  }
}

/**
 * Remove the timeline range [start, end) and close the gap.
 * Clips on `cutTracks` (default: every unlocked track) are cut. On other tracks, later clips
 * shift left and clips spanning the range lose its length from their tail, so music keeps playing.
 */
export function rippleDeleteRange(p: Project, start: number, end: number, cutTracks?: string[]): void {
  if (end - start < EPS) return
  const len = end - start
  const unlocked = new Set(p.tracks.filter((t) => !t.locked).map((t) => t.id))
  const cut = new Set((cutTracks ?? [...unlocked]).filter((id) => unlocked.has(id)))
  for (const c of [...p.clips]) {
    if (!unlocked.has(c.trackId)) continue
    const cs = c.start
    const ce = clipEnd(c)
    if (ce <= start + EPS) continue
    if (cs >= end - EPS) {
      c.start = round(cs - len)
      continue
    }
    // captions follow the speech, so they are cut even on tracks that only shift
    if (cut.has(c.trackId) || c.type === 'captions') {
      if (cs >= start - EPS && ce <= end + EPS) {
        p.clips.splice(p.clips.indexOf(c), 1)
        continue
      }
      if (cs < start && ce > end) {
        const [, rightId] = splitClip(p, c.id, start)
        const right = getClip(p, rightId)
        trimClip(p, rightId, end)
        right.start = round(start)
        continue
      }
      if (cs < start) {
        trimClip(p, c.id, undefined, start)
        continue
      }
      // starts inside the range: drop the head
      trimClip(p, c.id, end)
      c.start = round(start)
      continue
    }
    // non-cut track
    if (cs >= start - EPS && ce <= end + EPS) {
      p.clips.splice(p.clips.indexOf(c), 1)
      continue
    }
    if (cs < start) {
      const overlap = Math.min(ce, end) - start
      if (c.duration - overlap >= MIN_CLIP) {
        c.duration = round(c.duration - overlap)
        if (c.captions) shiftCaptions(c, 0, 0, c.duration)
      }
    } else {
      if (isMedia(c)) trimClip(p, c.id, end)
      else c.duration = round(Math.max(MIN_CLIP, ce - end))
      c.start = round(start)
    }
  }
  p.markers = p.markers.filter((m) => m.time < start - EPS || m.time >= end - EPS).map((m) => (m.time >= end ? { ...m, time: round(m.time - len) } : m))
}

/** Pull every clip on a track left so there are no gaps. */
export function closeGaps(p: Project, trackId: string): void {
  let cursor = 0
  for (const c of p.clips.filter((x) => x.trackId === trackId).sort((a, b) => a.start - b.start)) {
    if (c.start > cursor) c.start = round(cursor)
    cursor = clipEnd(c)
  }
}

export function duplicateClip(p: Project, clipId: string, start?: number): Clip {
  const c = getClip(p, clipId)
  const copy: Clip = { ...structuredClone(c), id: uid('c'), start: round(start ?? clipEnd(c)) }
  if (!isFree(p, c.trackId, copy.start, clipEnd(copy))) copy.trackId = pickTrack(p, c.type, copy.start, copy.duration).id
  p.clips.push(copy)
  return copy
}

/** Hold the frame at timeline time t for `duration` seconds, pushing the rest of the clip later. */
export function freezeFrame(p: Project, clipId: string, t: number, duration: number): Clip {
  const c = getClip(p, clipId)
  if (c.type !== 'video') throw new Error('Freeze frame needs a video clip.')
  const srcAt = timelineToSource(c, Math.max(c.start, Math.min(t, clipEnd(c) - 1 / p.fps)))
  // too close to an edge to split: hold before or after the whole clip
  let at = t - c.start < clipEnd(c) - t ? c.start : clipEnd(c)
  if (t - c.start > MIN_CLIP && clipEnd(c) - t > MIN_CLIP) {
    splitClip(p, c.id, t)
    at = round(t)
  }
  for (const o of p.clips) if (o.trackId === c.trackId && o.start >= at - EPS) o.start = round(o.start + duration)
  const freeze: Clip = { ...structuredClone(c), id: uid('c'), name: `${c.name} (freeze)`, start: round(at), duration: round(duration), srcIn: round(srcAt, 4), freeze: true, muted: true, animIn: null, animOut: null, keyframes: undefined }
  p.clips.push(freeze)
  return freeze
}

/** Copy a video clip's sound to an audio track and mute the video. */
export function detachAudio(p: Project, clipId: string): Clip {
  const c = getClip(p, clipId)
  if (c.type !== 'video') throw new Error('Only video clips have audio to detach.')
  const track = pickTrack(p, 'audio', c.start, c.duration)
  const audio: Clip = {
    id: uid('c'),
    trackId: track.id,
    type: 'audio',
    name: `${c.name} (audio)`,
    start: c.start,
    duration: c.duration,
    transform: defaultTransform(),
    assetId: c.assetId,
    srcIn: c.srcIn,
    speed: c.speed,
    volume: c.volume ?? 1,
    muted: false,
    fadeIn: c.fadeIn ?? 0,
    fadeOut: c.fadeOut ?? 0
  }
  if (c.keyframes?.volume) audio.keyframes = { volume: structuredClone(c.keyframes.volume) }
  c.muted = true
  p.clips.push(audio)
  return audio
}

// ---------- markers ----------

export function addMarker(p: Project, time: number, label = '', color = '#f59e0b'): Marker {
  const m: Marker = { id: uid('m'), time: round(Math.max(0, time)), label, color }
  p.markers.push(m)
  p.markers.sort((a, b) => a.time - b.time)
  return m
}

// ---------- silence → cut ranges ----------

/**
 * Convert silent source intervals of a clip into timeline ranges to remove,
 * shrinking each by `padding` so speech is not clipped.
 */
export function silenceToTimelineRanges(c: Clip, silences: { start: number; end: number }[], padding: number, minDuration: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  for (const s of silences) {
    let a = sourceToTimeline(c, s.start) + padding
    let b = sourceToTimeline(c, s.end) - padding
    a = Math.max(a, c.start)
    b = Math.min(b, clipEnd(c))
    if (b - a >= minDuration) out.push({ start: round(a), end: round(b) })
  }
  return out
}

/** Apply many range removals; processes latest first so earlier times stay valid. */
export function removeRanges(p: Project, ranges: { start: number; end: number }[], cutTracks?: string[]): number {
  const sorted = [...ranges].sort((a, b) => b.start - a.start)
  let total = 0
  for (const r of sorted) {
    rippleDeleteRange(p, r.start, r.end, cutTracks)
    total += r.end - r.start
  }
  return round(total)
}

/** Tracks holding clips that play the same source in sync with `c` (e.g. detached audio). */
export function linkedTracks(p: Project, c: Clip): string[] {
  const ids = new Set([c.trackId])
  for (const o of p.clips) {
    if (o.assetId && o.assetId === c.assetId && Math.abs(o.start - c.start) < 0.01 && Math.abs((o.srcIn ?? 0) - (c.srcIn ?? 0)) < 0.01) ids.add(o.trackId)
  }
  return [...ids]
}
