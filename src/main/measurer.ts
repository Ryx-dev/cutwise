// Electron utilityProcess entry: measures videos frame by frame. Runs apart from the main process because it keeps
// a processor core busy for several seconds; the main process stops it by ending the process.
import { spawn } from 'node:child_process'
import { STEREO } from '../shared/audio-graph.ts'
import type { Face, Look, Measured, Studied } from '../shared/measured.ts'
import { BandFinder, CaptionMeter } from './caption-measure.ts'
import { FACE_INPUT, findFaces } from './faces.ts'
import { colored, type Probed } from './media-parse.ts'
import { detailOf, lookOf, median, middleLook, percentile, PictureMeter } from './style-measure.ts'

interface Source extends Pick<Probed, 'matrix' | 'hdr' | 'pixFmt'> {
  ffmpeg: string
  faceModel: string
  path: string
  duration: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
}
/** 'style': a finished video, all of it. 'footage': raw material, only these parts of it. */
export type MeasureJob = Source & ({ kind: 'style'; captionRows?: [number, number] } | { kind: 'footage'; parts: [number, number][] })
export type MeasureReply = { type: 'progress'; status: string; progress: number } | { type: 'done'; result: Measured | Studied } | { type: 'error'; message: string }

const reply = (m: MeasureReply): void => process.parentPort.postMessage(m)
const even = (v: number): number => Math.max(2, Math.round(v / 2) * 2)
/** A small copy in the colors that the preview shows. */
const copy = (s: Source, w: number, h: number): string => {
  const scale = `scale=${w}:${h}:flags=area`
  return s.hdr ? colored(scale, s, 'bt709', 'tv') : `${scale}:in_color_matrix=${s.matrix ?? 'auto'}`
}

process.parentPort.on('message', (e) => {
  const job = e.data as MeasureJob
  const work: Promise<Measured | Studied> = job.kind === 'style' ? measure(job, job.captionRows) : study(job, job.parts)
  work.then(
    (result) => reply({ type: 'done', result }),
    (err: unknown) => reply({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  )
})

/**
 * Run ffmpeg; every output `n` that is listed arrives in pieces of `sizes[n]` bytes. When `take` returns a promise, the
 * output waits for it, so pictures do not pile up in memory. Resolves with what ffmpeg wrote to stderr.
 */
function decode(ffmpeg: string, args: string[], sizes: number[], take: (output: number, piece: Buffer) => void | Promise<void>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-nostats', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', ...sizes.slice(1).map(() => 'pipe' as const)] })
    let stderr = ''
    child.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-20000)))
    sizes.forEach((size, k) => {
      const piece = Buffer.alloc(size)
      let n = 0
      const stream = child.stdio[k === 0 ? 1 : k + 2] as NodeJS.ReadableStream
      stream.on('data', (d: Buffer) => {
        const busy: Promise<void>[] = []
        for (let o = 0; o < d.length; ) {
          const step = Math.min(size - n, d.length - o)
          d.copy(piece, n, o, o + step)
          n += step
          o += step
          if (n < size) continue
          n = 0
          const p = take(k, piece)
          if (p) busy.push(p)
        }
        if (!busy.length) return
        stream.pause()
        Promise.all(busy).then(() => stream.resume(), (e) => (reject(e), child.kill()))
      })
    })
    child.once('error', (e) => reject(new Error(`Could not start ffmpeg: ${e.message}`)))
    child.once('close', (code) => (code ? reject(new Error(`Could not read the video: ${stderr.trim().split('\n').slice(-2).join(' ')}`)) : resolve(stderr)))
  })
}

/** Loudness, peak and the drop between words of the sound in a part of the file. */
async function sound(s: Source, from = 0, to = s.duration): Promise<Measured['sound']> {
  if (!s.hasAudio) return null
  const RATE = 8000
  const levels: number[] = []
  const log = await decode(
    s.ffmpeg,
    ['-ss', String(from), '-t', String(to - from), '-i', s.path, '-map', '0:a:0', '-af', `${STEREO},ebur128=peak=true`, '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'],
    [RATE / 5], // 100 ms
    (_, b) => {
      let sum = 0
      for (let i = 0; i + 1 < b.length; i += 2) sum += b.readInt16LE(i) ** 2
      levels.push(10 * Math.log10(sum / (b.length / 2) / 32768 ** 2 + 1e-10))
    }
  )
  const summary = log.slice(log.lastIndexOf('Summary'))
  const read = (r: RegExp): number => Number(r.exec(summary)?.[1] ?? NaN)
  const lufs = read(/I:\s+(-?[\d.]+) LUFS/)
  if (!Number.isFinite(lufs) || lufs < -65) return null
  return { lufs, peak: read(/Peak:\s+(-?[\d.]+) dBFS/), gaps: Math.round((percentile(levels, 0.08) - percentile(levels, 0.75)) * 10) / 10 }
}

async function measure(s: Source, rows?: [number, number]): Promise<Measured> {
  const upright = s.height >= s.width
  // every frame is kept, 72 kB each: a long video gets half as many
  const fps = Math.min(s.duration > 90 ? 30 : 60, Math.max(20, Math.round(s.fps)))
  const small = upright ? [90, even((90 * s.height) / s.width)] : [even((90 * s.width) / s.height), 90]
  const mid = [270, even((270 * s.height) / s.width)]
  const fit = FACE_INPUT / Math.max(s.width, s.height)
  const face = [even(s.width * fit), even(s.height * fit)]
  // above the captions, at half the size of a 1080 px frame
  const fine = [s.width, s.height * 0.32].map((v) => even((v * 540) / Math.min(s.width, s.height)))
  const picture = new PictureMeter(small[0], small[1], fps)
  const finder = new BandFinder(mid[0], mid[1])
  const largest: Face[] = []
  const details: number[] = []
  let portraits = 0
  const heard = sound(s)

  // first look: cuts, light, where the captions are, faces; one decode feeds four small copies
  reply({ type: 'progress', status: 'Watching the cuts', progress: 0 })
  let shown = 0
  await decode(
    s.ffmpeg,
    [
      '-v', 'error', '-i', s.path, '-filter_complex',
      `[0:v:0]split=4[a][b][c][d];[a]fps=${fps},${copy(s, small[0], small[1])}[p];[b]fps=8,${copy(s, mid[0], mid[1])}[q];[c]fps=3,${copy(s, face[0], face[1])}[r];[d]fps=1,crop=iw:ih*0.32:0:ih*0.12,${copy(s, fine[0], fine[1])}[s]`,
      '-map', '[p]', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      '-map', '[q]', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:3',
      '-map', '[r]', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:4',
      '-map', '[s]', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:5'
    ],
    [...[small, mid, face].map(([w, h]) => w * h * 3), fine[0] * fine[1]],
    (k, b) => {
      if (k === 1) return finder.push(b)
      if (k === 3) return void details.push(detailOf(b, fine[0], fine[1]))
      if (k === 2) return portraits++, findFaces(s.faceModel, b, face[0], face[1]).then(([f]) => void (f && largest.push(f)))
      picture.push(b)
      const now = Math.floor((picture.frames / fps / s.duration) * 20)
      if (now !== shown) reply({ type: 'progress', status: 'Watching the cuts', progress: (shown = now) / 40 })
    }
  )
  if (picture.frames < fps / 2) throw new Error('This video is too short to learn a style from.')

  // second look: the rows with the captions, larger and every frame
  reply({ type: 'progress', status: 'Reading the captions', progress: 0.5 })
  let captions: Measured['captions'] = null
  const places = finder.bands(rows)
  for (const [k, band] of places.entries()) {
    if (captions) break
    // with room for a second row
    const top = even(Math.max(0, band.top - band.letters * 1.8) * s.height)
    const high = even(Math.min(s.height - top, (band.bottom + band.letters * 1.8) * s.height - top))
    const scale = Math.min(1, 540 / s.width)
    const w = even(s.width * scale)
    const h = even(high * scale)
    const meter = new CaptionMeter(w, h, fps, band.letters * s.height * scale)
    let n = 0
    await decode(s.ffmpeg, ['-v', 'error', '-i', s.path, '-map', '0:v:0', '-vf', `fps=${fps},crop=iw:${high}:0:${top},${copy(s, w, h)}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], [w * h * 3], (_, b) => {
      meter.push(b)
      if (++n % fps === 0) reply({ type: 'progress', status: 'Reading the captions', progress: 0.5 + (0.3 * (k + Math.min(1, n / fps / s.duration))) / places.length })
    })
    captions = meter.facts(top / s.height, high / h / s.height, !!rows)
  }

  reply({ type: 'progress', status: 'Following the zooms', progress: 0.8 })
  const shots = picture.shots(picture.cuts(), captions && [captions.y - captions.letters, captions.y + captions.letters])
  const flashes = picture.flashes(picture.cuts(true)) // the light of black or burnt frames belongs to the cut

  const of = (k: number): number => Math.round(median(largest.map((f) => f[k])) * 1000) / 1000
  return {
    duration: s.duration,
    width: s.width,
    height: s.height,
    fps: s.fps,
    shots,
    flashes,
    captions,
    face: largest.length > 2 ? { x: of(0), y: of(1), width: of(2), shown: Math.round((largest.length / portraits) * 100) / 100 } : null,
    look: picture.look(),
    detail: Math.round(median(details) * 1000) / 1000,
    sound: await heard
  }
}

/** A part of a picture that is `w` wide and has `n` bytes a pixel. */
function part(b: Buffer, n: number, w: number, left: number, top: number, wide: number, high: number): Uint8Array {
  const out = new Uint8Array(wide * high * n)
  for (let y = 0; y < high; y++) b.copy(out, y * wide * n, ((top + y) * w + left) * n, ((top + y) * w + left + wide) * n)
  return out
}
const inside = (v: number, most: number): number => Math.round(Math.max(0, Math.min(most, v)))

/** Faces (often enough to follow them smoothly), light and loudness in some parts of raw footage. */
async function study(s: Source, parts: [number, number][]): Promise<Studied> {
  const fit = FACE_INPUT / Math.max(s.width, s.height)
  const [w, h] = [even(s.width * fit), even(s.height * fit)]
  const total = parts.reduce((n, [a, b]) => n + b - a, 0)
  const RATE = total < 90 ? 15 : 5 // looks a second
  // an edit shows only an upright part of the picture: the light of the rest would mislead the grading
  const tall = Math.min(w, Math.round((h * 9) / 16))
  // its crispness is measured at the size and in the rows of measure(), for a usual crop: four fifths of the height
  const HIGH = 1200
  const wide = even((s.width * HIGH) / s.height)
  const fine = [Math.min(540, wide), Math.round(HIGH * 0.8 * 0.32)]
  const faces: Studied['faces'] = []
  const looks: Look[] = []
  const details: number[] = []
  const loud: [number, number][] = []
  const voice: Studied['voice'] = []
  const one = async ([from, to]: [number, number]): Promise<void> => {
    let i = 0
    let [x, y] = [0.5, 0.42] // of the largest face in the frame before
    const seen = decode(
      s.ffmpeg,
      [
        '-v', 'error', '-ss', String(from), '-t', String(to - from), '-i', s.path, '-filter_complex',
        `[0:v:0]split[a][b];[a]fps=${RATE}:round=up,${copy(s, w, h)}[p];[b]fps=1:round=up,${copy(s, wide, HIGH)}[q]`,
        '-map', '[p]', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
        '-map', '[q]', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:3'
      ],
      [w * h * 3, wide * HIGH],
      async (k, b) => {
        if (k) return void details.push(detailOf(part(b, 1, wide, inside(x * wide - fine[0] / 2, wide - fine[0]), inside((y - 0.24) * HIGH, HIGH - fine[1]), fine[0], fine[1]), fine[0], fine[1]))
        const n = i++
        if (n % RATE === 1) looks.push(lookOf(part(b, 3, w, inside(x * w - tall / 2, w - tall), 0, tall, h)))
        const found = await findFaces(s.faceModel, b, w, h)
        ;[x, y] = found.find((f) => f[3] > 0.8) ?? [x, y]
        faces.push({ t: Math.round((from + n / RATE) * 1000) / 1000, faces: found })
        if (n % RATE === 0) reply({ type: 'progress', status: 'Finding the faces', progress: faces.length / RATE / total })
      }
    )
    if (s.hasAudio) {
      const heard = await sound(s, from, to)
      if (heard) loud.push([heard.lufs, to - from])
      const levels: number[] = []
      await decode(s.ffmpeg, ['-v', 'error', '-ss', String(from), '-t', String(to - from), '-i', s.path, '-map', '0:a:0', '-af', 'highpass=f=250,lowpass=f=3800', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], [320], (_, b) => {
        let sum = 0
        for (let i = 0; i < b.length; i += 2) sum += b.readInt16LE(i) ** 2
        levels.push(Math.max(-60, Math.round(100 * Math.log10(sum / 160 / 32768 ** 2 + 1e-10)) / 10))
      })
      voice.push({ start: from, levels })
    }
    await seen
  }
  for (let i = 0; i < parts.length; i += 4) await Promise.all(parts.slice(i, i + 4).map(one))
  faces.sort((a, b) => a.t - b.t)
  // loudness adds up as energy, weighted by time
  const time = loud.reduce((n, [, d]) => n + d, 0)
  const lufs = time ? Math.round(100 * Math.log10(loud.reduce((n, [l, d]) => n + 10 ** (l / 10) * d, 0) / time)) / 10 : null
  return { faces, look: middleLook(looks), detail: Math.round(median(details) * 1000) / 1000, lufs, voice }
}
