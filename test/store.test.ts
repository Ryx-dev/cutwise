import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { newProject } from '../src/shared/defaults.ts'
import { addGenericClip, deleteClips, getClip } from '../src/shared/ops.ts'
import { beginGesture, commit, endGesture, historyState, loadProject, projectState, redo, setUi, uiState, undo } from '../src/renderer/src/store.ts'

let a = ''
let b = ''
beforeEach(() => {
  const project = newProject()
  a = addGenericClip(project, 'text', { text: 'a' }, { start: 0, duration: 4 }).id
  b = addGenericClip(project, 'text', { text: 'b' }, { start: 5, duration: 4 }).id
  loadProject({ app: 'cutwise', project, transcripts: {} }, 'C:/saved.cutwise')
})
const clip = (id: string) => projectState.get().clips.find((c) => c.id === id)

test('an edit keeps the identity of everything it did not touch', () => {
  const before = projectState.get()
  commit((p) => void (getClip(p, a).start = 1))
  const after = projectState.get()
  assert.notEqual(clip(a), before.clips.find((c) => c.id === a))
  assert.equal(clip(b), before.clips.find((c) => c.id === b))
  assert.equal(after.tracks, before.tracks)
  // removing an earlier clip must not shift identities by position
  commit((p) => deleteClips(p, [a]))
  assert.equal(clip(b), before.clips.find((c) => c.id === b))
})

test('an edit that changes nothing is not an undo step and does not mark the project as unsaved', () => {
  const before = projectState.get()
  commit((p) => void (getClip(p, a).start = 0))
  assert.equal(projectState.get(), before)
  assert.equal(uiState.get().dirty, false)
  assert.equal(historyState.get().canUndo, false)
})

test('undo and redo after a save mark the project as unsaved', () => {
  commit((p) => void (getClip(p, a).start = 1))
  setUi({ dirty: false }) // saved
  undo()
  assert.equal(uiState.get().dirty, true)
  setUi({ dirty: false })
  redo()
  assert.equal(uiState.get().dirty, true)
})

test('redo drops a selected clip that no longer exists', () => {
  commit((p) => deleteClips(p, [a]))
  undo()
  setUi({ selection: [a, b] })
  redo()
  assert.deepEqual(uiState.get().selection, [b])
})

test('a drag is one undo step', () => {
  beginGesture()
  for (let i = 1; i <= 5; i++) commit((p) => void (getClip(p, a).start = i / 10))
  endGesture()
  assert.equal(undo(), 1)
  assert.equal(clip(a)!.start, 0)
  assert.equal(historyState.get().canUndo, false)
})
