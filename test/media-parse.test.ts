import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockCuts, isSilent, JpegSplitter, jpegEnd, parseRate, parseScenes, parseSilences, proxyPlan, sanitizeName, svgSize, wordsToSegments, type Probed } from '../src/main/media-parse.ts'

test('parseRate handles fractions, integers and junk', () => {
  assert.equal(parseRate('30000/1001'), 29.97)
  assert.equal(parseRate('25'), 25)
  assert.equal(parseRate('0/0'), 0)
  assert.equal(parseRate(undefined), 0)
})

test('parseSilences offsets by srcIn and closes an open silence at the range end', () => {
  const log = [
    '[silencedetect @ 0x1] silence_start: 1.5',
    '[silencedetect @ 0x1] silence_end: 2.25 | silence_duration: 0.75',
    '[silencedetect @ 0x1] silence_start: 5.0'
  ].join('\n')
  assert.deepEqual(parseSilences(log, 10, 16), [
    { start: 11.5, end: 12.25 },
    { start: 15, end: 16 }
  ])
})

test('parseScenes reads showinfo pts_time and adds the offset', () => {
  const log = '[Parsed_showinfo_2 @ 0x1] n:   0 pts:  12012 pts_time:4.004 duration: 1\n[Parsed_showinfo_2 @ 0x1] n:   1 pts:  1 pts_time:7.5 duration: 1'
  assert.deepEqual(parseScenes(log, 2), [6.004, 9.5])
})

// minimal JPEG-like byte stream: SOI, a DQT segment containing FF D9 bytes, SOS with stuffed FF00 and a restart marker, EOI
const fakeJpeg = (fill: number): Buffer =>
  Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x05, 0xff, 0xd9, fill, 0xff, 0xda, 0x00, 0x02, fill, 0xff, 0x00, 0xff, 0xd3, fill, 0xff, 0xd9])

test('jpegEnd skips FFD9 inside segments and entropy-coded stuffing', () => {
  const j = fakeJpeg(7)
  assert.equal(jpegEnd(j, 0), j.length)
  assert.equal(jpegEnd(j.subarray(0, j.length - 1), 0), -1)
})

test('JpegSplitter reassembles frames across arbitrary chunk boundaries', () => {
  const stream = Buffer.concat([fakeJpeg(1), fakeJpeg(2), fakeJpeg(3)])
  const split = new JpegSplitter()
  const frames: Buffer[] = []
  for (let i = 0; i < stream.length; i += 5) frames.push(...split.push(stream.subarray(i, i + 5)))
  assert.equal(frames.length, 3)
  assert.deepEqual(frames[1], fakeJpeg(2))
})

const video = (o: Partial<Probed>): Probed => ({ kind: 'video', duration: 10, width: 1920, height: 1080, fps: 30, hasAudio: true, videoCodec: 'h264', audioCodec: 'aac', pixFmt: 'yuv420p', ...o })

test('proxyPlan keeps playable files and converts the rest', () => {
  assert.equal(proxyPlan('.mp4', video({})), null)
  assert.equal(proxyPlan('.webm', video({ videoCodec: 'vp9', audioCodec: 'opus' })), null)
  assert.deepEqual(proxyPlan('.mkv', video({}))?.args.slice(4, 6), ['-c:v', 'copy'])
  assert.ok(proxyPlan('.mov', video({ videoCodec: 'prores', pixFmt: 'yuv422p10le' }))?.args.includes('libx264'))
  assert.ok(proxyPlan('.mp4', video({ pixFmt: 'yuv444p' }))?.args.includes('libx264'))
  assert.ok(proxyPlan('.mov', video({ audioCodec: 'pcm_s16le' }))?.args.includes('aac'))
  assert.ok(proxyPlan('.webm', video({ videoCodec: 'vp8', audioCodec: 'vorbis', noDuration: true })))
  const audio: Probed = { kind: 'audio', duration: 3, width: 0, height: 0, fps: 0, hasAudio: true, audioCodec: 'pcm_s16le' }
  assert.equal(proxyPlan('.wav', audio), null)
  assert.equal(proxyPlan('.wma', { ...audio, audioCodec: 'wmav2' })?.ext, '.m4a')
  const image: Probed = { kind: 'image', duration: 0, width: 10, height: 10, fps: 0, hasAudio: false }
  assert.equal(proxyPlan('.png', image), null)
  assert.equal(proxyPlan('.tiff', image)?.ext, '.png')
})

test('svgSize reads attributes, viewBox, and falls back', () => {
  assert.deepEqual(svgSize('<svg width="300" height="100px">'), { width: 300, height: 100 })
  assert.deepEqual(svgSize('<svg viewBox="0 0 64 32">'), { width: 64, height: 32 })
  assert.deepEqual(svgSize('<svg width="128" viewBox="0 0 64 32">'), { width: 128, height: 64 })
  assert.deepEqual(svgSize('<svg width="100%">'), { width: 1024, height: 1024 })
})

test('wordsToSegments splits at sentence ends, long pauses and 14 words', () => {
  const w = (start: number, text: string): { start: number; end: number; text: string } => ({ start, end: start + 0.2, text })
  const segs = wordsToSegments([w(0, 'Hello'), w(0.3, 'there.'), w(0.6, 'Next'), w(2, 'after'), w(2.3, 'pause')])
  assert.deepEqual(segs.map((s) => s.text), ['Hello there.', 'Next', 'after pause'])
  const many = Array.from({ length: 20 }, (_, i) => w(i * 0.3, `w${i}`))
  assert.deepEqual(wordsToSegments(many).map((s) => s.words.length), [14, 6])
  assert.equal(wordsToSegments([w(0, '日本'), w(0.3, '語。')], '')[0].text, '日本語。')
})

test('blockCuts splits long audio near the quietest point and never leaves a sliver', () => {
  const sr = 100
  const a = new Float32Array(300 * sr).fill(0.5)
  a.fill(0, 122 * sr, 122 * sr + 20) // quiet spot 2 s after the nominal 120 s boundary
  const cuts = blockCuts(a, sr)
  assert.equal(cuts[0], 0)
  assert.ok(Math.abs(cuts[1] - 122 * sr) <= 10, `cut at ${cuts[1]}`)
  assert.equal(cuts[cuts.length - 1], a.length)
  for (let i = 1; i < cuts.length; i++) assert.ok(cuts[i] - cuts[i - 1] >= 15 * sr)
  assert.deepEqual(blockCuts(new Float32Array(130 * sr), sr), [0, 130 * sr])
})

test('isSilent flags digital silence but not quiet speech-level audio', () => {
  const sr = 1000
  const a = new Float32Array(3 * sr)
  for (let i = 2 * sr; i < 3 * sr; i++) a[i] = 0.01 * Math.sin(i) // about -43 dBFS RMS
  assert.equal(isSilent(a, sr, 0.5, 1.5), true)
  assert.equal(isSilent(a, sr, 2.2, 2.4), false)
  assert.equal(isSilent(a, sr, 1.85, 1.95), false) // widened window reaches the sound at 2 s
  assert.equal(isSilent(a, sr, 5, 6), true) // past the end
})

test('sanitizeName strips path characters and never returns empty', () => {
  assert.equal(sanitizeName('a/b\\c:d?.svg'), 'a_b_c_d_.svg')
  assert.equal(sanitizeName('..'), 'file')
})
