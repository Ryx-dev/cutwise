// Pure helpers for the media pipeline (no Electron imports, so node:test can load them).
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { ProbeResult, Range, TranscriptSegment, TranscriptWord } from '../shared/types.ts'

export interface Probed extends ProbeResult {
  pixFmt?: string
  noDuration?: boolean // container has no duration (e.g. MediaRecorder WebM): Chromium cannot seek it
}

/** "30000/1001" → 29.97; 0 when missing or invalid. */
export function parseRate(r?: string): number {
  if (!r) return 0
  const [a, b] = r.split('/').map(Number)
  const v = b ? a / b : a
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 0
}

/** silencedetect log → source-time ranges. Times in the log start at 0 at the -ss point. */
export function parseSilences(stderr: string, offset: number, end: number): Range[] {
  const out: Range[] = []
  let open: number | null = null
  for (const m of stderr.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    const t = Math.max(0, Number(m[2])) + offset
    if (m[1] === 'start') open = t
    else if (open !== null) {
      out.push({ start: open, end: Math.min(t, end) })
      open = null
    }
  }
  if (open !== null && end > open) out.push({ start: open, end })
  return out.map((r) => ({ start: round3(r.start), end: round3(r.end) }))
}

/** showinfo log of selected frames → source times. */
export function parseScenes(stderr: string, offset: number): number[] {
  return [...stderr.matchAll(/pts_time:(-?[\d.]+)/g)].map((m) => round3(Math.max(0, Number(m[1])) + offset))
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000

/**
 * End offset (exclusive) of the JPEG starting at `start`, or -1 when more bytes are needed.
 * Walks marker segments so 0xFFD9 bytes inside tables are not mistaken for EOI.
 */
export function jpegEnd(b: Uint8Array, start: number): number {
  let i = start + 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) {
      i++ // tolerate garbage between segments
      continue
    }
    const marker = b[i + 1]
    if (marker === 0xd9) return i + 2
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    if (i + 3 >= b.length) return -1
    const len = (b[i + 2] << 8) | b[i + 3]
    if (marker !== 0xda) {
      i += 2 + len
      continue
    }
    // SOS: entropy-coded data runs until a marker that is not stuffing (FF00) or a restart (FFD0-D7)
    let j = i + 2 + len
    for (;;) {
      if (j + 1 >= b.length) return -1
      if (b[j] === 0xff) {
        const m = b[j + 1]
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          j += 2
          continue
        }
        if (m === 0xff) {
          j++
          continue
        }
        break
      }
      j++
    }
    i = j
  }
  return -1
}

/** Splits a stream of back-to-back JPEGs (ffmpeg image2pipe/mjpeg) into frames. */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const frames: Buffer[] = []
    for (;;) {
      const soi = this.buf.indexOf(SOI)
      if (soi < 0) {
        this.buf = Buffer.alloc(0)
        break
      }
      const end = jpegEnd(this.buf, soi)
      if (end < 0) {
        this.buf = this.buf.subarray(soi)
        break
      }
      frames.push(Buffer.from(this.buf.subarray(soi, end)))
      this.buf = this.buf.subarray(end)
    }
    return frames
  }
}
const SOI = Buffer.from([0xff, 0xd8, 0xff])

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma'])
export const kindByExt = (ext: string): 'image' | 'audio' | null => (IMAGE_EXT.has(ext) ? 'image' : AUDIO_EXT.has(ext) ? 'audio' : null)

const WEB_IMAGE_EXT = new Set([...IMAGE_EXT, '.avif', '.ico'])
const PLAYABLE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1'])
const PLAYABLE_VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm'])
const PLAYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8'])
const PLAYABLE_AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.webm', '.weba', '.mp4'])
// Chromium decodes PCM only in WAV, not inside MP4/MOV
const PLAYABLE_AUDIO_IN_VIDEO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac'])
const SAFE_PIX = new Set(['yuv420p', 'yuvj420p'])
const COPYABLE_AUDIO = new Set(['aac', 'mp3'])

export interface ProxyPlan {
  ext: '.mp4' | '.m4a' | '.png'
  args: string[]
}

/** How to make a Chromium-playable copy of a file, or null when the original plays as is. */
export function proxyPlan(ext: string, p: Probed): ProxyPlan | null {
  if (p.kind === 'image') return WEB_IMAGE_EXT.has(ext) ? null : { ext: '.png', args: ['-frames:v', '1'] }
  if (p.kind === 'audio') {
    if (PLAYABLE_AUDIO.has(p.audioCodec ?? '') && PLAYABLE_AUDIO_EXT.has(ext) && !p.noDuration) return null
    return { ext: '.m4a', args: ['-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k'] }
  }
  const videoOk = PLAYABLE_VIDEO.has(p.videoCodec ?? '') && (p.videoCodec !== 'h264' || SAFE_PIX.has(p.pixFmt ?? 'yuv420p'))
  const containerOk = PLAYABLE_VIDEO_EXT.has(ext)
  const audioOk = !p.hasAudio || PLAYABLE_AUDIO_IN_VIDEO.has(p.audioCodec ?? '')
  if (videoOk && containerOk && audioOk && !p.noDuration) return null
  const copyVideo = p.videoCodec === 'h264' && SAFE_PIX.has(p.pixFmt ?? '')
  const video = copyVideo
    ? ['-c:v', 'copy']
    : ['-vf', "scale=w='min(iw,1920)':h='min(ih,1920)':force_original_aspect_ratio=decrease:force_divisible_by=2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']
  const audio = !p.hasAudio ? [] : COPYABLE_AUDIO.has(p.audioCodec ?? '') ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k']
  return { ext: '.mp4', args: ['-map', '0:v:0', '-map', '0:a:0?', ...video, ...audio, '-movflags', '+faststart'] }
}

/** Pixel size of an SVG from width/height attributes or viewBox (default 1024×1024). */
export function svgSize(text: string): { width: number; height: number } {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0] ?? ''
  const attr = (name: string): number => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)\\s*(px)?\\s*["']`, 'i').exec(tag)
    return m ? Number(m[1]) : 0
  }
  let width = attr('width')
  let height = attr('height')
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag)
  if (vb) {
    const [vw, vh] = [Number(vb[1]), Number(vb[2])]
    if (!width && !height) [width, height] = [vw, vh]
    else if (!height && vw) height = (width * vh) / vw
    else if (!width && vh) width = (height * vw) / vh
  }
  if (!(width > 0 && height > 0)) return { width: 1024, height: 1024 }
  return { width: Math.round(width), height: Math.round(height) }
}

/** Group words into caption-sized segments: split at sentence ends, pauses > 0.7 s, or > 14 words. */
export function wordsToSegments(words: TranscriptWord[], sep = ' '): TranscriptSegment[] {
  const segments: TranscriptSegment[] = []
  let cur: TranscriptWord[] = []
  const flush = (): void => {
    if (!cur.length) return
    segments.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.text).join(sep), words: cur })
    cur = []
  }
  for (const w of words) {
    const prev = cur[cur.length - 1]
    if (prev && (w.start - prev.end > 0.7 || cur.length >= 14)) flush()
    cur.push(w)
    if (/[.!?…。！？]["')\]」』]?$/.test(w.text)) flush()
  }
  flush()
  return segments
}

/** Sample offsets splitting audio into ~2 minute blocks, each cut moved to the quietest 100 ms within 4 s. */
export function blockCuts(a: Float32Array, sr: number): number[] {
  const cuts = [0]
  const block = 120 * sr
  const win = Math.round(sr / 10)
  const search = 4 * sr
  // stop early so the last block is never a sliver shorter than 15 s
  for (let target = block; target < a.length - 15 * sr; target = cuts[cuts.length - 1] + block) {
    let best = target
    let low = Infinity
    for (let s = target - search; s < target + search; s += win) {
      let e = 0
      for (let i = s; i < s + win; i++) e += a[i] * a[i]
      if (e < low) [low, best] = [e, s + (win >> 1)]
    }
    cuts.push(best)
  }
  cuts.push(a.length)
  return cuts
}

/** True when [start, end] s (widened by 0.1 s each side) is below -60 dBFS RMS: no audible speech there. */
export function isSilent(a: Float32Array, sr: number, start: number, end: number): boolean {
  const from = Math.max(0, Math.floor((start - 0.1) * sr))
  const to = Math.min(a.length, Math.ceil((end + 0.1) * sr))
  if (to <= from) return true
  let sum = 0
  for (let i = from; i < to; i++) sum += a[i] * a[i]
  return Math.sqrt(sum / (to - from)) < 0.001
}

/** Replace characters Windows forbids in file names; never returns an empty name. */
export function sanitizeName(name: string): string {
  const clean = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 120)
  return clean || 'file'
}

/** `dir/name.ext`, or `dir/name (2).ext`, `(3)`… if taken. */
export function uniquePath(dir: string, name: string): string {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let candidate = join(dir, name)
  for (let i = 2; existsSync(candidate); i++) candidate = join(dir, `${stem} (${i})${ext}`)
  return candidate
}

export const tail = (text: string, lines = 6): string => text.trim().split(/\r?\n/).slice(-lines).join('\n')
