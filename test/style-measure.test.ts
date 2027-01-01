// Run with: node --test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PictureMeter } from '../src/main/style-measure.ts'

const [W, H, FPS] = [90, 160, 60]

/** A picture without end, different for every `seed`: random greys on a grid, blended, in two sizes. */
const grey = (seed: number, i: number, j: number): number => ((Math.sin(i * 127.1 + j * 311.7 + seed * 74.7) * 43758.5453) % 1 + 1) % 1
function texture(seed: number, x: number, y: number): number {
  const layer = (size: number): number => {
    const [i, j] = [Math.floor(x / size), Math.floor(y / size)]
    const [u, v] = [x / size - i, y / size - j]
    return (grey(seed, i, j) * (1 - u) + grey(seed, i + 1, j) * u) * (1 - v) + (grey(seed, i, j + 1) * (1 - u) + grey(seed, i + 1, j + 1) * u) * v
  }
  return 20 + 150 * layer(17) + 70 * layer(6)
}
/** One frame: `zoom` around the middle, turned by `rot`; no seed is a black frame. */
function frame(seed: number | null, zoom = 1, rot = 0): Uint8Array {
  const rgb = new Uint8Array(W * H * 3)
  if (seed === null) return rgb
  const [c, s] = [Math.cos(rot) / zoom, Math.sin(rot) / zoom]
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const [u, v] = [x - W / 2, y - H / 2]
      rgb.fill(texture(seed, c * u + s * v + 500, c * v - s * u + 500), (y * W + x) * 3, (y * W + x) * 3 + 3)
    }
  return rgb
}
function meter(frames: Uint8Array[]): PictureMeter {
  const m = new PictureMeter(W, H, FPS)
  for (const f of frames) m.push(f)
  return m
}
const seconds = (n: number, at: (t: number) => Uint8Array): Uint8Array[] => Array.from({ length: Math.round(n * FPS) }, (_, i) => at(i / FPS))
const between = (lo: number, v: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const punch = (t: number, by: number): number => 1 + (by - 1) * (1 - (1 - between(0, t / 0.18, 1)) ** 3)

test('a zoom punch in a running take starts a new shot, a camera that moves does not', () => {
  const m = meter([
    ...seconds(2.4, (t) => frame(1, punch(t - 0.8, 1.25) * punch(t - 1.6, 0.8))),
    ...seconds(1, (t) => frame(2, 1 + 0.6 * between(0, t - 0.4, 0.3))), // runs closer
    ...seconds(1, (t) => frame(3, 1 + 1.8 * between(0, t - 0.4, 0.2), 1.5 * between(0, t - 0.4, 0.2))) // swings in as fast as a punch, but turns
  ])
  assert.deepEqual(m.cuts(), [144, 204])
  const shots = m.shots(m.cuts())
  assert.deepEqual(shots.map((s) => [s.start, s.end].map((t) => Math.round(t * 10) / 10)), [[0, 0.8], [0.8, 1.6], [1.6, 2.4], [2.4, 3.4], [3.4, 4.4]])
  for (const [k, want] of [1, 1.25, 0.8].entries()) assert.ok(Math.abs(shots[k].punch - want) < 0.03, `punch ${shots[k].punch}, not ${want}`)
})

test('black frames between two shots are one cut, black frames in a shot are none', () => {
  const gap = [frame(null), frame(null), frame(null)]
  const m = meter([...seconds(0.5, () => frame(1)), ...gap, ...seconds(0.5, () => frame(2)), ...gap, ...seconds(0.5, () => frame(2))])
  assert.deepEqual(m.cuts(), [33])
  assert.deepEqual(m.cuts(true), [])
})
