// Exact still frames for AI vision (snapshot tool) and "save frame".
import type { Project } from '../../../shared/types.ts'
import { clipEnd, projectDuration, timelineToSource } from '../../../shared/ops.ts'
import { projectState, timeState } from '../store.ts'
import { imageEl, mediaEl, previewSource, seekExact } from './media-pool.ts'
import { pause, stopPreparing, syncMedia } from './player.ts'
import { handleAfter, renderFrame } from './render.ts'

function waitMeta(el: HTMLMediaElement, ms = 5000): Promise<void> {
  if (el.readyState >= 1) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      el.removeEventListener('loadedmetadata', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    el.addEventListener('loadedmetadata', done)
  })
}

async function prepare(p: Project, t: number): Promise<void> {
  const waits: Promise<void>[] = []
  const seen = new Set<HTMLMediaElement>()
  for (const c of p.clips) {
    const asset = p.assets.find((a) => a.id === c.assetId)
    if (!asset) continue
    const end = clipEnd(c) + (c.type === 'video' ? handleAfter(p, c) : 0)
    if (t < c.start || t >= end) continue
    if (c.type === 'video') {
      const el = mediaEl(c, asset)
      if (seen.has(el)) continue
      seen.add(el)
      waits.push(waitMeta(el).then(() => seekExact(el, Math.min(timelineToSource(c, t), Math.max(0, asset.duration - 0.04)))))
    } else if (c.type === 'image') {
      const img = imageEl(asset)
      waits.push(img.decode().catch(() => undefined))
    }
  }
  waits.push(document.fonts.ready.then(() => undefined))
  await Promise.all(waits)
}

/** Render one or more timeline times into a JPEG (contact sheet when several). Returns base64. */
export async function renderStill(times: number[], width = 640): Promise<{ base64: string; width: number; height: number }> {
  if (timeState.get().playing) pause()
  stopPreparing()
  const p = projectState.get()
  const w = Math.round(Math.min(1280, Math.max(160, width)))
  const scale = w / p.width
  const h = Math.round(p.height * scale)
  const n = Math.max(1, times.length)
  const cols = n === 1 ? 1 : Math.ceil(Math.sqrt(n))
  const rows = Math.ceil(n / cols)
  const label = n > 1 ? 22 : 0
  const gap = n > 1 ? 6 : 0
  const sheet = document.createElement('canvas')
  sheet.width = cols * w + (cols - 1) * gap
  sheet.height = rows * (h + label) + (rows - 1) * gap
  const sctx = sheet.getContext('2d')!
  sctx.fillStyle = '#111'
  sctx.fillRect(0, 0, sheet.width, sheet.height)
  const frame = document.createElement('canvas')
  frame.width = w
  frame.height = h
  const fctx = frame.getContext('2d')!
  const dur = projectDuration(p)
  for (let i = 0; i < n; i++) {
    const t = Math.max(0, Math.min(times[i] ?? 0, Math.max(0, dur - 0.001)))
    await prepare(p, t)
    renderFrame(fctx, p, t, { scale, media: previewSource, projectDuration: dur })
    const x = (i % cols) * (w + gap)
    const y = Math.floor(i / cols) * (h + label + gap)
    sctx.drawImage(frame, x, y + label)
    if (label) {
      sctx.fillStyle = '#e7e9ef'
      sctx.font = '600 14px "Segoe UI", sans-serif'
      sctx.textBaseline = 'middle'
      sctx.fillText(`${t.toFixed(2)}s`, x + 4, y + label / 2)
    }
  }
  syncMedia(timeState.get().t, false)
  const base64 = sheet.toDataURL('image/jpeg', 0.86).split(',')[1]
  return { base64, width: sheet.width, height: sheet.height }
}
