// Editor shell: layout, keyboard shortcuts, autosave/restore, and the bridge that lets AI agents edit.
import { useEffect } from 'react'
import { newProject } from '../../shared/defaults.ts'
import { addMarker, projectDuration } from '../../shared/ops.ts'
import { addCaptions, installToolBridge } from './ai/tool-exec.ts'
import {
  copySelection,
  deleteSelection,
  duplicateSelection,
  ensureMediaInfo,
  importDialog,
  newProjectAction,
  nudgeSelection,
  openProjectAction,
  pasteAtPlayhead,
  saveProjectAction,
  splitAtPlayhead
} from './actions.ts'
import { commit, loadProject, projectFile, projectState, redo, seek, setUi, timeState, toast, uiState, undo } from './store.ts'
import { togglePlay } from './engine/player.ts'
import Toolbar from './ui/Toolbar.tsx'
import LeftPanel from './ui/LeftPanel.tsx'
import Preview from './ui/Preview.tsx'
import Inspector from './ui/Inspector.tsx'
import Timeline from './ui/Timeline.tsx'
import ChatPanel from './ui/ChatPanel.tsx'
import SettingsDialog from './ui/SettingsDialog.tsx'
import ExportDialog from './ui/ExportDialog.tsx'
import { startResize } from './ui/resize.ts'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function onKey(e: KeyboardEvent): void {
  if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable="true"]')) return
  if (uiState.get().showExport || uiState.get().showSettings) return
  const run = (f: () => unknown): void => {
    e.preventDefault()
    try {
      const r = f()
      if (r instanceof Promise) r.catch((err) => toast(errText(err), 'error'))
    } catch (err) {
      toast(errText(err), 'error')
    }
  }
  const k = e.key.toLowerCase()
  const frame = 1 / projectState.get().fps
  const t = timeState.get().t
  if (e.ctrlKey || e.metaKey) {
    if (k === 'z' && !e.shiftKey) return run(() => undo())
    if (k === 'y' || (k === 'z' && e.shiftKey)) return run(() => redo())
    if (k === 'c') return run(copySelection)
    if (k === 'v') return run(pasteAtPlayhead)
    if (k === 'd') return run(duplicateSelection)
    if (k === 's') return run(() => saveProjectAction(e.shiftKey))
    if (k === 'o') return run(openProjectAction)
    if (k === 'n') return run(newProjectAction)
    if (k === 'i') return run(importDialog)
    if (k === 'e') return run(() => setUi({ showExport: true }))
    if (k === 'a') return run(() => setUi({ selection: projectState.get().clips.map((c) => c.id) }))
    return
  }
  switch (e.key) {
    case ' ':
      return run(togglePlay)
    case 's':
    case 'S':
      return run(splitAtPlayhead)
    case 'Delete':
    case 'Backspace':
      return run(() => deleteSelection(e.shiftKey))
    case 'ArrowLeft':
      return run(() => (e.altKey ? nudgeSelection(-frame) : seek(t - (e.shiftKey ? 1 : frame))))
    case 'ArrowRight':
      return run(() => (e.altKey ? nudgeSelection(frame) : seek(Math.min(projectDuration(projectState.get()), t + (e.shiftKey ? 1 : frame)))))
    case 'Home':
      return run(() => seek(0))
    case 'End':
      return run(() => seek(projectDuration(projectState.get())))
    case 'm':
    case 'M':
      return run(() => commit((p) => void addMarker(p, t)))
    case 'Escape':
      return run(() => setUi({ selection: [] }))
  }
}

export default function App(): React.ReactNode {
  const ui = uiState.use()

  useEffect(() => installToolBridge(), [])

  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // captions requested from the left panel
  useEffect(() => {
    const f = (e: Event): void => {
      toast('Generating captions… (the first run downloads the speech model)')
      addCaptions((e as CustomEvent).detail ?? {}).then(
        () => toast('Captions added'),
        (err) => toast(errText(err), 'error')
      )
    }
    window.addEventListener('cutwise:captions', f)
    return () => window.removeEventListener('cutwise:captions', f)
  }, [])

  // autosave unsaved work; offer it back after a crash or a close without saving
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let wasDirty = uiState.get().dirty
    const offProject = projectState.subscribe(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (uiState.get().dirty) void window.api.writeAutosave(projectFile())
      }, 2000)
    })
    const offUi = uiState.subscribe(() => {
      const dirty = uiState.get().dirty
      if (wasDirty && !dirty) void window.api.writeAutosave({ app: 'cutwise', project: newProject(), transcripts: {} })
      wasDirty = dirty
    })
    void window.api.readAutosave().then((file) => {
      if (!file?.project.clips.length || projectState.get().clips.length) return
      if (!confirm('Restore the unsaved project from your last session?')) return
      loadProject(file, null)
      setUi({ dirty: true })
      for (const a of file.project.assets) void ensureMediaInfo(a)
    })
    const beforeUnload = (e: BeforeUnloadEvent): void => {
      if (uiState.get().dirty && projectState.get().clips.length) e.preventDefault()
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      offProject()
      offUi()
      clearTimeout(timer)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [])

  return (
    <div className="app">
      <Toolbar />
      <div className="workspace">
        <LeftPanel />
        <Preview />
        <Inspector />
      </div>
      <div className="timeline-area">
        <div className="timeline-resizer" onPointerDown={(e) => startResize(e, '--timeline-h', 160, 640)} />
        <Timeline />
      </div>
      {ui.chatOpen && <ChatPanel />}
      {ui.showSettings && <SettingsDialog />}
      {ui.showExport && <ExportDialog />}
      {ui.toast && <div className={`toast ${ui.toast.kind === 'error' ? 'error' : ''}`}>{ui.toast.text}</div>}
    </div>
  )
}
