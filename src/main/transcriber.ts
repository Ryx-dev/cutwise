// Electron utilityProcess entry: Whisper speech-to-text with word timestamps (transformers.js on CPU).
// Runs out of the main process so model loading and inference never block the UI.
import { readFileSync } from 'node:fs'
import { env, pipeline, Tensor } from '@huggingface/transformers'
import type { Transcript, TranscriptWord } from '../shared/types.ts'
import { blockCuts, isSilent, wordsToSegments } from './media-parse.ts'

export interface WorkerJob {
  id: string
  pcmPath: string // mono 16 kHz float32 little-endian samples
  model: string
  cacheDir: string
}

export type WorkerReply =
  | { id: string; type: 'progress'; status: string; progress?: number }
  | { id: string; type: 'done'; transcript: Transcript }
  | { id: string; type: 'error'; message: string }

interface GenerationConfig {
  is_multilingual?: boolean
  lang_to_id?: Record<string, number>
  decoder_start_token_id: number
}

interface Asr {
  (audio: Float32Array, opts: object): Promise<{ text: string; chunks?: { text: string; timestamp: [number, number | null] }[] }>
  model: ((inputs: object) => Promise<{ logits: Tensor }>) & { generation_config?: GenerationConfig }
  processor: (audio: Float32Array) => Promise<{ input_features: Tensor }>
  dispose(): Promise<void>
}

const SR = 16000
const NO_SPACES = new Set(['zh', 'ja', 'th', 'lo', 'my', 'yue', 'bo'])
const round3 = (v: number): number => Math.round(v * 1000) / 1000

let asr: Asr | null = null
let loadedModel = ''

const reply = (m: WorkerReply): void => process.parentPort.postMessage(m)

process.parentPort.on('message', (e) => void handle(e.data as WorkerJob))

async function handle(job: WorkerJob): Promise<void> {
  const progress = (status: string, value?: number): void => reply({ id: job.id, type: 'progress', status, progress: value })
  try {
    const model = await load(job, progress)
    const buf = readFileSync(job.pcmPath)
    const audio = buf.byteOffset % 4 === 0 ? new Float32Array(buf.buffer, buf.byteOffset, buf.length >> 2) : new Float32Array(Uint8Array.from(buf.subarray(0, buf.length & ~3)).buffer)
    const multilingual = !!model.model.generation_config?.is_multilingual
    let language: string | undefined
    if (multilingual) {
      progress('Detecting language')
      language = await detectLanguage(model, audio).catch(() => undefined)
    }
    const words: TranscriptWord[] = []
    const cuts = blockCuts(audio, SR)
    for (let i = 0; i + 1 < cuts.length; i++) {
      progress('Transcribing', cuts[i] / audio.length)
      const out = await model(audio.subarray(cuts[i], cuts[i + 1]), {
        return_timestamps: 'word',
        chunk_length_s: 30,
        stride_length_s: 5,
        ...(multilingual && language ? { language, task: 'transcribe' } : {})
      })
      const offset = cuts[i] / SR
      for (const c of out.chunks ?? []) {
        const text = c.text.trim()
        const start = round3(offset + c.timestamp[0])
        const end = Math.max(start, round3(offset + (c.timestamp[1] ?? c.timestamp[0] + 0.3)))
        // Whisper hallucinates words ("you", "Thank you.") in silence and past the padded end of the audio
        if (!text || start >= audio.length / SR || isSilent(audio, SR, start, end)) continue
        words.push({ start, end, text })
      }
    }
    progress('Transcribing', 1)
    const transcript: Transcript = { model: job.model, language, segments: wordsToSegments(words, NO_SPACES.has(language ?? '') ? '' : ' ') }
    reply({ id: job.id, type: 'done', transcript })
  } catch (e) {
    reply({ id: job.id, type: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}

async function load(job: WorkerJob, progress: (status: string, value?: number) => void): Promise<Asr> {
  if (asr && loadedModel === job.model) return asr
  await asr?.dispose()
  asr = null
  env.cacheDir = job.cacheDir
  progress('Loading speech model')
  const files = new Map<string, [number, number]>()
  let shown = -1
  asr = (await pipeline('automatic-speech-recognition', job.model, {
    dtype: 'fp32',
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file || !p.total) return
      files.set(p.file, [p.loaded ?? 0, p.total])
      let loaded = 0
      let total = 0
      for (const [l, t] of files.values()) {
        loaded += l
        total += t
      }
      const pct = Math.floor((loaded / total) * 100)
      if (pct !== shown) progress('Loading speech model', (shown = pct) / 100)
    }
  })) as unknown as Asr
  loadedModel = job.model
  return asr
}

/**
 * Whisper language id from one decoder step on the loudest 30 s of the first 3 minutes.
 * Without an explicit language, transformers.js transcribes multilingual models as English.
 */
async function detectLanguage(model: Asr, audio: Float32Array): Promise<string | undefined> {
  const gc = model.model.generation_config
  if (!gc?.lang_to_id) return undefined
  const win = 30 * SR
  let best = 0
  let bestEnergy = -1
  for (let s = 0; s < Math.min(audio.length, 6 * win); s += win) {
    let e = 0
    for (let i = s, end = Math.min(audio.length, s + win); i < end; i += 4) e += audio[i] * audio[i]
    if (e > bestEnergy) [bestEnergy, best] = [e, s]
  }
  const { input_features } = await model.processor(audio.subarray(best, best + win))
  const decoder_input_ids = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1])
  const { logits } = await model.model({ input_features, decoder_input_ids })
  const data = logits.data as Float32Array
  const row = data.subarray(data.length - logits.dims[logits.dims.length - 1])
  let lang = ''
  let score = -Infinity
  for (const [token, id] of Object.entries(gc.lang_to_id)) if (row[id] > score) [score, lang] = [row[id], token]
  return lang.slice(2, -2) || undefined // '<|en|>' → 'en'
}

