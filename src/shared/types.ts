// Core project model shared by main, renderer, MCP tools and tests.
// Units: time in seconds; x/y positions are 0..1 fractions of the canvas (clip center);
// sizes (fontSize, shape width/height, stroke widths) are pixels at project resolution.
import type { MimicEdit } from './mimic-edit.ts'

export type ClipType = 'video' | 'audio' | 'image' | 'text' | 'shape' | 'component' | 'captions'
export type TrackKind = 'visual' | 'audio'
export type AssetKind = 'video' | 'audio' | 'image'
export type FitMode = 'contain' | 'cover' | 'fill'

export interface Transform {
  x: number // clip center, 0..1 of canvas width
  y: number // clip center, 0..1 of canvas height
  scale: number // 1 = base size (media: fitted to canvas)
  rotation: number // degrees, clockwise
  opacity: number // 0..1
  flipH?: boolean
  flipV?: boolean
}

export interface Filters {
  brightness: number // 1 = unchanged
  contrast: number // 1 = unchanged
  saturation: number // 1 = unchanged
  hue: number // degrees
  sharpen: number // 0 = none, 1 = strong
  blur: number // px
  grayscale: number // 0..1
  sepia: number // 0..1
  invert: number // 0..1
}

export type AnimProp = 'x' | 'y' | 'scale' | 'rotation' | 'opacity' | 'volume'
export type Easing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'hold'
/** t is seconds from the clip's start. */
export interface Keyframe {
  t: number
  v: number
  ease?: Easing
}

export type AnimationType =
  | 'fade'
  | 'slide-left'
  | 'slide-right'
  | 'slide-up'
  | 'slide-down'
  | 'zoom-in'
  | 'zoom-out'
  | 'pop'
  | 'wipe-left'
  | 'wipe-right'
  | 'blur'
  | 'dip-black'
  | 'spin'
  | 'typewriter'

export interface Animation {
  type: AnimationType
  duration: number
}

/** Fractions (0..1) cut from each side of the source. */
export interface Crop {
  left: number
  top: number
  right: number
  bottom: number
}

export interface ChromaKey {
  color: string // hex, e.g. #00ff00
  similarity: number // 0..1
  smoothness: number // 0..1
}

export interface TextStyle {
  fontFamily: string
  fontSize: number
  fontWeight: number
  italic: boolean
  color: string
  align: 'left' | 'center' | 'right'
  lineHeight: number // multiple of fontSize
  letterSpacing: number // px
  maxWidth: number // 0..1 of canvas width, wraps text
  uppercase: boolean
  stroke: { color: string; width: number; join?: 'round' | 'miter' } | null
  shadow: { color: string; blur: number; x: number; y: number } | null
  background: { color: string; padding: number; radius: number } | null
  glow?: number // px of light around the letters, in their own color
}

export type ShapeKind = 'rect' | 'ellipse' | 'line' | 'arrow' | 'triangle' | 'star'

export interface ShapeProps {
  kind: ShapeKind
  width: number
  height: number
  fill: string | null
  stroke: string | null
  strokeWidth: number
  radius: number // corner radius for rect
}

/** Caption times are seconds relative to the captions clip start. */
export interface CaptionWord {
  start: number
  end: number
  text: string
  color?: string // instead of the color of the captions, e.g. one per speaker
}
export interface CaptionSegment {
  start: number
  end: number
  text: string
  words?: CaptionWord[]
}
/** build: the words of a phrase fade in one after the other and stay. */
export type CaptionMode = 'phrase' | 'karaoke' | 'word' | 'build'
export interface CaptionsData {
  segments: CaptionSegment[]
  preset: string
  mode: CaptionMode
  style: TextStyle
  highlightColor: string
  /** word: size of a new word, one value for every 1/60 s, instead of the usual pop. */
  pop?: number[]
  /** build: seconds in which a word fades in. */
  fade?: number
}

export interface Clip {
  id: string
  trackId: string
  type: ClipType
  name: string
  start: number // timeline seconds
  duration: number // timeline seconds
  transform: Transform
  filters?: Partial<Filters>
  blend?: string // canvas globalCompositeOperation, e.g. 'screen', 'multiply'
  keyframes?: Partial<Record<AnimProp, Keyframe[]>>
  animIn?: Animation | null
  animOut?: Animation | null

  // media clips (video / audio / image)
  assetId?: string
  srcIn?: number // source start, seconds (video/audio)
  speed?: number // playback rate (video/audio)
  volume?: number // 0..2 (video/audio)
  muted?: boolean
  fadeIn?: number // audio fade-in seconds
  fadeOut?: number // audio fade-out seconds
  fit?: FitMode
  crop?: Crop | null
  chromaKey?: ChromaKey | null
  freeze?: boolean // video: hold the frame at srcIn for the whole clip

  // text
  text?: string
  style?: TextStyle

  // shape
  shape?: ShapeProps

  // component (motion-graphics template)
  component?: string
  props?: Record<string, unknown>

  // captions
  captions?: CaptionsData
}

export interface Track {
  id: string
  kind: TrackKind
  name: string
  muted: boolean
  hidden: boolean
  locked: boolean
  volume: number // 0..2, multiplies clip volume
}

export interface Asset {
  id: string
  name: string
  path: string // absolute file path of the original
  proxyPath?: string | null // playable H.264 copy when Chromium cannot decode the original
  kind: AssetKind
  duration: number // seconds (images: 0)
  width: number
  height: number
  fps: number
  hasAudio: boolean
}

export interface Marker {
  id: string
  time: number
  label: string
  color: string
}

export interface TranscriptWord {
  start: number // source seconds
  end: number
  text: string
}
export interface TranscriptSegment {
  start: number
  end: number
  text: string
  words: TranscriptWord[]
}
export interface Transcript {
  model: string
  language?: string
  segments: TranscriptSegment[]
}

export interface Project {
  version: 1
  name: string
  width: number
  height: number
  fps: number
  background: string
  tracks: Track[] // top to bottom as shown in the timeline; visual tracks first
  clips: Clip[]
  assets: Asset[]
  markers: Marker[]
  /** The last edit made in a style, so that it can be corrected and made again. */
  mimic?: { edit: MimicEdit; clips: string[] }
}

/** On-disk project file: the project plus slow-to-compute data. */
export interface ProjectFile {
  app: 'cutwise'
  project: Project
  transcripts: Record<string, Transcript>
}

// ---------- IPC payloads ----------

export interface ProbeResult {
  kind: AssetKind
  duration: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
  videoCodec?: string
  audioCodec?: string
}

export interface Range {
  start: number
  end: number
}

/** Plan for the export audio mix, computed in the renderer and executed by ffmpeg in main. */
export interface AudioMixInput {
  path: string
  srcIn: number // source seconds
  srcDuration: number // source seconds to read
  start: number // timeline seconds
  duration: number // timeline seconds
  speed: number
  volume: number
  volumeKeyframes?: Keyframe[] // clip-relative times, values multiply `volume`
  fadeIn: number
  fadeOut: number
}

export interface ExportSettings {
  outPath: string
  width: number
  height: number
  fps: number
  duration: number
  crf: number // 14 (high) .. 30 (small)
  replace?: boolean // overwrite outPath when it exists
  range?: Range | null
}

export interface ToolContent {
  type: 'text' | 'image'
  text?: string
  data?: string // base64 for images
  mimeType?: string
}
export interface ToolResult {
  content: ToolContent[]
  isError?: boolean
}

// ---------- AI chat ----------

export type AgentProvider = 'claude' | 'agy'

export type AgentEvent =
  | { kind: 'status'; status: 'starting' | 'ready' | 'busy' | 'idle' | 'error' | 'stopped'; message?: string }
  | { kind: 'text'; delta: string }
  | { kind: 'thought'; delta: string }
  | { kind: 'tool'; id: string; name: string; status: 'running' | 'done' | 'error'; input?: unknown; output?: string; image?: string }
  | { kind: 'turn_end'; stopReason?: string; costUsd?: number }
  | { kind: 'permission'; requestId: string; title: string; options: { id: string; name: string; kind?: string }[] }
  | { kind: 'error'; message: string }
  /** Choices the agent offers for its config options (Antigravity: model and thinking level). */
  | { kind: 'options'; models: AgentChoice[]; efforts: AgentChoice[] }

export interface AgentChoice {
  value: string
  name: string
}

export interface McpServerConfig {
  name: string
  enabled: boolean
  type: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface Settings {
  provider: AgentProvider
  claudeModel: string // '' = CLI default, or alias like 'opus', 'sonnet'
  claudeEffort: string // '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  agyModel: string
  agyEffort: string // '' = agent default, else a thinking-level value or name
  agyModels: AgentChoice[] // last choices agy reported, to fill the pickers before a session starts
  agyEfforts: AgentChoice[]
  claudePath: string // '' = auto-detect
  agyPath: string // '' = auto-detect
  ffmpegPath: string // '' = bundled / PATH
  mcpPort: number
  mcpToken: string
  extraMcpServers: McpServerConfig[]
  whisperModel: string
  autoApproveAgentTools: boolean
}

export interface AppInfo {
  mcpUrl: string
  mcpToken: string
  bridgePath: string
  electronPath: string
  claudeFound: string | null
  agyFound: string | null
  ffmpegFound: string | null
  version: string
}
