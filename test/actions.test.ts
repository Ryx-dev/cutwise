import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip, addMediaClip, clipEnd } from '../src/shared/ops.ts'
import type { Asset, Project } from '../src/shared/types.ts'
import { loadProject, mediaCache, projectState, seek, setUi, uiState, undo } from '../src/renderer/src/store.ts'

const written: unknown[] = []
let onWrite = (): void => {}
let files: Record<string, { kind: Asset['kind']; duration: number }> = {} // what is on the disk
let picked: string[] = []
Object.assign(globalThis, {
  fetch: async (url: string) => ({ ok: decodeURIComponent(url.replace('media://file/', '')) in files }),
  window: {
    api: {
      openMediaDialog: async () => picked,
      importSources: async (sources: string[]) => sources.map((source) => (files[source] ? { source, path: source, probe: { width: 1, height: 1, fps: 30, hasAudio: false, ...files[source] } } : { source, error: 'File not found' })),
      thumbnails: async () => null,
      waveform: async () => [],
      writeProject: async (_path: string, file: unknown) => {
        written.push(file)
        onWrite()
      }
    }
  }
})
const { checkMedia, copySelection, deleteSelection, duplicateSelection, findMedia, nudgeSelection, pasteAtPlayhead, saveProjectAction, trimToPlayhead } = await import('../src/renderer/src/actions.ts')

const video: Asset = { id: 'a_1', name: 'v', path: 'C:/v.mp4', kind: 'video', duration: 10, width: 1920, height: 1080, fps: 30, hasAudio: true }
const open = (project: Project): void => loadProject({ app: 'cutwise', project, transcripts: {} }, 'C:/p.cutwise')
let first = ''
let second = ''
beforeEach(() => {
  const p = newProject()
  p.assets.push(video)
  first = addMediaClip(p, video, { duration: 4 }).id
  second = addMediaClip(p, video, { duration: 4 }).id
  open(p)
})
const clip = (id: string) => projectState.get().clips.find((c) => c.id === id)!

test('clips on a locked track cannot be deleted, duplicated or nudged', () => {
  const locked = structuredClone(projectState.get())
  locked.tracks[0].locked = true
  open(locked)
  setUi({ selection: [first] })
  const before = projectState.get()
  deleteSelection()
  duplicateSelection()
  nudgeSelection(1)
  assert.equal(projectState.get(), before)
})

test('pasting into another project brings the media along once', () => {
  setUi({ selection: [first, second] })
  copySelection()
  open(newProject())
  seek(3)
  pasteAtPlayhead()
  pasteAtPlayhead()
  const p = projectState.get()
  assert.deepEqual(p.assets, [video])
  assert.equal(p.clips.length, 4)
  assert.ok(p.clips.every((c) => c.assetId === video.id && p.tracks.some((t) => t.id === c.trackId)))
  assert.deepEqual(p.clips.slice(0, 2).map((c) => c.start), [3, 7])
})

test('a nudge stops at the neighbour and at zero', () => {
  setUi({ selection: [first] })
  nudgeSelection(0.5)
  assert.equal(clip(first).start, 0)
  setUi({ selection: [first, second] })
  nudgeSelection(0.5)
  assert.deepEqual([clip(first).start, clip(second).start], [0.5, 4.5])
  nudgeSelection(-2)
  assert.deepEqual([clip(first).start, clip(second).start], [0, 4])
})

test('trimming to the playhead moves only the chosen edge', () => {
  seek(1)
  trimToPlayhead('start')
  assert.deepEqual([clip(first).start, clip(first).srcIn, clipEnd(clip(first))], [1, 1, 4])
  seek(3)
  trimToPlayhead('end')
  assert.deepEqual([clip(first).start, clipEnd(clip(first))], [1, 3])
})

test('an edit made while a save is being written stays unsaved', async () => {
  setUi({ dirty: true })
  await saveProjectAction()
  assert.equal(uiState.get().dirty, false)
  setUi({ selection: [first], dirty: true })
  onWrite = () => deleteSelection()
  await saveProjectAction()
  onWrite = () => {}
  assert.equal(uiState.get().dirty, true)
  assert.equal((written.at(-1) as { project: Project }).project.clips.length, 2)
})

test('duplicating a group keeps it together after the last clip', () => {
  const p = structuredClone(projectState.get())
  const text = addGenericClip(p, 'text', { text: 'hi' }, { start: 1, duration: 2 })
  open(p)
  setUi({ selection: [first, text.id] })
  duplicateSelection()
  // the copy of the video starts where the group ended, the text copy keeps its 1 s offset
  assert.deepEqual(uiState.get().selection.map((id) => clip(id).start).sort(), [4, 5])
})

test('finding a moved file takes the others in its folder along and keeps the clips', async () => {
  const asset = (id: string, kind: Asset['kind'], duration: number): Asset => ({ ...video, id, name: id, path: `C:/old/${id}`, kind, duration })
  const p = newProject()
  p.assets.push(asset('a.mp4', 'video', 10), asset('b.mp4', 'video', 10), asset('c.png', 'image', 0))
  addMediaClip(p, p.assets[0], { srcIn: 4, duration: 5 })
  addMediaClip(p, p.assets[1], { duration: 5 })
  open(p)
  const paths = (): string[] => projectState.get().assets.map((a) => a.path)
  files = {}
  assert.equal((await checkMedia()).length, 3)

  files = {
    'D:/new/a.mp4': { kind: 'video', duration: 10 },
    'D:/new/b.mp4': { kind: 'video', duration: 3 },
    'D:/new/c.png': { kind: 'image', duration: 0 },
    'D:/new/short.mp4': { kind: 'video', duration: 8 }
  }
  const before = projectState.get()
  picked = ['D:/new/short.mp4']
  await assert.rejects(findMedia(before.assets[0]), /They need video of at least 9 s/)
  picked = ['D:/new/c.png']
  await assert.rejects(findMedia(before.assets[0]), /does not fit the clips of a\.mp4/)
  picked = [] // the dialog was cancelled
  await findMedia(before.assets[0])
  assert.equal(projectState.get(), before)

  picked = ['D:/new/a.mp4']
  await findMedia(before.assets[0])
  // b.mp4 is too short there, so it still waits for its file
  assert.deepEqual(paths(), ['D:/new/a.mp4', 'C:/old/b.mp4', 'D:/new/c.png'])
  const p2 = projectState.get()
  assert.deepEqual({ ...p2.clips[0], assetId: 'a.mp4' }, before.clips[0])
  assert.equal(p2.clips[0].assetId, p2.assets[0].id)
  assert.equal(p2.clips[1], before.clips[1])
  assert.deepEqual(p2.assets.map((a) => !!mediaCache.get()[a.id]?.missing), [false, true, false])
  undo()
  assert.deepEqual(paths(), ['C:/old/a.mp4', 'C:/old/b.mp4', 'C:/old/c.png'])
})
