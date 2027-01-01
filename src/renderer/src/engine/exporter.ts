// Export: renders every frame with the same compositor as the preview, using exact frames
// decoded by ffmpeg (frame readers) for video, and lets ffmpeg mix the soundtrack.
import type { AudioMixInput, Clip, Project } from '../../../shared/types.ts'
import { clipEnd, projectDuration, timelineToSource } from '../../../shared/ops.ts'
import { errText, projectState, setUi, type ExportJobState } from '../store.ts'
import { fileExists, imageEl } from './media-pool.ts'
import { handleAfter, renderFrame, type Drawable } from './render.ts'

export interface ExportRequest {
  outPath: string
  replace?: boolean // overwrite outPath when it exists
  crf?: number
  fps?: number
  width?: number
  height?: number
  start?: number
  end?: number
  /** Told about the progress instead of the export dialog. */
  report?: (job: ExportJobState) => void
}

let cancelRequested = false
let running = false
export const exportRunning = (): boolean => running
export function cancelExport(): void {
  cancelRequested = true
}

const even = (v: number): number => Math.max(2, Math.round(v / 2) * 2)

export function audioPlan(p: Project, start: number, end: number): AudioMixInput[] {
  const out: AudioMixInput[] = []
  for (const c of p.clips) {
    if (c.type !== 'video' && c.type !== 'audio') continue
    const asset = p.assets.find((a) => a.id === c.assetId)
    const track = p.tracks.find((t) => t.id === c.trackId)
    if (!asset || !track || !asset.hasAudio || c.muted || c.freeze || track.muted) continue
    const a = Math.max(c.start, start)
    const b = Math.min(clipEnd(c), end)
    if (b - a < 0.01) continue
    const offset = a - c.start
    const speed = c.speed ?? 1
    out.push({
      path: asset.path,
      srcIn: timelineToSource(c, a),
      srcDuration: (b - a) * speed,
      start: a - start,
      duration: b - a,
      speed,
      volume: (c.volume ?? 1) * track.volume,
      volumeKeyframes: c.keyframes?.volume?.map((k) => ({ ...k, t: k.t - offset })),
      fadeIn: offset < 0.001 ? (c.fadeIn ?? 0) : 0,
      fadeOut: clipEnd(c) - b < 0.001 ? (c.fadeOut ?? 0) : 0
    })
  }
  return out
}

/** Compress a finished frame. A worker takes one frame at a time. */
const compress = (worker: Worker, frame: ImageBitmap): Promise<ArrayBuffer> =>
  new Promise((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<ArrayBuffer>) => resolve(e.data)
    worker.onerror = (e) => reject(new Error(`frame encode failed: ${e.message}`))
    worker.postMessage(frame, [frame])
  })

/** Render the project to an MP4. Progress goes to uiState.exportJob. Resolves with the output path. */
export async function exportVideo(req: ExportRequest): Promise<string> {
  if (running) throw new Error('An export is already running.')
  const p = structuredClone(projectState.get())
  const W = even(req.width ?? p.width)
  const H = even(req.height ?? Math.round((p.height * W) / p.width))
  const fps = req.fps ?? p.fps
  const start = Math.max(0, req.start ?? 0)
  const end = Math.min(projectDuration(p), req.end ?? projectDuration(p))
  const duration = end - start
  if (duration <= 0.04) throw new Error('Nothing to export: the timeline is empty.')
  running = true
  cancelRequested = false
  let progress = 0
  const report = (job: Omit<ExportJobState, 'progress'>): void => (req.report ?? ((exportJob) => setUi({ exportJob })))({ ...job, progress })
  report({ status: 'running', outPath: req.outPath })
  const api = window.api
  const readers = new Map<string, string>()
  const workers = Array.from({ length: 4 }, () => new Worker(new URL('./encode-worker.ts', import.meta.url), { type: 'module' }))
  let job: string | null = null
  let next: Promise<Map<string, ImageBitmap>> | undefined
  try {
    const same = (path: string): string => path.replace(/\//g, '\\').toLowerCase()
    if (p.assets.some((a) => same(a.path) === same(req.outPath))) throw new Error('This project uses that file. Export to another one.')
    const gone: string[] = []
    for (const a of p.assets) if (p.clips.some((c) => c.assetId === a.id) && !(await fileExists(a.path))) gone.push(a.name)
    if (gone.length) throw new Error(`Not found: ${gone.join(', ')}. Find ${gone.length > 1 ? 'the files' : 'the file'} in Media, or delete the clips that use ${gone.length > 1 ? 'them' : 'it'}.`)
    job = await api.exportStart({ outPath: req.outPath, width: W, height: H, fps, duration, crf: req.crf ?? 18, replace: req.replace }, audioPlan(p, start, end))
    const canvas = document.createElement('canvas')
    canvas.width = W
    canvas.height = H
    const ctx = canvas.getContext('2d', { alpha: false })!
    const scale = W / p.width
    await document.fonts.ready
    for (const a of p.assets) if (a.kind === 'image' && p.clips.some((c) => c.assetId === a.id)) await imageEl(a).decode().catch(() => undefined)
    const total = Math.max(1, Math.round(duration * fps))
    const videos = p.clips.filter((c) => c.type === 'video')
    const handles = new Map(videos.map((c) => [c.id, handleAfter(p, c)]))
    /** The video pictures of frame i. Readers only move forward, so call it in order. */
    const pictures = async (i: number): Promise<Map<string, ImageBitmap>> => {
      const t = start + i / fps
      const frames = new Map<string, ImageBitmap>()
      const one = async (c: Clip): Promise<void> => {
        const h = handles.get(c.id) ?? 0
        const visible = t >= c.start && t < clipEnd(c) + h
        const id = readers.get(c.id)
        if (!visible) {
          if (id && t >= clipEnd(c) + h) {
            void api.frameReaderClose(id)
            readers.delete(c.id)
          }
          return
        }
        const readerId = id ?? (await openReader(p, c, h, t, fps, W, H))
        readers.set(c.id, readerId)
        // reader frame k is source time from + k * speed / fps; take the frame showing at t, as the preview does
        const local = Math.floor(((timelineToSource(c, t) - (readerStart.get(readerId) ?? 0)) / (c.speed ?? 1)) * fps + 1e-6)
        const buf = await api.frameReaderNext(readerId, c.freeze ? 0 : Math.max(0, local))
        if (buf) frames.set(c.id, await createImageBitmap(new Blob([buf as BlobPart])))
      }
      await Promise.all(videos.map(one))
      return frames
    }
    const compressing: Promise<ArrayBuffer>[] = [] // oldest first
    let sent = Promise.resolve()
    next = pictures(0)
    for (let i = 0; i < total; i++) {
      if (cancelRequested) throw new Error('cancelled')
      const frames = await next
      // decoded while this frame is drawn; an error shows up at the await above
      if (i + 1 < total) (next = pictures(i + 1)).catch(() => undefined)
      renderFrame(ctx, p, start + i / fps, {
        scale,
        projectDuration: projectDuration(p),
        media: (c: Clip, a): Drawable | null => (c.type === 'image' ? imageEl(a) : (frames.get(c.id) ?? null))
      })
      compressing.push(compress(workers[i % workers.length], await createImageBitmap(canvas)))
      for (const b of frames.values()) b.close()
      if (compressing.length === workers.length) {
        const jpeg = await compressing.shift()! // frees the worker that gets the next frame
        await sent
        ;(sent = api.exportFrame(job, jpeg)).catch(() => undefined) // ffmpeg takes it while the next frame is drawn; errors as above
      }
      progress = i / total
      if (i % 5 === 0) report({ status: 'running', outPath: req.outPath })
    }
    await sent
    for (const jpeg of compressing) await api.exportFrame(job, await jpeg)
    for (const id of readers.values()) void api.frameReaderClose(id)
    readers.clear()
    progress = 0.999
    report({ status: 'running', outPath: req.outPath, message: 'Finishing…' })
    const out = await api.exportFinish(job)
    progress = 1
    report({ status: 'done', outPath: out })
    return out
  } catch (e) {
    await next?.catch(() => undefined) // it may be opening one more reader
    for (const id of readers.values()) void api.frameReaderClose(id)
    if (job) await api.exportCancel(job).catch(() => undefined)
    const msg = errText(e)
    report({ status: msg === 'cancelled' ? 'cancelled' : 'error', message: msg })
    throw e
  } finally {
    for (const w of workers) w.terminate()
    running = false
  }
}

const readerStart = new Map<string, number>()

/** Readers start at the source frame showing at time t (exports of a range may begin mid-clip). */
async function openReader(p: Project, c: Clip, handle: number, t: number, fps: number, W: number, H: number): Promise<string> {
  const asset = p.assets.find((a) => a.id === c.assetId)!
  const speed = c.speed ?? 1
  const srcFps = asset.fps > 0 ? asset.fps : fps
  // start of the source frame that contains the time; seeking exactly to the time would skip it
  const from = Math.floor((c.freeze ? (c.srcIn ?? 0) : timelineToSource(c, t)) * srcFps + 1e-6) / srcFps
  const id = await window.api.frameReaderOpen({
    path: asset.path,
    srcIn: c.freeze ? (c.srcIn ?? 0) : Math.max(0, from - 0.5 / srcFps), // -ss keeps frames from here on
    srcDuration: Math.max(0.05, (clipEnd(c) + handle - t) * speed + 1 / srcFps),
    speed,
    fps,
    maxWidth: W,
    maxHeight: H,
    single: !!c.freeze
  })
  readerStart.set(id, from)
  return id
}
