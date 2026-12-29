// Playback clock (wall-clock master) and HTML media sync for the preview.
import type { Clip } from '../../../shared/types.ts'
import { clipEnd, projectDuration, timelineToSource } from '../../../shared/ops.ts'
import { clamp, propAt } from '../../../shared/anim.ts'
import { projectState, timeState } from '../store.ts'
import { existingEl, gcMedia, mediaEl, pauseAll, setGain } from './media-pool.ts'
import { handleAfter } from './render.ts'

let raf = 0
let wall0 = 0
let t0 = 0
let lastTick = -1

function fadeGain(c: Clip, local: number): number {
  let g = 1
  if (c.fadeIn && local < c.fadeIn) g *= local / c.fadeIn
  if (c.fadeOut && local > c.duration - c.fadeOut) g *= (c.duration - local) / c.fadeOut
  return clamp(g, 0, 1)
}

/** Bring every media element in line with timeline time t. */
export function syncMedia(t: number, playing: boolean): void {
  const p = projectState.get()
  for (const c of p.clips) {
    if (c.type !== 'video' && c.type !== 'audio') continue
    const asset = p.assets.find((a) => a.id === c.assetId)
    const track = p.tracks.find((tr) => tr.id === c.trackId)
    if (!asset || !track) continue
    const end = clipEnd(c)
    const visible = t >= c.start && t < end + (c.type === 'video' ? handleAfter(p, c) : 0)
    const audible = t >= c.start && t < end
    const soon = playing && c.start > t && c.start - t < 1.2
    if (!visible && !soon) {
      const el = existingEl(c.id)
      if (el && !el.paused) el.pause()
      continue
    }
    const el = mediaEl(c, asset)
    if (!visible) {
      // pre-roll so the first frame is decoded before the cut
      if (!el.paused) el.pause()
      const want = c.srcIn ?? 0
      if (el.readyState >= 1 && Math.abs(el.currentTime - want) > 0.05) el.currentTime = want
      continue
    }
    const local = t - c.start
    const want = timelineToSource(c, Math.min(t, c.start + c.duration + 5))
    const muted = !audible || !!c.muted || track.muted || !asset.hasAudio
    el.muted = muted
    if (!muted) setGain(el, Math.max(0, (c.volume ?? 1) * track.volume * propAt(c, 'volume', local) * fadeGain(c, local)))
    const rate = clamp(c.freeze ? 1 : (c.speed ?? 1), 0.0625, 16)
    if (el.playbackRate !== rate) el.playbackRate = rate
    if (playing && !c.freeze) {
      if (el.paused) {
        if (Math.abs(el.currentTime - want) > 0.05) el.currentTime = want
        el.play().catch(() => {})
      } else if (Math.abs(el.currentTime - want) > 0.25) el.currentTime = want
    } else {
      if (!el.paused) el.pause()
      if (Math.abs(el.currentTime - want) > 0.02) el.currentTime = want
    }
  }
}

function tick(): void {
  // playback was stopped by something other than pause(), such as opening another project
  if (!timeState.get().playing) return
  const dur = projectDuration(projectState.get())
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
  }
  syncMedia(t, playing)
})

projectState.subscribe(() => {
  gcMedia(projectState.get())
  const { t, playing } = timeState.get()
  syncMedia(t, playing)
})
