import type { AudioMixInput, Easing, Keyframe } from './types.ts'

const n = (v: number): string => String(Math.round(v * 10000) / 10000)

/** atempo accepts 0.5..100 per instance; chain instances for slower speeds. */
export function atempoChain(speed: number): string[] {
  const out: string[] = []
  let s = speed
  while (s < 0.5) {
    out.push('atempo=0.5')
    s /= 0.5
  }
  while (s > 100) {
    out.push('atempo=100')
    s /= 100
  }
  if (Math.abs(s - 1) > 1e-4) out.push(`atempo=${n(s)}`)
  return out
}

/** ffmpeg form of the easing curves in anim.ts; k is the progress through the segment, 0..1. */
const CURVE: Partial<Record<Easing, (k: string) => string>> = {
  'ease-in': (k) => `pow(${k},3)`,
  'ease-out': (k) => `(1-pow(1-${k},3))`,
  'ease-in-out': (k) => `if(lt(${k},0.5),4*pow(${k},3),1-pow(2-2*${k},3)/2)`
}

/** ffmpeg expression of keyframes over t (seconds from clip start). */
export function keyframeExpr(kfs: Keyframe[]): string {
  const k = [...kfs].sort((a, b) => a.t - b.t)
  let e = n(k[k.length - 1].v)
  for (let i = k.length - 2; i >= 0; i--) {
    const a = k[i]
    const b = k[i + 1]
    const span = b.t - a.t
    const curve = a.ease && CURVE[a.ease]
    const ramp = curve ? curve(`((t-${n(a.t)})/${n(span)})`) : `(t-${n(a.t)})/${n(span)}`
    const seg = a.ease === 'hold' || span <= 0 ? n(a.v) : `${n(a.v)}+(${n(b.v - a.v)})*${ramp}`
    e = `if(lt(t,${n(b.t)}),${seg},${e})`
  }
  return `if(lt(t,${n(k[0].t)}),${n(k[0].v)},${e})`
}

/** Mono goes to both speakers at full level, as in the preview (a plain upmix is 3 dB quieter). */
export const STEREO = 'aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC'
const RATE = 48000
const samples = (t: number): number => Math.max(0, Math.round(t * RATE))
// a file is read by one decoder unless its clips are further apart than this (seconds)
const GAP = 30

/**
 * ffmpeg input args + filter_complex for the export soundtrack.
 * `firstIndex` is the ffmpeg input index of the first audio input (the video pipe is 0).
 * Each file is decoded once and split per clip, and clips that do not overlap play back to back
 * in one lane, so a timeline cut into hundreds of pieces stays a few inputs and never drifts.
 */
export function buildAudioMix(inputs: AudioMixInput[], firstIndex: number, total: number): { args: string[]; filter: string; label: string } {
  if (inputs.length === 0) return { args: [], filter: `anullsrc=r=${RATE}:cl=stereo,atrim=0:${n(total)}[aout]`, label: '[aout]' }
  const args: string[] = []
  const chains: string[] = []
  const source = new Map<AudioMixInput, { label: string; from: number }>()
  const byPath = new Map<string, AudioMixInput[]>()
  for (const inp of inputs) byPath.set(inp.path, [...(byPath.get(inp.path) ?? []), inp])
  let k = 0
  for (const [path, uses] of byPath) {
    const groups: { from: number; to: number; uses: AudioMixInput[] }[] = []
    for (const u of [...uses].sort((a, b) => a.srcIn - b.srcIn)) {
      let g = groups[groups.length - 1]
      if (!g || u.srcIn > g.to + GAP) groups.push((g = { from: u.srcIn, to: u.srcIn, uses: [] }))
      g.uses.push(u)
      g.to = Math.max(g.to, u.srcIn + u.srcDuration)
    }
    for (const g of groups) {
      args.push('-ss', n(g.from), '-t', n(g.to - g.from + 0.05), '-i', path)
      const outs = g.uses.map((u, j) => {
        source.set(u, { label: `s${k}_${j}`, from: g.from })
        return `[s${k}_${j}]`
      })
      chains.push(`[${firstIndex + k}:a]${STEREO},aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=${outs.length}${outs.join('')}`)
      k++
    }
  }

  // greedy lanes of clips that do not overlap; a lane is one concat, read in timeline order
  const lanes: AudioMixInput[][] = []
  for (const inp of [...inputs].sort((a, b) => a.start - b.start)) {
    const lane = lanes.find((l) => samples(l[l.length - 1].start + l[l.length - 1].duration) <= samples(inp.start))
    if (lane) lane.push(inp)
    else lanes.push([inp])
  }
  const laneLabels = lanes.map((lane, li) => {
    const segs = lane.map((inp, j) => {
      const { label, from } = source.get(inp)!
      const a = inp.srcIn - from
      // exact sample count up to the next clip (or the clip end), so later clips stay in place
      const len = samples(j + 1 < lane.length ? lane[j + 1].start : inp.start + inp.duration) - samples(inp.start)
      const f = [`atrim=start=${n(a)}:end=${n(a + inp.srcDuration)}`, 'asetpts=PTS-STARTPTS', ...atempoChain(inp.speed), `atrim=end=${n(inp.duration)}`]
      if (inp.volumeKeyframes && inp.volumeKeyframes.length) f.push(`volume='${n(inp.volume)}*(${keyframeExpr(inp.volumeKeyframes)})':eval=frame`)
      else if (Math.abs(inp.volume - 1) > 1e-4) f.push(`volume=${n(inp.volume)}`)
      if (inp.fadeIn > 0) f.push(`afade=t=in:st=0:d=${n(inp.fadeIn)}`)
      if (inp.fadeOut > 0) f.push(`afade=t=out:st=${n(Math.max(0, inp.duration - inp.fadeOut))}:d=${n(inp.fadeOut)}`)
      f.push(`apad=whole_len=${len}`, `atrim=end_sample=${len}`)
      chains.push(`[${label}]${f.join(',')}[l${li}_${j}]`)
      return `[l${li}_${j}]`
    })
    const lead = samples(lane[0].start)
    chains.push(`${segs.join('')}concat=n=${segs.length}:v=0:a=1${lead > 0 ? `,adelay=delays=${lead}S:all=1` : ''}[lane${li}]`)
    return `[lane${li}]`
  })
  // what would clip is turned down for that moment; everything below full scale stays as it is. The silence at the end
  // has a length: ffmpeg does not always end when it could go on forever (two clips of one file with different ends)
  const tail = `alimiter=limit=1:attack=2:release=60:level=false:latency=true,atrim=0:${n(total)},apad=whole_dur=${n(total)}[aout]`
  const mix = laneLabels.length === 1 ? `${laneLabels[0]}${tail}` : `${laneLabels.join('')}amix=inputs=${laneLabels.length}:normalize=0:dropout_transition=0,${tail}`
  return { args, filter: [...chains, mix].join(';'), label: '[aout]' }
}
