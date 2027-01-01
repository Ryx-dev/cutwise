// Editing styles for the Mimic tab: how a finished video is cut, captioned, lit and mixed, as numbers that can be put on
// other footage. Two come with the app, the others are learned from a video (styleFrom) and refined by Claude.
import type { Look, Measured } from './measured.ts'
import type { TranscriptWord } from './types.ts'

export interface MimicFlash {
  name: string // red, green, white ...
  color: string // hex of the light
  strength: number // brightness of that color at the peak (light), or opacity (cover, add, overlay)
  mode: 'light' | 'cover' | 'add' | 'overlay'
  rise: number // seconds to the peak
  fall: number // seconds from the peak until it is gone
  words: string[] // spoken words that set it off, in capitals
  sound: string | null // one of MIMIC_SOUNDS or a sound of the style's own kit
}

export interface MimicStyle {
  id: string
  name: string
  about: string
  builtin?: boolean
  /** The video it was learned from, and a copy of it for the player if that cannot play the file itself. */
  source?: string
  playable?: string
  /** A frame of that video, as a data URL. */
  poster?: string
  canvas: { width: number; height: number; fps: number }
  length: [number, number] // seconds, shortest and longest
  cuts: { every: number; min: number } // usual and shortest seconds between two framing changes
  /** Zoom at the start of a shot: `in` starts wider and closes in, `out` starts closer and opens. 1 = none. */
  punch: { in: number; out: number; seconds: number }
  drift: number // slow zoom after that, share of the size per second
  /** Hand-held movement: degrees, px, and seconds from one side to the other. */
  sway?: { degrees: number; px: number; seconds: number }
  face: { y: number; width: number } // where faces sit in the frame and how wide they are, 0..1 of the frame
  captions: {
    mode: 'word' | 'build' | 'phrase' | 'none'
    font: string
    weight: number
    italic: boolean
    size: number // px
    spacing: number // px
    y: number // middle of the capitals, 0..1
    width: number // of the widest line, 0..1; longer ones wrap
    upper: boolean
    marks: 'all' | 'shout' | 'loud' | 'none' // punctuation that stays: everything; ! ? ... and a full stop becomes !; only ! ? ...; only !
    words: number // most words on the screen at once
    color: string // of the first speaker
    colors: string[] // of the next speakers
    accents: { color: string; words: string[] }[] // key words in their own color
    outline: { color: string; width: number; join: 'round' | 'miter' } | null
    shadow: boolean
    glow: number // px
    pop: number[] // size of a new caption, one value for every 1/60 s
    fade: number // seconds in which a word of a building line appears
  }
  flashes: MimicFlash[]
  flashGap: number // shortest seconds between two flashes
  opener: { flash: string; sound: string | null } | null // on the first frame
  freeze: number // seconds the last picture stands still at the end, 0 = hard stop
  look: Look & { sharpen: number } // sharpen: 0..1, for ordinary footage; crisp footage gets less
  sound: { lufs: number; music: number | null } // music: dB against the voice, null = none
  notes: string // for Claude: when to do what
  /** Usual range of each number in finished videos of this style; the length has its own above. */
  target: Partial<Record<TargetName, [number, number]>>
}

// ---------- numbers to compare ----------

export const STATS = {
  length: ['Length', 's', 1],
  changes: ['Framing changes a minute', '', 0],
  shot: ['Usual shot', 's', 2],
  punchIn: ['Punch in', '×', 2],
  punchOut: ['Punch out', '×', 2],
  captions: ['Captions a second', '', 1],
  blank: ['Time without a caption', '%', 0],
  captionY: ['Caption height in the frame', '%', 0],
  letters: ['Letter height', '%', 1],
  pop: ['Biggest pop', '×', 2],
  flashes: ['Flashes a minute', '', 0],
  lufs: ['Loudness', 'LUFS', 1],
  saturation: ['Color strength', '%', 0],
  white: ['Brightest parts', '%', 0],
  detail: ['Crispness', '%', 0]
} as const satisfies Record<string, readonly [string, string, number]>
export type StatName = keyof typeof STATS
type TargetName = Exclude<StatName, 'length'>
export type Stats = Partial<Record<StatName, number>>

const mid = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b)
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0
}
const r = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

/** A shot counts as punched in or out when the picture grows or shrinks by more than this in its first moments. */
const PUNCH = 0.08

export function statsOf(m: Measured): Stats {
  const minutes = m.duration / 60
  const ins = m.shots.map((s) => s.punch).filter((p) => p > 1 + PUNCH && p < 1.6)
  const outs = m.shots.map((s) => s.punch).filter((p) => p < 1 - PUNCH && p > 0.6)
  const caps = m.captions?.shown ?? []
  const shown = caps.reduce((n, c) => n + c.end - c.start, 0)
  return {
    length: r(m.duration, 2),
    changes: r(m.shots.length / minutes, 1),
    shot: r(mid(m.shots.map((s) => s.end - s.start)), 2),
    ...(ins.length > 1 ? { punchIn: r(mid(ins), 2) } : {}),
    ...(outs.length > 1 ? { punchOut: r(mid(outs), 2) } : {}),
    ...(m.captions
      ? { captions: r(caps.length / m.duration, 2), blank: r(clamp(1 - shown / m.duration, 0, 1) * 100, 1), captionY: r(m.captions.y * 100, 1), letters: r(m.captions.letters * 100, 2), pop: Math.max(1, ...m.captions.pop) }
      : {}),
    flashes: r(m.flashes.length / minutes, 1),
    ...(m.sound ? { lufs: m.sound.lufs } : {}),
    saturation: r(m.look.saturation * 100, 1),
    white: r(m.look.white * 100, 1),
    detail: r(m.detail * 100, 1)
  }
}

/** How far a number may be from the reference and still read as the same style: a share of it, but at least so much. */
const ROOM: Record<TargetName, [share: number, least: number]> = {
  changes: [0.35, 6],
  shot: [0.35, 0.25],
  punchIn: [0.05, 0.05],
  punchOut: [0.05, 0.05],
  captions: [0.35, 0.5],
  blank: [0.4, 12],
  captionY: [0, 3],
  letters: [0.08, 0.2],
  pop: [0.05, 0.04],
  flashes: [0.45, 5],
  lufs: [0, 1],
  saturation: [0.3, 8],
  white: [0.1, 6],
  detail: [0.08, 2.5]
}
export const targetOf = ({ length: _l, ...stats }: Stats): MimicStyle['target'] =>
  Object.fromEntries(
    (Object.entries(stats) as [TargetName, number][]).map(([k, v]) => {
      const room = Math.max(ROOM[k][1], Math.abs(v) * ROOM[k][0])
      const unit = STATS[k][1]
      return [k, [r(unit === 'LUFS' ? v - room : Math.max(0, v - room), 2), r(unit === '%' ? Math.min(100, v + room) : v + room, 2)]]
    })
  )

/** What only a style with captions has. */
const OF_CAPTIONS: StatName[] = ['captions', 'blank', 'captionY', 'letters', 'pop']

export interface CompareRow {
  name: string
  unit: string
  want: [number, number]
  got: number | null
  ok: boolean
}
/** Every number the style has a range for, against a finished edit. */
export function compareStyle(style: MimicStyle, m: Measured): CompareRow[] {
  const got = statsOf(m)
  return (Object.keys(STATS) as StatName[]).flatMap((k) => {
    const want = k === 'length' ? style.length : style.target[k]
    if (!want || (style.captions.mode === 'none' && OF_CAPTIONS.includes(k))) return []
    const [name, unit, digits] = STATS[k]
    const [low, high] = want.map((x) => r(x, digits))
    const v = got[k] === undefined ? null : r(got[k], digits)
    // judged as shown: a rounded number next to its rounded range
    return [{ name, unit, want: [low, high], got: v, ok: v !== null && v >= low && v <= high }]
  })
}

/** Crispness (Measured.detail) of ordinary footage that fills an upright frame, and what full sharpening adds to it. */
export const CRISP = { plain: 0.32, sharpened: 0.032 }

// ---------- styles that come with the app ----------

/** Sounds in resources/sfx, made for Cutwise, free to use. */
export const MIMIC_SOUNDS = ['red_hit', 'green_ding', 'yellow_pop', 'magenta_chime', 'cyan_bell', 'whoosh', 'drop', 'air'] as const
const SOUND_FOR: Record<string, string> = { red: 'red_hit', green: 'green_ding', yellow: 'yellow_pop', magenta: 'magenta_chime', cyan: 'cyan_bell', blue: 'cyan_bell', white: 'whoosh', black: 'drop' }

const RED = 'NO NOT NEVER NOTHING CANT WONT HATE PAIN HURT HURTS DEAD DIE KILL LOSE LOST WRONG BAD BROKE STOP FAKE SCARED HIT'.split(' ')
const GREEN = 'YES YEAH WIN WON LOVE MONEY PAY PAID RICH MARRIED WIFE GOAL CHAMPION BEST PERFECT FREE HAPPY'.split(' ')

export const MIMIC_PRESETS: MimicStyle[] = [
  {
    id: 'clippingmania',
    name: 'ClippingMania',
    about: 'One huge word at a time, a punch zoom or cut every second, white, red and green hits.',
    builtin: true,
    canvas: { width: 1080, height: 1920, fps: 60 },
    length: [9, 30],
    cuts: { every: 1.3, min: 0.8 },
    punch: { in: 1.25, out: 0.82, seconds: 0.183 },
    drift: 0.03,
    face: { y: 0.42, width: 0.5 },
    captions: {
      mode: 'word',
      font: 'Bebas Neue',
      weight: 400,
      italic: false,
      size: 127,
      spacing: -2,
      y: 0.5,
      width: 0.92,
      upper: true,
      marks: 'shout',
      words: 1,
      color: '#faff0a',
      colors: ['#16fffb', '#f146f6'],
      accents: [],
      outline: { color: '#000000', width: 10, join: 'miter' },
      shadow: false,
      glow: 0,
      pop: [0.73, 0.91, 1.09, 1.23, 1.18, 1.09],
      fade: 0
    },
    flashes: [
      { name: 'white', color: '#ffffff', strength: 2.1, mode: 'light', rise: 0.117, fall: 0.3, words: [], sound: 'white_hit' },
      { name: 'red', color: '#ff1b35', strength: 1.44, mode: 'light', rise: 0.117, fall: 0.3, words: RED, sound: 'red_hit' },
      { name: 'green', color: '#4eff40', strength: 1.8, mode: 'light', rise: 0.117, fall: 0.3, words: GREEN, sound: 'green_small' }
    ],
    flashGap: 2,
    opener: { flash: 'white', sound: 'opener_rise' },
    freeze: 0,
    look: { black: 0.045, white: 0.9, saturation: 0.4, sharpen: 1 },
    sound: { lufs: -13.5, music: -11.6 },
    notes: `Built like the clippingmania-style skill, measured on 14 shorts of the channel.
Moment: one thing or change that anyone understands with the sound off. Hook = the first spoken line and the face saying it, first word at 0.00 s, no title card. Setup 0-3 s, reactions, payoff at the end, hard stop .1-1.3 s after the last word.
Framing: close on the speaker's face (face about half the frame, eyes at 42 %). Punches alternate in and out. A shot of two people talking to each other: split. A place or a group: wide. Cut to whoever reacts.
Captions: one word each; tiny words may pair (I JUST, TO THE). End a sentence with "!", keep "?" and "...", no commas. who 1 yellow, 2 cyan, 3 purple. Actions in asterisks in white (*LAUGHS*). Swears lose a letter (F*CK).
Flashes: white = emphasis or a cut, red = no, denial, pain, green = yes, money, a win, love. One every 1.5-7 s, never more than 3 in a second.`,
    target: { changes: [28, 80], shot: [0.75, 1.5], punchIn: [1.18, 1.3], punchOut: [0.78, 0.87], captions: [1.8, 5], blank: [0, 25], captionY: [48, 52], letters: [4.4, 4.9], pop: [1.18, 1.28], flashes: [8.5, 40], lufs: [-14.5, -12.5], saturation: [24, 60], white: [78, 100], detail: [32.5, 48] }
  },
  {
    id: 'deagzzz',
    name: 'deagzzz',
    about: 'A small story: whole lines that light up word by word, colored hits, a hand-held sway and a frozen ending.',
    builtin: true,
    canvas: { width: 1440, height: 1920, fps: 60 },
    length: [20, 60],
    cuts: { every: 2, min: 0.9 },
    punch: { in: 1, out: 1, seconds: 0.2 },
    drift: 0.02,
    sway: { degrees: 0.8, px: 12.7, seconds: 1.05 },
    face: { y: 0.4, width: 0.26 },
    captions: {
      mode: 'build',
      font: 'LEMON MILK',
      weight: 700,
      italic: false,
      size: 81.7,
      spacing: 5.8,
      y: 0.5,
      width: 0.75,
      upper: true,
      marks: 'loud',
      words: 6,
      color: '#fbf8fa',
      colors: ['#fbf8fa', '#fbf8fa'],
      accents: [
        { color: '#fb1504', words: [...RED, 'FIGHT', 'ROB', 'STEAL', 'PUNCH', 'SLAP', 'HELL', 'POLICE'] },
        { color: '#08fa07', words: [...GREEN.filter((w) => w !== 'LOVE' && w !== 'WIFE'), 'GOOD', 'NICE', 'THANK', 'LETS'] },
        { color: '#ff00f0', words: ['LOVE', 'WIFE', 'MARRY', 'KISS', 'HEART'] }
      ],
      outline: null,
      shadow: true,
      glow: 26,
      pop: [],
      fade: 0.108
    },
    flashes: [
      { name: 'red', color: '#ff0000', strength: 0.75, mode: 'add', rise: 0, fall: 0.5, words: RED, sound: 'red_hit' },
      { name: 'green', color: '#00ff00', strength: 0.75, mode: 'add', rise: 0, fall: 0.5, words: GREEN, sound: 'green_ding' },
      { name: 'yellow', color: '#ffee00', strength: 0.75, mode: 'overlay', rise: 0, fall: 0.5, words: ['WHAT', 'WHY', 'HOW', 'WAIT'], sound: 'yellow_pop' },
      { name: 'magenta', color: '#ff00d7', strength: 0.75, mode: 'add', rise: 0, fall: 0.5, words: ['LOVE', 'WIFE', 'MARRY', 'KISS'], sound: 'magenta_chime' },
      { name: 'cyan', color: '#00fffd', strength: 0.75, mode: 'add', rise: 0, fall: 0.5, words: [], sound: 'cyan_bell' }
    ],
    flashGap: 5,
    opener: null,
    freeze: 2.2,
    look: { black: 0.05, white: 0.91, saturation: 0.4, sharpen: 0.75 },
    sound: { lufs: -13.1, music: -9.6 },
    notes: `Built like the deagzzz-style skill, measured on 13 shorts of the channel.
Story in its real order, 20-60 s. First word at 0-0.2 s on a picture already in mid-action. The first line is a question, a claim or something odd that the rest answers. Cut pauses out only when nothing happens.
Framing: the person who matters at 40 % height, follow them. The picture sways slowly all the time.
Captions: the sentence is white, only the words that matter are colored: green yes, red no or pain, yellow question or surprise, magenta love, cyan names and places. One or two rows, no commas, no full stops.
Cuts: three of four are plain. A jump in time or place comes in with enter: blur.
Flashes: about one every 9 s, exactly on the word, each color with its own sound.
Ending: the last picture freezes 1.9-2.6 s with one joke line of 2 to 4 words under it (text option of mimic_apply). To freeze a better face, end with a shot of 0.05 s of it.`,
    target: { changes: [15, 52], shot: [0.9, 3.4], captionY: [45, 55], letters: [3.1, 3.6], flashes: [4, 32], lufs: [-14.1, -12.1], saturation: [24, 60], white: [78, 100], detail: [32.5, 48] }
  }
]

// ---------- learning a style from what was measured ----------

const cap = (s: string): string => s.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '')
const hexOf = (c: number[]): string => '#' + c.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('')
const isWhite = (hex: string): boolean => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  return Math.min(...c) > 215
}
/** Usual frame sizes: 1080 on the short side, or the size of the video itself when it is larger. */
function canvasOf(m: Measured): MimicStyle['canvas'] {
  const k = Math.max(1, 1080 / Math.min(m.width, m.height))
  const even = (v: number): number => Math.round((v * k) / 2) * 2
  return { width: even(m.width), height: even(m.height), fps: [24, 25, 30, 50, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a)) }
}

/**
 * The style as far as numbers alone can tell. `capital`: height of a capital letter of a font, as a share of its size.
 * Claude replaces what needs eyes: the font, the meaning of colors, the notes.
 */
export function styleFrom(m: Measured, words: TranscriptWord[], o: { id: string; name: string; source?: string; font?: string; weight?: number; capital: (font: string, weight: number) => number }): MimicStyle {
  const s = statsOf(m)
  const c = m.captions
  const canvas = canvasOf(m)
  const font = o.font ?? 'Montserrat'
  const weight = o.weight ?? 900
  const spoken = (from: number, to: number): string[] => words.filter((w) => w.start >= from && w.start < to).map((w) => cap(w.text)).filter(Boolean)
  // told by the letters: speech recognition hears too many words, or too few
  const counts = (c?.shown ?? []).map((x) => x.count).sort((a, b) => a - b)
  const building = c ? c.shown.filter((x) => x.grows.length).length > c.shown.length * 0.4 : false
  const mode = !c ? 'none' : building ? 'build' : mid(counts) >= 7 ? 'phrase' : 'word'
  const inks = c ? c.colors.filter((x) => x.share >= 0.08) : []
  const loud = inks.filter((x) => !isWhite(x.color))
  // building lines are white with colored key words; single words have one color for every speaker
  const speakers = mode === 'word' && loud.length ? loud : inks.slice(0, 1)
  const accents = mode === 'word' ? [] : loud
  const byColor = new Map<string, typeof m.flashes>()
  for (const f of m.flashes) byColor.set(f.color, [...(byColor.get(f.color) ?? []), f])
  const lengths = m.shots.map((x) => x.end - x.start).sort((a, b) => a - b)
  const gaps = m.flashes.slice(1).map((f, i) => f.t - m.flashes[i].t)
  const lineHeight = (c?.letters ?? 0.045) * canvas.height
  return {
    id: o.id,
    name: o.name,
    about: '',
    source: o.source,
    canvas,
    length: [r(Math.min(m.duration, Math.max(5, Math.round(m.duration * 0.65))), 1), Math.ceil(m.duration * 1.4)],
    cuts: { every: clamp(r(s.shot ?? 2, 2), 0.4, 8), min: clamp(r(lengths[Math.floor(lengths.length * 0.2)] ?? 0.8, 2), 0.3, 6) },
    punch: { in: s.punchIn ?? 1, out: s.punchOut ?? 1, seconds: 0.18 },
    drift: clamp(r(mid(m.shots.filter((x) => x.end - x.start > 0.6).map((x) => Math.abs(x.drift))), 3), 0, 0.06),
    face: { y: clamp(m.face?.y ?? 0.42, 0.25, 0.6), width: clamp(m.face?.width ?? 0.4, 0.15, 0.6) },
    captions: {
      mode,
      font,
      weight,
      italic: false,
      size: r(lineHeight / o.capital(font, weight), 1),
      spacing: 0,
      y: c?.y ?? 0.7,
      width: c && mode !== 'word' ? clamp(r(c.widest * 1.03, 2), 0.3, 0.92) : 0.92,
      upper: true,
      marks: 'loud',
      words: mode === 'word' ? 1 : clamp(Math.round((counts[Math.floor(counts.length * 0.9)] ?? 0) / 4), 2, 10), // four letters are a usual word
      color: speakers[0]?.color ?? '#ffffff',
      colors: speakers.slice(1).map((x) => x.color),
      accents: accents.map((x) => ({ color: x.color, words: [] })),
      outline: c && c.outline >= 0.05 ? { color: '#000000', width: r(c.outline * lineHeight, 1), join: 'round' } : null,
      shadow: !c || c.outline < 0.05,
      glow: 0,
      pop: c ? c.pop.slice(0, -1) : [],
      fade: mode === 'build' ? 0.1 : 0
    },
    flashes: [...byColor].map(([name, all]) => {
      const gain = [0, 1, 2].map((k) => mid(all.map((f) => f.gain[k])))
      const top = Math.max(...gain)
      const rise = r(mid(all.map((f) => f.peak)), 3)
      return {
        name,
        color: hexOf(gain.map((g) => (name === 'white' ? 255 : (g / top) * 255))),
        strength: r(top, 2),
        mode: 'light' as const,
        rise,
        fall: r(Math.max(0.1, mid(all.map((f) => f.gone)) - rise), 3),
        words: name === 'white' ? [] : [...new Set(all.flatMap((f) => spoken(f.t - 0.12, f.t + 0.15)))],
        sound: SOUND_FOR[name] ?? 'whoosh'
      }
    }),
    flashGap: gaps.length ? clamp(r(Math.min(...gaps), 1), 0.8, 8) : 2,
    opener: m.flashes[0] && m.flashes[0].t < 0.2 ? { flash: m.flashes[0].color, sound: SOUND_FOR[m.flashes[0].color] ?? null } : null,
    freeze: 0,
    look: { ...m.look, sharpen: clamp(r((m.detail - CRISP.plain) / CRISP.sharpened, 2), 0, 1) },
    sound: { lufs: m.sound?.lufs ?? -14, music: null },
    notes: '',
    target: targetOf(s)
  }
}

/** What an edit can be made with. */
const LIMITS: Record<string, [number, number]> = {
  'canvas.width': [240, 4096], 'canvas.height': [240, 4096], 'canvas.fps': [10, 120], length: [1, 600],
  'cuts.every': [0.2, 60], 'cuts.min': [0.1, 60], 'punch.in': [1, 3], 'punch.out': [0.3, 1], 'punch.seconds': [0.03, 2], drift: [0, 0.3],
  'sway.degrees': [0, 15], 'sway.px': [0, 200], 'sway.seconds': [0.1, 20], 'face.y': [0, 1], 'face.width': [0.05, 1],
  'captions.weight': [100, 900], 'captions.size': [8, 600], 'captions.spacing': [-50, 100], 'captions.y': [0, 1], 'captions.width': [0.1, 1], 'captions.words': [1, 20],
  'captions.outline.width': [0, 60], 'captions.glow': [0, 200], 'captions.pop': [0.05, 5], 'captions.fade': [0, 3],
  'flashes.strength': [0, 4], 'flashes.rise': [0, 1], 'flashes.fall': [0.02, 5], flashGap: [0, 60], freeze: [0, 10],
  'look.black': [0, 1], 'look.white': [0, 1], 'look.saturation': [0, 1], 'look.sharpen': [0, 1], 'sound.lufs': [-40, -5], 'sound.music': [-60, 12]
}

/**
 * Put changes from Claude into a style. Only fields the style knows, only values of the right kind; a flash that is
 * named again keeps what is not mentioned. Throws with a sentence Claude can act on.
 */
export function changeStyle(style: MimicStyle, changes: Record<string, unknown>): MimicStyle {
  const fixed = ['id', 'builtin', 'source', 'playable', 'poster', 'target']
  const model: Record<string, unknown> = { ...style, sway: style.sway ?? { degrees: 0.8, px: 12, seconds: 1 }, opener: style.opener ?? { flash: '', sound: null }, captions: { ...style.captions, outline: style.captions.outline ?? { color: '', width: 0, join: 'round' } } }
  const flash = { name: '', color: '#ffffff', strength: 1.5, mode: 'light', rise: 0.1, fall: 0.3, words: [] as string[], sound: null as string | null }
  const nullable = ['sway', 'opener', 'captions.outline', 'sound.music', 'opener.sound', 'flashes.sound']
  const choices: Record<string, string[]> = { 'captions.mode': ['word', 'build', 'phrase', 'none'], 'captions.marks': ['all', 'shout', 'loud', 'none'], 'captions.outline.join': ['round', 'miter'], 'flashes.mode': ['light', 'cover', 'add', 'overlay'] }
  const sounds = [...new Set([...MIMIC_SOUNDS, ...style.flashes.map((f) => f.sound), style.opener?.sound])].filter((x) => x)
  const put = (now: unknown, want: unknown, like: unknown, path: string): unknown => {
    const key = path.replace(/\[\d+\]/g, '')
    if (want === null && nullable.includes(key)) return null
    const [low, high] = LIMITS[key] ?? [-Infinity, Infinity]
    const outside = (x: unknown): boolean => typeof x === 'number' && (x < low || x > high)
    if (Array.isArray(want) ? want.some(outside) : outside(want)) throw new Error(`${path} must be ${low} to ${high}.`)
    if (Array.isArray(like)) {
      if (!Array.isArray(want)) throw new Error(`${path} must be a list.`)
      if (key === 'flashes') return want.map((f, i) => put((now as MimicFlash[]).find((x) => x.name === f?.name) ?? flash, f, flash, `flashes[${i}]`))
      if (key === 'captions.accents') return want.map((a, i) => put({ color: '#ffffff', words: [] }, a, { color: '', words: [''] }, `captions.accents[${i}]`))
      const kind = ['length', 'captions.pop'].includes(key) ? 'number' : 'string'
      if (want.some((x) => typeof x !== kind || x === '' || (kind === 'number' && !Number.isFinite(x)))) throw new Error(`${path} must be a list of ${kind}s.`)
      if (key === 'length' && (want.length !== 2 || want[0] >= want[1])) throw new Error('length must be [shortest, longest] in seconds.')
      return key.endsWith('words') ? want.map((x) => cap(String(x))) : want
    }
    if (like && typeof like === 'object') {
      if (!want || typeof want !== 'object' || Array.isArray(want)) throw new Error(`${path || 'changes'} must be an object.`)
      const out: Record<string, unknown> = { ...((now ?? like) as object) }
      for (const [k, v] of Object.entries(want)) {
        const at = path ? `${path}.${k}` : k
        if (!(k in like) || (!path && fixed.includes(k))) throw new Error(`Unknown field ${at}. Fields: ${Object.keys(like).filter((x) => path || !fixed.includes(x)).join(', ')}.`)
        if (v !== undefined) out[k] = put(out[k], v, (like as Record<string, unknown>)[k], at)
      }
      return out
    }
    const kind = like === null ? (key === 'sound.music' ? 'number' : 'string') : typeof like
    if (typeof want !== kind || (kind === 'number' && !Number.isFinite(want))) throw new Error(`${path} must be a ${kind}.`)
    if (/\.sound$/.test(key) && !sounds.includes(want as string)) throw new Error(`${path} must be null or one of: ${sounds.join(', ')}.`)
    if (choices[key] && !choices[key].includes(want as string)) throw new Error(`${path} must be one of: ${choices[key].join(', ')}.`)
    if (/(^|\.)color$/.test(key) && !/^#[0-9a-f]{6}$/i.test(want as string)) throw new Error(`${path} must be a hex color such as #ffe14d.`)
    return want
  }
  const next = put(style, changes, model, '') as MimicStyle
  if (next.opener && !next.flashes.some((f) => f.name === next.opener!.flash)) throw new Error(`opener.flash must be the name of a flash: ${next.flashes.map((f) => f.name).join(', ') || 'this style has none'}.`)
  return next
}
