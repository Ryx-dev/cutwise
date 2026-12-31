// Mimic, main side: measuring videos in a worker process, frames of files that are not in the project, saved styles, the
// sounds of a style, and the Claude Code session that studies a video.
import { ipcMain, utilityProcess, type UtilityProcess } from 'electron'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MimicKit } from '../shared/api.ts'
import { STEREO } from '../shared/audio-graph.ts'
import type { Measured, Studied } from '../shared/measured.ts'
import type { MimicStyle } from '../shared/mimic.ts'
import { studySession, type AgentHost } from './agents/index.ts'
import type { AgentSession } from './agents/common.ts'
import { ffmpegPath, run } from './ffmpeg.ts'
import { facts } from './media.ts'
import { jpegColors, tail } from './media-parse.ts'
import type { MeasureJob, MeasureReply } from './measurer.ts'
import { dataDir } from './settings.ts'

// ---------- measuring ----------

const workers = new Map<UtilityProcess, string>() // and the video each one reads
const results = new Map<string, Promise<unknown>>()

/** Run one job in its own process, once per file version and question. Ending the process cancels it. */
function measureOnce<T>(path: string, question: object, progress: (status: string, value: number) => void): Promise<T> {
  const st = statSync(path)
  const key = JSON.stringify([path, st.size, st.mtimeMs, question])
  let job = results.get(key) as Promise<T> | undefined
  if (!job) {
    job = new Promise<T>((resolve, reject) => {
      const w = utilityProcess.fork(fileURLToPath(new URL('./measurer.js', import.meta.url)), [], { serviceName: 'Cutwise Measurer' })
      workers.set(w, path) // from here on the job can be stopped
      w.on('message', (m: MeasureReply) => {
        if (m.type === 'progress') return progress(m.status, m.progress)
        if (m.type === 'done') resolve(m.result as T)
        else reject(new Error(m.message))
        w.kill()
      })
      w.once('exit', () => {
        workers.delete(w)
        reject(new Error('cancelled')) // nothing happens when it has answered
      })
      facts(path)
        .then(({ kind, ...video }) => {
          if (kind !== 'video') throw new Error('This file has no moving picture.')
          w.postMessage({ ...video, ffmpeg: ffmpegPath(), faceModel: join(resources(), 'yunet.onnx'), path, ...question } as MeasureJob)
        })
        .catch((e) => {
          reject(e)
          w.kill()
        })
    })
    results.set(key, job)
    job.catch(() => results.delete(key))
  }
  return job
}

function stopMeasuring(path?: string): void {
  for (const [w, reads] of workers) if (!path || reads === path) w.kill()
}

const pos = (v: unknown, name: string): number => {
  const x = Number(v)
  if (!Number.isFinite(x) || x < 0) throw new Error(`Invalid ${name}: ${String(v)}`)
  return x
}
const pair = (v: unknown, name: string): [number, number] => {
  const [a, b] = Array.isArray(v) ? v : []
  if (!(pos(b, name) > pos(a, name))) throw new Error(`Invalid ${name}: the second number must be larger`)
  return [Number(a), Number(b)]
}

/** Frames of any video file as JPEG data URLs, exactly at these times. `rows`: only this strip of the picture. */
async function frames(path: string, times: number[], width: number, rows?: [number, number]): Promise<string[]> {
  const f = await facts(path)
  const small = `${rows ? `crop=iw:ih*${(rows[1] - rows[0]).toFixed(4)}:0:ih*${rows[0].toFixed(4)},` : ''}${jpegColors(`scale=${width}:-2`, f)}`
  const one = async (t: number): Promise<string> => {
    const at = Math.min(t, Math.max(0, f.duration - 0.05))
    const grab = (from: number, vf: string): ReturnType<typeof run> => run(ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-ss', from.toFixed(4), '-i', path, '-map', '0:v:0', '-frames:v', '1', '-vf', vf, '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { maxBytes: 32e6 })
    let r = await grab(at, small)
    if (r.code === 0 && !r.stdout.length) r = await grab(Math.max(0, at - 3), `${small},reverse`) // the sound is longer than the picture: its last frame
    if (r.code !== 0 || !r.stdout.length) throw new Error(`No picture at ${at.toFixed(2)} s: ${tail(r.stderr, 2)}`)
    return `data:image/jpeg;base64,${r.stdout.toString('base64')}`
  }
  const out: string[] = []
  for (let i = 0; i < times.length; i += 4) out.push(...(await Promise.all(times.slice(i, i + 4).map(one))))
  return out
}

/** Integrated loudness of a part of a file, null when it is silent. */
async function loudness(path: string, from: number, seconds: number): Promise<number | null> {
  const r = await run(ffmpegPath(), ['-hide_banner', '-nostdin', '-nostats', '-ss', String(from), '-t', String(seconds), '-i', path, '-map', '0:a:0', '-af', `${STEREO},ebur128`, '-f', 'null', '-'])
  const v = Number(/I:\s+(-?[\d.]+) LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf('Summary')))?.[1] ?? NaN)
  return Number.isFinite(v) && v > -65 ? v : null
}

// ---------- styles on disk ----------

const goodId = (id: unknown): string => {
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,60}$/.test(id)) throw new Error('Invalid style id')
  return id
}
function savedStyles(): MimicStyle[] {
  const dir = dataDir('styles')
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ path: join(dir, f), at: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .flatMap(({ path }) => {
      try {
        return [JSON.parse(readFileSync(path, 'utf8')) as MimicStyle]
      } catch (e) {
        console.warn('style unreadable', path, e)
        return []
      }
    })
}
async function saveStyle(style: MimicStyle): Promise<void> {
  const path = join(dataDir('styles'), `${goodId(style.id)}.json`)
  await writeFile(`${path}.tmp`, JSON.stringify(style, null, 1))
  await rename(`${path}.tmp`, path)
}

// ---------- sounds, font and example of a style ----------

let resourceDir = ''
const resources = (): string => resourceDir

/** Loudest 100 ms of each shipped sound (dB), and how loud it should be against the voice. */
const SHIPPED: Record<string, [peak: number, level: number]> = {
  red_hit: [-10.7, -2],
  green_ding: [-10, -4.5],
  yellow_pop: [-13.2, -9],
  magenta_chime: [-10.9, -1.8],
  cyan_bell: [-11.6, -4.5],
  whoosh: [-13.9, -5],
  drop: [-5.9, -1.8],
  air: [-13.7, -10]
}
/**
 * The two channel styles were first built as Claude Code skills. When a skill is installed on this computer, the style
 * uses its own sounds, font, music and example from there: their licences do not allow shipping them with the app.
 */
const SKILLS: Record<string, { skill: string; example: string; font?: string; music?: string; sounds: Record<string, [file: string, peak: number, level: number, instead: string]> }> = {
  clippingmania: {
    skill: 'clippingmania-style',
    example: 'examples/speed-wedding/speed-wedding.mp4',
    music: 'assets/music/music_funny_1__comical.mp3',
    sounds: {
      white_hit: ['white_hit_1__flash-boom.wav', -6.5, 2.4, 'whoosh'],
      red_hit: ['red_hit_1__dark-braam-horn.wav', -9.6, 4, 'red_hit'],
      green_small: ['green_small_1__correct-tone.wav', -10.7, -4.4, 'green_ding'],
      green_big: ['green_big_1__winning-chime.wav', -12.4, -3.6, 'green_ding'],
      opener_rise: ['opener_rise_1__success-software-tone.wav', -12, 1, 'whoosh']
    }
  },
  deagzzz: { skill: 'deagzzz-style', example: 'examples/speed-married/speed-married.mp4', font: 'assets/fonts/LEMONMILK-Bold.otf', sounds: {} }
}

function kit(id: string): MimicKit {
  const shipped = (name: string): MimicKit['sounds'][string] => ({ path: join(resources(), 'sfx', `${name}.ogg`), level: SHIPPED[name][1] - SHIPPED[name][0] })
  const sounds = Object.fromEntries(Object.keys(SHIPPED).map((name) => [name, shipped(name)]))
  const own = SKILLS[id]
  if (!own) return { sounds, font: null, music: null, example: null }
  const dir = join(homedir(), '.claude', 'skills', own.skill)
  const there = (rel?: string): string | null => (rel && existsSync(join(dir, rel)) ? join(dir, rel) : null)
  for (const [name, [file, peak, level, instead]] of Object.entries(own.sounds)) {
    const path = there(`assets/sfx/${file}`)
    sounds[name] = path ? { path, level: level - peak } : shipped(instead)
  }
  return { sounds, font: there(own.font), music: there(own.music), example: there(own.example) }
}

// ---------- IPC ----------

let session: AgentSession | null = null

export function registerMimicIpc(host: AgentHost, resourcesPath: string): void {
  resourceDir = resourcesPath
  const send = (channel: string, payload: unknown): void => {
    const wc = host.target()
    if (wc && !wc.isDestroyed()) wc.send(channel, payload)
  }
  const progress = (path: string) => (status: string, value: number) => send('mimic:progress', { path, status, progress: value })
  ipcMain.handle('mimic:measure', (_e, path: string, rows?: unknown) => measureOnce<Measured>(String(path), { kind: 'style', ...(rows ? { captionRows: pair(rows, 'rows') } : {}) }, progress(path)))
  ipcMain.handle('mimic:study', (_e, path: string, parts: unknown[]) => measureOnce<Studied>(String(path), { kind: 'footage', parts: parts.map((p) => pair(p, 'part')) }, progress(path)))
  ipcMain.handle('mimic:frames', (_e, path: string, times: unknown[], width: unknown, rows?: unknown) => frames(String(path), times.map((t) => pos(t, 'time')), Math.round(Math.min(1920, Math.max(64, pos(width, 'width'))) / 2) * 2, rows ? pair(rows, 'rows') : undefined))
  ipcMain.handle('mimic:loudness', (_e, path: string, from: unknown, seconds: unknown) => loudness(String(path), pos(from, 'from'), Math.max(0.5, pos(seconds, 'seconds'))))
  ipcMain.handle('mimic:styles', () => savedStyles())
  ipcMain.handle('mimic:save', (_e, style: MimicStyle) => saveStyle(style))
  ipcMain.handle('mimic:delete', (_e, id: string) => rmSync(join(dataDir('styles'), `${goodId(id)}.json`), { force: true }))
  ipcMain.handle('mimic:kit', (_e, id: string) => kit(String(id)))
  ipcMain.handle('mimic:checkPath', (_e, keep?: string) => {
    const dir = dataDir('cache')
    for (const path of readdirSync(dir).filter((f) => f.startsWith('mimic-check')).map((f) => join(dir, f)))
      try {
        if (path !== keep) rmSync(path)
      } catch {
        // a player or the measuring still reads it, and Windows does not let go of such a file: next time
      }
    return join(dir, `mimic-check-${Date.now()}.mp4`)
  })
  ipcMain.handle('mimic:claude', async (_e, prompt: string) => {
    session?.dispose()
    const mine = studySession(host, (e) => mine === session && send('mimic:event', e))
    session = mine
    try {
      await mine.send(String(prompt))
    } finally {
      mine.dispose()
      if (session === mine) session = null
    }
  })
  ipcMain.on('mimic:cancel', (_e, path: string, study?: boolean) => {
    stopMeasuring(String(path))
    if (study) stopStudy()
  })
}

function stopStudy(): void {
  session?.dispose()
  session = null
}
export function stopMimic(): void {
  stopMeasuring()
  stopStudy()
}
