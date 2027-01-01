// What Cutwise measures in a finished video (main/measurer.ts) and in raw footage. Places and sizes are 0..1 of the picture.

export interface Shot {
  start: number // seconds
  end: number
  /** How far the picture closes in (above 1) or opens (below 1) in the first moments: the punch zoom. */
  punch: number
  /** Growth of the picture per second after that. */
  drift: number
}

export interface Flash {
  t: number // first frame that is brighter or tinted
  peak: number // seconds from the start to the strongest frame
  gone: number // seconds from the start until the picture is back
  gain: [number, number, number] // red, green, blue at the strongest frame, as a multiple of the normal picture
  color: string // white, red, green, yellow, magenta, cyan, blue or black
}

export interface CaptionShown {
  start: number // seconds
  end: number
  x: number // middle
  y: number
  width: number
  letters: number // height of a capital
  count: number // letters that stand there at most
  color: string // #rrggbb
  /** Times at which more letters joined while the old ones stayed: words that build up a line. */
  grows: number[]
}

export interface CaptionFacts {
  shown: CaptionShown[]
  /** Colours of the letters with their share of the captions. */
  colors: { color: string; share: number }[]
  x: number
  y: number
  letters: number // height of a capital, 0..1 of the picture height
  widest: number // widest line, 0..1 of the picture width
  /** Size of a new caption against its size at rest, one value for every 1/60 s, up to the first that is at rest. */
  pop: number[]
  /** Dark line around the letters, as a share of the letter height. 0 = none. */
  outline: number
}

/** Brightness of the darkest and lightest 2 % and mean saturation, all 0..1. */
export interface Look {
  black: number
  white: number
  saturation: number
}

/** A face: middle, width, and how sure the detector is. */
export type Face = [x: number, y: number, width: number, score: number]

export interface Measured {
  duration: number
  width: number
  height: number
  fps: number
  shots: Shot[]
  flashes: Flash[]
  captions: CaptionFacts | null
  /** Where the largest face usually is, and in what share of the looked-at frames there is one. */
  face: { x: number; y: number; width: number; shown: number } | null
  look: Look
  /** Fine against medium detail: .32 is ordinary footage that was enlarged, .35 and more is crisp or was sharpened. */
  detail: number
  /** Loudness, true peak, and how far the sound falls between the words (music or noise under the voice). */
  sound: { lufs: number; peak: number; gaps: number } | null
}

/** Raw footage: who is where, and how bright, crisp and loud it is. */
export interface Studied {
  faces: { t: number; faces: Face[] }[]
  look: Look
  /** As in Measured, for a crop of the size an edit shows. */
  detail: number
  lufs: number | null
  /** Level of the voice band every 10 ms (dB), for each part that was looked at. */
  voice: { start: number; levels: number[] }[]
}
