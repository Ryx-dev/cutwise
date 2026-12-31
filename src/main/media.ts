// Media IPC: import (download, probe, playable proxy), filmstrips, waveforms, silence/scene detection, transcription.
import { ipcMain, nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { fileURLToPath } from 'node:url'
import type { ImportedSource } from '../shared/api.ts'
import type { Range } from '../shared/types.ts'
import { ffmpegPath, ffprobePath, run, spawnError, spawnTool } from './ffmpeg.ts'
import { jpegColors, kindByExt, matrixOf, parseRate, parseScenes, parseSilences, proxyPlan, sanitizeName, svgSize, tail, uniquePath, type Probed, type ProxyPlan } from './media-parse.ts'
import { dataDir } from './settings.ts'
import { transcribe } from './transcribe.ts'

const n = (v: number): string => String(Math.round(v * 10000) / 10000)
const clampInt = (v: unknown, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(Number(v)) || lo))
const num = (v: unknown, name: string): number => {
  const x = Number(v)
  if (!Number.isFinite(x)) throw new Error(`Invalid ${name}: ${String(v)}`)
  return x
}
const fileKey = (path: string): string => {
  const st = statSync(path)
  return `${path}|${st.size}|${st.mtimeMs}`
}
const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex')

// ---------- probe ----------

interface FfStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  pix_fmt?: string
  color_space?: string
  color_transfer?: string
  duration?: string
  disposition?: { attached_pic?: number }
  tags?: { rotate?: string; alpha_mode?: string; ALPHA_MODE?: string }
  side_data_list?: { rotation?: number }[]
}

/** Media facts the editor needs; dimensions are as displayed (rotation applied). */
export async function probe(path: string): Promise<Probed> {
  const ext = extname(path).toLowerCase()
  if (ext === '.svg') return { kind: 'image', duration: 0, ...svgSize(readFileSync(path, 'utf8')), fps: 0, hasAudio: false }
  const r = await run(ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { maxBytes: 32e6 })
  let info: { streams?: FfStream[]; format?: { duration?: string; format_name?: string } } = {}
  try {
    info = JSON.parse(r.stdout.toString('utf8'))
  } catch {
    // unreadable output: handled as "no streams" below
  }
  const streams = info.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const a = streams.find((s) => s.codec_type === 'audio')
  const byExt = kindByExt(ext)
  if (byExt === 'image' || (v && /(^|,)image2$|_pipe$/.test(info.format?.format_name ?? ''))) {
    let { width = 0, height = 0 } = v ?? {}
    if (!width) ({ width, height } = nativeImage.createFromPath(path).getSize())
    if (!width) throw new Error(`Unsupported or unreadable image${r.stderr ? `: ${tail(r.stderr, 2)}` : ''}`)
    return { kind: 'image', duration: 0, width, height, fps: 0, hasAudio: false, videoCodec: v?.codec_name }
  }
  if (!v && !a) throw new Error(r.code !== 0 ? tail(r.stderr, 3) || 'Unreadable media file' : 'No audio or video stream found')
  const kind = v && byExt !== 'audio' ? 'video' : 'audio'
  if (kind === 'audio' && !a) throw new Error('No audio stream found')
  let duration = Number(info.format?.duration) || Math.max(0, ...streams.map((s) => Number(s.duration) || 0))
  const noDuration = !duration
  if (noDuration) duration = await scanDuration(path)
  if (!duration) throw new Error('Could not read the media duration')
  if (kind === 'audio') return { kind, duration, width: 0, height: 0, fps: 0, hasAudio: true, audioCodec: a!.codec_name, noDuration }
  const alpha = (v!.tags?.alpha_mode ?? v!.tags?.ALPHA_MODE) === '1'
  const rotation = Number(v!.tags?.rotate ?? v!.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0)
  const turned = Math.abs(rotation) % 180 === 90
  const fps = [parseRate(v!.avg_frame_rate), parseRate(v!.r_frame_rate)].find((f) => f > 0 && f <= 240) ?? 30
  return {
    kind,
    duration,
    width: (turned ? v!.height : v!.width) ?? 0,
    height: (turned ? v!.width : v!.height) ?? 0,
    fps,
    hasAudio: !!a,
    videoCodec: v!.codec_name,
    audioCodec: a?.codec_name,
    pixFmt: v!.pix_fmt,
    noDuration,
    matrix: matrixOf(v!.color_space, v!.codec_name, v!.height, alpha),
    hdr: /^(smpte2084|arib-std-b67)$/.exec(v!.color_transfer ?? '')?.[0],
    alpha
  }
}

/** probe(), done once per file. */
export const facts = (path: string): Promise<Probed> => memoize(`facts|${fileKey(path)}`, () => probe(path))

/** Duration by remuxing to null when the container does not store one (copy only, no decoding). */
async function scanDuration(path: string): Promise<number> {
  const r = await run(ffmpegPath(), ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-i', path, '-c', 'copy', '-f', 'null', '-progress', 'pipe:1', '-'])
  const times = [...r.stdout.toString('utf8').matchAll(/out_time_us=(\d+)/g)]
  return times.length ? Number(times[times.length - 1][1]) / 1e6 : 0
}

// ---------- import ----------

const TYPE_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg'
}

/** Download a direct media URL into the app's downloads folder (reused when imported again). */
async function download(url: string): Promise<string> {
  const dir = dataDir('media', 'downloads')
  const id = sha1(url).slice(0, 10)
  const hit = readdirSync(dir).find((f) => f.startsWith(`${id}-`) && !f.endsWith('.partial'))
  if (hit) return join(dir, hit)
  const res = await fetch(url).catch(() => {
    throw new Error('Could not reach that address. Check the link and your connection.')
  })
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (type === 'text/html') throw new Error('The URL is a web page, not a media file. Use a direct link to the file.')
  let name = 'download'
  try {
    name = decodeURIComponent(basename(new URL(res.url || url).pathname)) || name
  } catch {
    // malformed escape: keep the default name
  }
  name = sanitizeName(name)
  if (!extname(name) && TYPE_EXT[type]) name += TYPE_EXT[type]
  const out = join(dir, `${id}-${name}`)
  const tmp = `${out}.partial`
  try {
    await pipeline(Readable.fromWeb(res.body as unknown as NodeReadableStream), createWriteStream(tmp))
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
  await rename(tmp, out)
  return out
}

const proxies = new Map<string, Promise<string>>()

/** Chromium-playable copy in the proxies folder, keyed by file identity so it is made once. */
function proxy(path: string, plan: ProxyPlan): Promise<string> {
  const out = join(dataDir('media', 'proxies'), sha1(fileKey(path)).slice(0, 16) + plan.ext)
  if (existsSync(out)) return Promise.resolve(out)
  let job = proxies.get(out)
  if (!job) {
    job = makeProxy(path, out, plan).finally(() => proxies.delete(out))
    proxies.set(out, job)
  }
  return job
}

async function makeProxy(path: string, out: string, plan: ProxyPlan): Promise<string> {
  const tmp = out.slice(0, -plan.ext.length) + '.partial' + plan.ext
  const r = await run(ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', path, ...plan.args, tmp])
  if (r.code !== 0) {
    rmSync(tmp, { force: true })
    throw new Error(`Could not convert to a playable format: ${tail(r.stderr, 3)}`)
  }
  await rename(tmp, out)
  return out
}

async function importOne(source: string): Promise<ImportedSource> {
  try {
    const path = /^https?:\/\//i.test(source) ? await download(source) : /^file:/i.test(source) ? fileURLToPath(source) : source
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error('File not found')
    const p = await facts(path)
    const plan = proxyPlan(extname(path).toLowerCase(), p)
    return { source, path, proxyPath: plan ? await proxy(path, plan) : null, probe: p }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    return { source, error: /Invalid data found/.test(error) ? 'This file is damaged or is not a media file.' : error }
  }
}

// ---------- analysis ----------

const memo = new Map<string, Promise<unknown>>()
function memoize<T>(key: string, make: () => Promise<T>): Promise<T> {
  let p = memo.get(key) as Promise<T> | undefined
  if (!p) {
    p = make()
    memo.set(key, p)
    p.catch(() => memo.delete(key))
  }
  return p
}

/** One JPEG sprite with `count` frames side by side, sampled evenly over the file. */
async function thumbnails(path: string, duration: number, count: number, height: number): Promise<string | null> {
  const rate = count / Math.max(0.1, duration)
  // long files: decode keyframes only, otherwise the whole file is decoded for a handful of frames
  const fast = duration > 60 ? ['-skip_frame', 'nokey'] : []
  // the first and the last keyframe stand in for what comes before and after them, instead of a shift and black frames
  const r = await run(
    ffmpegPath(),
    ['-hide_banner', '-nostdin', '-v', 'error', ...fast, '-i', path, '-an', '-sn', '-dn', '-vf', `fps=${rate.toFixed(6)}:start_time=0,tpad=stop=-1:stop_mode=clone,${jpegColors(`scale=-2:${height}`, await facts(path))},tile=${count}x1`, '-frames:v', '1', '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
    { maxBytes: 64e6 }
  )
  return r.code === 0 && r.stdout.length ? `data:image/jpeg;base64,${r.stdout.toString('base64')}` : null
}

/** Peak level (0..1) per 1/perSecond s of the first audio stream, streamed so long files stay cheap. */
function waveform(path: string, perSecond: number): Promise<number[]> {
  const bucket = Math.max(1, Math.round(8000 / perSecond))
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath()
    // sample rate is an exact multiple of perSecond so peaks never drift from the timeline
    const child = spawnTool(bin, ['-hide_banner', '-nostdin', '-v', 'error', '-i', path, '-map', '0:a:0', '-ac', '1', '-ar', String(bucket * perSecond), '-f', 's16le', '-c:a', 'pcm_s16le', 'pipe:1'])
    const peaks: number[] = []
    let peak = 0
    let count = 0
    let carry: Buffer | null = null
    let stderr = ''
    child.stdout!.on('data', (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk
      const end = buf.length & ~1
      for (let i = 0; i < end; i += 2) {
        const s = Math.abs(buf.readInt16LE(i))
        if (s > peak) peak = s
        if (++count === bucket) {
          peaks.push(Math.round((peak / 32768) * 1000) / 1000)
          peak = 0
          count = 0
        }
      }
      carry = end < buf.length ? buf.subarray(end) : null
    })
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (d: string) => (stderr = (stderr + d).slice(-8000)))
    child.once('error', (e) => reject(spawnError(bin, e)))
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(`Waveform failed: ${tail(stderr, 3)}`))
      if (count > 0) peaks.push(Math.round((peak / 32768) * 1000) / 1000)
      resolve(peaks)
    })
  })
}

/** Silent ranges (source seconds) within [srcIn, srcIn + srcDuration]. */
async function silences(path: string, srcIn: number, srcDuration: number, thresholdDb: number, minDuration: number): Promise<Range[]> {
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-nostdin', '-nostats',
    '-ss', n(srcIn), '-t', n(srcDuration), '-i', path,
    '-vn', '-sn', '-dn', '-af', `silencedetect=noise=${n(thresholdDb)}dB:d=${n(minDuration)}`, '-f', 'null', '-'
  ])
  if (r.code !== 0) throw new Error(`Silence detection failed: ${tail(r.stderr, 3)}`)
  return parseSilences(r.stderr, srcIn, srcIn + srcDuration)
}

/** Shot-change times (source seconds) where the scene score exceeds threshold (0..1). */
async function scenes(path: string, srcIn: number, srcDuration: number, threshold: number): Promise<number[]> {
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-nostdin', '-nostats',
    '-ss', n(srcIn), '-t', n(srcDuration), '-i', path,
    '-an', '-sn', '-dn', '-vf', `scale=320:-2,select='gt(scene,${n(threshold)})',showinfo`, '-f', 'null', '-'
  ])
  if (r.code !== 0) throw new Error(`Scene detection failed: ${tail(r.stderr, 3)}`)
  return parseScenes(r.stderr, srcIn)
}

/** Save generated media (SVG text, or a base64 data: URL) into the app's graphics folder. */
function writeMediaFile(name: string, data: string): string {
  const out = uniquePath(dataDir('media', 'graphics'), sanitizeName(String(name)))
  const b64 = /^data:[^,;]*(;[^,;]*)*;base64,/.exec(data)
  writeFileSync(out, b64 ? Buffer.from(data.slice(b64[0].length), 'base64') : String(data))
  return out
}

export function registerMediaIpc(): void {
  ipcMain.handle('media:import', async (_e, sources: unknown) => {
    const out: ImportedSource[] = []
    // one at a time: proxy transcodes are CPU-heavy
    for (const s of Array.isArray(sources) ? sources : []) out.push(await importOne(String(s)))
    return out
  })
  ipcMain.handle('media:thumbnails', (_e, path: string, duration: unknown, count: unknown, height: unknown) => {
    const d = Math.max(0, num(duration, 'duration'))
    const c = clampInt(count, 1, 200)
    const h = clampInt(height, 16, 720)
    return memoize(`thumbs|${fileKey(path)}|${n(d)}|${c}|${h}`, () => thumbnails(path, d, c, h))
  })
  ipcMain.handle('media:waveform', (_e, path: string, perSecond: unknown) => {
    const rate = clampInt(perSecond, 1, 1000)
    return memoize(`wave|${fileKey(path)}|${rate}`, () => waveform(path, rate))
  })
  ipcMain.handle('media:silences', (_e, path: string, srcIn: unknown, srcDuration: unknown, thresholdDb: unknown, minDuration: unknown) =>
    silences(path, Math.max(0, num(srcIn, 'srcIn')), Math.max(0.01, num(srcDuration, 'srcDuration')), num(thresholdDb, 'thresholdDb'), Math.max(0.01, num(minDuration, 'minDuration')))
  )
  ipcMain.handle('media:scenes', (_e, path: string, srcIn: unknown, srcDuration: unknown, threshold: unknown) =>
    scenes(path, Math.max(0, num(srcIn, 'srcIn')), Math.max(0.01, num(srcDuration, 'srcDuration')), Math.min(0.99, Math.max(0.01, num(threshold, 'threshold'))))
  )
  ipcMain.handle('media:transcribe', (_e, path: string) => transcribe(path))
  ipcMain.handle('media:writeFile', (_e, name: string, data: string) => writeMediaFile(name, data))
}
