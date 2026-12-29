// HTML media elements for preview playback: one <video>/<audio> per clip (so the same file
// can play twice at once, e.g. in a transition) and one <img> per image asset.
import type { Asset, Clip, Project } from '../../../shared/types.ts'
import { mediaUrl } from '../../../shared/api.ts'

type El = HTMLVideoElement | HTMLAudioElement

const els = new Map<string, { el: El; src: string }>()
const images = new Map<string, HTMLImageElement>()
const listeners = new Set<() => void>()

/** Called when a media element has a new frame to show (seek finished, data loaded). */
export function onMediaFrame(f: () => void): () => void {
  listeners.add(f)
  return () => listeners.delete(f)
}
const notify = (): void => listeners.forEach((f) => f())

export const srcFor = (a: Asset): string => mediaUrl(a.proxyPath || a.path)

export const fileExists = (path: string): Promise<boolean> => fetch(mediaUrl(path), { headers: { Range: 'bytes=0-0' } }).then((r) => r.ok, () => false)

export function mediaEl(c: Clip, a: Asset): El {
  const src = srcFor(a)
  const hit = els.get(c.id)
  if (hit && hit.src === src) return hit.el
  if (hit) dispose(c.id)
  const el = document.createElement(c.type === 'audio' ? 'audio' : 'video') as El
  el.crossOrigin = 'anonymous'
  el.preload = 'auto'
  if (el instanceof HTMLVideoElement) el.playsInline = true
  el.src = src
  el.addEventListener('seeked', notify)
  el.addEventListener('loadeddata', notify)
  els.set(c.id, { el, src })
  return el
}

let audio: AudioContext | null = null
const boosts = new WeakMap<El, GainNode>()
/** Set the volume. An element stops at 1, so louder clips go through a gain node and sound as they export. */
export function setGain(el: El, gain: number): void {
  el.volume = Math.min(1, gain)
  let boost = boosts.get(el)
  if (!boost && gain > 1) {
    audio ??= new AudioContext()
    boost = audio.createGain()
    audio.createMediaElementSource(el).connect(boost).connect(audio.destination)
    boosts.set(el, boost)
  }
  if (boost) boost.gain.value = Math.max(1, gain)
}

export const existingEl = (clipId: string): El | undefined => els.get(clipId)?.el

export function imageEl(a: Asset): HTMLImageElement {
  let img = images.get(a.id)
  if (!img) {
    img = new Image()
    img.crossOrigin = 'anonymous'
    img.decoding = 'async'
    img.src = srcFor(a)
    img.addEventListener('load', notify)
    images.set(a.id, img)
  }
  return img
}

export const imageReady = (img: HTMLImageElement): boolean => img.complete && (img.naturalWidth > 0 || img.src.endsWith('.svg'))

/** Media source for preview rendering; null until the element has a frame. */
export function previewSource(c: Clip, a: Asset): HTMLVideoElement | HTMLImageElement | null {
  if (c.type === 'image') {
    const img = imageEl(a)
    return imageReady(img) ? img : null
  }
  const el = mediaEl(c, a)
  return el instanceof HTMLVideoElement && el.readyState >= 2 ? el : null
}

function dispose(id: string): void {
  const hit = els.get(id)
  if (!hit) return
  hit.el.pause()
  boosts.get(hit.el)?.disconnect()
  hit.el.removeAttribute('src')
  hit.el.load()
  els.delete(id)
}

/** Drop elements for clips/assets that no longer exist. */
export function gcMedia(p: Project): void {
  const clipIds = new Set(p.clips.map((c) => c.id))
  for (const id of [...els.keys()]) if (!clipIds.has(id)) dispose(id)
  const assetIds = new Set(p.assets.map((a) => a.id))
  for (const id of [...images.keys()]) if (!assetIds.has(id)) images.delete(id)
}

/** Load media again that failed before, such as a file that is back where it was. */
export function retryFailed(): void {
  for (const [id, { el }] of els) if (el.error) dispose(id)
  for (const [id, img] of images) if (!imageReady(img) && img.complete) images.delete(id)
  notify()
}

export function pauseAll(): void {
  for (const { el } of els.values()) if (!el.paused) el.pause()
}

/** Seek a clip's element and resolve when the frame is ready (or after a timeout). */
export function seekExact(el: El, time: number, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve) => {
    const target = Number.isFinite(el.duration) ? Math.min(time, el.duration) : time
    // currentTime reports the target while a seek is still running, and a 'seeked' queued by an
    // earlier seek can arrive after this one starts, so check the element's state, not the event
    const there = (): boolean => !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - target) < 0.005
    if (there()) return resolve()
    const events = ['seeked', 'loadeddata', 'canplay']
    const finish = (): void => {
      events.forEach((ev) => el.removeEventListener(ev, check))
      clearTimeout(timer)
      resolve()
    }
    const check = (): void => {
      if (there()) finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    events.forEach((ev) => el.addEventListener(ev, check))
    el.currentTime = time
  })
}
