// Title bar: file menu, project name, background activity, chat toggle, settings and export.
import { useEffect, useState, type ReactNode } from 'react'
import { ChevronDown, LoaderCircle, MessageSquare, Settings, Upload } from 'lucide-react'
import { attempt, commit, projectState, setUi, uiState } from '../store.ts'
import { importDialog, newProjectAction, openProjectAction, saveProjectAction } from '../actions.ts'
import { IconButton, openMenu, type MenuItem } from './common.tsx'

const FILE_MENU: MenuItem[] = [
  { label: 'New project', kbd: 'Ctrl+N', run: newProjectAction },
  { label: 'Open project…', kbd: 'Ctrl+O', run: openProjectAction },
  'sep',
  { label: 'Save', kbd: 'Ctrl+S', run: () => saveProjectAction() },
  { label: 'Save as…', kbd: 'Ctrl+Shift+S', run: () => saveProjectAction(true) },
  'sep',
  { label: 'Import media…', kbd: 'Ctrl+I', run: importDialog },
  { label: 'Export video…', kbd: 'Ctrl+E', run: () => setUi({ showExport: true }) },
  'sep',
  { label: 'Settings…', run: () => setUi({ showSettings: true }) }
]

function ProjectName(): ReactNode {
  const name = projectState.use((p) => p.name)
  const dirty = uiState.use((u) => u.dirty)
  const saved = uiState.use((u) => u.projectPath !== null)
  return (
    <div className="tb-project">
      <input
        className="tb-name"
        aria-label="Project name"
        spellCheck={false}
        autoComplete="off"
        value={name}
        maxLength={80}
        onChange={(e) => {
          const v = e.target.value
          commit((p) => void (p.name = v), 'project:name')
        }}
        onBlur={() => !name.trim() && commit((p) => void (p.name = 'Untitled project'), 'project:name')}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
      />
      {dirty ? (
        <button type="button" className="btn ghost small" title="Save (Ctrl+S)" onClick={() => attempt(saveProjectAction)}>
          Save
        </button>
      ) : (
        saved && <span className="muted small">Saved</span>
      )}
    </div>
  )
}

/** What runs in the background: an export, or work on a media file. */
function Activity(): ReactNode {
  const job = uiState.use((u) => u.exportJob)
  const busy = uiState.use((u) => u.busy)
  const [speech, setSpeech] = useState('')
  useEffect(
    () =>
      window.api.onTranscribeProgress((e) => {
        const pct = e.progress !== undefined ? ` ${Math.round(e.progress * 100)}%` : ''
        setSpeech(e.progress === 1 ? '' : `${e.status}${pct}`)
      }),
    []
  )
  const working = Object.values(busy)[0]
  const text = job?.status === 'running' ? `Exporting ${Math.round(job.progress * 100)}%` : working ? speech || working : ''
  if (!text) return null
  return (
    <span className="tb-activity num" title={text}>
      <LoaderCircle size={14} className="spin" />
      <span>{text}</span>
    </span>
  )
}

export default function Toolbar(): ReactNode {
  const chatOpen = uiState.use((u) => u.chatOpen)
  return (
    <header className="toolbar">
      <div className="tb-side">
        <span className="tb-brand" translate="no">
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
            <path d="M16.6 5.6A8 8 0 1 0 16.6 14.4" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" />
            <path d="M8 6.9v6.2L13.2 10Z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
          </svg>
          Cutwise
        </span>
        <button type="button" className="btn ghost small" aria-haspopup="menu" onClick={(e) => openMenu(e, FILE_MENU)}>
          Menu <ChevronDown size={14} />
        </button>
      </div>
      <ProjectName />
      <div className="tb-side end">
        <Activity />
        <button type="button" className="btn ghost small" aria-pressed={chatOpen} title={chatOpen ? 'Hide the chat' : 'Show the chat'} onClick={() => setUi({ chatOpen: !chatOpen })}>
          <MessageSquare size={15} /> Chat
        </button>
        <IconButton icon={Settings} label="Settings" className="small" onClick={() => setUi({ showSettings: true })} />
        <button type="button" className="btn primary small" title="Export video (Ctrl+E)" onClick={() => setUi({ showExport: true })}>
          <Upload size={14} /> Export
        </button>
      </div>
    </header>
  )
}
