import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip, addMarker, addMediaClip, detachAudio, linkedTracks, removeRanges, rippleDeleteRange, silenceToTimelineRanges, splitClip } from '../src/shared/ops.ts'
import type { Asset, CaptionsData, Project } from '../src/shared/types.ts'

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
