import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip, addMarker, addMediaClip, clipEnd, detachAudio, freezeFrame, isFree, linkedTracks, removeRanges, rippleDeleteRange, setSpeed, settleClip, silenceToTimelineRanges, splitClip, trimClip } from '../src/shared/ops.ts'
import { propAt } from '../src/shared/anim.ts'
import type { Asset, CaptionsData, Easing, Project } from '../src/shared/types.ts'

const asset = (id: string, kind: Asset['kind'], duration: number): Asset => ({ id, name: id, path: `C:/${id}`, kind, duration, width: 1920, height: 1080, fps: 30, hasAudio: kind !== 'image' })

function talkingHead(): { p: Project; videoId: string; musicId: string; captionsId: string } {
  const p = newProject()
  const video = asset('v', 'video', 10)
  const music = asset('m', 'audio', 60)
  p.assets.push(video, music)
  const v = addMediaClip(p, video)
  const m = addMediaClip(p, music, { start: 0, duration: 10 })
  const captions = { segments: [{ start: 0, end: 2, text: 'one' }, { start: 2.2, end: 2.8, text: 'um' }, { start: 6.5, end: 8, text: 'three' }], preset: 'bold', mode: 'phrase', highlightColor: '#ff0', style: {} } as unknown as CaptionsData
  // captions live on their own visual track, which is not one of the tracks being cut
  const c = addGenericClip(p, 'captions', { captions }, { start: 0, duration: 10 })
  return { p, videoId: v.id, musicId: m.id, captionsId: c.id }
}

test('removeRanges cuts the speech tracks, shortens music, cuts captions and moves markers', () => {
  const { p, videoId, musicId, captionsId } = talkingHead()
  addMarker(p, 5.5, 'inside a cut')
  addMarker(p, 7, 'after both cuts')
  const removed = removeRanges(p, [{ start: 2, end: 3 }, { start: 5, end: 6 }], linkedTracks(p, p.clips.find((c) => c.id === videoId)!))
  assert.equal(removed, 2)

  const video = p.clips.filter((c) => c.type === 'video').sort((a, b) => a.start - b.start)
  assert.deepEqual(video.map((c) => [c.start, c.duration, c.srcIn]), [[0, 2, 0], [2, 2, 3], [4, 4, 6]])

  const music = p.clips.find((c) => c.id === musicId)!
  assert.deepEqual([music.start, music.duration, music.srcIn], [0, 8, 0])

  const captionClips = p.clips.filter((c) => c.type === 'captions')
  assert.ok(captionClips.some((c) => c.id === captionsId))
  const texts = captionClips.flatMap((c) => c.captions!.segments.map((s) => [s.text, c.start + s.start]))
  assert.deepEqual(texts.sort(), [['one', 0], ['three', 4.5]])

  assert.deepEqual(p.markers.map((m) => m.time), [5])
})

test('rippleDeleteRange drops a clip that sits inside the range on a track that only shifts', () => {
  const p = newProject()
  const video = asset('v', 'video', 10)
  p.assets.push(video)
  addMediaClip(p, video)
  const sfx = asset('s', 'audio', 1)
  p.assets.push(sfx)
  const s = addMediaClip(p, sfx, { start: 3.2, duration: 0.5 })
  rippleDeleteRange(p, 3, 4, [p.clips[0].trackId])
  assert.ok(!p.clips.some((c) => c.id === s.id))
  assert.deepEqual(p.clips.filter((c) => c.type === 'video').map((c) => [c.start, c.duration, c.srcIn]), [[0, 3, 0], [3, 6, 4]])
})

test('splitClip keeps the source position at speed', () => {
  const p = newProject()
  const video = asset('v', 'video', 20)
  p.assets.push(video)
  const c = addMediaClip(p, video, { srcIn: 1 })
  c.speed = 2
  c.duration = 5
  const [, right] = splitClip(p, c.id, 1)
  assert.equal(p.clips.find((x) => x.id === right)!.srcIn, 3)
})

test('silenceToTimelineRanges maps source silences into padded timeline ranges', () => {
  const p = newProject()
  const video = asset('v', 'video', 30)
  p.assets.push(video)
  const c = addMediaClip(p, video, { start: 10, srcIn: 5 })
  assert.deepEqual(silenceToTimelineRanges(c, [{ start: 7, end: 9 }, { start: 9.5, end: 9.7 }], 0.1, 0.2), [{ start: 12.1, end: 13.9 }])
})

test('linkedTracks finds detached audio', () => {
  const p = newProject()
  const video = asset('v', 'video', 10)
  p.assets.push(video)
  const v = addMediaClip(p, video)
  const a = detachAudio(p, v.id)
  assert.deepEqual(linkedTracks(p, v).sort(), [v.trackId, a.trackId].sort())
  assert.equal(v.muted, true)
})

const noOverlaps = (p: Project): void => {
  for (const c of p.clips) assert.ok(isFree(p, c.trackId, c.start, clipEnd(c), [c.id]), `${c.name} overlaps on its track`)
}

for (const ease of ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold'] as Easing[]) {
  test(`a split or trim between keyframes keeps the motion at the cut (${ease})`, () => {
    const make = () => {
      const p = newProject()
      const c = addGenericClip(p, 'text', { text: 'hi' }, { start: 2, duration: 10 })
      c.keyframes = { x: [{ t: 1, v: 0, ease }, { t: 9, v: 0.8 }] }
      return { p, c, before: structuredClone(c) }
    }
    const close = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-3, `${a} should be ${b}`)

    const { p, c, before } = make()
    const [, rightId] = splitClip(p, c.id, 6)
    const right = p.clips.find((x) => x.id === rightId)!
    close(propAt(c, 'x', 0), propAt(before, 'x', 0))
    close(propAt(c, 'x', 4), propAt(before, 'x', 4))
    close(propAt(right, 'x', 0), propAt(before, 'x', 4))
    close(propAt(right, 'x', 6), propAt(before, 'x', 10))

    const t = make()
    trimClip(t.p, t.c.id, 5, 8)
    close(propAt(t.c, 'x', 0), propAt(t.before, 'x', 3))
    close(propAt(t.c, 'x', 3), propAt(t.before, 'x', 6))
  })
}

test('the half of a split with no keyframes left keeps the value it had', () => {
  const p = newProject()
  const c = addGenericClip(p, 'text', { text: 'hi' }, { start: 0, duration: 10 })
  c.keyframes = { scale: [{ t: 1, v: 1 }, { t: 2, v: 3 }] }
  const [, rightId] = splitClip(p, c.id, 5)
  const right = p.clips.find((x) => x.id === rightId)!
  assert.equal(propAt(right, 'scale', 0), 3)
  assert.equal(right.transform.scale, 3)
  assert.equal(right.keyframes!.scale, undefined)
})

test('freezeFrame at the edges of a clip holds before or after it instead of overlapping', () => {
  for (const t of [0, 0.02, 5, 9.99]) {
    const p = newProject()
    const video = asset('v', 'video', 10)
    p.assets.push(video)
    const first = addMediaClip(p, video)
    const next = addMediaClip(p, video)
    freezeFrame(p, first.id, t, 2)
    noOverlaps(p)
    assert.equal(next.start, 12)
  }
})

test('settleClip hops to the nearest free track and leaves a free clip alone', () => {
  const p = newProject()
  const a = addGenericClip(p, 'text', { text: 'a' }, { start: 0, duration: 4 })
  const b = addGenericClip(p, 'text', { text: 'b' }, { start: 6, duration: 4, trackId: a.trackId })
  settleClip(p, b.id)
  assert.equal(b.trackId, a.trackId)
  b.start = 2
  settleClip(p, b.id)
  assert.notEqual(b.trackId, a.trackId)
  noOverlaps(p)
})

test('a clip added to a busy spot on a chosen track does not overlap', () => {
  const p = newProject()
  const video = asset('v', 'video', 10)
  p.assets.push(video)
  const first = addMediaClip(p, video)
  addMediaClip(p, video, { trackId: first.trackId, start: 4 })
  noOverlaps(p)
})

test('slowing a clip pushes the clips after it only as far as needed', () => {
  const p = newProject()
  const video = asset('v', 'video', 4)
  p.assets.push(video)
  const a = addMediaClip(p, video, { start: 0 })
  const b = addMediaClip(p, video, { start: 5 })
  const c = addMediaClip(p, video, { start: 20 })
  setSpeed(p, a.id, 0.5)
  assert.deepEqual([a, b, c].map((x) => x.start), [0, 8, 20])
  noOverlaps(p)
})
