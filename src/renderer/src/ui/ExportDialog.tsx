// Export: pick file, size, frame rate and quality; shows progress while rendering.
import { useEffect, useId, useState, type ReactNode } from 'react'
import { projectDuration } from '../../../shared/ops.ts'
import { cancelExport, exportRunning, exportVideo } from '../engine/exporter.ts'
import { attempt, errText, projectState, setUi, toast, uiState } from '../store.ts'
import { Dialog } from './common.tsx'

const even = (v: number): number => Math.max(2, Math.round(v / 2) * 2)
const RATES = [24, 25, 30, 50, 60]
const length = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

function Choice<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }): ReactNode {
  const id = useId()
  return (
    <div className="field stacked">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(options[e.target.selectedIndex][0])}>
        {options.map(([v, name]) => (
          <option key={v} value={v}>
            {name}
          </option>
        ))}
      </select>
    </div>
  )
}

export default function ExportDialog(): ReactNode {
  const p = projectState.use()
  const job = uiState.use((u) => u.exportJob)
  const [path, setPath] = useState('')
  const [picked, setPicked] = useState('') // chosen with Browse, which asks before replacing a file
  const [scale, setScale] = useState(1)
  const [fps, setFps] = useState(0)
  const [crf, setCrf] = useState(18)
  const fileId = useId()
  const formId = useId()
  const running = job?.status === 'running'
  const done = job?.status === 'done'
  // after an export the suggested name is taken, so ask for the next free one
  useEffect(() => {
    attempt(() => window.api.defaultExportPath(p.name).then(setPath))
  }, [p.name, done])

  const short = Math.min(p.width, p.height)
  const size = (k: number): string => `${even(p.width * k)} × ${even(p.height * k)}`
  const sizes: [number, string][] = [[1, `${size(1)} (project)`]]
  for (const [px, name] of [
    [720, '720p'],
    [1080, '1080p'],
    [1440, '2K'],
    [2160, '4K']
  ] as const)
    if (px !== short) sizes.push([px / short, `${name}, ${size(px / short)}`])
  const dur = projectDuration(p)
  const close = (): void => setUi({ showExport: false, ...(running ? {} : { exportJob: null }) })

  const browse = async (): Promise<void> => {
    const f = await window.api.saveExportDialog(p.name)
    if (!f) return
    setPath(f)
    setPicked(f)
  }
  const start = (): void => {
    if (exportRunning()) return toast('A comparison is being rendered. Export when it is done.', 'error')
    const file = path.trim().replace(/^"(.*)"$/, '$1')
    exportVideo({ outPath: /\.mp4$/i.test(file) ? file : `${file}.mp4`, replace: file === picked, crf, fps: fps || undefined, width: even(p.width * scale), height: even(p.height * scale) }).then(
      (out) => uiState.get().showExport || toast(`Exported ${out.split(/[\\/]/).pop()}`),
      (e) => uiState.get().showExport || errText(e) === 'cancelled' || toast(`Export failed: ${errText(e)}`, 'error')
    )
  }

  if (running || done)
    return (
      // a new dialog for each step: it is announced, and focus starts on its first button
      <Dialog
        key={job.status}
        title={done ? 'Your video is ready' : 'Exporting…'}
        onClose={close}
        footer={
          running ? (
            <>
              <button type="button" className="btn" onClick={close}>
                Continue in background
              </button>
              <button type="button" className="btn danger" onClick={cancelExport}>
                Cancel export
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => setUi({ exportJob: null })}>
                Export again
              </button>
              <button type="button" className="btn primary" onClick={() => job.outPath && window.api.showItemInFolder(job.outPath)}>
                Show in folder
              </button>
            </>
          )
        }
      >
        {running && (
          <div className="row num">
            <progress className="export-progress" aria-label="Export progress" value={job.progress} max={1} />
            {job.message ?? `${Math.floor(job.progress * 100)}%`}
          </div>
        )}
        <p className="export-path">{job.outPath}</p>
      </Dialog>
    )

  return (
    <Dialog
      key="form"
      title="Export video"
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn primary" disabled={!path.trim() || dur <= 0}>
            Export
          </button>
        </>
      }
    >
      <form
        id={formId}
        className="field stacked"
        onSubmit={(e) => {
          e.preventDefault()
          start()
        }}
      >
        <label htmlFor={fileId}>File</label>
        <div className="row">
          <input id={fileId} className="input grow" autoComplete="off" spellCheck={false} value={path} onChange={(e) => setPath(e.target.value)} />
          <button type="button" className="btn" onClick={() => attempt(browse)}>
            Browse…
          </button>
        </div>
      </form>
      <div className="form-grid">
        <Choice label="Size" value={scale} options={sizes} onChange={setScale} />
        <Choice label="Frame rate" value={fps} options={[[0, `${p.fps} fps (project)`], ...RATES.filter((f) => f !== p.fps).map((f): [number, string] => [f, `${f} fps`])]} onChange={setFps} />
        <Choice
          label="Quality"
          value={crf}
          options={[
            [15, 'Best, large file'],
            [18, 'High'],
            [22, 'Standard'],
            [27, 'Small file']
          ]}
          onChange={setCrf}
        />
      </div>
      {job?.status === 'error' && (
        <div className="error-box" role="alert">
          {job.message}
        </div>
      )}
      <p className="small">{dur > 0 ? `MP4 (H.264, AAC), ${length(dur)} long.` : 'The timeline is empty. Add a clip first.'}</p>
    </Dialog>
  )
}
