import type { CaptionMode, Filters, Project, ShapeKind, ShapeProps, TextStyle, Track, Transform } from './types.ts'

export const FILTER_DEFAULTS: Filters = {
  brightness: 1,
  contrast: 1,
  saturation: 1,
  hue: 0,
  sharpen: 0,
  blur: 0,
  grayscale: 0,
  sepia: 0,
  invert: 0
}

/** Color of new shapes and templates. */
export const ACCENT = '#e5531a'

export function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}`
}

export function defaultTransform(): Transform {
  return { x: 0.5, y: 0.5, scale: 1, rotation: 0, opacity: 1 }
}

export function defaultTextStyle(over: Partial<TextStyle> = {}): TextStyle {
  return {
    fontFamily: 'Montserrat',
    fontSize: 72,
    fontWeight: 800,
    italic: false,
    color: '#ffffff',
    align: 'center',
    lineHeight: 1.15,
    letterSpacing: 0,
    maxWidth: 0.85,
    uppercase: false,
    stroke: null,
    shadow: { color: 'rgba(0,0,0,0.55)', blur: 12, x: 0, y: 4 },
    background: null,
    ...over
  }
}

export const SHAPE_NAMES: Record<ShapeKind, string> = { rect: 'Rectangle', ellipse: 'Ellipse', line: 'Line', arrow: 'Arrow', triangle: 'Triangle', star: 'Star' }

export function defaultShape(over: Partial<ShapeProps> = {}): ShapeProps {
  return { kind: 'rect', width: 400, height: 240, fill: ACCENT, stroke: null, strokeWidth: 0, radius: 24, ...over }
}

export function newTrack(kind: Track['kind'], name: string): Track {
  return { id: uid('t'), kind, name, muted: false, hidden: false, locked: false, volume: 1 }
}

export function newProject(): Project {
  return {
    version: 1,
    name: 'Untitled project',
    width: 1920,
    height: 1080,
    fps: 30,
    background: '#000000',
    tracks: [newTrack('visual', 'Video 1'), newTrack('audio', 'Audio 1')],
    clips: [],
    assets: [],
    markers: []
  }
}

export const RESOLUTION_PRESETS: { id: string; label: string; width: number; height: number }[] = [
  { id: '16:9', label: 'Landscape 16:9 (1920×1080)', width: 1920, height: 1080 },
  { id: '16:9-4k', label: 'Landscape 4K (3840×2160)', width: 3840, height: 2160 },
  { id: '16:9-720', label: 'Landscape 720p (1280×720)', width: 1280, height: 720 },
  { id: '9:16', label: 'Vertical 9:16 (1080×1920)', width: 1080, height: 1920 },
  { id: '1:1', label: 'Square 1:1 (1080×1080)', width: 1080, height: 1080 },
  { id: '4:5', label: 'Portrait 4:5 (1080×1350)', width: 1080, height: 1350 },
  { id: '21:9', label: 'Cinematic 21:9 (2560×1080)', width: 2560, height: 1080 }
]

/** One-click color looks, expressed with the supported filters. */
export const LOOKS: Record<string, Partial<Filters>> = {
  none: {},
  cinematic: { contrast: 1.15, saturation: 0.82, brightness: 0.97, hue: -6 },
  vivid: { saturation: 1.45, contrast: 1.12 },
  warm: { sepia: 0.22, saturation: 1.18, brightness: 1.03 },
  cool: { hue: 12, saturation: 0.9, brightness: 1.02 },
  vintage: { sepia: 0.4, contrast: 0.9, brightness: 1.06, saturation: 0.85 },
  bw: { grayscale: 1, contrast: 1.2 },
  noir: { grayscale: 1, contrast: 1.55, brightness: 0.9 },
  faded: { contrast: 0.82, brightness: 1.08, saturation: 0.78 },
  dreamy: { brightness: 1.1, saturation: 1.15, contrast: 0.92, blur: 0.6 },
  punchy: { contrast: 1.3, saturation: 1.2, brightness: 0.98 }
}

export const TEXT_PRESETS: Record<string, { label: string; text: string; style: Partial<TextStyle>; y?: number }> = {
  title: { label: 'Title', text: 'Your Title', style: { fontFamily: 'Bebas Neue', fontSize: 160, fontWeight: 400, letterSpacing: 4 }, y: 0.45 },
  subtitle: { label: 'Subtitle', text: 'A short subtitle', style: { fontSize: 56, fontWeight: 600 }, y: 0.6 },
  body: { label: 'Body', text: 'Body text', style: { fontFamily: 'Segoe UI', fontSize: 44, fontWeight: 500, shadow: null } },
  outline: {
    label: 'Outline',
    text: 'OUTLINE',
    style: { fontSize: 110, fontWeight: 900, color: '#ffffff', stroke: { color: '#000000', width: 10 }, uppercase: true, shadow: null }
  },
  boxed: {
    label: 'Boxed',
    text: 'Boxed label',
    style: { fontSize: 54, fontWeight: 700, color: '#111111', background: { color: '#ffd84d', padding: 22, radius: 14 }, shadow: null }
  },
  neon: {
    label: 'Neon',
    text: 'NEON',
    style: { fontSize: 120, fontWeight: 800, color: '#7df9ff', shadow: { color: '#00e5ff', blur: 30, x: 0, y: 0 } }
  },
  meme: {
    label: 'Impact',
    text: 'TOP TEXT',
    style: { fontFamily: 'Impact', fontSize: 120, fontWeight: 400, uppercase: true, stroke: { color: '#000000', width: 8 }, shadow: null },
    y: 0.12
  }
}

export interface CaptionPreset {
  label: string
  mode: CaptionMode
  y: number
  maxWords: number
  highlightColor: string
  style: Partial<TextStyle>
}

export const CAPTION_PRESETS: Record<string, CaptionPreset> = {
  bold: {
    label: 'Bold karaoke',
    mode: 'karaoke',
    y: 0.74,
    maxWords: 4,
    highlightColor: '#ffe14d',
    style: { fontFamily: 'Montserrat', fontSize: 78, fontWeight: 900, uppercase: true, stroke: { color: '#000000', width: 9 }, shadow: { color: 'rgba(0,0,0,0.6)', blur: 10, x: 0, y: 5 } }
  },
  word: {
    label: 'One word pop',
    mode: 'word',
    y: 0.55,
    maxWords: 1,
    highlightColor: '#ffffff',
    style: { fontFamily: 'Bebas Neue', fontSize: 170, fontWeight: 400, letterSpacing: 2, stroke: { color: '#000000', width: 10 }, shadow: null }
  },
  boxed: {
    label: 'Boxed',
    mode: 'phrase',
    y: 0.86,
    maxWords: 7,
    highlightColor: '#ffffff',
    style: { fontFamily: 'Segoe UI', fontSize: 50, fontWeight: 600, color: '#ffffff', background: { color: 'rgba(0,0,0,0.72)', padding: 16, radius: 10 }, shadow: null, maxWidth: 0.8 }
  },
  minimal: {
    label: 'Minimal',
    mode: 'phrase',
    y: 0.88,
    maxWords: 8,
    highlightColor: '#ffffff',
    style: { fontFamily: 'Segoe UI', fontSize: 48, fontWeight: 600, shadow: { color: 'rgba(0,0,0,0.85)', blur: 8, x: 0, y: 2 }, maxWidth: 0.8 }
  },
  neon: {
    label: 'Neon karaoke',
    mode: 'karaoke',
    y: 0.76,
    maxWords: 3,
    highlightColor: '#39ff14',
    style: { fontFamily: 'Montserrat', fontSize: 80, fontWeight: 900, uppercase: true, color: '#ffffff', shadow: { color: '#ff2bd6', blur: 24, x: 0, y: 0 }, stroke: null }
  }
}

export const TRANSITION_TYPES = [
  'fade',
  'dip-black',
  'slide-left',
  'slide-right',
  'slide-up',
  'slide-down',
  'zoom-in',
  'zoom-out',
  'wipe-left',
  'wipe-right',
  'blur',
  'pop',
  'spin',
  'typewriter'
] as const

export const BLEND_MODES = ['source-over', 'screen', 'multiply', 'overlay', 'lighten', 'darken', 'color-dodge', 'difference', 'soft-light', 'hard-light'] as const

export const FONT_FAMILIES = [
  'Montserrat',
  'Bebas Neue',
  'Anton',
  'Poppins',
  'Segoe UI',
  'Arial',
  'Impact',
  'Georgia',
  'Times New Roman',
  'Courier New',
  'Trebuchet MS',
  'Verdana',
  'Comic Sans MS',
  'Segoe UI Emoji'
]
