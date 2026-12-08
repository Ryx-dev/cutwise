// Host side of transcription: ffmpeg decodes the audio, a Whisper utility process transcribes it.
import { BrowserWindow, utilityProcess, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Transcript } from '../shared/types.ts'
import { ffmpegPath, run } from './ffmpeg.ts'
import { tail } from './media-parse.ts'
import { dataDir, getSettings } from './settings.ts'
import type { WorkerJob, WorkerReply } from './transcriber.ts'

interface Active {
  id: string
  resolve: (t: Transcript) => void
  reject: (e: Error) => void
  progress: (status: string, value?: number) => void
}

let worker: UtilityProcess | null = null
let active: Active | null = null
let queue: Promise<unknown> = Promise.resolve()
const results = new Map<string, Promise<Transcript>>()

function spawnWorker(): UtilityProcess {
  const w = utilityProcess.fork(fileURLToPath(new URL('./transcriber.js', import.meta.url)), [], { serviceName: 'Cutwise Transcriber' })
  w.on('message', (m: WorkerReply) => {
    if (!active || m.id !== active.id) return
    if (m.type === 'progress') active.progress(m.status, m.progress)
    else if (m.type === 'done') active.resolve(m.transcript)
    else active.reject(new Error(m.message))
  })
  w.once('exit', (code) => {
    if (worker === w) worker = null
    active?.reject(new Error(`The transcriber stopped unexpectedly (exit code ${code}).`))
  })
  return w
}

export function stopTranscriber(): void {
  worker?.kill()
  worker = null
}

/** Transcript with word timings for a media file; one job at a time, cached per file version and model. */
export function transcribe(path: string): Promise<Transcript> {
  const st = statSync(path)
  const model = getSettings().whisperModel || 'Xenova/whisper-base'
  const key = `${path}|${st.size}|${st.mtimeMs}|${model}`
  let job = results.get(key)
  if (!job) {
    job = queue.then(() => runJob(path, model))
    queue = job.catch(() => undefined)
    results.set(key, job)
    job.catch(() => results.delete(key))
  }
  return job
}

async function runJob(path: string, model: string): Promise<Transcript> {
  const progress = (status: string, value?: number): void => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('media:transcribeProgress', { path, status, progress: value })
  }
  progress('Extracting audio')
  const pcm = join(dataDir('cache'), `asr-${randomUUID()}.f32`)
  try {
    const r = await run(ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-c:a', 'pcm_f32le', pcm])
    if (r.code !== 0) throw new Error(/matches no streams/.test(r.stderr) ? 'This file has no audio track.' : `Could not read audio: ${tail(r.stderr, 3)}`)
    worker ??= spawnWorker()
    const w = worker
    const id = randomUUID()
    return await new Promise<Transcript>((resolve, reject) => {
      active = { id, resolve, reject, progress }
      const job: WorkerJob = { id, pcmPath: pcm, model, cacheDir: dataDir('models') }
      w.postMessage(job)
    })
  } finally {
    active = null
    rmSync(pcm, { force: true })
  }
}
