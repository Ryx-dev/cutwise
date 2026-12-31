// Runs MCP tool calls inside the editor window. Each editing tool is one undo step and `batch`
// merges its operations into one. Results are compact text so agents spend few tokens.
import type { AnimationType, Asset, CaptionMode, CaptionSegment, ChromaKey, Clip, Crop, Keyframe, Project, Range, ToolContent, ToolResult, Transcript, TranscriptSegment } from '../../../shared/types.ts'
import { TOOLS } from '../../../shared/tools.ts'
import { validateArgs } from '../../../shared/validate.ts'
import * as ops from '../../../shared/ops.ts'
import { clamp } from '../../../shared/anim.ts'
import { CAPTION_PRESETS, LOOKS, RESOLUTION_PRESETS, SHAPE_NAMES, TEXT_PRESETS, TRANSITION_TYPES, defaultTextStyle } from '../../../shared/defaults.ts'
import { COMPONENTS, componentCatalog, componentDefaults } from '../engine/components.ts'
import { beginGesture, commit, endGesture, errText, flash, projectState, redo, seek, setBusy, setUi, timeState, toast, transcripts, uiState, undo } from '../store.ts'
import { importSources, shapeFor } from '../actions.ts'
import { renderStill } from '../engine/snapshot.ts'
import { exportRunning, exportVideo } from '../engine/exporter.ts'
import { pause, play } from '../engine/player.ts'
import { MIMIC_HANDLERS } from './mimic.ts'

// Handlers run only after validateArgs checked the arguments against the tool schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type A = Record<string, any>
type Out = string | ToolContent[]
interface TWord {
  start: number
  end: number
  text: string
}
interface TSeg extends TWord {
  words: TWord[]
}

const fmt = (v: number): string => v.toFixed(2)
const r3 = (v: number): number => ops.round(v, 3)
const json = (v: unknown): string => JSON.stringify(v)
const playhead = (): number => timeState.get().t
const span = (c: Clip): string => `${fmt(c.start)}-${fmt(ops.clipEnd(c))}s`
const describe = (c: Clip): string => `${c.type} clip ${c.id} on track ${c.trackId} at ${span(c)}`
const durationNote = (): string => `Timeline is now ${fmt(ops.projectDuration(projectState.get()))}s.`

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`${what} is required for this action.`)
  return v
}

// ---------- project description ----------

function compactClip(c: Clip): Record<string, unknown> {
  const o: Record<string, unknown> = { id: c.id, type: c.type, track: c.trackId, start: r3(c.start), end: r3(ops.clipEnd(c)) }
  if (c.type !== 'text' && c.type !== 'captions') o.name = c.name
  if (c.assetId) o.asset = c.assetId
  if (ops.hasTime(c)) {
    o.srcIn = r3(c.srcIn ?? 0)
    if ((c.speed ?? 1) !== 1) o.speed = c.speed
    if ((c.volume ?? 1) !== 1) o.volume = c.volume
    if (c.muted) o.muted = true
    if (c.freeze) o.freeze = true
    if (c.fadeIn) o.fadeIn = c.fadeIn
    if (c.fadeOut) o.fadeOut = c.fadeOut
  }
  if (c.text !== undefined) o.text = c.text.length > 80 ? `${c.text.slice(0, 77)}…` : c.text
  if (c.component) o.component = c.component
  if (c.shape) o.shape = c.shape.kind
  if (c.captions) o.captions = `${c.captions.segments.length} captions, ${c.captions.mode}, ${c.captions.preset}`
  const t = c.transform
  if (t.x !== 0.5 || t.y !== 0.5) o.pos = [r3(t.x), r3(t.y)]
  if (t.scale !== 1) o.scale = r3(t.scale)
  if (t.rotation) o.rotation = t.rotation
  if (t.opacity !== 1) o.opacity = t.opacity
  if (c.animIn) o.animIn = `${c.animIn.type} ${c.animIn.duration}s`
  if (c.animOut) o.animOut = `${c.animOut.type} ${c.animOut.duration}s`
  const kf = Object.keys(c.keyframes ?? {})
  if (kf.length) o.keyframes = kf
  if (c.filters && Object.keys(c.filters).length) o.filters = c.filters
  if (c.chromaKey) o.chromaKey = true
  if (c.crop) o.crop = c.crop
  if (c.blend && c.blend !== 'source-over') o.blend = c.blend
  return o
}

function describeProject(detail: boolean): string {
  const p = projectState.get()
  const order = new Map(p.tracks.map((t, i) => [t.id, i]))
  const clips = [...p.clips].sort((x, y) => (order.get(x.trackId) ?? 0) - (order.get(y.trackId) ?? 0) || x.start - y.start)
  const tr = transcripts.get()
  return json({
    name: p.name,
    canvas: `${p.width}x${p.height}`,
    fps: p.fps,
    background: p.background,
    duration: r3(ops.projectDuration(p)),
    playhead: r3(playhead()),
    selection: uiState.get().selection,
    tracks: p.tracks.map((t) => ({
      id: t.id,
      kind: t.kind,
      name: t.name,
      ...(t.muted ? { muted: true } : {}),
      ...(t.hidden ? { hidden: true } : {}),
      ...(t.locked ? { locked: true } : {}),
      ...(t.volume !== 1 ? { volume: t.volume } : {})
    })),
    clips: clips.map((c) => (detail ? c : compactClip(c))),
    assets: p.assets.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      ...(a.kind !== 'image' ? { duration: r3(a.duration) } : {}),
      size: `${a.width}x${a.height}`,
      hasAudio: a.hasAudio,
      ...(tr[a.id] ? { transcribed: true } : {}),
      path: a.path
    })),
    markers: p.markers.map((m) => ({ id: m.id, time: m.time, label: m.label }))
  })
}

// ---------- clip property updates ----------

const CLIP_PROPS =
  'name, start, duration, trackId, x, y, scale, rotation, opacity, flipH, flipV, filters, look, blend, animIn, animOut, srcIn, speed, volume, muted, fadeIn, fadeOut, fit, crop, chromaKey, text, style, shape, props, captions'

function numArg(v: unknown, key: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${key} must be a number`)
  return v
}
function objArg(v: unknown, key: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${key} must be an object`)
  return v as Record<string, unknown>
}
function animArg(v: unknown, key: string): Clip['animIn'] {
  if (v === null) return null
  const o = objArg(v, key)
  if (!(TRANSITION_TYPES as readonly string[]).includes(String(o.type))) throw new Error(`${key}.type must be one of: ${TRANSITION_TYPES.join(', ')}`)
  return { type: o.type as AnimationType, duration: clamp(numArg(o.duration ?? 0.5, `${key}.duration`), 0.05, 10) }
}

function applyCaptionPreset(c: Clip, id: string): void {
  const pr = CAPTION_PRESETS[id]
  if (!pr || !c.captions) throw new Error(`captions.preset must be one of: ${Object.keys(CAPTION_PRESETS).join(', ')}`)
  Object.assign(c.captions, { preset: id, mode: pr.mode, highlightColor: pr.highlightColor, style: defaultTextStyle(pr.style) })
  c.transform.y = pr.y
}

/** Deep-merge `props` (the update_clips vocabulary) into a clip. Throws on unknown keys. */
function applyProps(p: Project, c: Clip, props: A): void {
  const unknown: string[] = []
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue
    switch (k) {
      case 'start':
      case 'duration':
      case 'trackId':
        break // retime() below
      case 'name':
        c.name = String(v)
        break
      case 'x':
      case 'y':
      case 'scale':
      case 'rotation':
        c.transform[k] = numArg(v, k)
        break
      case 'opacity':
        c.transform.opacity = clamp(numArg(v, k), 0, 1)
        break
      case 'flipH':
      case 'flipV':
        c.transform[k] = !!v
        break
      case 'filters':
        c.filters = v === null ? undefined : { ...c.filters, ...objArg(v, k) }
        break
      case 'look':
        if (!(String(v) in LOOKS)) throw new Error(`look must be one of: ${Object.keys(LOOKS).join(', ')}`)
        c.filters = { ...LOOKS[String(v)] }
        break
      case 'blend':
        c.blend = v ? String(v) : undefined
        break
      case 'animIn':
      case 'animOut':
        c[k] = animArg(v, k)
        break
      case 'srcIn': {
        if (!ops.hasTime(c) || !c.assetId) throw new Error(`srcIn applies to video/audio clips; ${c.id} is ${c.type}.`)
        const asset = ops.getAsset(p, c.assetId)
        c.srcIn = ops.round(clamp(numArg(v, k), 0, Math.max(0, asset.duration - c.duration * (c.speed ?? 1))), 4)
        break
      }
      case 'speed':
        ops.setSpeed(p, c.id, numArg(v, k))
        break
      case 'volume':
        c.volume = clamp(numArg(v, k), 0, 2)
        break
      case 'muted':
        c.muted = !!v
        break
      case 'fadeIn':
      case 'fadeOut':
        c[k] = clamp(numArg(v, k), 0, c.duration)
        break
      case 'fit':
        if (!['contain', 'cover', 'fill'].includes(String(v))) throw new Error('fit must be contain, cover or fill')
        c.fit = v
        break
      case 'crop':
        c.crop = v === null ? null : ({ left: 0, top: 0, right: 0, bottom: 0, ...c.crop, ...objArg(v, k) } as Crop)
        break
      case 'chromaKey':
        c.chromaKey = v === null ? null : ({ color: '#00ff00', similarity: 0.4, smoothness: 0.08, ...c.chromaKey, ...objArg(v, k) } as ChromaKey)
        break
      case 'text':
        c.text = String(v)
        break
      case 'style':
        if (c.captions) c.captions.style = { ...c.captions.style, ...objArg(v, k) }
        else c.style = { ...(c.style ?? defaultTextStyle()), ...objArg(v, k) }
        break
      case 'shape':
        c.shape = { ...(c.shape ?? shapeFor('rect')), ...objArg(v, k) }
        break
      case 'props':
        c.props = { ...c.props, ...objArg(v, k) }
        break
      case 'captions': {
        if (!c.captions) throw new Error(`${c.id} is not a captions clip.`)
        const o = objArg(v, k)
        if (o.preset !== undefined) applyCaptionPreset(c, String(o.preset))
        if (o.mode !== undefined) {
          if (!['phrase', 'karaoke', 'word', 'build'].includes(String(o.mode))) throw new Error('captions.mode must be phrase, karaoke, word or build')
          c.captions.mode = o.mode as CaptionMode
        }
        if (o.highlightColor !== undefined) c.captions.highlightColor = String(o.highlightColor)
        if (o.style !== undefined) c.captions.style = { ...c.captions.style, ...objArg(o.style, 'captions.style') }
        break
      }
      default:
        unknown.push(k)
    }
  }
  if (unknown.length) throw new Error(`Unknown props: ${unknown.join(', ')}. Valid: ${CLIP_PROPS}.`)
  if (props.start !== undefined || props.duration !== undefined || props.trackId !== undefined) retime(p, c, props)
}

/** Move/resize a clip; if it would overlap a neighbour (and no track was named) it moves to a free track. */
function retime(p: Project, c: Clip, props: A): void {
  const explicitTrack = props.trackId !== undefined
  if (props.start !== undefined || explicitTrack) ops.moveClip(p, c.id, props.start !== undefined ? numArg(props.start, 'start') : c.start, explicitTrack ? String(props.trackId) : undefined)
  if (props.duration !== undefined) {
    const d = Math.max(ops.MIN_CLIP, numArg(props.duration, 'duration'))
    if (ops.hasTime(c) && !c.freeze) ops.trimClip(p, c.id, undefined, c.start + d)
    else c.duration = r3(d)
  }
  if (ops.isFree(p, c.trackId, c.start, ops.clipEnd(c), [c.id])) return
  if (explicitTrack) throw new Error(`${c.id} would overlap another clip on track ${c.trackId} at ${span(c)}.`)
  ops.settleClip(p, c.id)
}

function setPos(c: Clip, a: A): void {
  for (const k of ['x', 'y', 'scale', 'rotation'] as const) if (typeof a[k] === 'number') c.transform[k] = a[k]
}

// ---------- audio / transcripts ----------

function audioAsset(p: Project, c: Clip): Asset {
  if (!ops.hasTime(c) || !c.assetId) throw new Error(`${c.id} is a ${c.type} clip; it has no sound.`)
  if (c.freeze) throw new Error(`${c.id} is a freeze frame; it has no sound.`)
  const a = ops.getAsset(p, c.assetId)
  if (!a.hasAudio) throw new Error(`${c.id} ("${a.name}") has no audio stream.`)
  return a
}

function hasSound(p: Project, c: Clip): boolean {
  if (!ops.hasTime(c) || c.freeze || c.muted || !c.assetId) return false
  const a = p.assets.find((x) => x.id === c.assetId)
  const t = p.tracks.find((x) => x.id === c.trackId)
  return !!a?.hasAudio && !!t && !t.muted
}

/** Likely speech: clips with sound from camera/screen recordings; music files only when nothing else has sound. */
function speechClips(p: Project, exclude?: Clip): Clip[] {
  const all = p.clips.filter((c) => hasSound(p, c) && c.id !== exclude?.id && (!exclude || c.assetId !== exclude.assetId))
  const fromVideo = all.filter((c) => p.assets.find((a) => a.id === c.assetId)?.kind === 'video')
  return fromVideo.length ? fromVideo : all
}

const inflight = new Map<string, Promise<Transcript>>()

/** Transcribe an asset once (cached in the project file). */
export function ensureTranscript(asset: Asset): Promise<Transcript> {
  const have = transcripts.get()[asset.id]
  if (have) return Promise.resolve(have)
  let job = inflight.get(asset.id)
  if (!job) {
    setBusy(asset.id, 'Transcribing…')
    job = window.api
      .transcribe(asset.path)
      .then((tr) => {
        transcripts.set((m) => ({ ...m, [asset.id]: tr }))
        setUi({ dirty: true })
        return tr
      })
      .finally(() => {
        inflight.delete(asset.id)
        setBusy(asset.id, null)
      })
    inflight.set(asset.id, job)
  }
  return job
}

function wordsOf(seg: TranscriptSegment): TWord[] {
  if (seg.words?.length) return seg.words
  // no word timings: spread the segment's words evenly
  const parts = seg.text.trim().split(/\s+/).filter(Boolean)
  const step = (seg.end - seg.start) / Math.max(1, parts.length)
  return parts.map((text, i) => ({ text, start: seg.start + i * step, end: seg.start + (i + 1) * step }))
}

/** Transcript segments heard in a clip, in timeline seconds. */
function clipSegments(c: Clip, tr: Transcript): TSeg[] {
  const s0 = c.srcIn ?? 0
  const s1 = s0 + c.duration * (c.speed ?? 1)
  const out: TSeg[] = []
  for (const seg of tr.segments) {
    if (seg.end < s0 || seg.start > s1) continue
    const words: TWord[] = []
    for (const w of wordsOf(seg)) {
      const text = w.text.trim()
      const mid = (w.start + w.end) / 2
      if (!text || mid < s0 || mid > s1) continue
      words.push({ text, start: r3(Math.max(c.start, ops.sourceToTimeline(c, w.start))), end: r3(Math.min(ops.clipEnd(c), ops.sourceToTimeline(c, w.end))) })
    }
    if (words.length) out.push({ start: words[0].start, end: words[words.length - 1].end, text: words.map((w) => w.text).join(' '), words })
  }
  return out
}

function transcriptText(segs: TSeg[], withWords: boolean): string {
  return segs.map((s) => `[${fmt(s.start)}-${fmt(s.end)}] ${s.text}${withWords ? `\n  ${s.words.map((w) => `${w.text}(${fmt(w.start)}-${fmt(w.end)})`).join(' ')}` : ''}`).join('\n')
}

/** Silent parts of a clip as timeline ranges. */
async function silencesOf(c: Clip, asset: Asset, thresholdDb: number, minDuration: number): Promise<Range[]> {
  const src = await window.api.detectSilences(asset.path, c.srcIn ?? 0, c.duration * (c.speed ?? 1), thresholdDb, minDuration)
  return src
    .map((r) => ({ start: r3(Math.max(c.start, ops.sourceToTimeline(c, r.start))), end: r3(Math.min(ops.clipEnd(c), ops.sourceToTimeline(c, r.end))) }))
    .filter((r) => r.end - r.start > 0.01)
}

function mergeRanges(ranges: Range[], bridge = 0.01): Range[] {
  const out: Range[] = []
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1]
    if (last && r.start - last.end < bridge) last.end = Math.max(last.end, r.end)
    else out.push({ ...r })
  }
  return out
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, '').trim()
const FILLERS = ['um', 'umm', 'uh', 'uhm', 'erm', 'er', 'ah', 'hmm', 'mm']

// ---------- captions ----------

function groupWords(words: TWord[], maxWords: number): CaptionSegment[] {
  const out: CaptionSegment[] = []
  let cur: TWord[] = []
  const flush = (): void => {
    if (!cur.length) return
    out.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.text).join(' '), words: cur })
    cur = []
  }
  for (const w of words) {
    const prev = cur[cur.length - 1]
    if (prev && (w.start - prev.end > 0.6 || cur.length >= maxWords)) flush()
    cur.push(w)
    if (/[.!?…]$/.test(w.text) || (/[,;:]$/.test(w.text) && cur.length >= Math.ceil(maxWords / 2))) flush()
  }
  flush()
  // hold each caption a little so it does not blink off between phrases
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1]
    out[i].end = r3(Math.max(out[i].end, next ? Math.min(next.start, out[i].end + 0.5) : out[i].end + 0.3))
  }
  return out
}

/** Auto-captions from speech. Used by the add_captions tool and the Captions panel. */
export async function addCaptions(a: A): Promise<string> {
  const presetId: string = a.preset ?? 'bold'
  const preset = CAPTION_PRESETS[presetId]
  if (!preset) throw new Error(`preset must be one of: ${Object.keys(CAPTION_PRESETS).join(', ')}`)
  const mode: CaptionMode = a.mode ?? preset.mode
  const maxWords = Math.max(1, Math.round(a.maxWords ?? (mode === 'word' ? 1 : preset.maxWords)))
  const p0 = projectState.get()
  const sources: Clip[] = a.clipIds?.length ? a.clipIds.map((id: string) => ops.getClip(p0, id)) : speechClips(p0)
  if (!sources.length) throw new Error('No clips with sound to caption.')
  for (const c of sources) await ensureTranscript(audioAsset(p0, c))
  let out = ''
  commit((p) => {
    const seen = new Set<string>()
    const words: TWord[] = []
    for (const s of sources) {
      const c = p.clips.find((x) => x.id === s.id)
      const tr = c?.assetId ? transcripts.get()[c.assetId] : undefined
      if (!c || !tr) continue
      for (const w of clipSegments(c, tr).flatMap((g) => g.words)) {
        const key = `${w.start.toFixed(2)}|${w.text}` // same speech heard twice (video + detached audio)
        if (!seen.has(key)) seen.add(key), words.push(w)
      }
    }
    if (!words.length) throw new Error('No speech found in those clips.')
    words.sort((x, y) => x.start - y.start)
    const segs = groupWords(words, maxWords)
    if (!a.keepExisting) p.clips = p.clips.filter((c) => c.type !== 'captions')
    const start = r3(segs[0].start)
    const end = segs[segs.length - 1].end
    const rel = (w: TWord): TWord => ({ text: w.text, start: r3(w.start - start), end: r3(w.end - start) })
    const c = ops.addGenericClip(
      p,
      'captions',
      {
        name: 'Captions',
        captions: {
          segments: segs.map((s) => ({ ...rel(s), words: s.words?.map(rel) })),
          preset: presetId,
          mode,
          style: defaultTextStyle({ ...preset.style, ...(a.style ?? {}) }),
          highlightColor: a.highlightColor ?? preset.highlightColor
        }
      },
      { start, duration: end - start }
    )
    c.transform.y = a.y ?? preset.y
    out = `Added captions ${describe(c)}: ${segs.length} captions (${mode}, ${presetId}).`
  })
  return out
}

// ---------- graphics ----------

/** Rasterize SVG markup to a PNG data URL that fits the canvas (crisp at scale ≤ 1). */
async function svgToPng(svg: string, maxW: number, maxH: number): Promise<{ dataUrl: string; w: number; h: number; sized: boolean }> {
  let src = svg.trim()
  if (!/xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/.test(src)) src = src.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  if (/xlink:/.test(src) && !/xmlns:xlink/.test(src)) src = src.replace(/<svg\b/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"')
  const doc = new DOMParser().parseFromString(src, 'image/svg+xml')
  const err = doc.getElementsByTagName('parsererror')[0]
  const root = doc.documentElement
  if (err || root.localName !== 'svg') throw new Error(`Invalid SVG markup${err ? `: ${err.textContent?.slice(0, 200)}` : ''}`)
  const len = (v: string | null): number => (v && !v.trim().endsWith('%') ? parseFloat(v) : NaN)
  const vb = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0
  let w = len(root.getAttribute('width'))
  let h = len(root.getAttribute('height'))
  const sized = w > 0 && h > 0
  if (!(w > 0)) w = hasVb ? vb[2] : 512
  if (!(h > 0)) h = hasVb ? vb[3] : 512
  if (!hasVb) root.setAttribute('viewBox', `0 0 ${w} ${h}`)
  const k = Math.min(maxW / w, maxH / h)
  const W = Math.max(1, Math.round(w * k))
  const H = Math.max(1, Math.round(h * k))
  root.setAttribute('width', String(W))
  root.setAttribute('height', String(H))
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }))
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const cv = document.createElement('canvas')
    cv.width = W
    cv.height = H
    cv.getContext('2d')!.drawImage(img, 0, 0, W, H)
    return { dataUrl: cv.toDataURL('image/png'), w, h, sized }
  } finally {
    URL.revokeObjectURL(url)
  }
}

// ---------- snapshot ----------

let snapChain: Promise<unknown> = Promise.resolve()
function snapshotSerial(times: number[], width: number): ReturnType<typeof renderStill> {
  const job = snapChain.then(() => renderStill(times, width))
  snapChain = job.catch(() => undefined)
  return job
}

// ---------- handlers ----------

const HANDLERS: Record<string, (a: A) => Out | Promise<Out>> = {
  get_project: (a) => describeProject(!!a.detail),

  get_clip: (a) => {
    const p = projectState.get()
    const c = ops.getClip(p, a.clipId)
    const asset = c.assetId ? p.assets.find((x) => x.id === c.assetId) : undefined
    return json({ ...c, end: r3(ops.clipEnd(c)), ...(asset ? { assetInfo: { name: asset.name, kind: asset.kind, duration: asset.duration, size: `${asset.width}x${asset.height}`, hasAudio: asset.hasAudio } } : {}) })
  },

  snapshot: async (a) => {
    const times: number[] = a.times?.length ? a.times : [a.time ?? playhead()]
    const img = await snapshotSerial(times, a.width ?? 640)
    return [
      { type: 'image', data: img.base64, mimeType: 'image/jpeg' },
      { type: 'text', text: `${times.length > 1 ? 'Contact sheet' : 'Frame'} at ${times.map(fmt).join(', ')}s (${img.width}x${img.height}).` }
    ]
  },

  list_components: () => componentCatalog(),

  get_transcript: async (a) => {
    const p = projectState.get()
    if (a.clipId) {
      const c = ops.getClip(p, a.clipId)
      const tr = await ensureTranscript(audioAsset(p, c))
      const segs = clipSegments(c, tr)
      return segs.length ? `Transcript of ${c.id} in timeline seconds${tr.language ? ` (${tr.language})` : ''}:\n${transcriptText(segs, !!a.words)}` : 'No speech in this clip.'
    }
    const asset = ops.getAsset(p, need(a.assetId, 'clipId or assetId'))
    if (!asset.hasAudio) throw new Error(`Asset ${asset.id} has no audio.`)
    const tr = await ensureTranscript(asset)
    const segs = tr.segments.map((s) => ({ start: s.start, end: s.end, text: s.text.trim(), words: wordsOf(s).map((w) => ({ ...w, text: w.text.trim() })) }))
    return `Transcript of asset ${asset.id} in source seconds${tr.language ? ` (${tr.language})` : ''}:\n${transcriptText(segs, !!a.words)}`
  },

  detect_silences: async (a) => {
    const p = projectState.get()
    const c = ops.getClip(p, a.clipId)
    const ranges = await silencesOf(c, audioAsset(p, c), a.thresholdDb ?? -35, a.minDuration ?? 0.4)
    if (!ranges.length) return 'No silences found.'
    return `${ranges.length} silences (timeline s): ${ranges.map((r) => `${fmt(r.start)}-${fmt(r.end)}`).join(', ')}`
  },

  detect_scenes: async (a) => {
    const p = projectState.get()
    const c = ops.getClip(p, a.clipId)
    if (c.type !== 'video' || !c.assetId) throw new Error(`${c.id} is not a video clip.`)
    const asset = ops.getAsset(p, c.assetId)
    const src = await window.api.detectScenes(asset.path, c.srcIn ?? 0, c.duration * (c.speed ?? 1), a.threshold ?? 0.35)
    const times = src.map((s) => r3(ops.sourceToTimeline(c, s))).filter((t) => t > c.start + 0.05 && t < ops.clipEnd(c) - 0.05)
    return times.length ? `${times.length} shot changes (timeline s): ${times.map(fmt).join(', ')}` : 'No shot changes found.'
  },

  import_media: async (a) => {
    const { ids, errors } = await importSources(a.sources)
    if (!ids.length) throw new Error(`Nothing imported. ${errors.join('; ')}`)
    const p0 = projectState.get()
    const lines = ids.map((id) => {
      const x = ops.getAsset(p0, id)
      return `${id} "${x.name}" ${x.kind}${x.kind !== 'image' ? ` ${fmt(x.duration)}s` : ''}${x.width ? ` ${x.width}x${x.height}` : ''}${x.hasAudio ? ' +audio' : ''}`
    })
    const added: string[] = []
    if (a.addToTimeline) {
      commit((p) => {
        let cursor: number | undefined = a.start
        for (const id of ids) {
          const c = ops.addMediaClip(p, ops.getAsset(p, id), cursor !== undefined ? { start: cursor } : {})
          cursor = ops.clipEnd(c)
          added.push(describe(c))
        }
      })
    }
    return [`Imported ${ids.length} asset(s):`, ...lines, ...(added.length ? ['Added:', ...added] : []), ...(errors.length ? ['Errors:', ...errors] : [])].join('\n')
  },

  add_clip: (a) => {
    let out = ''
    commit((p) => {
      const c = ops.addMediaClip(p, ops.getAsset(p, a.assetId), { start: a.start, duration: a.duration, trackId: a.trackId, srcIn: a.srcIn })
      if (a.props) applyProps(p, c, a.props)
      out = `Added ${describe(c)}. ${durationNote()}`
    })
    return out
  },

  add_text: (a) => {
    const preset = TEXT_PRESETS[a.preset ?? 'title'] ?? TEXT_PRESETS.title
    let out = ''
    commit((p) => {
      const c = ops.addGenericClip(
        p,
        'text',
        {
          name: String(a.text).split('\n')[0].slice(0, 40) || 'Text',
          text: a.text,
          style: defaultTextStyle({ ...preset.style, ...(a.style ?? {}) }),
          animIn: a.animIn !== undefined ? a.animIn : { type: 'fade', duration: 0.4 },
          animOut: a.animOut ?? null
        },
        { start: a.start ?? playhead(), duration: a.duration ?? 4, trackId: a.trackId }
      )
      c.transform.y = preset.y ?? 0.5
      setPos(c, a)
      out = `Added ${describe(c)}.`
    })
    return out
  },

  add_shape: (a) => {
    let out = ''
    commit((p) => {
      const shape = shapeFor(a.kind)
      for (const k of ['width', 'height', 'fill', 'stroke', 'strokeWidth', 'radius'] as const) if (a[k] !== undefined) Object.assign(shape, { [k]: a[k] })
      const c = ops.addGenericClip(p, 'shape', { name: SHAPE_NAMES[shape.kind], shape, animIn: a.animIn ?? null, animOut: a.animOut ?? null }, { start: a.start ?? playhead(), duration: a.duration ?? 4, trackId: a.trackId })
      setPos(c, a)
      out = `Added ${describe(c)}.`
    })
    return out
  },

  add_component: (a) => {
    const def = COMPONENTS[a.component]
    if (!def) throw new Error(`Unknown component "${a.component}". Available: ${Object.keys(COMPONENTS).join(', ')}`)
    const extra = Object.keys(a.props ?? {}).filter((k) => !(k in def.props))
    let out = ''
    commit((p) => {
      const c = ops.addGenericClip(
        p,
        'component',
        { name: def.label, component: a.component, props: { ...componentDefaults(a.component), ...(a.props ?? {}) } },
        { start: a.start ?? playhead(), duration: a.duration ?? def.defaultDuration, trackId: a.trackId }
      )
      setPos(c, a)
      out = `Added ${describe(c)}.${extra.length ? ` ${a.component} has no props ${extra.join(', ')} (ignored).` : ''}`
    })
    return out
  },

  add_graphic: async (a) => {
    const p0 = projectState.get()
    const png = await svgToPng(a.svg, p0.width, p0.height)
    const safe = String(a.name ?? 'graphic').replace(/[^\w -]+/g, '').trim().slice(0, 40) || 'graphic'
    const path = await window.api.writeMediaFile(`${safe}.png`, png.dataUrl)
    const { ids, errors } = await importSources([path])
    if (!ids.length) throw new Error(`Could not import the rendered graphic: ${errors.join('; ')}`)
    let out = ''
    commit((p) => {
      const c = ops.addMediaClip(p, ops.getAsset(p, ids[0]), { start: a.start ?? playhead(), duration: a.duration ?? 5, trackId: a.trackId, name: a.name })
      c.animIn = a.animIn !== undefined ? a.animIn : { type: 'fade', duration: 0.3 }
      c.animOut = a.animOut ?? null
      // an SVG with explicit width/height shows at that size in project pixels; viewBox-only SVGs fit the canvas
      if (png.sized) c.transform.scale = r3(Math.min(1, Math.max(png.w / p.width, png.h / p.height)))
      setPos(c, a)
      out = `Added graphic ${describe(c)} (scale ${c.transform.scale}; 1 = fits canvas).`
    })
    return out
  },

  add_captions: (a) => addCaptions(a),

  update_clips: (a) => {
    commit((p) => {
      for (const id of a.clipIds) applyProps(p, ops.getClip(p, id), a.props)
    })
    const p = projectState.get()
    return json(a.clipIds.map((id: string) => compactClip(ops.getClip(p, id))))
  },

  set_keyframes: (a) => {
    commit((p) => ops.setKeyframes(p, a.clipId, a.prop, a.keyframes as Keyframe[]))
    return a.keyframes.length ? `Set ${a.keyframes.length} ${a.prop} keyframes on ${a.clipId}.` : `Cleared ${a.prop} keyframes on ${a.clipId}.`
  },

  split: (a) => {
    const t: number = a.time
    const pairs: string[] = []
    commit((p) => {
      const locked = new Set(p.tracks.filter((tr) => tr.locked).map((tr) => tr.id))
      const targets: Clip[] = a.clipIds?.length
        ? a.clipIds.map((id: string) => ops.getClip(p, id))
        : p.clips.filter((c) => !locked.has(c.trackId) && c.start + ops.MIN_CLIP < t && ops.clipEnd(c) - ops.MIN_CLIP > t)
      if (!targets.length) throw new Error(`No clip under ${fmt(t)}s to split.`)
      for (const c of targets) pairs.push(ops.splitClip(p, c.id, t).join(' | '))
    })
    return `Split at ${fmt(t)}s (left | new right): ${pairs.join(', ')}`
  },

  trim_clip: (a) => {
    commit((p) => {
      ops.trimClip(p, a.clipId, a.start, a.end)
      ops.settleClip(p, a.clipId)
    })
    return json(compactClip(ops.getClip(projectState.get(), a.clipId)))
  },

  delete_clips: (a) => {
    commit((p) => ops.deleteClips(p, a.clipIds, !!a.ripple))
    return `Deleted ${a.clipIds.length} clip(s)${a.ripple ? ' and closed the gaps' : ''}. ${durationNote()}`
  },

  cut_range: (a) => {
    if (a.end - a.start < 0.01) throw new Error('end must be after start.')
    commit((p) => ops.rippleDeleteRange(p, a.start, a.end, a.trackIds?.length ? a.trackIds : undefined))
    return `Removed ${fmt(a.start)}-${fmt(a.end)}s (${fmt(a.end - a.start)}s). ${durationNote()}`
  },

  remove_silences: async (a) => {
    const p0 = projectState.get()
    const c0 = ops.getClip(p0, a.clipId)
    const asset = audioAsset(p0, c0)
    const src = await window.api.detectSilences(asset.path, c0.srcIn ?? 0, c0.duration * (c0.speed ?? 1), a.thresholdDb ?? -35, a.minDuration ?? 0.5)
    let count = 0
    let removed = 0
    commit((p) => {
      const c = ops.getClip(p, a.clipId)
      const ranges = ops.silenceToTimelineRanges(c, src, a.padding ?? 0.12, 0.05)
      count = ranges.length
      removed = ops.removeRanges(p, ranges, ops.linkedTracks(p, c))
    })
    return count ? `Cut ${count} pauses, ${fmt(removed)}s removed. ${durationNote()}` : 'No pauses long enough to cut.'
  },

  remove_words: async (a) => {
    const p0 = projectState.get()
    const c0 = ops.getClip(p0, a.clipId)
    const tr = await ensureTranscript(audioAsset(p0, c0))
    const targets = ((a.words?.length ? a.words : FILLERS) as string[]).map((w) => norm(w).split(/\s+/).filter(Boolean)).filter((t) => t.length)
    const pad: number = a.padding ?? 0.02
    const found: string[] = []
    let removed = 0
    commit((p) => {
      const c = ops.getClip(p, a.clipId)
      const words = clipSegments(c, tr).flatMap((s) => s.words)
      const ranges: Range[] = []
      for (let i = 0; i < words.length; i++) {
        const hit = targets.find((t) => i + t.length <= words.length && t.every((tok, j) => norm(words[i + j].text) === tok))
        if (!hit) continue
        const last = words[i + hit.length - 1]
        ranges.push({ start: Math.max(c.start, words[i].start - pad), end: Math.min(ops.clipEnd(c), last.end + pad) })
        found.push(`"${words.slice(i, i + hit.length).map((w) => w.text).join(' ')}"@${fmt(words[i].start)}`)
      }
      removed = ops.removeRanges(p, mergeRanges(ranges), ops.linkedTracks(p, c))
    })
    if (!found.length) return 'None of those words were found in the transcript (Whisper often leaves out filler words).'
    return `Removed ${found.length} word(s), ${fmt(removed)}s: ${found.join(', ')}. ${durationNote()}`
  },

  auto_duck: async (a) => {
    const p0 = projectState.get()
    const music = ops.getClip(p0, a.musicClipId)
    if (!ops.hasTime(music)) throw new Error(`${music.id} is not an audio or video clip.`)
    const speech: Clip[] = a.speechClipIds?.length ? a.speechClipIds.map((id: string) => ops.getClip(p0, id)) : speechClips(p0, music)
    if (!speech.length) throw new Error('No speech clips found; pass speechClipIds.')
    const fade = clamp(a.fade ?? 0.3, 0.05, 3)
    const duck = clamp(a.duckVolume ?? 0.25, 0, 1)
    const talk: Range[] = []
    for (const c of speech) {
      const silent = await silencesOf(c, audioAsset(p0, c), -35, 0.6)
      let cursor = c.start
      for (const s of silent) {
        if (s.start > cursor) talk.push({ start: cursor, end: s.start })
        cursor = Math.max(cursor, s.end)
      }
      if (cursor < ops.clipEnd(c)) talk.push({ start: cursor, end: ops.clipEnd(c) })
    }
    const regions = mergeRanges(talk, 2 * fade + 0.4)
    let n = 0
    commit((p) => {
      const m = ops.getClip(p, a.musicClipId)
      const kfs: Keyframe[] = []
      for (const r of regions) {
        const s = r.start - m.start
        const e = r.end - m.start
        if (e <= 0 || s >= m.duration) continue
        if (s > 0) kfs.push({ t: Math.max(0, s - fade), v: 1 })
        kfs.push({ t: Math.max(0, s), v: duck }, { t: Math.min(m.duration, e), v: duck })
        if (e < m.duration) kfs.push({ t: Math.min(m.duration, e + fade), v: 1 })
        n++
      }
      ops.setKeyframes(p, m.id, 'volume', kfs)
    })
    return n ? `Ducked ${music.id} to ${duck} during ${n} speech region(s).` : 'No speech overlaps that clip; volume keyframes cleared.'
  },

  clip_action: (a) => {
    let out = ''
    commit((p) => {
      switch (a.action) {
        case 'duplicate':
          out = `Duplicated as ${describe(ops.duplicateClip(p, need(a.clipId, 'clipId')))}.`
          break
        case 'detach_audio': {
          const src = ops.getClip(p, need(a.clipId, 'clipId'))
          audioAsset(p, src)
          out = `Detached audio to ${describe(ops.detachAudio(p, src.id))}; the video clip is muted.`
          break
        }
        case 'freeze_frame': {
          const c = ops.freezeFrame(p, need(a.clipId, 'clipId'), a.time ?? playhead(), clamp(a.duration ?? 2, 0.1, 60))
          out = `Added freeze ${describe(c)}; later clips on the track moved right.`
          break
        }
        case 'close_gaps': {
          const trackId: string = a.trackId ?? (a.clipId ? ops.getClip(p, a.clipId).trackId : ops.mainTrack(p).id)
          ops.closeGaps(p, trackId)
          out = `Closed gaps on track ${trackId}.`
          break
        }
      }
    })
    return `${out} ${durationNote()}`
  },

  manage_tracks: (a) => {
    let out = ''
    commit((p) => {
      if (a.action === 'add') {
        const t = ops.addTrack(p, a.kind ?? 'visual', a.name)
        out = `Added ${t.kind} track ${t.id} "${t.name}".`
        return
      }
      const t = ops.getTrack(p, need(a.trackId, 'trackId'))
      if (a.action === 'delete') {
        const n = p.clips.filter((c) => c.trackId === t.id).length
        ops.removeTrack(p, t.id)
        out = `Deleted track ${t.id} "${t.name}" and its ${n} clip(s).`
        return
      }
      if (a.name !== undefined) t.name = String(a.name)
      for (const k of ['muted', 'hidden', 'locked'] as const) if (a[k] !== undefined) t[k] = !!a[k]
      if (a.volume !== undefined) t.volume = clamp(a.volume, 0, 2)
      out = `Updated track ${t.id}: ${json(t)}`
    })
    return out
  },

  set_project: (a) => {
    const even = (v: number): number => Math.max(16, Math.min(7680, Math.round(v / 2) * 2))
    commit((p) => {
      if (a.name) p.name = String(a.name)
      if (a.preset) {
        const r = RESOLUTION_PRESETS.find((x) => x.id === a.preset)!
        p.width = r.width
        p.height = r.height
      }
      if (a.width) p.width = even(a.width)
      if (a.height) p.height = even(a.height)
      if (a.fps) p.fps = clamp(a.fps, 1, 120)
      if (a.background) p.background = String(a.background)
    })
    const p = projectState.get()
    return `Project "${p.name}": ${p.width}x${p.height} @ ${p.fps}fps, background ${p.background}.`
  },

  markers: (a) => {
    let out = ''
    commit((p) => {
      if (a.action === 'add') {
        const m = ops.addMarker(p, a.time ?? playhead(), a.label ?? '', a.color)
        out = `Added marker ${m.id} at ${fmt(m.time)}s.`
      } else if (a.action === 'delete') {
        const i = p.markers.findIndex((m) => m.id === need(a.markerId, 'markerId'))
        if (i < 0) throw new Error(`Marker "${a.markerId}" not found.`)
        p.markers.splice(i, 1)
        out = `Deleted marker ${a.markerId}.`
      } else {
        out = `Cleared ${p.markers.length} marker(s).`
        p.markers = []
      }
    })
    return out
  },

  player: (a) => {
    switch (a.action) {
      case 'seek':
        seek(need(a.time, 'time'))
        return `Playhead at ${fmt(playhead())}s.`
      case 'play':
        play()
        return 'Playing.'
      case 'pause':
        pause()
        return `Paused at ${fmt(playhead())}s.`
      default: {
        const p = projectState.get()
        const ids: string[] = need(a.clipIds, 'clipIds')
        for (const id of ids) ops.getClip(p, id)
        setUi({ selection: ids })
        return `Selected ${ids.length} clip(s).`
      }
    }
  },

  history: (a) => {
    const steps = Math.max(1, a.steps ?? 1)
    const n = a.action === 'undo' ? undo(steps) : redo(steps)
    return n ? `${a.action === 'undo' ? 'Undid' : 'Redid'} ${n} step(s). ${durationNote()}` : `Nothing to ${a.action}.`
  },

  export_video: async (a) => {
    if (exportRunning()) throw new Error('An export is already running.')
    const p = projectState.get()
    const dur = ops.projectDuration(p)
    if (dur <= 0.04) throw new Error('The timeline is empty.')
    let path: string = a.path ?? (await window.api.defaultExportPath(p.name))
    if (!/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(path)) throw new Error('path must be absolute.')
    if (!/\.mp4$/i.test(path)) path += '.mp4'
    exportVideo({ outPath: path, replace: true, crf: a.crf, fps: a.fps, width: a.width, height: a.height, start: a.start, end: a.end }).then(
      (out) => toast(`Exported ${out}`),
      (e) => errText(e) !== 'cancelled' && toast(`Export failed: ${errText(e)}`, 'error')
    )
    return `Export started: ${path} (${fmt(Math.min(dur, a.end ?? dur) - (a.start ?? 0))}s). Progress shows in the app.`
  },

  batch: async (a) => {
    const list = a.operations as { tool: string; args?: A }[]
    const content: ToolContent[] = []
    beginGesture()
    try {
      for (let i = 0; i < list.length; i++) {
        const { tool, args } = list[i]
        try {
          if (NOT_IN_BATCH.has(tool)) throw new Error(`${tool} cannot run inside batch.`)
          for (const c of await run(tool, args ?? {})) content.push(c.type === 'text' ? { ...c, text: `${i + 1}. ${tool}: ${c.text}` } : c)
        } catch (e) {
          const done = content.filter((c) => c.type === 'text').map((c) => c.text)
          throw new Error([...done, `${i + 1}. ${tool} FAILED: ${errText(e)}`, i ? 'Earlier operations were applied (one undo step).' : ''].join('\n').trim())
        }
      }
    } finally {
      endGesture()
    }
    return content
  }
}

const NOT_IN_BATCH = new Set(['batch', 'history', 'export_video', 'mimic_check'])
/** Tools that change the clips they name, which a locked track forbids. */
const EDITS_CLIPS = new Set(['update_clips', 'set_keyframes', 'split', 'trim_clip', 'delete_clips', 'remove_silences', 'remove_words', 'auto_duck', 'clip_action'])
function assertUnlocked(a: A): void {
  const p = projectState.get()
  for (const id of [a.clipId, a.musicClipId, ...(a.clipIds ?? [])]) {
    if (!id) continue
    const t = ops.getTrack(p, ops.getClip(p, id).trackId)
    if (t.locked) throw new Error(`${id} is on locked track ${t.id} "${t.name}". Unlock it with manage_tracks if the user wants this change.`)
  }
}
const DEFS = new Map(TOOLS.map((t) => [t.name, t]))

async function run(name: string, args: unknown): Promise<ToolContent[]> {
  const def = DEFS.get(name)
  const handler = HANDLERS[name] ?? MIMIC_HANDLERS[name]
  if (!def || !handler) throw new Error(`Unknown tool "${name}".`)
  const problems = validateArgs(def.inputSchema, args ?? {})
  if (problems.length) throw new Error(`Invalid arguments for ${name}: ${problems.join('; ')}`)
  if (EDITS_CLIPS.has(name)) assertUnlocked((args ?? {}) as A)
  const out = await handler((args ?? {}) as A)
  return typeof out === 'string' ? [{ type: 'text', text: out }] : out
}

/** Flash clips an AI edit touched so the user can follow along. */
function highlight(before: Project): void {
  const after = projectState.get()
  if (after === before) return
  // commit() keeps the objects an edit did not touch
  const old = new Set(before.clips)
  flash(after.clips.filter((c) => !old.has(c)).map((c) => c.id))
}

export async function executeTool(name: string, args: unknown): Promise<ToolResult> {
  const before = projectState.get()
  try {
    return { content: await run(name, args) }
  } catch (e) {
    return { content: [{ type: 'text', text: errText(e) }], isError: true }
  } finally {
    highlight(before)
  }
}

/** Answer MCP tool calls forwarded by the main process. Returns an unsubscribe function. */
export function installToolBridge(): () => void {
  return window.api.onMcpCall(({ id, name, args }) => {
    void executeTool(name, args).then((result) => window.api.mcpResult(id, result))
  })
}
