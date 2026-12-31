import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BandFinder, CaptionMeter } from '../src/main/caption-measure.ts'

const FONT: Record<string, string[]> = {
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  O: ['11111', '10001', '10001', '10001', '10001', '10001', '11111'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '11111']
}
const WORDS = ['HELLO', 'TOO', 'LET', 'HOLE', 'THE', 'OUT', 'HOTEL', 'UHU'] // neighbors share no letter at the same place
const W = 270

/** A gray picture with white words: `at` is the middle of the letters, `cell` a seventh of their height. */
class Picture {
  readonly rgb: Uint8Array
  constructor(h: number) {
    this.rgb = new Uint8Array(W * h * 3).fill(70)
  }
  box(x: number, y: number, w: number, h: number): this {
    for (let v = Math.round(y); v < Math.round(y + h); v++) this.rgb.fill(255, (v * W + Math.round(x)) * 3, (v * W + Math.round(x + w)) * 3)
    return this
  }
  write(word: string, at: number, cell: number, x = W / 2): this {
    const left = x - ((word.length * 6 - 1) * cell) / 2
    ;[...word].forEach((c, i) => FONT[c].forEach((row, r) => [...row].forEach((on, k) => on === '1' && this.box(left + (i * 6 + k) * cell, at + (r - 3.5) * cell, cell, cell))))
    return this
  }
}

test('captions are found by their changing words; a channel name that comes and goes is not one', () => {
  const finder = new BandFinder(W, 480)
  for (let i = 0; i < 80; i++) {
    const n = i >> 2
    const p = new Picture(480)
    if (i % 4 < 2) p.write(WORDS[n % 8], 240, 3, W / 2 + ((n * 37) % 17) - 8) // somebody speaks half of the time
    if (i % 5 < 3) p.write('THELOT', 400, 2) // bright enough to be seen in three of five looks
    finder.push(p.rgb)
  }
  const [first, ...others] = finder.bands()
  assert.ok(Math.abs((first.top + first.bottom) / 2 - 0.5) < 0.01 && Math.abs(first.letters - 21 / 480) < 0.01, JSON.stringify(first))
  assert.ok(others.length <= 2)
  // somebody who has looked says where they stand
  assert.ok(finder.bands([0.8, 0.87]).every((b) => b.top > 0.78))
})

test('every caption is measured once, with its size, its place and its pop at any frame rate', () => {
  const POP = [0.72, 1.22, 1.1] // a fifteenth of a second each
  for (const fps of [30, 60]) {
    const meter = new CaptionMeter(W, 60, fps, 21)
    for (let i = 0; i < 10 * fps; i++) {
      const [t, n] = [(i / fps) % 0.5, Math.floor(i / fps / 0.5)]
      const p = new Picture(60)
      // widths grow, heights stay: enough to measure a pop
      const scale = POP[Math.floor(t * 15 + 1e-6)] ?? 1
      const word = WORDS[n % 8]
      if (t < 0.45) [...word].forEach((c, k) => p.write(c, 30, 3, W / 2 + (k - (word.length - 1) / 2) * 24 * scale))
      meter.push(p.rgb)
    }
    const f = meter.facts(0.4, 0.002)!
    assert.equal(f.shown.length, 20, `${fps} fps`)
    assert.ok(Math.abs(f.letters - 21 * 0.002) < 0.001 && Math.abs(f.y - 0.46) < 0.002, `${f.letters} at ${f.y}`)
    assert.deepEqual([f.shown[3].start, f.shown[0].count, f.shown[3].count], [1.5, 5, 4])
    const [small, large] = [Math.min(...f.pop), Math.max(...f.pop)]
    assert.ok(small < 0.85 && large > 1.12 && f.pop.length >= 12 && f.pop.length <= 14, `${fps} fps: ${f.pop}`)
  }
})

test('lights and specks are no captions, unless somebody has seen that they are', () => {
  const meter = new CaptionMeter(W, 60, 30, 21)
  for (let i = 0; i < 300; i++) meter.push(i % 40 < 12 ? new Picture(60).box((i - (i % 40)) % 200 + 20, 20, 16, 20).rgb : new Picture(60).rgb)
  assert.equal(meter.facts(0, 0.002), null)
  assert.equal(meter.facts(0, 0.002, true)?.shown.length, 8)
  // wrong rows: something bright for a moment
  const wrong = new CaptionMeter(W, 60, 30, 21)
  for (let i = 0; i < 300; i++) wrong.push(i < 6 ? new Picture(60).write('HOT', 30, 3).rgb : new Picture(60).rgb)
  assert.equal(wrong.facts(0, 0.002, true), null)
})
