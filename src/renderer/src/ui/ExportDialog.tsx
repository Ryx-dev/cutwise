// Export: pick file, size, frame rate and quality; shows progress while rendering.
import { useEffect, useState } from 'react'
import { FolderOpen, X } from 'lucide-react'
import { projectDuration } from '../../../shared/ops.ts'
import { cancelExport, exportVideo } from '../engine/exporter.ts'
import { projectState, setUi, toast, uiState } from '../store.ts'

const even = (v: number): number => Math.max(2, Math.round(v / 2) * 2)

export default function ExportDialog(): React.ReactNode {
  const p = projectState.use()
  const job = uiState.use().exportJob
  const [path, setPath] = useState('')
  const [res, setRes] = useState('project')
  const [fps, setFps] = useState(0)
  const [crf, setCrf] = useState(18)
  useEffect(() => {
    void window.api.defaultExportPath(p.name).then(setPath)
  }, [p.name])

  const short = Math.min(p.width, p.height)
  const sizes: Record<string, [string, number]> = { project: [`Project (${p.width}×${p.height})`, 1], '720': ['720p', 720 / short], '1080': ['1080p', 1080 / short], '2160': ['4K', 2160 / short] }
  const k = sizes[res][1]
  const close = (): void => setUi({ showExport: false })
  const running = job?.status === 'running'
  const dur = projectDuration(p)

  const start = (): void => {
    if (!path) return
    exportVideo({ outPath: /\.mp4$/i.test(path) ? path : `${path}.mp4`, crf, fps: fps || undefined, width: even(p.width * k), height: even(p.height * k) }).then(
      (out) => toast(`Exported ${out}`),
      (e) => e instanceof Error && e.message !== 'cancelled' && toast(`Export failed: ${e.message}`, 'error')
    )
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !running && close()}>
      <div className="modal">
        <div className="modal-header">
          Export video
          <button className="btn ghost icon small" onClick={close} title="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          {running || job?.status === 'done' ? (
            <>
              <div>{job.status === 'done' ? 'Export finished.' : (job.message ?? 'Rendering frames…')}</div>
              <progress className="export-progress" value={job.progress} max={1} />
              <div className="muted small mono">{job.outPath}</div>
            </>
          ) : (
            <>
              <label className="field">
                <span>File</span>
                <div className="row">
                  <input className="input grow" value={path} onChange={(e) => setPath(e.target.value)} />
                  <button className="btn" onClick={() => void window.api.saveExportDialog(p.name).then((f) => f && setPath(f))}>
                    <FolderOpen size={15} /> Browse
                  </button>
                </div>
              </label>
              <div className="row">
                <label className="field grow">
                  <span>Resolution</span>
                  <select className="select" value={res} onChange={(e) => setRes(e.target.value)}>
                    {Object.entries(sizes).map(([id, [label, kk]]) => (
                      <option key={id} value={id}>
                        {id === 'project' ? label : `${label} (${even(p.width * kk)}×${even(p.height * kk)})`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field grow">
                  <span>Frame rate</span>
                  <select className="select" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
                    <option value={0}>Project ({p.fps})</option>
                    {[24, 25, 30, 50, 60].map((f) => (
                      <option key={f} value={f}>
                        {f} fps
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field grow">
                  <span>Quality</span>
                  <select className="select" value={crf} onChange={(e) => setCrf(Number(e.target.value))}>
                    <option value={15}>Best (large file)</option>
                    <option value={18}>High</option>
                    <option value={22}>Standard</option>
                    <option value={27}>Small file</option>
                  </select>
                </label>
              </div>
              {job?.status === 'error' && <div className="chat-error">{job.message}</div>}
              <div className="muted small">
                H.264 + AAC MP4, {dur.toFixed(1)} s. Frames render with the same engine as the preview.
              </div>
            </>
          )}
        </div>
        <div className="modal-footer">
          {running ? (
            <button className="btn danger" onClick={cancelExport}>
              Cancel export
            </button>
          ) : job?.status === 'done' ? (
            <>
              <button className="btn" onClick={() => job.outPath && window.api.showItemInFolder(job.outPath)}>
                Show in folder
              </button>
              <button className="btn primary" onClick={() => setUi({ exportJob: null })}>
                Export again
              </button>
            </>
          ) : (
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button className="btn primary" disabled={!path || dur <= 0} onClick={start}>
                Export
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
