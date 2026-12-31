import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addPiece, blockCuts, isSilent, jpegColors, JpegSplitter, jpegEnd, matrixOf, parseRate, parseScenes, parseSilences, PngSplitter, proxyPlan, sanitizeName, svgSize, wordsToSegments, type Probed } from '../src/main/media-parse.ts'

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

test('PngSplitter does the same, also when the data contains the end marker of a PNG', () => {
  const chunk = (name: string, data: string): Buffer => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length)
    b.write(name + data, 4, 'latin1')
    return b
  }
  const png = (data: string): Buffer => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', '0123456789abc'), chunk('IDAT', data), chunk('IEND', '')])
  const stream = Buffer.concat([png('one'), png('IEND two'), png('')])
  for (const size of [1, 7, 1000]) {
    const split = new PngSplitter()
    const frames: Buffer[] = []
    for (let i = 0; i < stream.length; i += size) frames.push(...split.push(stream.subarray(i, i + size)))
    assert.deepEqual(frames, [png('one'), png('IEND two'), png('')])
  }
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

test('video colors: untagged files are read as the preview does, HDR is converted', () => {
  assert.equal(matrixOf(undefined, 'h264', 1080), 'bt709')
  assert.equal(matrixOf('unknown', 'h264', 719), 'bt601')
  assert.equal(matrixOf(undefined, 'vp9', 360), 'bt709')
  assert.equal(matrixOf(undefined, 'vp9', 1080, true), 'bt601')
  assert.equal(matrixOf(undefined, 'av1', 1080), 'bt601')
  assert.equal(matrixOf('bt470bg', 'h264', 1080), 'bt601')
  assert.equal(matrixOf('gbr', 'h264', 1080), undefined)
  assert.match(jpegColors('scale=2:2', video({ matrix: 'bt709' })), /^scale=2:2,format=yuv420p,colorspace=ispace=bt709:irange=tv:.*space=smpte170m:range=pc/)
  assert.match(jpegColors('scale=2:2', video({ pixFmt: 'gbrp' })), /^scale=2:2:in_color_matrix=auto:out_color_matrix=bt601:out_range=pc,/)
  assert.match(jpegColors('scale=2:2', video({ matrix: 'bt709', pixFmt: 'yuva420p' })), /^scale=2:2:in_color_matrix=bt709:/)
  assert.match(jpegColors('scale=2:2', video({ hdr: 'smpte2084' })), /^scale=2:2,zscale=tin=smpte2084:.*tonemap.*,colorspace=ispace=bt709/)
  // Chromium can play HDR VP9, but only the converted copy looks like the export
  const hdr = proxyPlan('.webm', video({ videoCodec: 'vp9', audioCodec: 'opus', hdr: 'arib-std-b67' }))
  assert.equal(hdr?.ext, '.sdr.mp4')
  assert.match(hdr!.args.join(' '), /tonemap.* -colorspace bt709/)
  assert.match(proxyPlan('.mp4', video({ videoCodec: 'hevc', matrix: 'bt601' }))!.args.join(' '), /colorspace=ispace=smpte170m.*space=bt709.* -colorspace bt709/)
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

test('addPiece puts numbers and hyphenated words back together', () => {
  const words: { start: number; end: number; text: string }[] = []
  for (const raw of [' It', ' costs', ' 10', ',000', ' at', ' 7', ':30', ' up', ' 50', '%.', ' -5', ' T', '-shirt', '日本']) addPiece(words, raw, words.length * 0.3, words.length * 0.3 + 0.2)
  assert.deepEqual(words.map((w) => w.text), ['It', 'costs', '10,000', 'at', '7:30', 'up', '50%.', '-5', 'T-shirt', '日本'])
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
