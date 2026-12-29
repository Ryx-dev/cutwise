// Export (renderer frames piped into ffmpeg, soundtrack mixed by ffmpeg) and frame readers
// (exact decoded video frames for the export compositor).
import { app, ipcMain } from 'electron'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { FrameReaderOptions } from '../shared/api.ts'
import { buildAudioMix } from '../shared/audio-graph.ts'
import type { AudioMixInput, ExportSettings } from '../shared/types.ts'
import { ffmpegPath, killTools, spawnError, spawnTool } from './ffmpeg.ts'
import { facts } from './media.ts'
import { jpegColors, JpegSplitter, pngColors, PngSplitter, recolor, sanitizeName, tail, uniquePath } from './media-parse.ts'
import { dataDir } from './settings.ts'
import { stopTranscriber } from './transcribe.ts'

const n = (v: number): string => String(Math.round(v * 10000) / 10000)
// a job or reader the renderer stopped talking to (reload, crash) is cleaned up after this long
const IDLE_MS = 120_000

/** Shared bookkeeping for a long-lived ffmpeg child: capped stderr and an exit promise. */
function watch(proc: ChildProcess, bin: string): { stderr: () => string; closed: Promise<number> } {
  let stderr = ''
  proc.stderr!.setEncoding('utf8')
  proc.stderr!.on('data', (d: string) => (stderr = (stderr + d).slice(-64_000)))
  const closed = new Promise<number>((resolve) => {
    proc.once('error', (e) => {
      stderr += `\n${spawnError(bin, e).message}`
      resolve(-1)
    })
    proc.once('close', (code) => resolve(code ?? -1))
  })
  return { stderr: () => stderr, closed }
}

// ---------- export ----------

interface Job {
  proc: ChildProcess
  outPath: string
  tmp: string
  stderr: () => string
  closed: Promise<number>
  exited: boolean
  timer: NodeJS.Timeout
}
const jobs = new Map<string, Job>()

function startExport(s: ExportSettings, audio: AudioMixInput[]): string {
  if (typeof s?.outPath !== 'string' || !/\.mp4$/i.test(s.outPath)) throw new Error('The export file name must end with .mp4')
  if (!existsSync(dirname(s.outPath))) throw new Error(`Folder does not exist: ${dirname(s.outPath)}`)
  if (!s.replace && existsSync(s.outPath)) throw new Error(`${basename(s.outPath)} already exists. Use another name, or choose the file with Browse to replace it.`)
  const dim = (v: number): boolean => Number.isInteger(v) && v >= 2 && v <= 8192 && v % 2 === 0
  if (!dim(s.width) || !dim(s.height)) throw new Error(`Export size must be even numbers up to 8192 (got ${s.width}x${s.height})`)
  if (!(s.fps > 0 && s.fps <= 240) || !(s.duration > 0)) throw new Error('Invalid export frame rate or duration')
  const tracks = Array.isArray(audio) ? audio : []
  for (const a of tracks) if (!existsSync(a.path)) throw new Error(`Missing media file: ${a.path}`)
  const crf = Math.max(0, Math.min(51, Math.round(Number(s.crf) || 18)))
  const tmp = s.outPath.replace(/\.mp4$/i, '.partial.mp4')
  const mix = buildAudioMix(tracks, 1, s.duration)
  const bin = ffmpegPath()
  const id = randomUUID()
  // canvas JPEGs are full-range BT.601; convert to the limited-range BT.709 players assume for HD
  const graph = `[0:v]format=yuvj420p,${recolor('bt601', 'pc', 'bt709', 'tv')},format=yuv420p[vout];${mix.filter}`
  // heavily cut timelines make a huge graph; Windows caps a command line at 32K characters
  const script = graph.length > 8000 ? join(dataDir('cache'), `export-${id}.filtergraph`) : null
  if (script) writeFileSync(script, graph)
  const proc = spawnTool(
    bin,
    [
      '-hide_banner', '-nostats', '-y',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', n(s.fps), '-i', 'pipe:0',
      ...mix.args,
      ...(script ? ['-filter_complex_script', script] : ['-filter_complex', graph]),
      '-map', '[vout]', '-map', mix.label,
      // looks the same as preset fast at the same crf (within 0.1 dB) in less than half the time
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-c:a', 'aac', '-b:a', '192k',
      '-t', n(s.duration), '-movflags', '+faststart', tmp
    ],
    'pipe'
  )
  proc.stdin!.on('error', () => undefined) // EPIPE after ffmpeg dies; reported via the exit code
  const job: Job = { proc, outPath: s.outPath, tmp, ...watch(proc, bin), exited: false, timer: setTimeout(() => void cancelExport(id), IDLE_MS) }
  void job.closed.then(() => {
    job.exited = true
    if (script) rmSync(script, { force: true })
  })
  jobs.set(id, job)
  return id
}

const getJob = (id: string): Job => {
  const job = jobs.get(id)
  if (!job) throw new Error('Unknown or finished export job')
  return job
}
const failure = (job: Job): Error => new Error(`Export failed (ffmpeg):\n${tail(job.stderr(), 40)}`)

async function writeFrame(id: string, jpeg: ArrayBuffer | Uint8Array): Promise<void> {
  const job = getJob(id)
  if (job.exited) throw failure(job)
  job.timer.refresh()
  const buf = jpeg instanceof ArrayBuffer ? Buffer.from(jpeg) : Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
  if (!job.proc.stdin!.write(buf)) await Promise.race([new Promise((r) => job.proc.stdin!.once('drain', r)), job.closed])
  if (job.exited) throw failure(job)
}

async function finishExport(id: string): Promise<string> {
  const job = getJob(id)
  clearTimeout(job.timer)
  job.proc.stdin!.end()
  const code = await job.closed
  jobs.delete(id)
  if (code !== 0) {
    rmSync(job.tmp, { force: true })
    throw failure(job)
  }
  try {
    await rename(job.tmp, job.outPath)
  } catch {
    throw new Error(`Could not replace ${job.outPath} (is it open in another program?). The video was saved as ${job.tmp}`)
  }
  return job.outPath
}

async function cancelExport(id: string): Promise<void> {
  const job = jobs.get(id)
  if (!job) return
  jobs.delete(id)
  clearTimeout(job.timer)
  job.proc.kill('SIGKILL')
  await job.closed
  rmSync(job.tmp, { force: true })
}

function defaultExportPath(name: string): string {
  let dir = ''
  try {
    dir = app.getPath('videos')
  } catch {
    // no Videos folder on this system
  }
  if (!dir || !existsSync(dir)) dir = app.getPath('home')
  return uniquePath(dir, `${sanitizeName(String(name || 'Untitled').replace(/\.mp4$/i, ''))}.mp4`)
}

// ---------- frame readers ----------

interface Reader {
  path: string
  proc: ChildProcess
  frames: Buffer[] // decoded frames not yet requested; frames[0] has index `base`
  base: number
  last: Buffer | null // most recently delivered frame (repeated for re-requests and past the end)
  ended: boolean
  paused: boolean
  waiters: (() => void)[]
  stderr: () => string
  closed: Promise<number>
  timer: NodeJS.Timeout
}
const readers = new Map<string, Reader>()
const HIGH_WATER = 30
const LOW_WATER = 8

const wake = (r: Reader): void => r.waiters.splice(0).forEach((f) => f())
function resume(r: Reader): void {
  if (r.paused && r.frames.length < LOW_WATER) {
    r.paused = false
    r.proc.stdout!.resume()
  }
}

/** Decode a clip's frames at the export frame rate (speed applied), scaled to cover maxWidth x maxHeight. */
async function openReader(o: FrameReaderOptions): Promise<string> {
  const speed = Number(o.speed) > 0 ? Number(o.speed) : 1
  const fps = Number(o.fps) > 0 ? Number(o.fps) : 30
  const W = Math.max(2, Math.round(Number(o.maxWidth) || 1920))
  const H = Math.max(2, Math.round(Number(o.maxHeight) || 1080))
  // enough pixels to cover the canvas ("cover" fit) but never upscaled
  const scale = `scale=w='min(iw,${W})':h='min(ih,${H})':force_original_aspect_ratio=increase:force_divisible_by=2`
  const p = await facts(o.path)
  const filters = [
    `setpts=(PTS-STARTPTS)/${n(speed)}`,
    `fps=${n(fps)}`,
    p.alpha ? pngColors(scale, p) : jpegColors(scale, p)
  ]
  const bin = ffmpegPath()
  const proc = spawnTool(bin, [
    '-hide_banner', '-nostdin', '-v', 'error',
    '-ss', n(Math.max(0, Number(o.srcIn) || 0)),
    ...(o.single ? [] : ['-t', n(Math.max(0.05, Number(o.srcDuration) || 0))]),
    ...(p.alpha ? ['-c:v', p.videoCodec === 'vp8' ? 'libvpx' : 'libvpx-vp9'] : []), // ffmpeg's own decoders drop the transparency
    '-i', o.path,
    '-an', '-sn', '-dn', '-vf', filters.join(','),
    ...(o.single ? ['-frames:v', '1'] : []),
    ...(p.alpha ? ['-c:v', 'png', '-compression_level', '1'] : ['-c:v', 'mjpeg', '-q:v', '2']), '-f', 'image2pipe', 'pipe:1'
  ])
  const id = randomUUID()
  const r: Reader = { path: o.path, proc, frames: [], base: 0, last: null, ended: false, paused: false, waiters: [], ...watch(proc, bin), timer: setTimeout(() => closeReader(id), IDLE_MS) }
  const split = p.alpha ? new PngSplitter() : new JpegSplitter()
  proc.stdout!.on('data', (chunk: Buffer) => {
    r.frames.push(...split.push(chunk))
    if (r.frames.length > HIGH_WATER && !r.paused) {
      r.paused = true
      proc.stdout!.pause()
    }
    wake(r)
  })
  void r.closed.then(() => {
    r.ended = true
    wake(r)
  })
  readers.set(id, r)
  return id
}

/** Frame `index` (0 = first frame of the reader); repeats the last frame past the end, null if there is none. */
async function nextFrame(id: string, index: number): Promise<Buffer | null> {
  const r = readers.get(id)
  if (!r) throw new Error('Frame reader is closed')
  r.timer.refresh()
  const want = Math.max(0, Math.floor(Number(index) || 0))
  for (;;) {
    while (r.frames.length && r.base < want) {
      r.last = r.frames.shift()!
      r.base++
    }
    if (r.frames.length && r.base === want) {
      r.last = r.frames.shift()!
      r.base++
      resume(r)
      return r.last
    }
    if (r.base > want) return r.last
    if (r.ended) {
      if (!r.last && r.proc.exitCode !== 0) throw new Error(`Could not read video frames from ${basename(r.path)}: ${tail(r.stderr(), 3)}`)
      return r.last
    }
    resume(r)
    await new Promise<void>((resolve) => r.waiters.push(resolve))
  }
}

function closeReader(id: string): void {
  const r = readers.get(id)
  if (!r) return
  readers.delete(id)
  clearTimeout(r.timer)
  r.proc.kill('SIGKILL')
  r.frames = []
  wake(r)
}

/** Stop every ffmpeg child, frame reader and the transcriber (call on app quit). */
export function killAll(): void {
  for (const id of [...readers.keys()]) closeReader(id)
  for (const job of jobs.values()) clearTimeout(job.timer)
  jobs.clear()
  killTools()
  stopTranscriber()
}

export function registerExportIpc(): void {
  ipcMain.handle('export:defaultPath', (_e, name: string) => defaultExportPath(name))
  ipcMain.handle('export:start', (_e, settings: ExportSettings, audio: AudioMixInput[]) => startExport(settings, audio))
  ipcMain.handle('export:frame', (_e, jobId: string, jpeg: ArrayBuffer | Uint8Array) => writeFrame(jobId, jpeg))
  ipcMain.handle('export:finish', (_e, jobId: string) => finishExport(jobId))
  ipcMain.handle('export:cancel', (_e, jobId: string) => cancelExport(jobId))
  ipcMain.handle('reader:open', (_e, opts: FrameReaderOptions) => openReader(opts))
  ipcMain.handle('reader:next', (_e, id: string, index: number) => nextFrame(id, index))
  ipcMain.handle('reader:close', (_e, id: string) => closeReader(id))
}
