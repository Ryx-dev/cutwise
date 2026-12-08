import { Fragment, createContext, useContext, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { AlignCenter, AlignLeft, AlignRight, ChevronDown, ChevronLeft, ChevronRight, Diamond, FlipHorizontal2, FlipVertical2, RotateCcw, Trash2, Unlink, X } from 'lucide-react'
import type { AnimProp, AnimationType, CaptionMode, CaptionSegment, Clip, FitMode, Filters, Project, ShapeKind, ShapeProps, TextStyle } from '../../../shared/types.ts'
import { BLEND_MODES, CAPTION_PRESETS, FILTER_DEFAULTS, FONT_FAMILIES, LOOKS, RESOLUTION_PRESETS, TRANSITION_TYPES, defaultShape, defaultTextStyle } from '../../../shared/defaults.ts'
import * as ops from '../../../shared/ops.ts'
import { clamp, propAt } from '../../../shared/anim.ts'
import { commit, projectState, seek, timeState, toast, uiState } from '../store.ts'
import { deleteSelection } from '../actions.ts'
import { COMPONENTS } from '../engine/components.ts'
import './inspector.css'

type PropDef = (typeof COMPONENTS)[string]['props'][string]
type TfProp = Exclude<AnimProp, 'volume'>

// ---------- edit helpers ----------

/** One undo step per field: slider drags on the same field coalesce. */
function edit(id: string, field: string, fn: (c: Clip, p: Project) => void): void {
  try {
    commit((p) => fn(ops.getClip(p, id), p), `insp:${id}:${field}`)
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), 'error')
  }
}

const editProject = (field: string, fn: (p: Project) => void): void => commit(fn, `insp:project:${field}`)

function fmt(s: number): string {
  const tenths = Math.round(Math.max(0, s) * 10)
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`
}

const decimals = (step: number): number => Math.max(0, Math.min(4, Math.ceil(-Math.log10(step) - 1e-9)))

function lookOf(f: Partial<Filters> | undefined): string {
  const key = (o: Partial<Filters>): string =>
    JSON.stringify(
      Object.entries(o)
        .filter(([k, v]) => v !== FILTER_DEFAULTS[k as keyof Filters])
        .sort()
    )
  const cur = key(f ?? {})
  return Object.keys(LOOKS).find((name) => key(LOOKS[name]) === cur) ?? 'custom'
}
const lookOptions = (current: string): { value: string; label: string }[] => [
  ...Object.keys(LOOKS).map((l) => ({ value: l, label: l === 'bw' ? 'black & white' : l })),
  ...(current === 'custom' ? [{ value: 'custom', label: 'custom' }] : [])
]

let colorCtx: CanvasRenderingContext2D | null = null
/** Normalize any CSS color through canvas: opaque colors come back as #rrggbb, translucent as rgba(). */
function parseColor(c: string): { hex: string; alpha: number } | null {
  colorCtx ??= document.createElement('canvas').getContext('2d')
  if (!colorCtx || !CSS.supports('color', c)) return null
  colorCtx.fillStyle = '#000000'
  colorCtx.fillStyle = c
  const n = String(colorCtx.fillStyle)
  if (n.startsWith('#')) return { hex: n, alpha: 1 }
  const m = n.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/)
  if (!m) return null
  return { hex: '#' + [m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join(''), alpha: m[4] === undefined ? 1 : +m[4] }
}

// ---------- controls ----------

const Collapse = createContext<{ closed: Record<string, boolean>; toggle: (id: string) => void }>({ closed: {}, toggle: () => {} })

function Section({ id, title, actions, children }: { id: string; title: string; actions?: ReactNode; children: ReactNode }) {
  const { closed, toggle } = useContext(Collapse)
  const open = !closed[id]
  return (
    <section className="section insp-section">
      <div className="section-title">
        <button type="button" className="insp-toggle" onClick={() => toggle(id)} aria-expanded={open}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {title}
        </button>
        {actions && <span className="row insp-actions">{actions}</span>}
      </div>
      {open && children}
    </section>
  )
}

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="field">
    <label>{label}</label>
    {children}
  </div>
)

interface NumberFieldProps {
  label: string
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  slider?: boolean
  unit?: string
  display?: number // shown value = value * display (100 for percent)
  animated?: boolean
  lazy?: boolean // commit on blur/Enter instead of every keystroke
  extra?: ReactNode
}

function NumberField({ label, value, onChange, min = -1e9, max = 1e9, step = 0.01, slider, unit, display = 1, animated, lazy, extra }: NumberFieldProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const set = (v: number, snap: boolean): void => {
    if (!Number.isFinite(v)) return
    const snapped = snap ? Math.round(v / step) * step : v
    onChange(Number(clamp(snapped, min, max).toFixed(10)))
  }
  const scrub = (e: ReactPointerEvent<HTMLLabelElement>): void => {
    if (e.button !== 0) return
    const el = e.currentTarget
    const x0 = e.clientX
    const v0 = value
    const span = max - min < 1e6 ? max - min : 100 * step
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => set(v0 + ((ev.clientX - x0) * span * (ev.shiftKey ? 0.1 : 1)) / 250, true)
    const done = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('lostpointercapture', done)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('lostpointercapture', done)
  }
  const shown = draft ?? (value * display).toFixed(decimals(step * display))
  return (
    <div className={`field${animated ? ' animated' : ''}`}>
      <label className="scrub" onPointerDown={scrub} title="Drag to adjust (Shift = fine)">
        {label}
      </label>
      <div className="nf-ctl">
        {slider && <input type="range" min={min} max={max} step={step} value={clamp(value, min, max)} onChange={(e) => onChange(+e.target.value)} aria-label={label} />}
        <input
          className={`input nf-num${slider ? '' : ' wide'}`}
          inputMode="decimal"
          value={shown}
          aria-label={label}
          onFocus={(e) => {
            setDraft(shown)
            e.currentTarget.select()
          }}
          onChange={(e) => {
            setDraft(e.target.value)
            if (!lazy) set(parseFloat(e.target.value) / display, false)
          }}
          onBlur={() => {
            if (lazy && draft !== null) set(parseFloat(draft) / display, false)
            setDraft(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              set(value + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1), true)
              setDraft(null)
            }
          }}
        />
        <span className="nf-unit">{unit}</span>
        {extra}
      </div>
    </div>
  )
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const parsed = parseColor(value)
  const pick = (hex: string): void => {
    if (parsed && parsed.alpha < 1) {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
      onChange(`rgba(${r},${g},${b},${parsed.alpha})`)
    } else onChange(hex)
  }
  return (
    <Field label={label}>
      <div className="row">
        <input type="color" className="swatch" value={parsed?.hex ?? '#000000'} onChange={(e) => pick(e.target.value)} aria-label={label} />
        <input
          className="input mono"
          spellCheck={false}
          value={draft ?? value}
          aria-label={`${label} value`}
          onChange={(e) => {
            setDraft(e.target.value)
            if (CSS.supports('color', e.target.value)) onChange(e.target.value.trim())
          }}
          onBlur={() => setDraft(null)}
        />
      </div>
    </Field>
  )
}

type Opt = string | { value: string; label: string }
function Select({ label, value, options, onChange }: { label: string; value: string; options: readonly Opt[]; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <select className="select" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        {options.map((o) =>
          typeof o === 'string' ? (
            <option key={o} value={o}>
              {o}
            </option>
          ) : (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          )
        )}
      </select>
    </Field>
  )
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <Field label={label}>
      <div className="row">
        <label className="switch">
          <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} />
          <span />
        </label>
      </div>
    </Field>
  )
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; icon: ReactNode; title: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="group">
      {options.map((o) => (
        <button key={o.value} type="button" className={o.value === value ? 'on' : ''} title={o.title} aria-label={o.title} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.icon}
        </button>
      ))}
    </div>
  )
}

function ToggleButton({ on, title, onClick, children }: { on: boolean; title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`btn small${on ? ' primary' : ''}`} title={title} aria-pressed={on} onClick={onClick}>
      {children}
    </button>
  )
}

const Stat = ({ label, value }: { label: string; value: string | number }) => (
  <Field label={label}>
    <span className="insp-ro">{value}</span>
  </Field>
)

// ---------- root ----------

export default function Inspector() {
  const project = projectState.use()
  const { selection } = uiState.use()
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  const toggle = (id: string): void => setClosed((c) => ({ ...c, [id]: !c[id] }))
  const clips = selection.map((id) => project.clips.find((c) => c.id === id)).filter((c): c is Clip => !!c)
  const clip = clips.length === 1 ? clips[0] : null
  return (
    <Collapse.Provider value={{ closed, toggle }}>
      <aside className="panel inspector-panel insp" aria-label="Inspector">
        <header className="insp-header">
          {clip ? (
            <>
              <span className="tag insp-type" style={{ background: `var(--clip-${clip.type})` }}>
                {clip.type}
              </span>
              <span className="insp-name">{clip.name}</span>
            </>
          ) : clips.length > 1 ? (
            <span className="insp-name">{clips.length} clips selected</span>
          ) : (
            <>
              <span className="tag">project</span>
              <span className="insp-name">{project.name}</span>
            </>
          )}
        </header>
        <div className="panel-scroll">
          {clip ? <ClipInspector key={clip.id} clip={clip} project={project} /> : clips.length > 1 ? <MultiInspector clips={clips} project={project} /> : <ProjectInspector project={project} />}
        </div>
      </aside>
    </Collapse.Provider>
  )
}

// ---------- project ----------

function ProjectInspector({ project }: { project: Project }) {
  const preset = RESOLUTION_PRESETS.find((r) => r.width === project.width && r.height === project.height)?.id ?? 'custom'
  const even = (v: number): number => Math.max(16, Math.round(v / 2) * 2)
  const fpsOptions = [...new Set([24, 25, 30, 50, 60, project.fps])].sort((a, b) => a - b).map((f) => ({ value: String(f), label: `${f} fps` }))
  return (
    <>
      <Section id="project" title="Project">
        <Field label="Name">
          <input
            className="input"
            value={project.name}
            aria-label="Project name"
            onChange={(e) => {
              const v = e.target.value
              editProject('name', (p) => {
                p.name = v
              })
            }}
          />
        </Field>
        <Select
          label="Canvas"
          value={preset}
          options={[...RESOLUTION_PRESETS.map((r) => ({ value: r.id, label: r.label })), ...(preset === 'custom' ? [{ value: 'custom', label: `Custom (${project.width}×${project.height})` }] : [])]}
          onChange={(id) => {
            const r = RESOLUTION_PRESETS.find((x) => x.id === id)
            if (r)
              editProject('size', (p) => {
                p.width = r.width
                p.height = r.height
              })
          }}
        />
        <NumberField label="Width" value={project.width} min={16} max={7680} step={2} unit="px" lazy onChange={(v) => editProject('width', (p) => void (p.width = even(v)))} />
        <NumberField label="Height" value={project.height} min={16} max={7680} step={2} unit="px" lazy onChange={(v) => editProject('height', (p) => void (p.height = even(v)))} />
        <Select label="Frame rate" value={String(project.fps)} options={fpsOptions} onChange={(v) => editProject('fps', (p) => void (p.fps = +v))} />
        <ColorField label="Background" value={project.background} onChange={(v) => editProject('bg', (p) => void (p.background = v))} />
      </Section>
      <Section id="summary" title="Summary">
        <Stat label="Duration" value={fmt(ops.projectDuration(project))} />
        <Stat label="Clips" value={project.clips.length} />
        <Stat label="Tracks" value={project.tracks.length} />
        <Stat label="Media" value={project.assets.length} />
        <Stat label="Markers" value={project.markers.length} />
      </Section>
      <div className="empty">Select a clip on the timeline to edit it.</div>
    </>
  )
}

// ---------- multiple clips ----------

function MultiInspector({ clips, project }: { clips: Clip[]; project: Project }) {
  const ids = clips.map((c) => c.id)
  const visual = clips.filter((c) => c.type !== 'audio')
  const editAll = (field: string, fn: (c: Clip) => void): void => {
    try {
      commit((p) => {
        for (const id of ids) fn(ops.getClip(p, id))
      }, `insp:${ids.join(',')}:${field}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    }
  }
  const first = visual[0]
  const look = first ? lookOf(first.filters) : 'none'
  return (
    <>
      {first && (
        <Section id="m-look" title="Appearance">
          <NumberField
            label="Opacity"
            value={first.transform.opacity}
            min={0}
            max={1}
            step={0.01}
            display={100}
            unit="%"
            slider
            onChange={(v) =>
              editAll('opacity', (c) => {
                if (c.type !== 'audio') c.transform.opacity = v
              })
            }
          />
          <Select
            label="Look"
            value={look}
            options={lookOptions(look)}
            onChange={(l) => {
              if (l !== 'custom')
                editAll('look', (c) => {
                  if (c.type !== 'audio') c.filters = { ...LOOKS[l] }
                })
            }}
          />
        </Section>
      )}
      {first && <AnimationSection clips={visual} project={project} />}
      <Section id="m-actions" title="Actions">
        <button type="button" className="btn danger" onClick={() => deleteSelection(false)}>
          <Trash2 size={14} /> Delete {clips.length} clips
        </button>
      </Section>
    </>
  )
}

// ---------- single clip ----------

function ClipInspector({ clip, project }: { clip: Clip; project: Project }) {
  const asset = clip.assetId ? project.assets.find((a) => a.id === clip.assetId) : undefined
  const visual = clip.type !== 'audio'
  return (
    <>
      <ClipSection clip={clip} />
      {clip.type === 'text' && <TextSection clip={clip} />}
      {clip.type === 'shape' && <ShapeSection clip={clip} />}
      {clip.type === 'component' && <ComponentSection clip={clip} />}
      {clip.type === 'captions' && <CaptionsSection clip={clip} />}
      {visual && <TransformSection clip={clip} fps={project.fps} />}
      {visual && <AnimationSection clips={[clip]} project={project} />}
      {clip.type !== 'audio' && clip.type !== 'captions' && <ColorSection clip={clip} />}
      {(clip.type === 'video' || clip.type === 'image') && <ChromaSection clip={clip} />}
      {(clip.type === 'audio' || (clip.type === 'video' && asset?.hasAudio)) && <AudioSection clip={clip} />}
    </>
  )
}

function ClipSection({ clip }: { clip: Clip }) {
  const timed = clip.type === 'video' || clip.type === 'audio'
  return (
    <Section id="clip" title="Clip">
      <Field label="Name">
        <input
          className="input"
          value={clip.name}
          aria-label="Clip name"
          onChange={(e) => {
            const v = e.target.value
            edit(clip.id, 'name', (c) => void (c.name = v))
          }}
        />
      </Field>
      <NumberField label="Start" value={clip.start} min={0} step={0.01} unit="s" lazy onChange={(v) => edit(clip.id, 'start', (c, p) => ops.moveClip(p, c.id, v))} />
      <NumberField
        label="Duration"
        value={clip.duration}
        min={ops.MIN_CLIP}
        step={0.01}
        unit="s"
        lazy
        onChange={(v) =>
          edit(clip.id, 'duration', (c, p) => {
            if (timed) ops.trimClip(p, c.id, undefined, c.start + v)
            else c.duration = ops.round(Math.max(ops.MIN_CLIP, v))
          })
        }
      />
      {timed && !clip.freeze && (
        <>
          <Field label="Source in">
            <span className="insp-ro mono">{fmt(clip.srcIn ?? 0)}</span>
          </Field>
          <NumberField label="Speed" value={clip.speed ?? 1} min={0.1} max={8} step={0.05} unit="×" slider onChange={(v) => edit(clip.id, 'speed', (c, p) => ops.setSpeed(p, c.id, v))} />
        </>
      )}
      {clip.freeze && <div className="insp-hint">Freeze frame of source {fmt(clip.srcIn ?? 0)}.</div>}
    </Section>
  )
}

const TF: { prop: TfProp; label: string; min: number; max: number; step: number; display?: number; unit?: string }[] = [
  { prop: 'x', label: 'Position X', min: 0, max: 1, step: 0.001 },
  { prop: 'y', label: 'Position Y', min: 0, max: 1, step: 0.001 },
  { prop: 'scale', label: 'Scale', min: 0.05, max: 5, step: 0.01 },
  { prop: 'rotation', label: 'Rotation', min: -180, max: 180, step: 0.5, unit: '°' },
  { prop: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, display: 100, unit: '%' }
]

function TransformSection({ clip, fps }: { clip: Clip; fps: number }) {
  const { t } = timeState.use()
  const local = t - clip.start
  const half = 1 / (2 * fps)
  const lt = ops.round(clamp(local, 0, clip.duration))
  const near = (kt: number): boolean => Math.abs(kt - lt) <= half

  const setProp = (prop: TfProp, v: number): void =>
    edit(clip.id, `tf:${prop}`, (c) => {
      const kfs = c.keyframes?.[prop]
      if (!kfs?.length) {
        c.transform[prop] = v
        return
      }
      const k = kfs.find((x) => near(x.t))
      if (k) k.v = v
      else {
        kfs.push({ t: lt, v })
        kfs.sort((a, b) => a.t - b.t)
      }
    })

  const toggleKey = (prop: TfProp): void =>
    edit(clip.id, `kf:${prop}`, (c) => {
      c.keyframes = c.keyframes ?? {}
      const list = c.keyframes[prop] ?? []
      const now = propAt(c, prop, lt)
      const i = list.findIndex((k) => near(k.t))
      if (i >= 0) list.splice(i, 1)
      else list.push({ t: lt, v: now })
      list.sort((a, b) => a.t - b.t)
      if (list.length) c.keyframes[prop] = list
      else {
        // keep the look the animation had at this moment
        c.transform[prop] = now
        delete c.keyframes[prop]
      }
    })

  const clearKeys = (prop: TfProp): void =>
    edit(clip.id, `kf-clear:${prop}`, (c) => {
      c.transform[prop] = propAt(c, prop, lt)
      if (c.keyframes) delete c.keyframes[prop]
    })

  const times = [...new Set(TF.flatMap((d) => clip.keyframes?.[d.prop]?.map((k) => k.t) ?? []))].sort((a, b) => a - b)
  const prev = times.findLast((x) => x < lt - half)
  const next = times.find((x) => x > lt + half)
  const media = clip.type === 'video' || clip.type === 'image'

  return (
    <Section
      id="transform"
      title="Transform"
      actions={
        times.length > 0 && (
          <>
            <button type="button" className="btn ghost small icon" disabled={prev === undefined} onClick={() => prev !== undefined && seek(clip.start + prev)} title="Previous keyframe" aria-label="Previous keyframe">
              <ChevronLeft size={12} />
            </button>
            <Diamond size={10} className="insp-kf-mark" />
            <button type="button" className="btn ghost small icon" disabled={next === undefined} onClick={() => next !== undefined && seek(clip.start + next)} title="Next keyframe" aria-label="Next keyframe">
              <ChevronRight size={12} />
            </button>
          </>
        )
      }
    >
      {TF.map((d) => {
        const has = !!clip.keyframes?.[d.prop]?.length
        const on = !!clip.keyframes?.[d.prop]?.some((k) => near(k.t))
        return (
          <NumberField
            key={d.prop}
            label={d.label}
            value={propAt(clip, d.prop, lt)}
            min={d.min}
            max={d.max}
            step={d.step}
            display={d.display}
            unit={d.unit}
            slider
            animated={has}
            onChange={(v) => setProp(d.prop, v)}
            extra={
              <span className="kf">
                <button
                  type="button"
                  className={`kf-btn${on ? ' on' : ''}${has ? ' has' : ''}`}
                  onClick={() => toggleKey(d.prop)}
                  title={on ? 'Remove keyframe here' : 'Add keyframe at playhead'}
                  aria-label={`${on ? 'Remove' : 'Add'} ${d.label} keyframe`}
                  aria-pressed={on}
                >
                  <Diamond size={11} fill={on ? 'currentColor' : 'none'} />
                </button>
                {has ? (
                  <button type="button" className="kf-clear" onClick={() => clearKeys(d.prop)} title="Clear keyframes" aria-label={`Clear ${d.label} keyframes`}>
                    <X size={10} />
                  </button>
                ) : (
                  <span className="kf-clear" />
                )}
              </span>
            }
          />
        )
      })}
      <Field label="Flip">
        <div className="row">
          <ToggleButton on={!!clip.transform.flipH} title="Flip horizontally" onClick={() => edit(clip.id, 'flipH', (c) => void (c.transform.flipH = !c.transform.flipH))}>
            <FlipHorizontal2 size={13} /> H
          </ToggleButton>
          <ToggleButton on={!!clip.transform.flipV} title="Flip vertically" onClick={() => edit(clip.id, 'flipV', (c) => void (c.transform.flipV = !c.transform.flipV))}>
            <FlipVertical2 size={13} /> V
          </ToggleButton>
        </div>
      </Field>
      {media && (
        <>
          <Select label="Fit" value={clip.fit ?? 'contain'} options={['contain', 'cover', 'fill']} onChange={(v) => edit(clip.id, 'fit', (c) => void (c.fit = v as FitMode))} />
          {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
            <NumberField
              key={side}
              label={`Crop ${side}`}
              value={clip.crop?.[side] ?? 0}
              min={0}
              max={0.45}
              step={0.005}
              display={100}
              unit="%"
              slider
              onChange={(v) =>
                edit(clip.id, `crop:${side}`, (c) => {
                  c.crop = { left: 0, top: 0, right: 0, bottom: 0, ...(c.crop ?? {}), [side]: v }
                })
              }
            />
          ))}
        </>
      )}
    </Section>
  )
}

const ANIM_OPTIONS = [{ value: 'none', label: 'None' }, ...TRANSITION_TYPES.map((t) => ({ value: t, label: t.replace(/-/g, ' ') }))]

function AnimationSection({ clips, project }: { clips: Clip[]; project: Project }) {
  const ids = clips.map((c) => c.id)
  const c0 = clips[0]
  const setAnim = (which: 'animIn' | 'animOut', type: string, duration?: number): void => {
    try {
      commit((p) => {
        for (const id of ids) {
          const c = ops.getClip(p, id)
          c[which] = type === 'none' ? null : { type: type as AnimationType, duration: Math.min(duration ?? c[which]?.duration ?? 0.5, c.duration) }
        }
      }, `insp:${ids.join(',')}:${which}${duration === undefined ? '' : ':len'}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    }
  }
  const prevClip = clips.length === 1 ? project.clips.find((o) => o.trackId === c0.trackId && o.id !== c0.id && Math.abs(ops.clipEnd(o) - c0.start) < 0.04) : undefined
  return (
    <Section id="anim" title="Animation">
      {(['animIn', 'animOut'] as const).map((which) => {
        const a = c0[which]
        const label = which === 'animIn' ? 'In' : 'Out'
        return (
          <Fragment key={which}>
            <Select label={label} value={a?.type ?? 'none'} options={ANIM_OPTIONS} onChange={(v) => setAnim(which, v)} />
            {a && <NumberField label={`${label} duration`} value={a.duration} min={0.1} max={3} step={0.05} unit="s" slider onChange={(v) => setAnim(which, a.type, v)} />}
          </Fragment>
        )
      })}
      <div className="insp-hint">
        {prevClip ? `In plays as a transition from “${prevClip.name}”.` : 'In on a clip that starts where the previous clip on the same track ends plays as a transition between them.'}
      </div>
    </Section>
  )
}

const FILTER_ROWS: { key: keyof Filters; label: string; min: number; max: number; step: number; unit?: string }[] = [
  { key: 'brightness', label: 'Brightness', min: 0, max: 2, step: 0.01 },
  { key: 'contrast', label: 'Contrast', min: 0, max: 2, step: 0.01 },
  { key: 'saturation', label: 'Saturation', min: 0, max: 2, step: 0.01 },
  { key: 'hue', label: 'Hue', min: -180, max: 180, step: 1, unit: '°' },
  { key: 'blur', label: 'Blur', min: 0, max: 40, step: 0.5, unit: 'px' },
  { key: 'grayscale', label: 'Grayscale', min: 0, max: 1, step: 0.01 },
  { key: 'sepia', label: 'Sepia', min: 0, max: 1, step: 0.01 },
  { key: 'invert', label: 'Invert', min: 0, max: 1, step: 0.01 }
]

function ColorSection({ clip }: { clip: Clip }) {
  const look = lookOf(clip.filters)
  return (
    <Section
      id="color"
      title="Color"
      actions={
        <button
          type="button"
          className="btn ghost small"
          title="Reset color"
          onClick={() =>
            edit(clip.id, 'color-reset', (c) => {
              c.filters = {}
              delete c.blend
            })
          }
        >
          <RotateCcw size={12} /> Reset
        </button>
      }
    >
      <Select label="Look" value={look} options={lookOptions(look)} onChange={(l) => l !== 'custom' && edit(clip.id, 'look', (c) => void (c.filters = { ...LOOKS[l] }))} />
      {FILTER_ROWS.map((f) => (
        <NumberField
          key={f.key}
          label={f.label}
          value={clip.filters?.[f.key] ?? FILTER_DEFAULTS[f.key]}
          min={f.min}
          max={f.max}
          step={f.step}
          unit={f.unit}
          slider
          onChange={(v) => edit(clip.id, `f:${f.key}`, (c) => void (c.filters = { ...c.filters, [f.key]: v }))}
        />
      ))}
      <Select
        label="Blend"
        value={clip.blend ?? 'source-over'}
        options={BLEND_MODES.map((b) => ({ value: b, label: b === 'source-over' ? 'normal' : b }))}
        onChange={(b) =>
          edit(clip.id, 'blend', (c) => {
            if (b === 'source-over') delete c.blend
            else c.blend = b
          })
        }
      />
    </Section>
  )
}

function ChromaSection({ clip }: { clip: Clip }) {
  const k = clip.chromaKey
  const base = { color: '#00ff00', similarity: 0.4, smoothness: 0.1 }
  const set = (field: string, patch: Partial<typeof base>): void => edit(clip.id, `ck:${field}`, (c) => void (c.chromaKey = { ...base, ...(c.chromaKey ?? {}), ...patch }))
  return (
    <Section id="chroma" title="Chroma key">
      <Toggle label="Remove color" checked={!!k} onChange={(on) => edit(clip.id, 'ck:on', (c) => void (c.chromaKey = on ? { ...base } : null))} />
      {k && (
        <>
          <ColorField label="Key color" value={k.color} onChange={(v) => set('color', { color: v })} />
          <NumberField label="Similarity" value={k.similarity} min={0} max={1} step={0.01} slider onChange={(v) => set('sim', { similarity: v })} />
          <NumberField label="Smoothness" value={k.smoothness} min={0} max={1} step={0.01} slider onChange={(v) => set('smooth', { smoothness: v })} />
        </>
      )}
    </Section>
  )
}

function AudioSection({ clip }: { clip: Clip }) {
  const volumeKeys = clip.keyframes?.volume?.length ?? 0
  return (
    <Section id="audio" title="Audio">
      <NumberField label="Volume" value={clip.volume ?? 1} min={0} max={2} step={0.01} display={100} unit="%" slider onChange={(v) => edit(clip.id, 'volume', (c) => void (c.volume = v))} />
      <Toggle label="Mute" checked={!!clip.muted} onChange={(m) => edit(clip.id, 'muted', (c) => void (c.muted = m))} />
      <NumberField label="Fade in" value={clip.fadeIn ?? 0} min={0} max={5} step={0.05} unit="s" slider onChange={(v) => edit(clip.id, 'fadeIn', (c) => void (c.fadeIn = Math.min(v, c.duration)))} />
      <NumberField label="Fade out" value={clip.fadeOut ?? 0} min={0} max={5} step={0.05} unit="s" slider onChange={(v) => edit(clip.id, 'fadeOut', (c) => void (c.fadeOut = Math.min(v, c.duration)))} />
      {volumeKeys > 0 && (
        <div className="insp-note row">
          <span className="grow">Volume automated by {volumeKeys} keyframes.</span>
          <button
            type="button"
            className="btn ghost small"
            onClick={() =>
              edit(clip.id, 'vk-clear', (c) => {
                if (c.keyframes) delete c.keyframes.volume
              })
            }
          >
            Clear
          </button>
        </div>
      )}
      {clip.type === 'video' && (
        <div className="row">
          <button type="button" className="btn small" disabled={clip.muted} onClick={() => edit(clip.id, 'detach', (c, p) => ops.detachAudio(p, c.id))} title={clip.muted ? 'The clip is muted (its sound is already detached or off)' : 'Copy the sound to an audio track and mute the video'}>
            <Unlink size={13} /> Detach audio
          </button>
        </div>
      )}
    </Section>
  )
}

const WEIGHTS = [
  { value: '300', label: '300 Light' },
  { value: '400', label: '400 Regular' },
  { value: '500', label: '500 Medium' },
  { value: '600', label: '600 Semibold' },
  { value: '700', label: '700 Bold' },
  { value: '800', label: '800 Extra bold' },
  { value: '900', label: '900 Black' }
]
const fontOptions = (current: string): string[] => (FONT_FAMILIES.includes(current) ? FONT_FAMILIES : [current, ...FONT_FAMILIES])

type StylePatch = Partial<TextStyle> | ((s: TextStyle) => Partial<TextStyle>)

function TextSection({ clip }: { clip: Clip }) {
  const s = clip.style ?? defaultTextStyle()
  const setStyle = (field: string, patch: StylePatch): void =>
    edit(clip.id, `ts:${field}`, (c) => {
      const cur = c.style ?? defaultTextStyle()
      c.style = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }
    })
  return (
    <Section id="text" title="Text">
      <textarea
        className="input"
        rows={3}
        value={clip.text ?? ''}
        aria-label="Text content"
        onChange={(e) => {
          const v = e.target.value
          edit(clip.id, 'text', (c) => void (c.text = v))
        }}
      />
      <Select label="Font" value={s.fontFamily} options={fontOptions(s.fontFamily)} onChange={(v) => setStyle('font', { fontFamily: v })} />
      <NumberField label="Size" value={s.fontSize} min={8} max={400} step={1} unit="px" slider onChange={(v) => setStyle('size', { fontSize: v })} />
      <Select label="Weight" value={String(s.fontWeight)} options={WEIGHTS} onChange={(v) => setStyle('weight', { fontWeight: +v })} />
      <ColorField label="Color" value={s.color} onChange={(v) => setStyle('color', { color: v })} />
      <Field label="Style">
        <div className="row">
          <Segmented
            value={s.align}
            onChange={(v) => setStyle('align', { align: v })}
            options={[
              { value: 'left', icon: <AlignLeft size={13} />, title: 'Align left' },
              { value: 'center', icon: <AlignCenter size={13} />, title: 'Align center' },
              { value: 'right', icon: <AlignRight size={13} />, title: 'Align right' }
            ]}
          />
          <ToggleButton on={s.italic} title="Italic" onClick={() => setStyle('italic', { italic: !s.italic })}>
            <i>I</i>
          </ToggleButton>
          <ToggleButton on={s.uppercase} title="Uppercase" onClick={() => setStyle('upper', { uppercase: !s.uppercase })}>
            AA
          </ToggleButton>
        </div>
      </Field>
      <NumberField label="Letter spacing" value={s.letterSpacing} min={-10} max={40} step={0.5} unit="px" slider onChange={(v) => setStyle('ls', { letterSpacing: v })} />
      <NumberField label="Line height" value={s.lineHeight} min={0.7} max={3} step={0.05} slider onChange={(v) => setStyle('lh', { lineHeight: v })} />
      <NumberField label="Max width" value={s.maxWidth} min={0.1} max={1} step={0.01} display={100} unit="%" slider onChange={(v) => setStyle('mw', { maxWidth: v })} />

      <Toggle label="Stroke" checked={!!s.stroke} onChange={(on) => setStyle('stroke-on', { stroke: on ? { color: '#000000', width: 6 } : null })} />
      {s.stroke && (
        <>
          <ColorField label="Stroke color" value={s.stroke.color} onChange={(v) => setStyle('stroke-c', (st) => ({ stroke: { width: st.stroke?.width ?? 6, color: v } }))} />
          <NumberField label="Stroke width" value={s.stroke.width} min={1} max={40} step={0.5} unit="px" slider onChange={(v) => setStyle('stroke-w', (st) => ({ stroke: { color: st.stroke?.color ?? '#000000', width: v } }))} />
        </>
      )}

      <Toggle label="Shadow" checked={!!s.shadow} onChange={(on) => setStyle('shadow-on', { shadow: on ? { color: 'rgba(0,0,0,0.6)', blur: 12, x: 0, y: 4 } : null })} />
      {s.shadow && (
        <>
          <ColorField label="Shadow color" value={s.shadow.color} onChange={(v) => setStyle('shadow-c', (st) => ({ shadow: { blur: 12, x: 0, y: 4, ...st.shadow, color: v } }))} />
          <NumberField label="Shadow blur" value={s.shadow.blur} min={0} max={80} step={1} unit="px" slider onChange={(v) => setStyle('shadow-b', (st) => ({ shadow: { color: 'rgba(0,0,0,0.6)', x: 0, y: 4, ...st.shadow, blur: v } }))} />
          <NumberField label="Shadow Y" value={s.shadow.y} min={-40} max={40} step={1} unit="px" slider onChange={(v) => setStyle('shadow-y', (st) => ({ shadow: { color: 'rgba(0,0,0,0.6)', blur: 12, x: 0, ...st.shadow, y: v } }))} />
        </>
      )}

      <Toggle label="Background" checked={!!s.background} onChange={(on) => setStyle('bg-on', { background: on ? { color: 'rgba(0,0,0,0.7)', padding: 16, radius: 10 } : null })} />
      {s.background && (
        <>
          <ColorField label="Box color" value={s.background.color} onChange={(v) => setStyle('bg-c', (st) => ({ background: { padding: 16, radius: 10, ...st.background, color: v } }))} />
          <NumberField label="Padding" value={s.background.padding} min={0} max={120} step={1} unit="px" slider onChange={(v) => setStyle('bg-p', (st) => ({ background: { color: 'rgba(0,0,0,0.7)', radius: 10, ...st.background, padding: v } }))} />
          <NumberField label="Radius" value={s.background.radius} min={0} max={100} step={1} unit="px" slider onChange={(v) => setStyle('bg-r', (st) => ({ background: { color: 'rgba(0,0,0,0.7)', padding: 16, ...st.background, radius: v } }))} />
        </>
      )}
    </Section>
  )
}

const SHAPES: ShapeKind[] = ['rect', 'ellipse', 'line', 'arrow', 'triangle', 'star']

function ShapeSection({ clip }: { clip: Clip }) {
  const s = clip.shape ?? defaultShape()
  const setShape = (field: string, patch: Partial<ShapeProps>): void => edit(clip.id, `sh:${field}`, (c) => void (c.shape = { ...(c.shape ?? defaultShape()), ...patch }))
  return (
    <Section id="shape" title="Shape">
      <Select label="Kind" value={s.kind} options={SHAPES} onChange={(v) => setShape('kind', { kind: v as ShapeKind })} />
      <NumberField label="Width" value={s.width} min={1} max={8000} step={1} unit="px" onChange={(v) => setShape('w', { width: v })} />
      <NumberField label="Height" value={s.height} min={1} max={8000} step={1} unit="px" onChange={(v) => setShape('h', { height: v })} />
      <Toggle label="Fill" checked={s.fill !== null} onChange={(on) => setShape('fill-on', { fill: on ? '#7c5cff' : null })} />
      {s.fill !== null && <ColorField label="Fill color" value={s.fill} onChange={(v) => setShape('fill', { fill: v })} />}
      <Toggle label="Stroke" checked={s.stroke !== null} onChange={(on) => setShape('stroke-on', { stroke: on ? '#ffffff' : null, strokeWidth: on ? Math.max(s.strokeWidth, 4) : s.strokeWidth })} />
      {s.stroke !== null && (
        <>
          <ColorField label="Stroke color" value={s.stroke} onChange={(v) => setShape('stroke', { stroke: v })} />
          <NumberField label="Stroke width" value={s.strokeWidth} min={0} max={60} step={1} unit="px" slider onChange={(v) => setShape('sw', { strokeWidth: v })} />
        </>
      )}
      {s.kind === 'rect' && <NumberField label="Corner radius" value={s.radius} min={0} max={500} step={1} unit="px" slider onChange={(v) => setShape('r', { radius: v })} />}
    </Section>
  )
}

function ComponentSection({ clip }: { clip: Clip }) {
  const def = COMPONENTS[clip.component ?? '']
  if (!def)
    return (
      <Section id="component" title="Component">
        <div className="insp-hint">Unknown component “{clip.component}”.</div>
      </Section>
    )
  const propDefs = Object.entries(def.props) as [string, PropDef][]
  const defaults = Object.fromEntries(propDefs.map(([k, pd]) => [k, pd.default]))
  const setProp = (key: string, v: unknown): void => edit(clip.id, `cp:${key}`, (c) => void (c.props = { ...c.props, [key]: v }))
  return (
    <Section
      id="component"
      title={def.label}
      actions={
        <button type="button" className="btn ghost small" title="Reset props" onClick={() => edit(clip.id, 'cp-reset', (c) => void (c.props = { ...defaults }))}>
          <RotateCcw size={12} /> Reset
        </button>
      }
    >
      {def.description && <div className="insp-hint">{def.description}</div>}
      {propDefs.map(([key, pd]) => (
        <PropControl key={key} pd={pd} value={clip.props?.[key] ?? pd.default} onChange={(v) => setProp(key, v)} />
      ))}
    </Section>
  )
}

function PropControl({ pd, value, onChange }: { pd: PropDef; value: unknown; onChange: (v: unknown) => void }) {
  switch (pd.type) {
    case 'number': {
      const ranged = pd.min !== undefined && pd.max !== undefined
      const step = pd.step ?? (ranged && pd.max! - pd.min! <= 2 ? 0.01 : 1)
      return <NumberField label={pd.label} value={Number(value) || 0} min={pd.min} max={pd.max} step={step} slider={ranged} onChange={onChange} />
    }
    case 'color':
      return <ColorField label={pd.label} value={String(value ?? '')} onChange={onChange} />
    case 'boolean':
      return <Toggle label={pd.label} checked={!!value} onChange={onChange} />
    case 'select':
      return <Select label={pd.label} value={String(value)} options={pd.options ?? []} onChange={onChange} />
    case 'text':
      return (
        <Field label={pd.label}>
          <textarea className="input" rows={3} value={String(value ?? '')} aria-label={pd.label} onChange={(e) => onChange(e.target.value)} />
        </Field>
      )
    case 'list':
      return (
        <Field label={pd.label}>
          <textarea
            className="input"
            rows={4}
            placeholder="One item per line"
            aria-label={pd.label}
            value={Array.isArray(value) ? value.join('\n') : String(value ?? '')}
            onChange={(e) => onChange(e.target.value.split('\n'))}
          />
        </Field>
      )
    default:
      return (
        <Field label={pd.label}>
          <input className="input" value={String(value ?? '')} aria-label={pd.label} onChange={(e) => onChange(e.target.value)} />
        </Field>
      )
  }
}

/** Edit caption text; keep word timings when the word count is unchanged, else spread words evenly. */
function retext(s: CaptionSegment, text: string): void {
  s.text = text
  const tokens = text.split(/\s+/).filter(Boolean)
  if (s.words && s.words.length === tokens.length) {
    s.words = s.words.map((w, i) => ({ ...w, text: tokens[i] }))
    return
  }
  const step = (s.end - s.start) / Math.max(1, tokens.length)
  s.words = tokens.map((w, i) => ({ start: ops.round(s.start + i * step), end: ops.round(s.start + (i + 1) * step), text: w }))
}

function CaptionsSection({ clip }: { clip: Clip }) {
  const cap = clip.captions
  if (!cap) return null
  const style = cap.style
  const setCapStyle = (field: string, patch: StylePatch): void =>
    edit(clip.id, `cs:${field}`, (c) => {
      if (c.captions) c.captions.style = { ...c.captions.style, ...(typeof patch === 'function' ? patch(c.captions.style) : patch) }
    })
  const known = cap.preset in CAPTION_PRESETS
  return (
    <>
      <Section id="captions" title="Captions">
        <Select
          label="Preset"
          value={known ? cap.preset : ''}
          options={[...(known ? [] : [{ value: '', label: 'Custom' }]), ...Object.entries(CAPTION_PRESETS).map(([id, pr]) => ({ value: id, label: pr.label }))]}
          onChange={(id) => {
            const pr = CAPTION_PRESETS[id]
            if (!pr) return
            edit(clip.id, 'cc:preset', (c) => {
              if (!c.captions) return
              c.captions.preset = id
              c.captions.mode = pr.mode
              c.captions.highlightColor = pr.highlightColor
              c.captions.style = defaultTextStyle(pr.style)
              c.transform.y = pr.y
            })
          }}
        />
        <Select
          label="Mode"
          value={cap.mode}
          options={[
            { value: 'phrase', label: 'Phrase' },
            { value: 'karaoke', label: 'Karaoke (highlight word)' },
            { value: 'word', label: 'One word at a time' }
          ]}
          onChange={(m) => edit(clip.id, 'cc:mode', (c) => void (c.captions && (c.captions.mode = m as CaptionMode)))}
        />
        <ColorField label="Highlight" value={cap.highlightColor} onChange={(v) => edit(clip.id, 'cc:hl', (c) => void (c.captions && (c.captions.highlightColor = v)))} />
        <Select label="Font" value={style.fontFamily} options={fontOptions(style.fontFamily)} onChange={(v) => setCapStyle('font', { fontFamily: v })} />
        <NumberField label="Size" value={style.fontSize} min={12} max={300} step={1} unit="px" slider onChange={(v) => setCapStyle('size', { fontSize: v })} />
        <ColorField label="Color" value={style.color} onChange={(v) => setCapStyle('color', { color: v })} />
        <Toggle label="Stroke" checked={!!style.stroke} onChange={(on) => setCapStyle('stroke-on', { stroke: on ? { color: '#000000', width: 8 } : null })} />
        {style.stroke && (
          <NumberField label="Stroke width" value={style.stroke.width} min={1} max={30} step={0.5} unit="px" slider onChange={(v) => setCapStyle('stroke-w', (st) => ({ stroke: { color: st.stroke?.color ?? '#000000', width: v } }))} />
        )}
        <NumberField label="Position Y" value={clip.transform.y} min={0} max={1} step={0.005} display={100} unit="%" slider onChange={(v) => edit(clip.id, 'cc:y', (c) => void (c.transform.y = v))} />
      </Section>
      <Section id="segments" title={`Segments (${cap.segments.length})`}>
        {cap.segments.length === 0 && <div className="insp-hint">No caption segments.</div>}
        <div className="insp-seg-list">
          {cap.segments.map((sg, i) => (
            <div key={i} className="insp-seg">
              <div className="row">
                <button type="button" className="insp-seg-time mono" onClick={() => seek(clip.start + sg.start)} title="Jump to caption">
                  {fmt(clip.start + sg.start)}–{fmt(clip.start + sg.end)}
                </button>
                <span className="grow" />
                <button
                  type="button"
                  className="btn ghost small icon"
                  title="Delete caption"
                  aria-label={`Delete caption ${i + 1}`}
                  onClick={() => edit(clip.id, `seg-del:${i}`, (c) => void c.captions?.segments.splice(i, 1))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <input
                className="input"
                value={sg.text}
                aria-label={`Caption ${i + 1} text`}
                onChange={(e) => {
                  const v = e.target.value
                  edit(clip.id, `seg:${i}`, (c) => {
                    const seg = c.captions?.segments[i]
                    if (seg) retext(seg, v)
                  })
                }}
              />
            </div>
          ))}
        </div>
      </Section>
    </>
  )
}
