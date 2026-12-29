import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip, addMediaClip, clipEnd } from '../src/shared/ops.ts'
import type { Asset, Project } from '../src/shared/types.ts'
import { loadProject, projectState, seek, setUi, uiState } from '../src/renderer/src/store.ts'

const written: unknown[] = []
let onWrite = (): void => {}
Object.assign(globalThis, {
  window: {
    api: {
      thumbnails: async () => null,
      waveform: async () => [],
      writeProject: async (_path: string, file: unknown) => {
        written.push(file)
        onWrite()
      }
    }
  }
})
const { copySelection, deleteSelection, duplicateSelection, nudgeSelection, pasteAtPlayhead, saveProjectAction, trimToPlayhead } = await import('../src/renderer/src/actions.ts')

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
