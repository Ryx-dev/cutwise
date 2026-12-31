// Mimic in the editor: learn a style from a finished video, put it on footage, and compare the two.
// The panel and the MCP tools share these functions.
import type { MimicKit } from '../../../shared/api.ts'
import { mediaUrl } from '../../../shared/api.ts'
import { FONT_FAMILIES, defaultTextStyle, newProject, uid } from '../../../shared/defaults.ts'
import type { Measured, Studied } from '../../../shared/measured.ts'
import { MIMIC_PRESETS, changeStyle, compareStyle, styleFrom, type CompareRow, type MimicStyle } from '../../../shared/mimic.ts'
import { bestPart, captionStyle, draftEdit, frameShots, placeEdit, replacedBy, snapWords, volumeFor, type MimicEdit } from '../../../shared/mimic-edit.ts'
import * as ops from '../../../shared/ops.ts'
import type { AgentEvent, Asset, Project, ToolContent, TranscriptWord } from '../../../shared/types.ts'
import { cancelExport, exportRunning, exportVideo } from '../engine/exporter.ts'
import { renderFrame } from '../engine/render.ts'
import { commit, errText, projectState, seek, slice, toast } from '../store.ts'
import { ensureTranscript } from './tool-exec.ts'

// ---------- state ----------

export interface LearnJob {
  name: string
  path: string
  poster?: string
  status: string
  progress: number // 0..1
  claude: boolean // Claude is at work
  styleId?: string // the measured numbers are saved
  error?: string
}
export interface CheckResult {
  styleId: string
  file: string // the rendered edit
  at: number // changes with every check, so that players load the new file
  project: Project // what was rendered
  rows: CompareRow[]
}
export interface MimicState {
  own: MimicStyle[]
  job: LearnJob | null
  /** What is being done to the timeline, null when nothing is. */
  applying: string | null
  checking: number | null // progress 0..1
  check: CheckResult | null
  comparing: boolean // the comparison is on screen
  open: string | null // style whose details show
  tailor: boolean // the chat refines the quick draft
}
export const mimicState = slice<MimicState>({ own: [], job: null, applying: null, checking: null, check: null, comparing: false, open: null, tailor: true })
const set = (patch: Partial<MimicState>): void => mimicState.set((s) => ({ ...s, ...patch }))
const setJob = (patch: Partial<LearnJob>): void => mimicState.set((s) => (s.job ? { ...s, job: { ...s.job, ...patch } } : s))

export const styles = (): MimicStyle[] => [...mimicState.get().own, ...MIMIC_PRESETS]
export function findStyle(id: string): MimicStyle {
  const s = styles().find((x) => x.id === id)
  if (!s) throw new Error(`No style "${id}". Styles: ${styles().map((x) => x.id).join(', ')}.`)
  return s
}

// ---------- fonts and sounds ----------

const kits = new Map<string, Promise<MimicKit>>()
export const kitOf = (id: string): Promise<MimicKit> => {
  let k = kits.get(id)
  if (!k) {
    k = window.api.mimicKit(id)
    kits.set(id, k)
    k.catch(() => kits.delete(id))
  }
  return k
}
const extraFonts: string[] = []

let loaded: Promise<void> | null = null
/** Saved styles, and the fonts that styles find on this computer. */
export function loadMimic(): Promise<void> {
  loaded ??= (async () => {
    set({ own: await window.api.mimicStyles() })
    for (const s of MIMIC_PRESETS) {
      const { font } = await kitOf(s.id)
      if (!font) continue
      try {
        // the page may not load fonts by address, but it may read the file
        const bytes = await (await fetch(mediaUrl(font))).arrayBuffer()
        document.fonts.add(await new FontFace(s.captions.font, bytes, { weight: String(s.captions.weight) }).load())
        extraFonts.push(s.captions.font)
      } catch (e) {
        console.warn('font not usable', font, e)
      }
    }
  })()
  loaded.catch(() => (loaded = null))
  return loaded
}

const ink = document.createElement('canvas').getContext('2d')!
/** Height of a capital, and where its middle is above the middle of the line; shares of the font size. */
function capitals(font: string, weight: number): { height: number; rise: number } {
  ink.font = `${weight} 1000px "${font}", sans-serif`
  ink.letterSpacing = '0px'
  ink.textBaseline = 'middle'
  const m = ink.measureText('H')
  return { height: (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) / 1000, rise: (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2000 }
}
/** Width of the ink of a text at a font size of 1000. */
function inkWidth(text: string, font: string, weight: number): number {
  ink.font = `${weight} 1000px "${font}", sans-serif`
  ink.letterSpacing = '0px'
  const m = ink.measureText(text)
  return m.actualBoundingBoxLeft + m.actualBoundingBoxRight
}
/** Middle of the capitals above the middle of the text line, in px. */
export const riseOf = ({ captions: c }: MimicStyle): number => capitals(c.font, c.weight).rise * c.size

/** The style with a font this computer has. */
export async function withFont(s: MimicStyle): Promise<MimicStyle> {
  await loadMimic()
  const c = s.captions
  const known = [...FONT_FAMILIES, ...extraFonts]
  // a font that may not be shipped and was not found: the closest free one, at the same letter height
  const style = known.includes(c.font) || document.fonts.check(`${c.weight} 20px "${c.font}"`) ? s : { ...s, captions: { ...c, font: 'Montserrat', weight: 800, size: ops.round((c.size * 0.787) / 0.7, 1), spacing: 0 } }
  await document.fonts.load(`${style.captions.weight} 40px "${style.captions.font}"`, 'ABC').catch(() => undefined)
  return style
}

const FONT_GUESSES: [string, number][] = [['Bebas Neue', 400], ['Anton', 400], ['Impact', 400], ['Montserrat', 800], ['Montserrat', 900], ['Poppins', 800], ['Poppins', 900], ['Arial', 700], ['Segoe UI', 700], ['LEMON MILK', 700]]

interface FontGuess {
  font: string
  weight: number
  spacing: number // share of the font size
  fits: number // captions that are as wide as something said at that moment
  of: number
}
/** Which fonts give the measured captions their width, best first. Captions vote, because a transcript has misheard words. */
async function guessFonts(m: Measured, spoken: TranscriptWord[]): Promise<FontGuess[]> {
  const c = m.captions
  if (!c) return []
  const list = FONT_GUESSES.filter(([f]) => f !== 'LEMON MILK' || extraFonts.includes(f))
  await Promise.all(list.map(([f, w]) => document.fonts.load(`${w} 40px "${f}"`, 'ABC').catch(() => undefined)))
  const said = spoken.map((w) => ({ start: w.start, text: w.text.toUpperCase().replace(/[^\p{L}\p{N}'-]/gu, '') })).filter((w) => w.text)
  const shown = c.shown.flatMap((s) => {
    if (s.end - s.start < 0.12 || Math.abs(s.letters / c.letters - 1) > 0.12) return []
    const lines = s.grows.length > 0 || s.count > 9 // several words stand next to each other
    const near = said.filter((w) => w.start > s.start - 0.35 && w.start < s.end + (lines ? 0 : 0.2))
    const texts = near.flatMap((_, i) => (lines ? [1, 2, 3, 4] : [1]).filter((n) => i + n <= near.length).map((n) => near.slice(i, i + n).map((w) => w.text).join(' ')))
    return texts.length ? [{ ratio: (s.width * m.width) / (c.letters * m.height), texts: [...new Set(texts)] }] : []
  })
  if (shown.length < 4) return []
  return list
    .map(([font, weight]) => {
      const { height } = capitals(font, weight)
      // the transcript does not have every ! and ? that is on screen
      const could = shown.map(({ ratio, texts }) => ({ ratio, sizes: texts.flatMap((t) => ['', '!', '?'].map((end) => ({ gaps: (t + end).length - 1, wide: inkWidth(t + end, font, weight) / 1000 / height }))) }))
      let best = { font, weight, spacing: 0, fits: 0, of: shown.length, score: -1 }
      for (let k = -10; k <= 20; k++) {
        const off = could.map(({ ratio, sizes }) => Math.min(...sizes.map((x) => Math.abs(Math.log((x.wide + (k / 100) * x.gaps) / ratio)))) / 0.025).filter((v) => v < 1)
        const score = off.reduce((n, v) => n + 1 - v * v, 0) - Math.abs(k) / 10
        if (score > best.score) best = { ...best, spacing: ops.round((k / 100) * height, 3), fits: off.length, score }
      }
      return best
    })
    .sort((x, y) => y.score - x.score)
}

// ---------- learning ----------

const LONGEST = 180
const SPEECH = 'Listening to the speech'
const FACES = 'Finding the faces'
const MEASURED = 0.6 // progress of a job when the measuring is done
interface Learned {
  measured: Measured
  words: TranscriptWord[]
}
const learned = new Map<string, Learned>()
const words = (t: { segments: { words: TranscriptWord[] }[] } | null): TranscriptWord[] => (t?.segments ?? []).flatMap((s) => s.words)
let run = 0 // the learning that counts; an older one was stopped

const fileName = (path: string): string => (path.split(/[\\/]/).pop() ?? path).replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{10}-/, '')
/** "speed-wedding_final" reads better as "Speed wedding final". */
const styleName = (path: string): string => {
  const n = fileName(path).replace(/[-_.]+/g, ' ').trim().slice(0, 40)
  return n ? n[0].toUpperCase() + n.slice(1) : 'New style'
}

/** What was measured in the video of a style, after a restart once more. Null when that video is gone. */
async function learnedFrom(style: MimicStyle): Promise<Learned | null> {
  let known = learned.get(style.id) ?? null
  if (!known && style.source)
    try {
      const measured = await window.api.mimicMeasure(style.source)
      known = { measured, words: measured.sound ? await window.api.transcribe(style.source).then(words, () => []) : [] }
      learned.set(style.id, known)
    } catch (e) {
      console.warn('no longer there', style.source, e)
    }
  return known
}

/** Measure a finished video, save its numbers as a style, and let Claude refine it. Errors end up in the job. */
export const learnFrom = (source: string): Promise<void> => learn({ name: fileName(source), path: source })
/** Repeat what failed; numbers that were measured are kept. */
export async function tryAgain(): Promise<void> {
  const { job } = mimicState.get()
  if (job?.error) await learn(job)
}

async function learn(what: Pick<LearnJob, 'name' | 'path' | 'poster' | 'styleId'>): Promise<void> {
  const { job } = mimicState.get()
  if (job && !job.error) throw new Error('Cutwise is still studying another video.')
  const mine = ++run
  const alive = (): boolean => mine === run
  let id = what.styleId
  claudeError = ''
  set({ job: { name: what.name, path: what.path, poster: what.poster, styleId: id, status: 'Opening the video', progress: 0, claude: false } })
  try {
    await loadMimic()
    if (!id) {
      const [file] = await window.api.importSources([what.path])
      if (!alive()) return
      if (!file.path || !file.probe) throw new Error(file.error ?? 'The video could not be opened.')
      const { path, probe } = file
      if (probe.kind !== 'video') throw new Error('Pick a video. A style is learned from moving pictures.')
      if (probe.duration > LONGEST) throw new Error(`Pick a finished video of up to ${LONGEST / 60} minutes. This one is ${Math.round(probe.duration / 60)} minutes long.`)
      setJob({ path, name: styleName(path) })
      void window.api.mimicFrames(path, [Math.min(1, probe.duration / 3)], 270).then(([poster]) => alive() && setJob({ poster }), () => undefined)
      const deaf = (e: unknown): TranscriptWord[] => {
        if (alive()) toast(`The style is learned without the speech. ${errText(e)}`, 'error')
        return []
      }
      const speech = probe.hasAudio ? window.api.transcribe(path).then(words, deaf) : []
      const measured = await window.api.mimicMeasure(path)
      if (!alive()) return
      setJob({ status: SPEECH, progress: MEASURED })
      const spoken = await speech
      if (!alive()) return
      id = (await firstDraft(path, file.proxyPath ?? undefined, measured, spoken)).id
      if (!alive()) return
    }
    setJob({ styleId: id, status: 'Claude is looking at the edit', progress: 0.62, claude: true })
    await window.api.mimicClaude(await studyMessage(findStyle(id), learned.get(id)!))
    if (!alive()) return
    if (claudeError) throw new Error(claudeError)
    const done = id
    mimicState.set((s) => ({ ...s, job: null, open: s.open ?? done })) // a style that is being looked at stays
    toast(`The style “${findStyle(id).name}” is ready`)
  } catch (e) {
    if (alive()) setJob({ claude: false, error: id ? `Claude could not finish. The style is saved with the measured numbers. ${errText(e)}` : errText(e) })
  }
}

export function stopLearning(): void {
  const { job } = mimicState.get()
  run++
  if (job) window.api.mimicCancel(job.path, true)
  set({ job: null })
}

/** The style as far as the numbers tell it, in the font that gives its captions their width. */
async function draftOf({ measured, words: spoken }: Learned, o: { id: string; name: string; source?: string }): Promise<MimicStyle> {
  const [font] = await guessFonts(measured, spoken)
  const style = styleFrom(measured, spoken, { ...o, font: font?.font, weight: font?.weight, capital: (f, w) => capitals(f, w).height })
  if (font) style.captions.spacing = Math.round(font.spacing * style.captions.size)
  return style
}

async function firstDraft(path: string, playable: string | undefined, measured: Measured, spoken: TranscriptWord[]): Promise<MimicStyle> {
  const name = styleName(path)
  const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'style'}-${uid('s').slice(2)}`
  learned.set(id, { measured, words: spoken })
  const style: MimicStyle = { ...(await draftOf(learned.get(id)!, { id, name, source: path })), playable }
  // the picture of the style: a colored caption at rest, not too early
  const shown = measured.captions?.shown.filter((c) => c.end - c.start > 0.2) ?? []
  const best = shown.find((c) => c.start > 0.8 && c.width > 0.2 && c.color === style.captions.color) ?? shown[0]
  ;[style.poster] = await window.api.mimicFrames(path, [best ? best.end - 0.04 : Math.min(1, measured.duration / 3)], 360)
  style.about = [{ word: 'One word at a time', build: 'Lines that build up word by word', phrase: 'Whole lines', none: 'No captions' }[style.captions.mode], `${Math.round((measured.shots.length / measured.duration) * 60)} cuts and zooms a minute`, measured.flashes.length ? `${measured.flashes.length} flashes` : 'no flashes'].join(', ') + '.'
  await store(style)
  return style
}

async function store(style: MimicStyle): Promise<void> {
  await window.api.mimicSave(style)
  mimicState.set((s) => ({ ...s, own: [style, ...s.own.filter((x) => x.id !== style.id)] }))
}

export async function deleteStyle(id: string): Promise<void> {
  if (mimicState.get().job?.styleId === id) stopLearning()
  await window.api.mimicDelete(id)
  mimicState.set((s) => ({ ...s, own: s.own.filter((x) => x.id !== id), open: s.open === id ? null : s.open }))
}
export async function renameStyle(id: string, name: string): Promise<void> {
  const s = findStyle(id)
  if (name.trim() && name.trim() !== s.name) await store({ ...s, name: name.trim() })
}

const f2 = (v: number): string => v.toFixed(2)
const captionList = (m: Measured): string => `Captions (start-end, color, width of the frame): ${m.captions?.shown.map((c) => `${f2(c.start)}-${f2(c.end)} ${c.color} ${Math.round(c.width * 100)}%`).join('; ')}`
async function studyMessage(style: MimicStyle, { measured: m, words: spoken }: Learned): Promise<string> {
  const fonts = await guessFonts(m, spoken)
  const { poster: _p, notes: _n, about: _a, target: _t, ...numbers } = style
  return [
    `Study this video and finish the style "${style.id}".`,
    `File: ${style.source}`,
    `${f2(m.duration)} s, ${m.width}x${m.height}, ${Math.round(m.fps)} fps.${m.sound ? ` ${m.sound.lufs} LUFS; between the words the sound falls by ${-m.sound.gaps} dB, so ${m.sound.gaps > -14 ? 'there is music or noise under the voice' : 'there is little under the voice'}.` : ' No sound.'}`,
    `Shots (start-end, punch = zoom in the first moments, 1 = none, drift = share per second):\n${m.shots.map((s) => `${f2(s.start)}-${f2(s.end)} ${s.punch} ${s.drift}`).join('\n')}`,
    `Flashes: ${m.flashes.map((f) => `${f2(f.t)} ${f.color} (peak +${f2(f.peak)}, gone +${f2(f.gone)}, red/green/blue x${f.gain.join('/')})`).join('; ') || 'none'}`,
    m.captions ? `${captionList(m)}. They stand at ${f2(m.captions.y)} of the height.` : 'Captions: none found. If there are some, call mimic_save with rows.',
    `Fonts to choose from: ${[...FONT_FAMILIES.filter((f) => f !== 'Segoe UI Emoji'), ...extraFonts].join(', ')} (weights: Montserrat 400-900, Poppins 600-900, the others one).${fonts.length ? ` By the width of the words alone the closest are ${fonts.slice(0, 3).map((f) => `${f.font} ${f.weight} (${f.fits} of ${f.of} captions fit, spacing ${Math.round(f.spacing * style.captions.size)} px)`).join(', ')}.` : ''}`,
    `Spoken: ${spoken.map((w) => `${w.text}@${f2(w.start)}`).join(' ') || 'nothing'}`,
    `The style so far, from the numbers alone:\n${JSON.stringify(numbers)}`
  ].join('\n\n')
}

let claudeError = ''
const STEPS: Record<string, string> = { mimic_frames: 'Claude is looking at frames', mimic_measure: 'Claude is measuring again', mimic_save: 'Claude is comparing the captions' }
/** Progress of the measuring and of Claude, shown in the panel. Returns an unsubscribe function. */
export function installMimicEvents(): () => void {
  const off = [
    window.api.onMimicProgress((p) => {
      const { job, applying } = mimicState.get()
      if (job && !job.claude && p.path === job.path) setJob({ status: p.status, progress: 0.04 + p.progress * (MEASURED - 0.04) })
      // the previews of the tiles look for faces too, maybe while the speech is still being recognized
      else if (applying?.startsWith(FACES)) set({ applying: `${FACES} ${Math.round(p.progress * 100)}%` })
    }),
    // the speech model is downloaded the first time, which outlasts the measuring
    window.api.onTranscribeProgress((p) => {
      const { job, applying } = mimicState.get()
      if (p.progress === 1) return
      const status = `${p.status.startsWith('Loading') ? p.status : SPEECH}${p.progress ? ` ${Math.round(p.progress * 100)}%` : ''}`
      if (job && !job.claude && p.path === job.path) {
        if (job.progress === MEASURED) setJob({ status })
      } else if (applying && /^(Listening|Loading)/.test(applying)) set({ applying: status })
    }),
    window.api.onMimicEvent((e: AgentEvent) => {
      const job = mimicState.get().job
      if (!job?.claude) return
      const more = Math.min(0.97, job.progress + (1 - job.progress) * 0.12)
      // a call is announced twice: when it starts, and with its input
      if (e.kind === 'tool' && e.status === 'running') setJob({ status: STEPS[e.name] ?? 'Claude is working', ...(e.input ? { progress: more } : {}) })
      else if (e.kind === 'error') claudeError = e.message
    })
  ]
  return () => off.forEach((f) => f())
}

// ---------- pictures for Claude ----------

const picture = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('A frame could not be shown.'))
    img.src = src
  })
interface Cell {
  label: string
  image: CanvasImageSource & { width: number; height: number }
}
/** Pictures of one size as a labeled sheet, `cols` in a row. */
function sheet(cells: Cell[], cols: number): ToolContent {
  const { width: w, height: h } = cells[0].image
  const c = document.createElement('canvas')
  const rows = Math.ceil(cells.length / cols)
  c.width = cols * w + (cols - 1) * 6
  c.height = rows * (h + 20) + (rows - 1) * 6
  const g = c.getContext('2d')!
  g.fillStyle = '#111'
  g.fillRect(0, 0, c.width, c.height)
  g.font = '600 13px "Segoe UI", sans-serif'
  g.textBaseline = 'middle'
  cells.forEach(({ label, image }, i) => {
    const x = (i % cols) * (w + 6)
    const y = Math.floor(i / cols) * (h + 26)
    g.fillStyle = '#e7e9ef'
    g.fillText(label, x + 3, y + 10, w - 6)
    g.drawImage(image, x, y + 20)
  })
  return { type: 'image', data: c.toDataURL('image/jpeg', 0.88).split(',')[1], mimeType: 'image/jpeg' }
}

/** One caption of the style at rest, drawn by the real compositor over a soft picture. */
function captionPicture(style: MimicStyle, text: string, color: string, behind: HTMLImageElement, rows: [number, number], width: number): HTMLCanvasElement {
  const { width: W, height: H } = style.canvas
  const p: Project = { ...newProject(), ...style.canvas, clips: [], background: 'transparent' }
  const { mode } = style.captions
  const parts = mode === 'word' ? [text] : text.split(/\s+/)
  const clip = ops.addGenericClip(p, 'captions', { captions: { segments: [{ start: 0, end: 5, text, words: parts.map((t) => ({ start: 0, end: 5, text: t, color })) }], preset: '', mode: mode === 'none' ? 'word' : mode, style: defaultTextStyle(captionStyle(style)), highlightColor: color, pop: [] } }, { start: 0, duration: 5 })
  clip.transform.y = style.captions.y + riseOf(style) / H
  const full = document.createElement('canvas')
  const k = width / W
  full.width = width
  full.height = Math.round(H * k)
  const g = full.getContext('2d')!
  renderFrame(g, p, 4, { scale: k, media: () => null, projectDuration: 5 })
  const out = document.createElement('canvas')
  out.width = behind.width
  out.height = behind.height
  const o = out.getContext('2d')!
  // the scene without its own caption: the edges of the strip, stretched
  o.filter = 'blur(24px)'
  for (const [from, to] of [[0, -20], [behind.height - 4, out.height / 2]]) o.drawImage(behind, 0, from, behind.width, 4, -20, to, out.width + 40, out.height / 2 + 20)
  o.filter = 'none'
  o.drawImage(full, 0, rows[0] * full.height, width, (rows[1] - rows[0]) * full.height, 0, 0, out.width, out.height)
  return out
}

async function compareCaptions(style: MimicStyle, m: Measured, samples: { t: number; text: string }[]): Promise<ToolContent[]> {
  const c = m.captions
  if (!c || !samples.length || !style.source || style.captions.mode === 'none') return []
  const y = Math.max(0.1, c.y)
  const rows: [number, number] = [Math.max(0, y - c.letters * 1.7), Math.min(1, y + c.letters * 1.7)]
  const theirs = await Promise.all((await window.api.mimicFrames(style.source, samples.map((s) => s.t), 540, rows)).map(picture))
  const { width: W, height: H } = style.canvas
  const { font, weight, size, spacing } = style.captions
  const cells: Cell[] = []
  const lines: string[] = []
  samples.forEach((s, i) => {
    const near = c.shown.reduce((a, b) => (Math.abs((b.start + b.end) / 2 - s.t) < Math.abs((a.start + a.end) / 2 - s.t) ? b : a))
    const text = style.captions.upper ? s.text.toUpperCase() : s.text
    const line = text.split('\n').reduce((a, b) => (b.length > a.length ? b : a))
    const wide = (inkWidth(line, font, weight) * size) / 1000 + spacing * (line.length - 1)
    lines.push(`"${s.text}": the video ${Math.round(near.width * W)} x ${Math.round(near.letters * H)} px in ${near.color}, the style ${Math.round(Math.min(wide, style.captions.width * W))} x ${Math.round(capitals(font, weight).height * size)} px`)
    cells.push({ label: `the video at ${f2(s.t)} s`, image: theirs[i] }, { label: `the style: ${font} ${weight}, ${size} px`, image: captionPicture(style, s.text, near.color, theirs[i], rows, 540) })
  })
  return [{ type: 'text', text: `Letters, width x height of capitals:\n${lines.join('\n')}` }, sheet(cells, 2)]
}

// ---------- applying ----------

export interface ApplyRequest extends Partial<Omit<MimicEdit, 'style'>> {
  style: string
}

/** The footage a style goes on: what the last mimic used, else the longest video on the main track, else the only video. */
export function footage(p: Project): Asset | null {
  const videos = p.assets.filter((a) => a.kind === 'video')
  const last = videos.find((a) => a.id === p.mimic?.edit.assetId && p.clips.some((c) => c.assetId === a.id))
  if (last) return last
  const main = ops.mainTrack(p).id
  const used = new Map<string, number>()
  for (const c of p.clips) if (c.trackId === main && c.type === 'video' && c.assetId) used.set(c.assetId, (used.get(c.assetId) ?? 0) + c.duration)
  const [longest] = [...used].sort((a, b) => b[1] - a[1])
  return videos.find((a) => a.id === longest?.[0]) ?? (videos.length === 1 ? videos[0] : null)
}

const merge = (parts: [number, number][]): [number, number][] => {
  const out: [number, number][] = []
  for (const [a, b] of parts.sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1]
    if (last && a <= last[1] + 0.5) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out.map(([a, b]) => [ops.round(a), ops.round(b)])
}

/** Put a style on footage. Lists that are not given are drafted, or kept from the last time unless a `fresh` draft is wanted. */
export async function applyStyle(req: ApplyRequest, fresh = false): Promise<{ edit: MimicEdit; lost: string[]; seen: Record<string, Studied> }> {
  if (mimicState.get().applying) throw new Error('A style is being applied. Wait for it to finish.')
  set({ applying: SPEECH })
  try {
    const style = await withFont(findStyle(req.style))
    const p0 = projectState.get()
    const asset = req.assetId ? ops.getAsset(p0, req.assetId) : footage(p0)
    if (!asset) throw new Error('Put the video you want to edit on the timeline first.')
    if (asset.kind !== 'video') throw new Error(`${asset.name} is not a video.`)
    const goes = replacedBy(p0, [asset.id, ...(req.shots ?? []).flatMap((s) => s.assetId ?? [])], p0.mimic?.clips ?? [])
    const main = ops.mainTrack(p0)
    const held = p0.tracks.find((t) => t.locked && (t === main || p0.clips.some((c) => c.trackId === t.id && goes(c))))
    if (held) throw new Error(`Unlock the track “${held.name}” first. The style replaces what is on it.`)
    const study = (id: string, parts: [number, number][]): Promise<Studied> => {
      const a = ops.getAsset(p0, id)
      return window.api.mimicStudy(a.path, merge(parts.map(([x, y]) => [Math.max(0, x - 0.2), Math.min(a.duration, y + 0.2)])))
    }
    const last = p0.mimic?.edit
    const kept = !fresh && last && last.style === style.id && last.assetId === asset.id ? last : null
    const { style: _s, assetId: _a, ...given } = req
    let edit: MimicEdit
    let whole: Studied | null = null // covers all shots of a draft
    if (kept || req.shots) {
      edit = { shots: [], words: [], flashes: [], ...structuredClone(kept ?? {}), ...structuredClone(given), style: style.id, assetId: asset.id }
      const bad = edit.shots.findIndex((s) => !(s.out - s.in >= 0.05) || s.in < 0 || s.out > ops.getAsset(p0, s.assetId ?? asset.id).duration + 0.05)
      if (bad >= 0) throw new Error(`shots[${bad}]: in and out must lie inside the footage, in before out.`)
    } else {
      const spoken = asset.hasAudio ? words(await ensureTranscript(asset)) : []
      const part = bestPart(spoken, style)
      set({ applying: FACES })
      whole = await study(asset.id, [part.length ? [part[0].start, part[part.length - 1].end + 0.5] : [0, Math.min(asset.duration, style.length[1])]])
      edit = { ...draftEdit(style, asset.id, asset.duration, snapWords(part, whole.voice)), ...structuredClone(given) }
    }
    const known = new Set(style.flashes.map((f) => f.name))
    const odd = edit.flashes.find((f) => !known.has(f.color))
    if (odd) throw new Error(`This style has no flash "${odd.color}". It has: ${[...known].join(', ') || 'none'}.`)

    set({ applying: FACES })
    const assets: Record<string, Asset> = {}
    const seen: Record<string, Studied> = {}
    const volume: Record<string, number> = {}
    for (const id of new Set(edit.shots.map((s) => s.assetId ?? asset.id))) {
      const shots = edit.shots.filter((s) => (s.assetId ?? asset.id) === id)
      assets[id] = ops.getAsset(p0, id)
      seen[id] = whole ?? (await study(id, shots.map((s) => [s.in, s.out])))
      volume[id] = volumeFor(shots, seen[id], style.sound.lufs)
    }
    frameShots(edit, style, assets, seen)

    set({ applying: 'Placing the clips' })
    const kit = await kitOf(style.id)
    const wanted = new Set(edit.flashes.map((f) => (f.sound === undefined ? style.flashes.find((x) => x.name === f.color)!.sound : f.sound)).filter((n): n is string => !!n))
    const unknown = [...wanted].find((n) => !kit.sounds[n])
    if (unknown) throw new Error(`No sound "${unknown}". Sounds: ${Object.keys(kit.sounds).join(', ')}.`)
    const files = await window.api.importSources([...wanted].map((n) => kit.sounds[n].path))
    const added: Asset[] = []
    const sounds: Record<string, { asset: Asset; volume: number }> = {}
    ;[...wanted].forEach((n, i) => {
      const { path, probe } = files[i]
      if (!path || !probe) return
      const have = [...p0.assets, ...added].find((a) => a.path === path)
      const a: Asset = have ?? { id: uid('a'), name: n.replace(/_/g, ' '), path, proxyPath: files[i].proxyPath, kind: 'audio', duration: probe.duration, width: 0, height: 0, fps: 0, hasAudio: true }
      if (!have) added.push(a)
      sounds[n] = { asset: a, volume: 10 ** ((style.sound.lufs + kit.sounds[n].level) / 20) }
    })
    if (edit.music) {
      const m = (assets[edit.music.assetId] = ops.getAsset(p0, edit.music.assetId))
      const length = edit.shots.reduce((n, s) => n + s.out - s.in, 0)
      const loud = await window.api.mimicLoudness(m.path, edit.music.from ?? 0, length)
      volume[m.id] = loud === null ? 0.2 : 10 ** ((style.sound.lufs + (edit.music.db ?? style.sound.music ?? -12) - loud) / 20)
    }
    let lost: string[] = []
    commit((p) => {
      // this took a while, and the project may have changed: by undo, for example
      const has = (a: Asset): boolean => p.assets.some((x) => x.id === a.id)
      const gone = Object.values(assets).find((a) => !has(a))
      if (gone) throw new Error(`“${gone.name}” is no longer in the project.`)
      for (const { asset: a } of Object.values(sounds)) if (!has(a)) p.assets.push(structuredClone(a))
      const placed = placeEdit(p, style, edit, { assets, seen, sounds, volume, rise: riseOf(style) }, p.mimic?.clips ?? [])
      p.mimic = { edit, clips: placed.ids }
      lost = placed.lost
    })
    seek(0)
    return { edit, lost, seen }
  } finally {
    set({ applying: null })
  }
}

// ---------- checking ----------

/** Render the edit small, measure it like a finished video, and hold it against the style. */
export async function checkEdit(): Promise<{ check: CheckResult; mine: Measured; style: MimicStyle }> {
  const p = projectState.get()
  if (!p.mimic) throw new Error('There is nothing to compare yet. Use a style on your video first.')
  if (mimicState.get().checking !== null) throw new Error('This edit is being compared already. Wait for it to finish.')
  if (exportRunning()) throw new Error('An export is running. Compare when it has finished.')
  const style = findStyle(p.mimic.edit.style)
  let file = ''
  set({ checking: 0 })
  const off = window.api.onMimicProgress((m) => m.path === file && set({ checking: 0.7 + m.progress * 0.3 }))
  try {
    const width = Math.round(p.width * Math.min(1, 540 / Math.min(p.width, p.height)))
    stopCheck = cancelExport
    const outPath = await window.api.mimicCheckPath(mimicState.get().check?.file) // the last one may be on screen
    file = await exportVideo({ outPath, replace: true, crf: 12, width, report: (j) => j.status === 'running' && set({ checking: j.progress * 0.7 }) })
    stopCheck = () => window.api.mimicCancel(file)
    const mine = await window.api.mimicMeasure(file)
    const check = { styleId: style.id, file, at: Date.now(), project: p, rows: compareStyle(style, mine) }
    set({ check })
    return { check, mine, style }
  } finally {
    off()
    set({ checking: null })
  }
}

let stopCheck = (): void => {}
export const stopChecking = (): void => stopCheck()

/** The same kinds of moments in both videos, the reference above. */
async function compareMoments(style: MimicStyle, file: string, mine: Measured): Promise<ToolContent[]> {
  const from = style.source ?? (await kitOf(style.id)).example
  const theirs = from ? await window.api.mimicMeasure(from).catch(() => null) : null
  const moments = (m: Measured): Record<string, number | undefined> => {
    const cap = m.captions?.shown.find((c) => c.end - c.start > 0.2 && c.start > 0.3)
    const at = (color: string): number | undefined => m.flashes.filter((f) => f.color === color && f.t > 0.3).sort((a, b) => Math.max(...b.gain) - Math.max(...a.gain)).map((f) => f.t + f.peak)[0]
    return {
      opening: 0.12,
      caption: cap ? cap.end - 0.04 : undefined,
      'punch in': m.shots.find((s) => s.punch > 1.08 && s.start > 0.3)?.start,
      'punch out': m.shots.find((s) => s.punch < 0.92 && s.start > 0.3)?.start,
      ...Object.fromEntries(style.flashes.map((f) => [`${f.name} flash`, at(f.name)])),
      ending: m.duration - 0.15
    }
  }
  const b = moments(mine)
  const a = theirs ? moments(theirs) : {}
  const names = Object.keys(b).filter((k) => b[k] !== undefined && (!theirs || a[k] !== undefined)).slice(0, 8)
  const get = async (path: string, m: Record<string, number | undefined>, who: string): Promise<Cell[]> => (await Promise.all((await window.api.mimicFrames(path, names.map((n) => m[n]!), 200)).map(picture))).map((image, i) => ({ label: `${who}: ${names[i]} ${f2(m[names[i]]!)} s`, image }))
  const cells = [...(from && theirs ? await get(from, a, 'style') : []), ...(await get(file, b, 'yours'))]
  const high = Math.max(...cells.map((c) => c.image.height))
  return [sheet(cells.map((c) => (c.image.height === high ? c : { ...c, image: pad(c.image, high) })), names.length)]
}
function pad(image: Cell['image'], height: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = image.width
  c.height = height
  c.getContext('2d')!.drawImage(image, 0, (height - image.height) / 2)
  return c
}

// ---------- MCP tools ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type A = Record<string, any>
const text = (t: string): ToolContent[] => [{ type: 'text', text: t }]
const range = (a: A): [number, number] | undefined => {
  if (!a.rows) return undefined
  if (a.rows.length !== 2 || a.rows[0] < 0 || a.rows[1] > 1 || a.rows[1] - a.rows[0] < 0.01) throw new Error('rows must be [top, bottom], both 0..1, top first.')
  return a.rows
}

export const MIMIC_HANDLERS: Record<string, (a: A) => Promise<ToolContent[]>> = {
  mimic_styles: async (a) => {
    await loadMimic()
    if (!a.id) return text(styles().map((s) => `${s.id} — ${s.name}: ${s.about}`).join('\n'))
    const { poster: _p, ...s } = findStyle(a.id)
    const kit = await kitOf(s.id)
    return text(`${JSON.stringify(s)}\nSounds for flashes: ${Object.keys(kit.sounds).join(', ')}.${kit.music ? `\nMusic that suits it: ${kit.music} (import_media, then music in mimic_apply).` : ''}`)
  },

  mimic_measure: async (a) => text(JSON.stringify(await window.api.mimicMeasure(a.path, range(a)))),

  mimic_frames: async (a) => {
    if (!a.times.length) throw new Error('times needs at least one second.')
    const width = Math.min(1080, Math.max(120, Math.round(a.width ?? 270)))
    const images = await Promise.all((await window.api.mimicFrames(a.path, a.times, width, range(a))).map(picture))
    const { width: w, height: h } = images[0]
    // rows of a sheet about as wide as high, at most 1600 px
    const cols = Math.max(1, Math.min(images.length, Math.floor(1600 / w), Math.ceil(Math.sqrt((images.length * h) / w))))
    return [sheet(images.map((image, i) => ({ label: `${Number(a.times[i]).toFixed(3)} s`, image })), cols)]
  },

  mimic_save: async (a) => {
    await loadMimic()
    let old = findStyle(a.id)
    if (old.builtin) throw new Error('The styles that come with Cutwise cannot be changed.')
    let known = await learnedFrom(old)
    const rows = range(a)
    if (rows) {
      if (!known) throw new Error('The video of this style is gone, so its captions cannot be measured.')
      const measured = await window.api.mimicMeasure(old.source!, rows)
      if (!measured.captions) throw new Error('Nothing between these rows looks like captions.')
      known = { ...known, measured }
      const { captions, target } = await draftOf(known, old)
      old = { ...old, captions, target }
    }
    const next = changeStyle(old, a.changes ?? {})
    const c = next.captions
    await document.fonts.load(`${c.weight} 40px "${c.font}"`, 'ABC').catch(() => undefined)
    const fonts = [...FONT_FAMILIES, ...extraFonts]
    if (!fonts.includes(c.font)) throw new Error(`captions.font must be one of: ${fonts.join(', ')}.`)
    // the letters keep their measured height in another font
    if ((c.font !== old.captions.font || c.weight !== old.captions.weight) && a.changes?.captions?.size === undefined) {
      c.size = ops.round((old.captions.size * capitals(old.captions.font, old.captions.weight).height) / capitals(c.font, c.weight).height, 1)
    }
    await store(next)
    if (rows) learned.set(a.id, known!)
    const now = rows ? `${captionList(known!.measured)}\nThe captions of the style now: ${JSON.stringify(c)}` : `Caption size ${c.size} px.`
    return [...text(`Saved ${next.id}. ${now}`), ...(known ? await compareCaptions(next, known.measured, a.samples ?? []) : [])]
  },

  mimic_apply: async (a) => {
    const { edit, lost, seen } = await applyStyle(a as ApplyRequest)
    const faces = edit.shots.map((s, i) => {
      const at = seen[s.assetId ?? edit.assetId]?.faces.filter((f) => f.t >= s.in && f.t < s.out)
      const mid = at?.[at.length >> 1]
      return `${i + 1}: ${mid?.faces.slice(0, 4).map((f) => `(${f[0]}, ${f[1]}, w ${f[2]})`).join(' ') || 'none'}`
    })
    return text(
      [
        `Applied ${edit.style}. ${edit.shots.length} shots, ${edit.words.length} captions, ${edit.flashes.length} flashes, ${f2(ops.projectDuration(projectState.get()))} s.`,
        lost.length ? `Not on the timeline because no shot shows that moment: ${lost.join('; ')}.` : '',
        `Edit list (send back only the lists you correct):\n${JSON.stringify(edit)}`,
        `Faces in the middle of each shot (x, y, width): ${faces.join('; ')}`,
        'Now look with snapshot, correct framing, speakers, spelling and flashes, then run mimic_check.'
      ].filter(Boolean).join('\n\n')
    )
  },

  mimic_check: async () => {
    const { check, mine, style } = await checkEdit()
    const line = (r: CompareRow): string => `${r.ok ? 'ok  ' : 'LOOK'} ${r.name}: ${r.got ?? 'none'}${r.unit && ` ${r.unit}`} (style ${r.want[0]} to ${r.want[1]})`
    return [...text(`${check.rows.filter((r) => r.ok).length} of ${check.rows.length} numbers are in the range of ${style.name}.\n${check.rows.map(line).join('\n')}`), ...(await compareMoments(style, check.file, mine))]
  }
}

/** What the panel asks the chat to do after the draft is on the timeline. */
export const tailorMessage = (style: MimicStyle): string =>
  `I put the style "${style.name}" (${style.id}) on my video with a quick draft. Tailor it: read mimic_styles for "${style.id}", check the transcript, pick the strongest moment and a hook, fix framing, layouts, speakers, spelling and flashes with mimic_apply, look at it with snapshot, then run mimic_check and correct what is out of range.`
export const fixMessage = (style: MimicStyle): string =>
  `Compare my edit with the style "${style.name}" (${style.id}): run mimic_check, correct what is out of range with mimic_apply, and check again. Keep what already fits.`
