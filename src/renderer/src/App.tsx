// Editor shell: layout, keyboard shortcuts, autosave/restore, and the bridge that lets AI agents edit.
import { useEffect, type ReactNode } from 'react'
import { newProject } from '../../shared/defaults.ts'
import { addMarker, projectDuration } from '../../shared/ops.ts'
import { installMimicEvents, loadMimic } from './ai/mimic.ts'
import { installToolBridge } from './ai/tool-exec.ts'
import {
  copySelection,
  checkMedia,
  deleteSelection,
  duplicateSelection,
  importDialog,
  importDropped,
  loadMedia,
  newProjectAction,
  nudgeSelection,
  openProjectAction,
  pasteAtPlayhead,
  saveProjectAction,
  splitAtPlayhead,
  stepClip,
  stepFrames,
  trimToPlayhead
} from './actions.ts'
import { ask, attempt, commit, loadProject, mediaCache, projectFile, projectState, redo, seek, setUi, timeState, uiState, undo } from './store.ts'
import { togglePlay } from './engine/player.ts'
import Toolbar from './ui/Toolbar.tsx'
import LeftPanel from './ui/LeftPanel.tsx'
import Preview from './ui/Preview.tsx'
import Inspector from './ui/Inspector.tsx'
import Timeline from './ui/Timeline.tsx'
import ChatPanel from './ui/ChatPanel.tsx'
import SettingsDialog from './ui/SettingsDialog.tsx'
import ExportDialog from './ui/ExportDialog.tsx'
import { Resizer } from './ui/resize.tsx'
import { MenuHost, QuestionDialog, Tabs, Toast } from './ui/common.tsx'

// :focus-visible turns true on the first key press after a click, so remember how focus got where it is.
// It is kept on the page itself because styles.css needs it too.
const root = document.documentElement
const onPointerDown = (): void => root.setAttribute('data-clicked', '')

/** Does the focused control use this key itself? The editor gets all other keys. */
function ownsKey(el: Element, key: string): boolean {
  if (el.closest('textarea, select, [contenteditable="true"], [role="menu"]')) return true
  if (el instanceof HTMLInputElement) {
    if (el.type === 'range') return /^(Arrow|Home|End|Page)/.test(key)
    if (el.type === 'checkbox') return key === ' '
    return el.type !== 'color'
  }
  // Space presses a button that was reached with the keyboard; after a mouse click it plays
  return key === ' ' && !root.hasAttribute('data-clicked') && el.matches('button, summary')
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Tab') root.removeAttribute('data-clicked')
  if (e.defaultPrevented || document.querySelector('dialog[open]')) return
  const run = (f: () => unknown): void => {
    e.preventDefault()
    attempt(f)
  }
  const k = e.key.toLowerCase()
  const ctrl = e.ctrlKey || e.metaKey
  if (ctrl) {
    // these work while typing too
    if (k === 's') return run(() => saveProjectAction(e.shiftKey))
    if (k === 'o') return run(openProjectAction)
    if (k === 'n') return run(newProjectAction)
    if (k === 'i') return run(importDialog)
    if (k === 'e') return run(() => setUi({ showExport: true }))
  }
  if (ownsKey(e.target as Element, e.key)) return
  if (ctrl) {
    if (k === 'z' && !e.shiftKey) return run(() => undo())
    if (k === 'y' || (k === 'z' && e.shiftKey)) return run(() => redo())
    if (k === 'c') return run(copySelection)
    if (k === 'v') return run(pasteAtPlayhead)
    if (k === 'd') return run(duplicateSelection)
    if (k === 'b') return run(splitAtPlayhead)
    if (k === 'a') return run(() => setUi({ selection: projectState.get().clips.map((c) => c.id) }))
    return
  }
  const arrow = k.startsWith('arrow')
  if (e.altKey && !arrow) return
  // a held key keeps moving things, but does not split or play again and again
  if (e.repeat && !arrow) return e.preventDefault()
  const dir = k === 'arrowleft' ? -1 : 1
  switch (k) {
    case ' ':
      return run(togglePlay)
    case 's':
      return run(splitAtPlayhead)
    case 'q':
      return run(() => trimToPlayhead('start'))
    case 'w':
      return run(() => trimToPlayhead('end'))
    case 'n':
      return run(() => setUi({ snap: !uiState.get().snap }))
    case 'm':
      return run(() => commit((p) => void addMarker(p, timeState.get().t)))
    case 'delete':
    case 'backspace':
      return run(() => deleteSelection(e.shiftKey))
    case 'arrowleft':
    case 'arrowright': {
      const { fps } = projectState.get()
      return run(() => (e.altKey ? nudgeSelection(dir / fps) : stepFrames(e.shiftKey ? dir * fps : dir)))
    }
    case 'arrowup':
      return run(() => stepClip(-1))
    case 'arrowdown':
      return run(() => stepClip(1))
    case 'home':
      return run(() => seek(0))
    case 'end':
      return run(() => seek(projectDuration(projectState.get())))
    case 'escape':
      return run(() => setUi({ selection: [] }))
  }
}

/** After a slider, list or color was changed with the mouse, keys go to the editor again. */
function releaseFocus(e: Event): void {
  const el = e.target as HTMLElement
  if (el.matches('select, input:is([type="range"], [type="checkbox"], [type="color"])') && !el.matches(':focus-visible')) el.blur()
}

const NOTHING = (): Parameters<typeof window.api.writeAutosave>[0] => ({ app: 'cutwise', project: newProject(), transcripts: {} })

async function offerAutosave(): Promise<void> {
  const file = await window.api.readAutosave()
  if (!file?.project.clips.length || projectState.get().clips.length) return
  const restore = await ask({ title: 'Restore your last session?', body: `“${file.project.name}” was closed with unsaved changes.`, action: 'Restore', cancel: 'Discard' })
  if (restore === null) return // dismissed: offered again next time
  if (!restore) return window.api.writeAutosave(NOTHING())
  loadProject(file, null)
  setUi({ dirty: true })
  await loadMedia()
}

/** A missing file may have been put back while another window was used. */
const onFocus = (): void => void (Object.values(mediaCache.get()).some((m) => m.missing) && checkMedia())

const SIDE = [
  { id: 'details', label: 'Details' },
  { id: 'chat', label: 'Chat' }
] as const

export default function App(): ReactNode {
  const chatOpen = uiState.use((u) => u.chatOpen)
  const showSettings = uiState.use((u) => u.showSettings)
  const showExport = uiState.use((u) => u.showExport)

  useEffect(() => installToolBridge(), [])
  useEffect(() => {
    attempt(loadMimic)
    return installMimicEvents()
  }, [])

  useEffect(() => {
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('change', releaseFocus)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('change', releaseFocus)
      window.removeEventListener('focus', onFocus)
    }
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
      if (wasDirty && !dirty) void window.api.writeAutosave(NOTHING())
      wasDirty = dirty
    })
    attempt(offerAutosave)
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
    <div
      className={chatOpen ? 'app chat-open' : 'app'}
      // files can be dropped anywhere; the timeline handles its own drops
      onDragOver={(e) => {
        if (e.defaultPrevented || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(e) => {
        if (e.defaultPrevented || !e.dataTransfer.files.length) return
        e.preventDefault()
        attempt(() => importDropped(e.dataTransfer.files))
      }}
    >
      <Toolbar />
      <div className="workspace">
        <LeftPanel />
        <Preview />
        <Inspector />
      </div>
      <section className="timeline-area" aria-label="Timeline">
        <Resizer panel="--timeline-h" />
        <Timeline />
      </section>
      {chatOpen && (
        <aside className="chat-area" aria-label="Chat">
          <Resizer panel="--chat-w" />
          <ChatPanel />
        </aside>
      )}
      <nav className="side-tabs" aria-label="Side panel">
        <Tabs label="Side panel" tabs={[...SIDE]} value={chatOpen ? 'chat' : 'details'} onChange={(id) => setUi({ chatOpen: id === 'chat' })} />
      </nav>
      {showSettings && <SettingsDialog />}
      {showExport && <ExportDialog />}
      <QuestionDialog />
      <MenuHost />
      <Toast />
    </div>
  )
}
