// Run with: node --test
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip } from '../src/shared/ops.ts'
import type { Clip, Project } from '../src/shared/types.ts'

/** Stands in for <video> and <audio>: jumps are written down, and take as long as `slow` says. */
class FakeMedia {
  src = ''
  error: unknown = null
  readyState = 4
  paused = true
  ended = false
  duration = 100
  playbackRate = 1
  volume = 1
  muted = false
  seeking = false
  jumps: number[] = []
  at = 0
  get currentTime(): number {
    return this.at
  }
  set currentTime(v: number) {
    this.at = v
    this.jumps.push(v)
    this.seeking = slow
  }
  play(): Promise<void> {
    this.paused = false
    return Promise.resolve()
  }
  pause(): void {
    this.paused = true
  }
  addEventListener(): void {}
  removeAttribute(): void {}
  load(): void {}
}
class FakeVideo extends FakeMedia {}

let slow = false
let now = 0
let made: FakeMedia[] = []
let frame: (() => void) | null = null
Object.assign(globalThis, {
  HTMLVideoElement: FakeVideo,
  document: { createElement: (n: string) => made[made.push(n === 'video' ? new FakeVideo() : new FakeMedia()) - 1] },
  requestAnimationFrame: (f: () => void) => ((frame = f), 1),
  cancelAnimationFrame: () => (frame = null)
})
performance.now = () => now

const { projectState, timeState } = await import('../src/renderer/src/store.ts')
const { pause, play } = await import('../src/renderer/src/engine/player.ts')

/** Let the browser draw for a while, 60 pictures a second. */
function run(seconds: number): void {
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    now += 1000 / 60
    for (const m of made) if (!m.paused && !m.seeking && !m.error) m.at += m.playbackRate / 60
    frame?.()
  }
}
const clock = (): number => timeState.get().t

/** Pictures from file a (start, source, length), sound from file s. */
function project(...clips: [start: number, srcIn: number, duration: number, props?: Partial<Clip>][]): Project {
  const p = newProject()
  p.assets.push({ id: 'a', name: 'a', path: 'C:/a.mp4', kind: 'video', duration: 100, width: 1920, height: 1080, fps: 60, hasAudio: true })
  p.assets.push({ id: 's', name: 's', path: 'C:/s.mp3', kind: 'audio', duration: 100, width: 0, height: 0, fps: 0, hasAudio: true })
  for (const [start, srcIn, duration, props] of clips) addGenericClip(p, 'video', { assetId: 'a', srcIn, ...props }, { start, duration })
  addGenericClip(p, 'audio', { assetId: 's', srcIn: 0 }, { start: 0, duration: 4 })
  projectState.set(p)
  timeState.set({ t: 0, playing: false })
  return p
}
const videos = (): FakeMedia[] => made.filter((m) => m instanceof FakeVideo)
const sound = (): FakeMedia => made.find((m) => !(m instanceof FakeVideo))!

beforeEach(() => {
  pause()
  projectState.set(newProject())
  slow = false
  made = []
})

test('one video plays on over the cuts in a take, the next take is ready before its cut', () => {
  project([0, 10, 1], [1, 11, 1], [2, 40, 1])
  play()
  run(0.5)
  assert.deepEqual(videos().map((v) => v.jumps), [[10], [40]])
  assert.deepEqual(videos().map((v) => v.playbackRate), [1, 0])
  run(2)
  assert.deepEqual(videos().map((v) => v.jumps), [[10], [40]])
  assert.ok(Math.abs(videos()[1].at - 40.5) < 0.05, `at ${videos()[1].at}`)
  assert.ok(videos()[0].paused)
  assert.ok(Math.abs(clock() - 2.5) < 0.02)
})

test('a picture that is late is waited for, with the sound', () => {
  project([0, 10, 1], [1, 40, 1])
  play()
  slow = true
  run(1.5) // the jump to 40 does not end
  const stands = clock()
  assert.ok(stands >= 1 && stands < 1.05, `the clock is at ${stands}`)
  assert.equal(sound().playbackRate, 0)
  videos()[1].seeking = false
  run(0.5)
  assert.ok(Math.abs(clock() - stands - 0.5) < 0.05)
  assert.ok(Math.abs(videos()[1].at - 40.5) < 0.05)
  assert.ok(Math.abs(sound().at - clock()) < 0.1)
})

test('nothing waits for a file that is gone, nor forever for one that hangs', () => {
  project([0, 10, 1], [1, 40, 1])
  play()
  run(0.1)
  videos()[1].error = { code: 4 }
  run(1.5)
  assert.ok(Math.abs(clock() - 1.6) < 0.03, `the clock is at ${clock()}`)
  pause()
  made = []
  project([0, 10, 1], [1, 40, 1])
  play()
  slow = true
  run(5)
  assert.ok(clock() < 1.05)
  run(0.6)
  assert.ok(clock() > 1.4, `the clock is at ${clock()}`)
})
