// Top bar: project file actions, undo/redo, background activity, settings, export and the chat toggle.
import { useEffect, useState } from 'react'
import { Download, FilePlus, FolderOpen, LoaderCircle, PanelRightClose, PanelRightOpen, Redo2, Save, Settings, Upload, Undo2 } from 'lucide-react'
import { historyState, projectState, redo, setUi, uiState, undo } from '../store.ts'
import { importDialog, newProjectAction, openProjectAction, saveProjectAction } from '../actions.ts'

export default function Toolbar(): React.ReactNode {
  const ui = uiState.use()
  const hist = historyState.use()
  const name = projectState.use().name
  const [asr, setAsr] = useState('')
  useEffect(
    () =>
      window.api.onTranscribeProgress((e) => {
        const pct = e.progress !== undefined ? ` ${Math.round(e.progress * 100)}%` : ''
        setAsr(e.progress === 1 ? '' : `${e.status}${pct}`)
      }),
    []
  )
  const busy = Object.values(ui.busy)
  const job = ui.exportJob
  const exporting = job?.status === 'running'
  const activity = exporting ? `Exporting ${Math.round(job.progress * 100)}%` : busy.length ? asr || busy[0] : ''
  return (
    <header className="toolbar">
      <div className="brand">
        <div className="brand-mark">C</div>
        Cutwise
      </div>
      <button className="btn ghost icon" title="New project (Ctrl+N)" onClick={newProjectAction}>
        <FilePlus size={16} />
      </button>
      <button className="btn ghost icon" title="Open project (Ctrl+O)" onClick={() => void openProjectAction()}>
        <FolderOpen size={16} />
      </button>
      <button className="btn ghost icon" title="Save (Ctrl+S)" onClick={() => void saveProjectAction()}>
        <Save size={16} />
      </button>
      <button className="btn ghost" title="Import media (Ctrl+I)" onClick={() => void importDialog()}>
        <Upload size={15} /> Import
      </button>
      <div className="sep" />
      <button className="btn ghost icon" title="Undo (Ctrl+Z)" disabled={!hist.canUndo} onClick={() => undo()}>
        <Undo2 size={16} />
      </button>
      <button className="btn ghost icon" title="Redo (Ctrl+Y)" disabled={!hist.canRedo} onClick={() => redo()}>
        <Redo2 size={16} />
      </button>
      <div className="title">
        {name}
        {ui.dirty && <span className="dirty-dot" title="Unsaved changes" />}
      </div>
      {activity && (
        <div className="activity" title={activity}>
          <LoaderCircle size={13} className="spin" /> {activity}
        </div>
      )}
      <button className="btn ghost icon" title="Settings" onClick={() => setUi({ showSettings: true })}>
        <Settings size={16} />
      </button>
      <button className="btn primary" onClick={() => setUi({ showExport: true })}>
        <Download size={15} /> {exporting ? `${Math.round(job.progress * 100)}%` : 'Export'}
      </button>
      <button className="btn ghost icon" title={ui.chatOpen ? 'Hide AI chat' : 'Show AI chat'} onClick={() => setUi({ chatOpen: !ui.chatOpen })}>
        {ui.chatOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
      </button>
    </header>
  )
}
