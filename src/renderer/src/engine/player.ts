// Playback clock (wall-clock master) and HTML media sync for the preview.
import type { Clip, Project } from '../../../shared/types.ts'
import { clipEnd, projectDuration, timelineToSource } from '../../../shared/ops.ts'
import { clamp, propAt } from '../../../shared/anim.ts'
import { projectState, timeState } from '../store.ts'
import { allEls, existingEl, gcMedia, hasEl, loading, mediaEl, pauseAll, setGain, withinFile, type El } from './media-pool.ts'
import { handleAfter } from './render.ts'

let raf = 0
let wall0 = 0
let t0 = 0
let lastTick = -1
let late = false // the clock waits for a picture
let since = 0 // when it began to
let idle: ReturnType<typeof setTimeout> | undefined

function fadeGain(c: Clip, local: number): number {
  let g = 1
  if (c.fadeIn && local < c.fadeIn) g *= local / c.fadeIn
  if (c.fadeOut && local > c.duration - c.fadeOut) g *= (c.duration - local) / c.fadeOut
  return clamp(g, 0, 1)
}

/** The clip shows or sounds at t. One that a transition leads out of shows a little longer, never over 5 s. */
const isOn = (p: Project, c: Clip, t: number): boolean => hasEl(c) && t >= c.start && (t < clipEnd(c) || (c.type === 'video' && t < clipEnd(c) + 5 && t < clipEnd(c) + handleAfter(p, c)))

/** A video clip that shows at t has no picture for it yet. */
export function pictureLate(t: number): boolean {
  const p = projectState.get()
  return p.clips.some((c) => {
    const el = c.type === 'video' && isOn(p, c, t) && existingEl(c)
    return el && loading(el) && !p.tracks.find((tr) => tr.id === c.trackId)?.hidden
  })
}

const AHEAD = 6 // seconds
const READY = 4 // videos: each holds a decoder and its pictures in memory
/**
 * Get the clips after the playhead ready, the nearest first and one at a time: in a file with few keyframes it can take
 * over a second to find the first picture of a clip. During playback they stand ready at speed 0, because Chromium takes
 * the decoder away from paused videos.
 */
function prepare(): void {
  const p = projectState.get()
  const { t, playing } = timeState.get()
  const used = new Set(p.clips.filter((c) => isOn(p, c, t)).map(existingEl))
  let busy = false
  let room = READY
  for (const c of p.clips.filter((o) => hasEl(o) && o.start > t && o.start - t < AHEAD).sort((a, b) => a.start - b.start)) {
    const asset = p.assets.find((a) => a.id === c.assetId)
    if (!asset || (c.type === 'video' && (busy || !room))) continue
    const el = mediaEl(c, asset)
    if (used.has(el)) continue
    used.add(el)
    if (c.type === 'video') room--
    const want = c.srcIn ?? 0
    if (Math.abs(el.currentTime - want) > 0.05) el.currentTime = want
    if (playing) {
      el.playbackRate = 0
      if (el.paused) el.play().catch(() => {})
    }
    if (c.type === 'video' && loading(el)) busy = true
  }
  if (!busy) for (const el of allEls()) if (!el.paused && !used.has(el)) el.pause()
  if (busy && !playing) idle = setTimeout(prepare, 50)
}
/** Leave the media elements to someone else until the next syncMedia. */
export const stopPreparing = (): void => clearTimeout(idle)

/** Bring every media element in line with timeline time t. */
export function syncMedia(t: number, playing: boolean): void {
  const p = projectState.get()
  const on = new Map<El, { c: Clip; want: number; gain: number; shows: boolean }>()
  for (const c of p.clips) {
    const asset = isOn(p, c, t) && p.assets.find((a) => a.id === c.assetId)
    const track = p.tracks.find((tr) => tr.id === c.trackId)
    if (!asset || !track) continue
    const el = mediaEl(c, asset)
    const local = t - c.start
    const x = on.get(el) ?? { c, want: withinFile(el, timelineToSource(c, Math.min(t, clipEnd(c) + 5))), gain: 0, shows: false }
    if (t < clipEnd(c) && !c.muted && !track.muted && asset.hasAudio) x.gain += Math.max(0, (c.volume ?? 1) * track.volume * propAt(c, 'volume', local) * fadeGain(c, local))
    x.shows ||= c.type === 'video' && !track.hidden
    on.set(el, x)
  }
  // a picture that is late, or runs behind, is waited for: it goes on until it is there, everything else stands still.
  // Not for longer than 4 s, whatever is wrong with it
  const most = late ? 0.03 : 0.15
  const behind = new Set([...on].filter(([el, x]) => x.shows && !el.error && (loading(el) || (!el.paused && x.want - el.currentTime > most))).map(([el]) => el))
  since = playing && behind.size ? since || performance.now() : 0
  late = since > 0 && performance.now() - since < 4000
  for (const el of allEls()) if (!on.has(el) && !el.paused && el.playbackRate) el.pause()
  for (const [el, { c, want, gain }] of on) {
    el.muted = !gain
    if (gain) setGain(el, gain)
    const off = Math.abs(el.currentTime - want)
    if (playing && !c.freeze) {
      const rate = late && !behind.has(el) ? 0 : clamp(c.speed ?? 1, 0.0625, 16)
      if (el.playbackRate !== rate) el.playbackRate = rate
      if (off > (el.paused ? 0.05 : c.type === 'video' ? 0.5 : 0.25)) el.currentTime = want
      if (el.paused && !el.ended) el.play().catch(() => {})
    } else {
      if (!el.paused) el.pause()
      if (off > 0.02) el.currentTime = want
    }
  }
  stopPreparing()
  if (!playing) idle = setTimeout(prepare, 250) // once the playhead rests
}

function tick(): void {
  // playback was stopped by something other than pause(), such as opening another project
  if (!timeState.get().playing) return
  const dur = projectDuration(projectState.get())
  if (late) {
    t0 = lastTick
    wall0 = performance.now()
  }
  const t = t0 + (performance.now() - wall0) / 1000
  if (t >= dur) {
    lastTick = dur
    timeState.set({ t: dur, playing: false })
    pauseAll()
    return
  }
  lastTick = t
  timeState.set({ t, playing: true })
  syncMedia(t, true)
  if (!late) prepare()
  raf = requestAnimationFrame(tick)
}

export function play(): void {
  if (timeState.get().playing) return
  const dur = projectDuration(projectState.get())
  if (dur <= 0) return
  let t = timeState.get().t
  if (t >= dur - 0.01) t = 0
  t0 = t
  wall0 = performance.now()
  lastTick = t
  timeState.set({ t, playing: true })
  syncMedia(t, true)
  raf = requestAnimationFrame(tick)
}

export function pause(): void {
  cancelAnimationFrame(raf)
  pauseAll()
  const t = timeState.get().t
  lastTick = t
  timeState.set({ t, playing: false })
  syncMedia(t, false)
}

export const togglePlay = (): void => (timeState.get().playing ? pause() : play())

// External seeks (timeline clicks, AI) re-anchor the clock while playing; when paused they scrub.
timeState.subscribe(() => {
  const { t, playing } = timeState.get()
  if (t === lastTick) return
  lastTick = t
  if (playing) {
    t0 = t
    wall0 = performance.now()
    pauseAll() // so that all of them jump
  }
  syncMedia(t, playing)
})

projectState.subscribe(() => {
  gcMedia(projectState.get())
  const { t, playing } = timeState.get()
  syncMedia(t, playing)
})
