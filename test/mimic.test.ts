import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import type { Measured, Studied } from '../src/shared/measured.ts'
import { MIMIC_PRESETS, changeStyle, compareStyle, statsOf, styleFrom, targetOf } from '../src/shared/mimic.ts'
import { bestPart, draftEdit, facePath, frameShots, gradeFor, placeEdit, segments, snapWords, spell, volumeFor, type MimicEdit } from '../src/shared/mimic-edit.ts'
import { addGenericClip, addMediaClip, clipEnd, mainTrack, projectDuration } from '../src/shared/ops.ts'
import type { Asset, TranscriptWord } from '../src/shared/types.ts'

const [mania, deagzzz] = MIMIC_PRESETS
const asset: Asset = { id: 'a1', name: 'speech.mp4', path: 'C:/speech.mp4', kind: 'video', duration: 60, width: 1920, height: 1080, fps: 60, hasAudio: true }
const say = (text: string, from = 1, step = 0.3): TranscriptWord[] => text.split(' ').map((t, i) => ({ text: t, start: from + i * step, end: from + i * step + step * 0.8 }))
const seen: Studied = { faces: Array.from({ length: 200 }, (_, i) => ({ t: i * 0.1, faces: [[0.3 + i * 0.001, 0.4, 0.08, 0.9], [0.8, 0.4, 0.03, 0.9]] })), look: { black: 0.08, white: 0.98, saturation: 0.34 }, detail: 0.32, lufs: -16, voice: [] }
const ctx = { assets: { a1: asset }, seen: { a1: seen }, sounds: {}, rise: 0, volume: {} }

test('words are written the way the style writes them', () => {
  assert.equal(spell('married.', mania.captions), 'MARRIED!')
  assert.equal(spell('what?!', mania.captions), 'WHAT?')
  assert.equal(spell('Now...', mania.captions), 'NOW...')
  assert.equal(spell('well,', deagzzz.captions), 'WELL')
  assert.equal(spell('done.', deagzzz.captions), 'DONE')
  assert.equal(spell('fucking', mania.captions), 'F*CKING')
  // what is inside a number or a name stays, and a swear is one only at the start of a word
  const kept = ['3.5', '10,000', '7:30', '24/7', '$5', 'C++', '#1', 'I’m', 'Yamashita', 'Scunthorpe', 'Dickens', 'cocktail']
  assert.deepEqual(kept.map((w) => spell(`“${w},”`, deagzzz.captions)), kept.map((w) => w.toUpperCase()))
  assert.deepEqual(['10,000!', '7:30?', 'bullshit', 'bitch.'].map((w) => spell(w, deagzzz.captions)), ['10,000!', '7:30?', 'BULLSH*T', 'B*TCH'])
})

test('the draft starts on the first word, cuts on words and flashes on key words', () => {
  const e = draftEdit(mania, 'a1', 60, say('bro I just got married today. what is happening here? no way this is my wife now.'))
  assert.equal(e.shots[0].in, 0.98)
  assert.ok(e.shots.length >= 4)
  e.shots.slice(1).forEach((s, i) => assert.ok(s.in >= e.shots[i].out - 1e-6 && s.out - s.in >= 0.5))
  assert.deepEqual(e.shots.slice(0, 3).map((s) => s.punch), ['in', 'out', 'in'])
  assert.deepEqual(e.flashes.map((f) => f.color), ['white', 'red'], 'opener, "no"; "married" and "wife" come too soon after')
  assert.equal(e.words[4].text, 'MARRIED')
})

test('long footage: the draft takes the liveliest part, not everything', () => {
  const dull = say('and then we went to the place and it was fine', 1, 1.4)
  const lively = say('no way! I won! this is the best money ever! yes! I love it! look at this! wow!', 100, 0.35)
  const more = say('so anyway that was the day and we go on', 200, 1.4)
  const part = bestPart([...dull, ...lively, ...more], { ...mania, length: [5, 12] })
  assert.equal(part[0].start, 100)
  assert.ok(part[part.length - 1].end < 110)
})

test('shots are framed on the largest face and follow it', () => {
  const e: MimicEdit = { style: mania.id, assetId: 'a1', shots: [{ in: 2, out: 4 }], words: [], flashes: [] }
  frameShots(e, mania, ctx.assets, ctx.seen)
  assert.ok(Math.abs(e.shots[0].x! - 0.33) < 0.002)
  assert.ok(Math.abs(e.shots[0].w! - 0.171) < 0.02, `half the frame is face: ${e.shots[0].w}`)
  const path = facePath(e.shots[0], e.shots[0].x!, 0.4, seen, 16 / 9)
  assert.ok(Math.abs(path[0].x - 0.32) < 0.001 && Math.abs(path[path.length - 1].x - 0.34) < 0.001)
  // a point nobody stands at does not move
  assert.equal(facePath(e.shots[0], 0.55, 0.4, seen, 16 / 9).length, 1)
  // a small face would need the widest crop, but a punch in starts 1.25 times wider than the crop
  const far: MimicEdit = { ...e, shots: [{ in: 2, out: 4, punch: 'in' }, { in: 2, out: 4, punch: 'out' }] }
  frameShots(far, { ...mania, face: { y: 0.42, width: 0.1 } }, ctx.assets, ctx.seen)
  assert.deepEqual(far.shots.map((s) => s.w), [0.253, 0.301])
})

test('an edit becomes ordinary clips, the picture always covers the frame, and applying again replaces it', () => {
  const p = newProject()
  p.assets.push(asset)
  addMediaClip(p, asset, {})
  const title = addGenericClip(p, 'text', { text: 'mine' }, { start: 1, duration: 2 })
  const edit: MimicEdit = {
    style: mania.id,
    assetId: 'a1',
    shots: [
      { in: 2, out: 3, x: 0.05, y: 0.4, w: 0.2, punch: 'in', drift: 0.03 },
      { in: 5, out: 6, x: 0.5, layout: 'wide', enter: 'blur' },
      { in: 7, out: 8, layout: 'split', panels: [{ x: 0.3, y: 0.4, w: 0.25 }, { x: 0.7, y: 0.4, w: 0.25 }] }
    ],
    words: [{ t: 2, text: 'BRO!' }, { t: 5.5, text: 'NO', who: 2 }, { t: 30, text: 'LOST' }],
    flashes: [{ t: 2, color: 'white' }, { t: 5.5, color: 'red' }]
  }
  const first = placeEdit(p, mania, edit, ctx, [])
  assert.deepEqual([p.width, p.height, p.fps], [1080, 1920, 60])
  assert.deepEqual(first.lost, ['word "LOST" at 30'])
  assert.ok(p.clips.includes(title), 'the title of the user stays')
  const main = p.clips.filter((c) => c.trackId === mainTrack(p).id)
  assert.deepEqual(main.map((c) => [c.start, c.duration, c.srcIn]), [[0, 1, 2], [1, 1, 5], [2, 1, 7]])
  // punch in: 1.25 times too wide at first, the crop never leaves the footage
  const { scale, x } = main[0].keyframes!
  const max = 0.31640625
  assert.ok(Math.abs(scale![0].v - max / 0.25) < 0.001 && Math.abs(scale![7].v - max / 0.2) < 0.02)
  scale!.forEach((k, i) => {
    const wide = k.v / max // width of the whole picture in frames
    assert.ok(x![i].v - wide / 2 <= 1e-3 && x![i].v + wide / 2 >= 1 - 1e-3, `covered at ${k.t}`)
  })
  // wide and split take a second track; only one of the two copies is heard
  const boxes = p.clips.filter((c) => p.tracks.find((t) => t.id === c.trackId)!.name === 'Layout')
  assert.deepEqual(boxes.map((c) => c.muted), [true, true])
  assert.deepEqual([main[0], main[1], boxes[0], boxes[1]].map((c) => c.animIn?.type), [undefined, 'blur', 'blur', undefined])
  const half = main[2].crop!
  assert.ok(Math.abs(((1 - half.left - half.right) * 1920) / ((1 - half.top - half.bottom) * 1080) - 1080 / 960) < 0.01, 'half the frame')
  // captions on top of flashes on top of the picture, the user's title above all
  const order = p.tracks.filter((t) => t.kind === 'visual').map((t) => t.name)
  assert.deepEqual(order.slice(-4), ['Captions', 'Flashes', 'Layout', mainTrack(p).name])
  assert.equal(order.length, 5)
  const caps = p.clips.find((c) => c.type === 'captions')!.captions!
  assert.deepEqual(caps.segments.map((s) => [s.text, s.words![0].color, +(s.end - s.start).toFixed(3)]), [['BRO!', undefined, 1.2], ['NO', '#16fffb', 1.2]], 'the first speaker has the color of the captions, which stays one setting')
  const again = placeEdit(p, mania, { ...edit, shots: edit.shots.slice(0, 1), words: [], flashes: [] }, ctx, first.ids)
  assert.deepEqual(p.clips.map((c) => c.id).sort(), [title.id, ...again.ids].sort())
  assert.equal(p.tracks.filter((t) => t.kind === 'visual').length, 2)
})

test('shots of any length follow each other on the main track without a gap or an overlap', () => {
  const p = newProject()
  p.assets.push(asset)
  // the shots of a real edit; rounding used to push the sixth onto a track above the captions
  const lengths = [1.14, 0.9, 0.86, 0.82, 1.72, 0.63, 0.93, 1.51, 1.01, 1.07, 0.86, 0.73, 0.77, 0.53]
  const { ids } = placeEdit(p, mania, { style: mania.id, assetId: 'a1', shots: lengths.map((d, i) => ({ in: i * 2, out: i * 2 + d, x: 0.5, y: 0.4, w: 0.2 })), words: [], flashes: [] }, ctx, [])
  const row = p.clips.filter((c) => c.trackId === mainTrack(p).id)
  assert.equal(row.length, ids.length)
  row.forEach((c, i) => i && assert.ok(Math.abs(c.start - clipEnd(row[i - 1])) < 1e-6, `shot ${i + 1}`))
  assert.equal(clipEnd(row[13]).toFixed(3), '13.483')
})

test('the sound of a flash near the end does not make the edit longer', () => {
  const p = newProject()
  p.assets.push(asset)
  const boom: Asset = { id: 'b', name: 'green ding', path: 'C:/ding.ogg', kind: 'audio', duration: 3, width: 0, height: 0, fps: 0, hasAudio: true }
  const edit: MimicEdit = { style: mania.id, assetId: 'a1', shots: [{ in: 1, out: 4, x: 0.3, y: 0.4, w: 0.2 }], words: [], flashes: [{ t: 1, color: 'green' }, { t: 3.6, color: 'green' }] }
  placeEdit(p, mania, edit, { ...ctx, sounds: { green_small: { asset: boom, volume: 0.5 } } }, [])
  assert.deepEqual(p.clips.filter((c) => c.assetId === 'b').map((c) => [c.name, +c.start.toFixed(2), +c.duration.toFixed(2)]), [['green ding', 0.02, 1.6], ['green ding', 2.62, 0.38]])
  assert.ok(Math.abs(projectDuration(p) - 3) < 1e-6)
})

test('flashes that overlap keep to their own tracks, which go away with them', () => {
  const p = newProject()
  p.assets.push(asset)
  const boom: Asset = { id: 'b', name: 'red hit', path: 'C:/hit.ogg', kind: 'audio', duration: 3, width: 0, height: 0, fps: 0, hasAudio: true }
  const edit: MimicEdit = { style: mania.id, assetId: 'a1', shots: [{ in: 1, out: 6, x: 0.3, y: 0.4, w: 0.2 }], words: [{ t: 1, text: 'NO' }], flashes: [{ t: 1.5, color: 'red' }, { t: 1.7, color: 'red' }, { t: 4, color: 'red' }] }
  const { ids } = placeEdit(p, mania, edit, { ...ctx, sounds: { red_hit: { asset: boom, volume: 0.5 } } }, [])
  const on = (test: (c: (typeof p.clips)[number]) => boolean): string[] => p.clips.filter(test).map((c) => p.tracks.find((t) => t.id === c.trackId)!.name)
  assert.deepEqual([on((c) => c.type === 'component'), on((c) => c.assetId === 'b')], [['Flashes', 'Flashes', 'Flashes'], ['Hits', 'Hits', 'Hits']])
  assert.deepEqual(p.tracks.filter((t) => t.kind === 'visual').map((t) => t.name).slice(0, 3), ['Captions', 'Flashes', 'Flashes'])
  placeEdit(p, mania, { ...edit, flashes: [] }, ctx, ids)
  assert.ok(!p.tracks.some((t) => t.name === 'Flashes' || t.name === 'Hits'))
})

test('the frozen ending holds the last picture and carries the line', () => {
  const p = newProject()
  p.assets.push(asset)
  placeEdit(p, deagzzz, { style: 'deagzzz', assetId: 'a1', shots: [{ in: 1, out: 4, x: 0.3, y: 0.4, w: 0.3 }], words: [{ t: 1, text: 'NO' }, { t: 1.4, text: 'WAY' }], flashes: [], text: 'lost it' }, ctx, [])
  const still = p.clips.find((c) => c.freeze)!
  assert.ok(Math.abs(still.start - 3) < 1e-6 && Math.abs(clipEnd(still) - 5.2) < 1e-6)
  assert.equal(p.clips.find((c) => c.type === 'text')!.text, '*LOST IT*')
  const [line] = p.clips.find((c) => c.type === 'captions')!.captions!.segments
  assert.deepEqual(line.words!.map((w) => [w.text, w.color]), [['NO', '#fb1504'], ['WAY', undefined]])
})

test('the frozen ending fills the frame after a wide shot, and at the very end of the footage', () => {
  const p = newProject()
  p.assets.push(asset)
  const edit: MimicEdit = { style: 'deagzzz', assetId: 'a1', shots: [{ in: 1, out: 2, x: 0.3, y: 0.4, w: 0.2 }, { in: 58, out: 60, x: 0.5, y: 0.4, layout: 'wide' }], words: [], flashes: [] }
  const { ids } = placeEdit(p, deagzzz, edit, ctx, [])
  const still = p.clips.find((c) => c.freeze)!
  assert.deepEqual([still.start, still.duration, still.srcIn, still.trackId], [3, 2.2, 59.94, mainTrack(p).id])
  assert.deepEqual([still.fit, still.transform.scale, still.transform.x], ['cover', 1, 0.5], 'neither the box nor the pose of the shot before')
  placeEdit(p, deagzzz, { ...edit, shots: [{ in: 1, out: 2, layout: 'split', panels: [{ x: 0.2, y: 0.4, w: 0.25 }, { x: 0.8, y: 0.4, w: 0.25 }] }] }, ctx, ids)
  const half = p.clips.find((c) => c.freeze)!
  assert.ok(half.transform.x > 0.6 && half.transform.scale === 1, `the person of the upper half: ${half.transform.x}`)
})

test('a moment that is shown twice has its word and its flash twice', () => {
  const p = newProject()
  p.assets.push(asset)
  const edit: MimicEdit = { style: mania.id, assetId: 'a1', shots: [{ in: 5, out: 6 }, { in: 1, out: 3 }, { in: 4.5, out: 6 }].map((s) => ({ ...s, x: 0.5, y: 0.4, w: 0.2 })), words: [{ t: 5.2, text: 'MARRIED!' }, { t: 0.95, text: 'I' }], flashes: [{ t: 5.2, color: 'green' }, { t: 5.99, color: 'red' }] }
  const { lost } = placeEdit(p, mania, edit, ctx, [])
  const starts = (name: string): number[] => p.clips.filter((c) => c.name.startsWith(name)).map((c) => +c.start.toFixed(2)).sort((a, b) => a - b)
  assert.deepEqual(lost, [])
  const caps = p.clips.find((c) => c.type === 'captions')!
  assert.deepEqual(caps.captions!.segments.map((s) => [s.text, +(caps.start + s.start).toFixed(2)]), [['MARRIED!', 0.2], ['I', 1], ['MARRIED!', 3.7]])
  assert.deepEqual(starts('green flash'), [0.2, 3.7])
  assert.deepEqual(starts('red flash'), [0.98, 4.4], 'one in the last moment comes early enough to be seen')
  assert.ok(Math.abs(projectDuration(p) - 4.5) < 1e-6)
})

test('a style without captions places none and is not judged by them', () => {
  const quiet = changeStyle(mania, { captions: { mode: 'none' } })
  const e = draftEdit(quiet, 'a1', 60, say('no way this is my wife', 1, 0.6))
  assert.ok(e.shots.length > 0 && e.flashes.length > 1)
  assert.deepEqual(e.words, [])
  const p = newProject()
  p.assets.push(asset)
  frameShots(e, quiet, ctx.assets, ctx.seen)
  placeEdit(p, quiet, { ...e, words: [{ t: 1, text: 'NO' }] }, ctx, [])
  assert.ok(!p.clips.some((c) => c.type === 'captions'))
  const m = { duration: 12, shots: [], flashes: [], captions: null, look: seen.look, detail: 0.32, sound: null } as unknown as Measured
  assert.ok(!compareStyle(quiet, m).some((x) => /[Cc]aption|Letter|pop/.test(x.name)))
  assert.ok(compareStyle(mania, m).some((x) => x.name === 'Letter height' && x.got === null && !x.ok))
})

test('lines break after a question, at a new speaker and when they are full', () => {
  const w = (t: number, text: string, who = 1): { t: number; text: string; who: number } => ({ t, text, who })
  const lines = segments({ ...deagzzz, captions: { ...deagzzz.captions, words: 3 } }, [w(0, 'WHAT'), w(0.2, 'NOW?'), w(0.4, 'I'), w(0.6, 'DO'), w(0.8, 'NOT'), w(1, 'KNOW'), w(1.2, 'OK', 2)], 3)
  assert.deepEqual(lines.map((l) => l.text), ['WHAT NOW?', 'I DO NOT', 'KNOW', 'OK'])
  assert.equal(lines[1].end, lines[2].start)
})

test('a style learned from measurements compares equal to its own video and unlike another', () => {
  const m: Measured = {
    duration: 12, width: 1080, height: 1920, fps: 60,
    shots: Array.from({ length: 12 }, (_, i) => ({ start: i, end: i + 1, punch: i % 2 ? 1.25 : 0.82, drift: 0.03 })),
    flashes: [{ t: 0.02, peak: 0.12, gone: 0.4, gain: [2, 2, 2], color: 'white' }, { t: 5, peak: 0.1, gone: 0.4, gain: [1.4, 0.15, 0.3], color: 'red' }],
    captions: { shown: Array.from({ length: 30 }, (_, i) => ({ start: i * 0.4, end: i * 0.4 + 0.4, x: 0.5, y: 0.5, width: 0.3, letters: 0.0463, count: 5, color: '#f6fb12', grows: [] })), colors: [{ color: '#f6fb12', share: 0.8 }, { color: '#fafafa', share: 0.2 }], x: 0.5, y: 0.5, letters: 0.0463, widest: 0.6, pop: [0.73, 1.23, 1], outline: 0.1 },
    face: { x: 0.5, y: 0.42, width: 0.5, shown: 1 }, look: { black: 0.04, white: 0.9, saturation: 0.4 }, detail: 0.34, sound: { lufs: -13.5, peak: -1, gaps: -11 }
  }
  const s = styleFrom(m, say('no way', 5, 0.4), { id: 'x', name: 'X', capital: () => 0.7 })
  assert.equal(s.captions.mode, 'word')
  assert.equal(Math.round(s.captions.size), 127)
  assert.equal(s.captions.color, '#f6fb12')
  // lines are told from words by their letters, even when they pop like words do; they wrap where those of the video do
  const lines = styleFrom({ ...m, captions: { ...m.captions!, shown: m.captions!.shown.map((x) => ({ ...x, count: 13 })) } }, [], { id: 'z', name: 'Z', capital: () => 0.7 }).captions
  assert.deepEqual([s.captions.width, s.captions.words, lines.mode, lines.width, lines.words], [0.92, 1, 'phrase', 0.62, 3])
  assert.deepEqual([s.punch.in, s.punch.out, s.opener?.flash], [1.25, 0.82, 'white'])
  assert.deepEqual(s.flashes[1], { name: 'red', color: '#ff1b37', strength: 1.4, mode: 'light', rise: 0.1, fall: 0.3, words: ['NO'], sound: 'red_hit' })
  assert.ok(compareStyle(s, m).every((x) => x.ok))
  const calm = { ...m, shots: [{ start: 0, end: 12, punch: 1, drift: 0 }], sound: { lufs: -20, peak: -3, gaps: -30 } }
  assert.deepEqual(compareStyle(s, calm).filter((x) => !x.ok).map((x) => x.name), ['Framing changes a minute', 'Usual shot', 'Punch in', 'Punch out', 'Loudness'])
  assert.deepEqual(Object.keys(targetOf(statsOf(m))).length, 14)
  // one range for the length: what the style asks for is what an edit is judged by, and a very short video fits its own
  assert.deepEqual(compareStyle({ ...s, length: [20, 30] }, m).filter((x) => !x.ok).map((x) => [x.name, x.want]), [['Length', [20, 30]]])
  assert.deepEqual([s.length, styleFrom({ ...m, duration: 3 }, [], { id: 'q', name: 'Q', capital: () => 0.7 }).length], [[8, 17], [3, 5]])
  assert.deepEqual([s.look.sharpen, styleFrom({ ...m, detail: 0.31 }, [], { id: 'y', name: 'Y', capital: () => 0.7 }).look.sharpen], [0.63, 0], 'a crisp video asks for sharpening, a soft one does not')
  assert.equal(styleFrom({ ...m, captions: null }, [], { id: 'n', name: 'N', capital: () => 0.7 }).captions.mode, 'none')
  // a range ends where the number itself does
  assert.deepEqual([s.target.blank, s.target.white], [[0, 12], [81, 99]])
  assert.deepEqual(targetOf({ blank: 95, lufs: -13.5 }), { blank: [57, 100], lufs: [-14.5, -12.5] })
})

test('grading moves the light of the footage to the light of the style', () => {
  const to = { black: 0.045, white: 0.9, saturation: 0.4, sharpen: 0.6 }
  const f = gradeFor(seen, to)
  const after = (v: number): number => (v * f.brightness! - 0.5) * f.contrast! + 0.5
  assert.ok(Math.abs(after(0.08) - 0.045) < 0.02 && Math.abs(after(0.98) - 0.9) < 0.02)
  assert.deepEqual([f.saturation, f.sharpen], [1.18, 0.6])
  // crisp footage needs less sharpening, soft footage more
  assert.deepEqual([0.33, 0.36, 0.3].map((detail) => gradeFor({ ...seen, detail }, to).sharpen), [0.29, 0, 1])
})

test('the edit gets the loudness of the style, whatever was cut out and turned down', () => {
  // a second of talk, a second of pause, a second that is 20 dB louder and decides the -10 LUFS of all of it
  const heard: Studied = { ...seen, lufs: -10, voice: [{ start: 20, levels: [-38, -70, -18].flatMap((x) => Array<number>(100).fill(x)) }] }
  const db = (shots: MimicEdit['shots']): number => Math.round(200 * Math.log10(volumeFor(shots, heard, -13.5))) / 10
  assert.equal(db([{ in: 20, out: 23 }]), -3.5)
  assert.equal(db([{ in: 20, out: 21 }]), 16.5, 'only the quiet second is in the edit')
  assert.equal(db([{ in: 20, out: 21 }, { in: 22, out: 23, gain: -20 }]), 16.5, 'the loud second was turned down to it')
  assert.equal(volumeFor([{ in: 0, out: 9 }], { ...heard, lufs: null }, -13.5), 1)
  // quiet footage: a clip can only double its volume, the track adds the rest
  const p = newProject()
  p.assets.push(asset)
  const place = (v: number): number[] => {
    const { ids } = placeEdit(p, mania, { style: mania.id, assetId: 'a1', shots: [{ in: 1, out: 2, x: 0.5, y: 0.4, w: 0.2 }, { in: 3, out: 4, x: 0.5, y: 0.4, w: 0.2, gain: -20 }], words: [], flashes: [] }, { ...ctx, volume: { a1: v } }, p.clips.map((c) => c.id))
    return [mainTrack(p).volume, ...ids.map((id) => p.clips.find((c) => c.id === id)!.volume!)]
  }
  assert.deepEqual([place(3), place(1)], [[1.5, 2, 0.2], [1, 1, 0.1]])
})

test('words move to the first sound of the voice after a pause', () => {
  const levels = Array.from({ length: 300 }, (_, i) => (i >= 80 && i < 150 ? -18 : i >= 200 && i < 260 ? -20 : -55))
  const words = [{ start: 10.5, end: 11.4, text: 'late' }, { start: 12, end: 12.5, text: 'right' }]
  assert.deepEqual(snapWords(words, [{ start: 10, levels }]).map((w) => w.start), [10.8, 12])
  assert.deepEqual(snapWords(words, []), words)
})

test('changes to a style are checked and merged', () => {
  const s = changeStyle(mania, { about: 'x', captions: { font: 'Anton', outline: { width: 6 } }, flashes: [{ name: 'red', words: ['no!', 'Stop'] }], opener: null, sway: { px: 5 } })
  assert.deepEqual([s.about, s.captions.font, s.captions.size, s.captions.outline], ['x', 'Anton', 127, { color: '#000000', width: 6, join: 'miter' }])
  assert.deepEqual([s.flashes.length, s.flashes[0].strength, s.flashes[0].words], [1, 1.44, ['NO', 'STOP']])
  assert.deepEqual([s.opener, s.sway], [null, { degrees: 0.8, px: 5, seconds: 1 }])
  assert.equal(mania.flashes.length, 3, 'the old style stays as it was')
  assert.throws(() => changeStyle(mania, { captions: { fnt: 'x' } }), /Unknown field captions\.fnt\. Fields: mode, font/)
  assert.throws(() => changeStyle(mania, { id: 'x' }), /Unknown field id/)
  assert.throws(() => changeStyle(mania, { captions: { size: 'big' } }), /captions\.size must be a number/)
  assert.throws(() => changeStyle(mania, { captions: { color: 'yellow' } }), /hex color/)
  assert.throws(() => changeStyle(mania, { flashes: [] }), /opener\.flash must be the name of a flash/)
  // what no edit can be made with
  assert.throws(() => changeStyle(mania, { captions: { size: 0 } }), /captions\.size must be 8 to 600/)
  assert.throws(() => changeStyle(mania, { captions: { pop: [1, 50] } }), /captions\.pop must be 0\.05 to 5/)
  assert.throws(() => changeStyle(mania, { flashes: [{ name: 'red', sound: 'explosion' }] }), /flashes\[0\]\.sound must be null or one of: red_hit/)
  assert.deepEqual(changeStyle(mania, { flashes: [{ name: 'red', sound: 'white_hit' }, { name: 'white', sound: null }] }).flashes.map((f) => f.sound), ['white_hit', null])
})

test('a shot frames a person, not a carving that looks like a face now and then', () => {
  // the carving is larger and in the middle look, the person is smaller, surer and always there
  const faces = Array.from({ length: 15 }, (_, i): Studied['faces'][number] => ({ t: 10 + i / 15, faces: [...(i % 2 ? [[0.1, 0.4, 0.25, 0.72] as [number, number, number, number]] : []), [0.5 + i * 0.004, 0.45, 0.09, 0.91]] }))
  const e: MimicEdit = { style: mania.id, assetId: 'a1', shots: [{ in: 10, out: 11 }, { in: 30, out: 31 }], words: [], flashes: [] }
  frameShots(e, mania, ctx.assets, { a1: { ...seen, faces } })
  assert.ok(Math.abs(e.shots[0].x! - 0.53) < 0.02, `framed at ${e.shots[0].x}`)
  assert.deepEqual([e.shots[1].x, e.shots[1].follow], [0.5, false])
})
