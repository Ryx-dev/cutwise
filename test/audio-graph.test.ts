import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evalKeyframes } from '../src/shared/anim.ts'
import { atempoChain, buildAudioMix, keyframeExpr } from '../src/shared/audio-graph.ts'
import type { AudioMixInput } from '../src/shared/types.ts'

const clip = (o: Partial<AudioMixInput> & Pick<AudioMixInput, 'path' | 'srcIn' | 'start' | 'duration'>): AudioMixInput => ({
  srcDuration: o.duration,
  speed: 1,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
  ...o
})

test('atempoChain chains instances outside 0.5..100', () => {
  assert.deepEqual(atempoChain(1), [])
  assert.deepEqual(atempoChain(2), ['atempo=2'])
  assert.deepEqual(atempoChain(0.25), ['atempo=0.5', 'atempo=0.5'])
})

test('keyframeExpr is piecewise linear and holds the ends', () => {
  assert.equal(keyframeExpr([{ t: 1, v: 1 }, { t: 0, v: 0 }]), 'if(lt(t,0),0,if(lt(t,1),0+(1)*(t-0)/1,1))')
})

test('keyframeExpr follows the easing the preview uses', () => {
  const ffmpegFns = { if: (c: number, a: number, b: number) => (c ? a : b), lt: (a: number, b: number) => Number(a < b), pow: Math.pow }
  const value = (expr: string, t: number): number => new Function('IF', 'lt', 'pow', 't', `return ${expr.replaceAll('if(', 'IF(')}`)(ffmpegFns.if, ffmpegFns.lt, ffmpegFns.pow, t)
  for (const ease of ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold'] as const) {
    const kfs = [{ t: 0.5, v: 1, ease }, { t: 2.5, v: 0.2, ease }, { t: 3, v: 0.9 }]
    const expr = keyframeExpr(kfs)
    for (let t = 0; t < 3.5; t += 0.13) assert.ok(Math.abs(value(expr, t) - evalKeyframes(kfs, t)) < 1e-3, `${ease} at ${t}`)
  }
})

test('cuts from one file share one input; overlapping clips get their own lane', () => {
  const cuts = Array.from({ length: 300 }, (_, i) => clip({ path: 'a.mp4', srcIn: i * 0.2, start: i * 0.1, duration: 0.1 }))
  const one = buildAudioMix(cuts, 1, 30)
  assert.equal(one.args.filter((a) => a === '-i').length, 1)
  assert.match(one.filter, /^\[1:a\]/)
  assert.match(one.filter, /concat=n=300:v=0:a=1/)
  assert.doesNotMatch(one.filter, /amix/)

  const music = clip({ path: 'm.mp3', srcIn: 0, start: 0, duration: 30, volume: 0.3 })
  const two = buildAudioMix([...cuts, music], 1, 30)
  assert.equal(two.args.filter((a) => a === '-i').length, 2)
  assert.match(two.filter, /amix=inputs=2:/)
})

test('a file used far apart gets one input per stretch', () => {
  const far = buildAudioMix([clip({ path: 'a.mp4', srcIn: 0, start: 0, duration: 2 }), clip({ path: 'a.mp4', srcIn: 3000, start: 2, duration: 2 })], 1, 4)
  assert.equal(far.args.filter((a) => a === '-i').length, 2)
})

test('empty timeline is silence', () => {
  assert.equal(buildAudioMix([], 1, 2).filter, 'anullsrc=r=48000:cl=stereo,atrim=0:2[aout]')
})

const ffmpeg: string | null = createRequire(import.meta.url)('ffmpeg-static')

test('ffmpeg: 300 cuts land on the exact sample, mono plays at full level, lanes mix', { skip: !ffmpeg || !existsSync(ffmpeg) }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cutwise-mix-'))
  const ff = (args: string[], maxBuffer = 1e6) => spawnSync(ffmpeg!, ['-hide_banner', '-v', 'error', '-y', ...args], { maxBuffer, timeout: 20_000 })
  try {
    const mono = join(dir, 'mono.wav')
    const right = join(dir, 'right.wav')
    // mono: 1 kHz bursts (amplitude 0.5) in the first 0.1 s of every 0.2 s
    assert.equal(ff(['-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,0.2),0.1)':s=48000:d=61", '-c:a', 'pcm_s16le', mono]).status, 0)
    // stereo at another rate: silent left, steady 1 kHz (0.25) on the right
    assert.equal(ff(['-f', 'lavfi', '-i', "aevalsrc='0|0.25*sin(2*PI*1000*t)':s=44100:d=50", '-c:a', 'pcm_f32le', right]).status, 0)

    // each burst placed 0.15 s apart, so the left channel is 0.1 s of tone then 0.05 s of silence
    const cuts = Array.from({ length: 300 }, (_, i) => clip({ path: mono, srcIn: i * 0.2, start: i * 0.15, duration: 0.1 }))
    const bed = clip({ path: right, srcIn: 0, start: 1, duration: 44 })
    const total = 45
    const mix = buildAudioMix([...cuts, bed], 0, total)
    const script = join(dir, 'graph.txt')
    writeFileSync(script, mix.filter)
    const out = ff([...mix.args, '-filter_complex_script', script, '-map', mix.label, '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], 64e6)
    assert.equal(out.status, 0, out.stderr.toString())
    const pcm = new Float32Array(out.stdout.buffer, out.stdout.byteOffset, out.stdout.byteLength / 4)
    assert.equal(pcm.length / 2, total * 48000)

    // burst onsets: first sample above 0.01 after a silent stretch
    const onsets: number[] = []
    let quiet = 48000
    let peakL = 0
    let peakR = 0
    let bedEarly = 0 // the bed is R minus L (the upmixed bursts are on both sides)
    let bedLate = 0
    for (let i = 0; i < pcm.length / 2; i++) {
      const l = Math.abs(pcm[2 * i])
      peakL = Math.max(peakL, l)
      peakR = Math.max(peakR, Math.abs(pcm[2 * i + 1]))
      const bed = Math.abs(pcm[2 * i + 1] - pcm[2 * i])
      if (i < 48000) bedEarly = Math.max(bedEarly, bed)
      else if (i < 48100) bedLate = Math.max(bedLate, bed)
      if (l > 0.01) {
        if (quiet > 480) onsets.push(i)
        quiet = 0
      } else quiet++
    }
    assert.equal(onsets.length, 300)
    onsets.forEach((s, i) => assert.ok(Math.abs(s - i * 7200) <= 2, `burst ${i} at sample ${s}, expected ${i * 7200}`))
    assert.ok(Math.abs(peakL - 0.5) < 0.01, `left peak ${peakL}`) // a plain mono upmix would give 0.354
    assert.ok(Math.abs(peakR - 0.75) < 0.01, `right peak ${peakR}`) // burst + bed in phase
    assert.ok(bedEarly < 0.01 && bedLate > 0.2, `bed before 1 s: ${bedEarly}, after: ${bedLate}`)

    // two clips of one file that end at different times: ffmpeg must end too. Together they are 2.5 times too loud,
    // which is turned down instead of clipped; the second after it is untouched
    const loud = buildAudioMix([clip({ path: right, srcIn: 0, start: 0, duration: 1, volume: 6 }), clip({ path: right, srcIn: 0, start: 0, duration: 2, volume: 4 })], 0, 2)
    const both = ff([...loud.args, '-filter_complex', loud.filter, '-map', loud.label, '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], 4e6)
    assert.equal(both.status, 0, `ended by itself: ${both.error?.message ?? both.stderr}`)
    const x = new Float32Array(both.stdout.buffer, both.stdout.byteOffset, both.stdout.byteLength / 4)
    const peak = (from: number, to: number): number => x.subarray(from * 96000, to * 96000).reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    assert.ok(peak(0, 1) <= 1.0001 && peak(0, 1) > 0.9, `loud part ${peak(0, 1)}`)
    assert.ok(Math.abs(peak(1.5, 2) - 1) < 0.01, `rest ${peak(1.5, 2)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
