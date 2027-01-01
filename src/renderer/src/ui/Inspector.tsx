// Details panel: settings of the selected clip in tabs, of several clips, or of the project.
import { Fragment, memo, useId, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { AlignCenter, AlignLeft, AlignRight, CaseUpper, ChevronLeft, ChevronRight, Diamond, DiamondMinus, Italic, Lock, RotateCcw, Trash2, TrianglesCenterlineDashedHorizontal, TrianglesCenterlineDashedVertical, Unlink } from 'lucide-react'
import type { AnimProp, AnimationType, CaptionMode, CaptionSegment, Clip, ClipType, Filters, FitMode, Project, ShapeKind, ShapeProps, TextStyle } from '../../../shared/types.ts'
import { ACCENT, BLEND_MODES, CAPTION_PRESETS, FILTER_DEFAULTS, FONT_FAMILIES, LOOKS, RESOLUTION_PRESETS, SHAPE_NAMES, TRANSITION_TYPES, defaultShape, defaultTextStyle } from '../../../shared/defaults.ts'
import * as ops from '../../../shared/ops.ts'
import { clamp, propAt } from '../../../shared/anim.ts'
import { attempt, commit, projectState, seek, setUi, slice, timeState, uiState } from '../store.ts'
import { deleteSelection, editable } from '../actions.ts'
import { COMPONENTS } from '../engine/components.ts'
import { IconButton, Slider, Tabs } from './common.tsx'
import './inspector.css'

type PropDef = (typeof COMPONENTS)[string]['props'][string]
type TfProp = Exclude<AnimProp, 'volume'>

// ---------- edit helpers ----------

/** One undo step per field: slider drags on the same field coalesce. */
const edit = (id: string, field: string, fn: (c: Clip, p: Project) => void): void => attempt(() => commit((p) => fn(ops.getClip(p, id), p), `insp:${id}:${field}`))

const editProject = (field: string, fn: (p: Project) => void): void => commit(fn, `insp:project:${field}`)

function fmt(s: number): string {
  const tenths = Math.round(Math.max(0, s) * 10)
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`
}

const decimals = (step: number): number => Math.max(0, Math.min(4, Math.ceil(-Math.log10(step) - 1e-9)))

/** Readable name of a look, transition or blend mode id. */
export const pretty = (id: string): string => (id === 'bw' ? 'B&W' : id === 'dip-black' ? 'Dip to black' : id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' '))

export function lookOf(f: Partial<Filters> | undefined): string {
  const key = (o: Partial<Filters>): string =>
    JSON.stringify(
      Object.entries(o)
        .filter(([k, v]) => v !== FILTER_DEFAULTS[k as keyof Filters])
        .sort()
    )
  const cur = key(f ?? {})
  return Object.keys(LOOKS).find((name) => key(LOOKS[name]) === cur) ?? 'custom'
}
const lookOptions = (current: string): Opt[] => [...Object.keys(LOOKS), ...(current === 'custom' ? ['custom'] : [])].map((l) => ({ value: l, label: pretty(l) }))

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

function Group({ title, actions, children }: { title?: string; actions?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <section className="insp-group">
      {title && (
        <header>
          <h2 className="section-title">{title}</h2>
          {actions}
        </header>
      )}
      {children}
    </section>
  )
}

/** A labelled row; `children` gets the id the label points at. */
function Field({ label, className = '', children }: { label: string; className?: string; children: (id: string) => ReactNode }): ReactNode {
  const id = useId()
  return (
    <div className={`field ${className}`}>
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  )
}

interface NumberFieldProps {
  label: string
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  slider?: boolean
  origin?: number // neutral value the slider fills from
  unit?: string
  display?: number // shown value = value * display (100 for percent)
  animated?: boolean
  lazy?: boolean // commit when done (blur, Enter, slider released) instead of on every change
  extra?: ReactNode
}

function NumberField({ label, value, onChange, min = -1e9, max = 1e9, step = 0.01, slider, origin, unit = '', display = 1, animated, lazy, extra }: NumberFieldProps): ReactNode {
  const id = useId()
  const [draft, setDraft] = useState<string | null>(null) // what is being typed
  const [held, setHeld] = useState<number | null>(null) // lazy: where the slider is until it is let go
  const now = held ?? value
  const set = (v: number, snap: boolean): void => {
    if (!Number.isFinite(v)) return
    const snapped = snap ? Math.round(v / step) * step : v
    onChange(Number(clamp(snapped, min, max).toFixed(10)))
  }
  const release = (): void => {
    if (held === null) return
    setHeld(null)
    onChange(held)
  }
  const scrub = (e: ReactPointerEvent<HTMLLabelElement>): void => {
    if (e.button !== 0) return
    const el = e.currentTarget
    const x0 = e.clientX
    const v0 = value
    const span = max - min < 1e6 ? max - min : 100 * step
    let moved = false
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent): void => {
      moved ||= Math.abs(ev.clientX - x0) > 2
      if (moved) set(v0 + ((ev.clientX - x0) * span * (ev.shiftKey ? 0.1 : 1)) / 250, true)
    }
    const done = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('lostpointercapture', done)
      if (!moved) return
      // the click that ends a drag would put the cursor in the field
      const stop = (ev: Event): void => ev.preventDefault()
      el.addEventListener('click', stop)
      setTimeout(() => el.removeEventListener('click', stop))
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('lostpointercapture', done)
  }
  const plain = (now * display).toFixed(decimals(step * display))
  return (
    <div className={`field${animated ? ' animated' : ''}`}>
      <label htmlFor={id} className={lazy ? undefined : 'scrub'} title={lazy ? undefined : 'Drag to adjust, with Shift for small steps'} onPointerDown={lazy ? undefined : scrub}>
        {label}
      </label>
      <div className="row">
        {slider && (
          <Slider
            aria-label={label}
            min={min}
            max={max}
            step={step}
            origin={origin}
            value={clamp(now, min, max)}
            onChange={(e) => (lazy ? setHeld : onChange)(+e.target.value)}
            onPointerUp={release}
            onKeyUp={release}
            onBlur={release}
          />
        )}
        <input
          id={id}
          className={`input num ${slider ? 'nf-num' : 'nf-wide'}`}
          inputMode="decimal"
          autoComplete="off"
          value={draft ?? plain + unit}
          onMouseDown={(e) => {
            // the click that enters the field selects the number instead of placing the cursor
            if (document.activeElement === e.currentTarget) return
            e.preventDefault()
            e.currentTarget.focus()
          }}
          onFocus={(e) => {
            flushSync(() => setDraft(plain)) // at once, so that a quickly typed number replaces the old one
            e.currentTarget.select()
          }}
          onChange={(e) => {
            setDraft(e.target.value)
            if (!lazy) set(parseFloat(e.target.value) / display, false)
          }}
          onBlur={() => {
            if (lazy && draft !== null && draft !== plain) set(parseFloat(draft) / display, false)
            setDraft(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') flushSync(() => setDraft(null)) // forget what was typed but not applied
            if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              set(value + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1), true)
              setDraft(null)
            }
          }}
        />
        {extra}
      </div>
    </div>
  )
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }): ReactNode {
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
      {(id) => (
        <div className="row">
          <input type="color" className="swatch" value={parsed?.hex ?? '#000000'} onChange={(e) => pick(e.target.value)} aria-label={`${label} picker`} />
          <input
            id={id}
            className="input"
            spellCheck={false}
            autoComplete="off"
            value={draft ?? value}
            aria-invalid={draft !== null && !CSS.supports('color', draft)}
            onChange={(e) => {
              setDraft(e.target.value)
              if (CSS.supports('color', e.target.value)) onChange(e.target.value.trim())
            }}
            onBlur={() => setDraft(null)}
          />
        </div>
      )}
    </Field>
  )
}

type Opt = string | { value: string; label: string }
function Select({ label, value, options, onChange }: { label: string; value: string; options: readonly Opt[]; onChange: (v: string) => void }): ReactNode {
  return (
    <Field label={label}>
      {(id) => (
        <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
          {options.map((o) => {
            const opt = typeof o === 'string' ? { value: o, label: o } : o
            return (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            )
          })}
        </select>
      )}
    </Field>
  )
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }): ReactNode {
  return (
    <label className="check insp-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

const Reset = ({ label, onClick }: { label: string; onClick: () => void }): ReactNode => <IconButton icon={RotateCcw} size={14} className="small" label={label} onClick={onClick} />

// ---------- root ----------

type TabId = 'main' | 'style' | 'audio' | 'speed' | 'anim' | 'adjust'
const tabState = slice<Partial<Record<ClipType, TabId>>>({}) // last tab used for each type of clip

const TYPE_NAME: Record<ClipType, string> = { video: 'Video', image: 'Image', audio: 'Audio', text: 'Text', shape: 'Shape', component: 'Template', captions: 'Captions' }

function tabsOf(clip: Clip, sound: boolean): { id: TabId; label: string }[] {
  const tab = (shown: boolean, id: TabId, label: string): { id: TabId; label: string }[] => (shown ? [{ id, label }] : [])
  const { type } = clip
  return [
    { id: 'main', label: TYPE_NAME[type] },
    ...tab(type === 'captions', 'style', 'Style'),
    ...tab(type === 'video' && sound, 'audio', 'Audio'),
    ...tab(ops.hasTime(clip) && !clip.freeze, 'speed', 'Speed'),
    ...tab(type !== 'audio', 'anim', 'Animation'),
    ...tab(type !== 'audio' && type !== 'captions', 'adjust', 'Adjust')
  ]
}

/** Select a text clip and put the cursor in its words. */
export function editText(id: string): void {
  setUi({ selection: [id] })
  if (document.querySelector('.side-tabs')?.checkVisibility()) setUi({ chatOpen: false }) // the chat covers this panel
  tabState.set((s) => ({ ...s, text: 'main' }))
  requestAnimationFrame(() => (document.getElementById('clip-text') as HTMLTextAreaElement | null)?.select())
}

export default function Inspector(): ReactNode {
  const all = projectState.use((p) => p.clips)
  const selection = uiState.use((u) => u.selection)
  const clips = selection.map((id) => all.find((c) => c.id === id)).filter((c): c is Clip => !!c)
  return (
    <aside className="panel insp" aria-label="Details">
      {clips.length === 1 ? <ClipInspector key={clips[0].id} clip={clips[0]} /> : clips.length ? <MultiInspector clips={clips} /> : <ProjectInspector />}
    </aside>
  )
}

// ---------- project ----------

function ProjectInspector(): ReactNode {
  const project = projectState.use()
  const preset = RESOLUTION_PRESETS.find((r) => r.width === project.width && r.height === project.height)?.id ?? 'custom'
  const even = (v: number): number => Math.max(16, Math.round(v / 2) * 2)
  const fpsOptions = [...new Set([24, 25, 30, 50, 60, project.fps])].sort((a, b) => a - b).map((f) => ({ value: String(f), label: `${f} fps` }))
  const n = project.clips.length
  return (
    <>
      <h2 className="insp-title">Project</h2>
      <div className="panel-scroll">
        <Group>
          <Select
            label="Video size"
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
          <NumberField label="Width" value={project.width} min={16} max={7680} step={2} unit=" px" lazy onChange={(v) => editProject('width', (p) => void (p.width = even(v)))} />
          <NumberField label="Height" value={project.height} min={16} max={7680} step={2} unit=" px" lazy onChange={(v) => editProject('height', (p) => void (p.height = even(v)))} />
          <Select label="Frame rate" value={String(project.fps)} options={fpsOptions} onChange={(v) => editProject('fps', (p) => void (p.fps = +v))} />
          <ColorField label="Background" value={project.background} onChange={(v) => editProject('bg', (p) => void (p.background = v))} />
        </Group>
        <p className="insp-hint num">{n ? `${n} ${n === 1 ? 'clip' : 'clips'} on ${project.tracks.length} tracks, ${fmt(ops.projectDuration(project))} in total. Select a clip to edit it.` : 'Clips you select on the timeline can be edited here.'}</p>
      </div>
    </>
  )
}

// ---------- multiple clips ----------

function MultiInspector({ clips }: { clips: Clip[] }): ReactNode {
  const visual = clips.filter((c) => c.type !== 'audio')
  const editVisual = (field: string, fn: (c: Clip) => void): void => {
    const ids = editable(visual.map((c) => c.id))
    if (ids.length) commit((p) => ids.forEach((id) => fn(ops.getClip(p, id))), `insp:${ids.join(',')}:${field}`)
  }
  const first = visual[0]
  const look = lookOf(first?.filters)
  return (
    <>
      <h2 className="insp-title">{clips.length} clips</h2>
      <div className="panel-scroll">
        {first && (
          <Group>
            <NumberField label="Opacity" value={first.transform.opacity} min={0} max={1} step={0.01} display={100} unit="%" slider onChange={(v) => editVisual('opacity', (c) => void (c.transform.opacity = v))} />
            <Select label="Look" value={look} options={lookOptions(look)} onChange={(l) => l !== 'custom' && editVisual('look', (c) => void (c.filters = { ...LOOKS[l] }))} />
          </Group>
        )}
        {first && <AnimationSection clips={visual} />}
        <Group>
          <button type="button" className="btn danger" onClick={() => attempt(() => deleteSelection())}>
            <Trash2 size={14} /> Delete {clips.length} clips
          </button>
        </Group>
      </div>
    </>
  )
}

// ---------- single clip ----------

function ClipInspector({ clip }: { clip: Clip }): ReactNode {
  const sound = projectState.use((p) => !!p.assets.find((a) => a.id === clip.assetId)?.hasAudio)
  const locked = projectState.use((p) => !!p.tracks.find((t) => t.id === clip.trackId)?.locked)
  const tabs = tabsOf(clip, sound)
  const last = tabState.use((s) => s[clip.type])
  const tab = tabs.find((t) => t.id === last)?.id ?? 'main'
  return (
    <>
      <input
        className="insp-title"
        aria-label="Clip name"
        autoComplete="off"
        spellCheck={false}
        disabled={locked}
        value={clip.name}
        onChange={(e) => {
          const v = e.target.value
          edit(clip.id, 'name', (c) => void (c.name = v))
        }}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
      />
      <Tabs label="Clip settings" panel="insp-panel" tabs={tabs} value={tab} onChange={(id) => tabState.set((s) => ({ ...s, [clip.type]: id }))} />
      <div key={tab} id="insp-panel" role="tabpanel" aria-label={tabs.find((t) => t.id === tab)?.label} className="panel-scroll">
        {locked && (
          <p className="insp-locked">
            <Lock size={14} /> <span className="grow">This track is locked.</span>
            <button type="button" className="btn small" onClick={() => commit((p) => void (ops.getTrack(p, clip.trackId).locked = false))}>
              Unlock
            </button>
          </p>
        )}
        <fieldset disabled={locked}>
          {tab === 'main' && <MainTab clip={clip} />}
          {tab === 'style' && <CaptionStyle clip={clip} />}
          {tab === 'audio' && <AudioSection clip={clip} />}
          {tab === 'speed' && <SpeedSection clip={clip} />}
          {tab === 'anim' && <AnimationSection clips={[clip]} />}
          {tab === 'adjust' && <ColorSection clip={clip} />}
        </fieldset>
      </div>
    </>
  )
}

function MainTab({ clip }: { clip: Clip }): ReactNode {
  return (
    <>
      {clip.type === 'text' && <TextSection clip={clip} />}
      {clip.type === 'shape' && <ShapeSection clip={clip} />}
      {clip.type === 'component' && <ComponentSection clip={clip} />}
      {clip.type === 'captions' ? <CaptionList clip={clip} /> : clip.type === 'audio' ? <AudioSection clip={clip} /> : <TransformSection clip={clip} />}
      {(clip.type === 'video' || clip.type === 'image') && <FrameSection clip={clip} />}
      {clip.type !== 'captions' && <TimingSection clip={clip} />}
    </>
  )
}

function TimingSection({ clip }: { clip: Clip }): ReactNode {
  const footage = ops.hasTime(clip) && !clip.freeze
  return (
    <Group title="Time">
      <NumberField
        label="Start"
        value={clip.start}
        min={0}
        unit=" s"
        lazy
        onChange={(v) =>
          edit(clip.id, 'start', (c, p) => {
            ops.moveClip(p, c.id, v)
            ops.settleClip(p, c.id)
          })
        }
      />
      <NumberField
        label="Duration"
        value={clip.duration}
        min={ops.MIN_CLIP}
        unit=" s"
        lazy
        onChange={(v) =>
          edit(clip.id, 'duration', (c, p) => {
            if (footage) ops.trimClip(p, c.id, undefined, c.start + v)
            else c.duration = ops.round(Math.max(ops.MIN_CLIP, v))
            ops.settleClip(p, c.id)
          })
        }
      />
      {ops.hasTime(clip) && (
        <p className="insp-hint num">
          {clip.freeze ? 'Holds the frame at' : 'Starts at'} {fmt(clip.srcIn ?? 0)} of the file.
        </p>
      )}
    </Group>
  )
}

// ---------- position, size, crop ----------

interface TfRow {
  prop: TfProp
  label: string
  min: number
  max: number
  step: number
  unit: string
  origin?: number
  display?: number
  shift?: number // shown value = (value - shift) * size
  size?: number
}

function TransformSection({ clip }: { clip: Clip }): ReactNode {
  const { id, keyframes } = clip
  const W = projectState.use((p) => p.width)
  const H = projectState.use((p) => p.height)
  const half = projectState.use((p) => 1 / (2 * p.fps))
  // positions are shown in pixels from the center
  const TF: TfRow[] = [
    { prop: 'scale', label: 'Scale', min: 0.05, max: 5, step: 0.01, display: 100, unit: '%', origin: 1 },
    { prop: 'x', label: 'Position X', min: -W, max: W, step: 1, unit: '', origin: 0, shift: 0.5, size: W },
    { prop: 'y', label: 'Position Y', min: -H, max: H, step: 1, unit: '', origin: 0, shift: 0.5, size: H },
    { prop: 'rotation', label: 'Rotation', min: -180, max: 180, step: 0.5, unit: '°', origin: 0 },
    { prop: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, display: 100, unit: '%' }
  ]
  const times = [...new Set(TF.flatMap((d) => keyframes?.[d.prop]?.map((k) => k.t) ?? []))].sort((a, b) => a - b)
  const localAt = (t: number): number => ops.round(clamp(t - clip.start, 0, clip.duration))
  // only animated clips follow the playhead here, in larger steps during playback
  const lt = timeState.use((s) => (times.length ? localAt(s.playing ? Math.round(s.t * 10) / 10 : s.t) : 0))
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= half

  const setProp = (prop: TfProp, v: number): void =>
    edit(id, `tf:${prop}`, (c) => {
      const kfs = c.keyframes?.[prop]
      if (!kfs?.length) {
        c.transform[prop] = v
        return
      }
      const now = localAt(timeState.get().t)
      const k = kfs.find((x) => near(x.t, now))
      if (k) k.v = v
      else {
        kfs.push({ t: now, v })
        kfs.sort((a, b) => a.t - b.t)
      }
    })

  const toggleKey = (prop: TfProp): void =>
    edit(id, `kf:${prop}`, (c) => {
      const now = localAt(timeState.get().t)
      c.keyframes = c.keyframes ?? {}
      const list = c.keyframes[prop] ?? []
      const v = propAt(c, prop, now)
      const i = list.findIndex((k) => near(k.t, now))
      if (i >= 0) list.splice(i, 1)
      else list.push({ t: now, v })
      list.sort((a, b) => a.t - b.t)
      if (list.length) c.keyframes[prop] = list
      else {
        // keep the look the animation had at this moment
        c.transform[prop] = v
        delete c.keyframes[prop]
      }
    })

  const clearKeys = (): void =>
    edit(id, 'kf-clear', (c) => {
      for (const { prop } of TF) {
        c.transform[prop] = propAt(c, prop, localAt(timeState.get().t))
        if (c.keyframes) delete c.keyframes[prop]
      }
    })

  const prev = times.findLast((x) => x < lt - half)
  const next = times.find((x) => x > lt + half)
  const go = (t: number | undefined): void => {
    if (t !== undefined) seek(clip.start + t)
  }

  return (
    <Group
      title="Position and size"
      actions={
        times.length > 0 && (
          <>
            <IconButton icon={ChevronLeft} size={14} className="small" label="Previous keyframe" disabled={prev === undefined} onClick={() => go(prev)} />
            <IconButton icon={ChevronRight} size={14} className="small" label="Next keyframe" disabled={next === undefined} onClick={() => go(next)} />
            <IconButton icon={DiamondMinus} size={14} className="small" label="Remove all keyframes" onClick={clearKeys} />
          </>
        )
      }
    >
      {TF.map(({ prop, label, shift = 0, size = 1, ...d }) => {
        const has = !!keyframes?.[prop]?.length
        const on = has && !!keyframes?.[prop]?.some((k) => near(k.t, lt))
        return (
          <NumberField
            key={prop}
            {...d}
            label={label}
            value={(propAt(clip, prop, lt) - shift) * size}
            slider
            animated={has}
            onChange={(v) => setProp(prop, size === 1 ? v : ops.round(v / size + shift, 5))}
            extra={
              <button type="button" className="insp-key" onClick={() => toggleKey(prop)} title={on ? 'Remove keyframe' : 'Add keyframe at playhead'} aria-label={`${label} keyframe at playhead`} aria-pressed={on}>
                <Diamond size={12} />
              </button>
            }
          />
        )
      })}
      <Field label="Flip">
        {(flip) => (
          <div className="choice" id={flip} role="group" aria-label="Flip">
            <button type="button" title="Flip left to right" aria-label="Flip left to right" aria-pressed={!!clip.transform.flipH} onClick={() => edit(id, 'flipH', (c) => void (c.transform.flipH = !c.transform.flipH))}>
              <TrianglesCenterlineDashedVertical size={15} />
            </button>
            <button type="button" title="Flip upside down" aria-label="Flip upside down" aria-pressed={!!clip.transform.flipV} onClick={() => edit(id, 'flipV', (c) => void (c.transform.flipV = !c.transform.flipV))}>
              <TrianglesCenterlineDashedHorizontal size={15} />
            </button>
          </div>
        )}
      </Field>
    </Group>
  )
}

const FITS = [
  { value: 'contain', label: 'Fit inside' },
  { value: 'cover', label: 'Fill the frame' },
  { value: 'fill', label: 'Stretch' }
]
const SIDES = ['left', 'top', 'right', 'bottom'] as const

function FrameSection({ clip }: { clip: Clip }): ReactNode {
  const k = clip.chromaKey
  const base = { color: '#00ff00', similarity: 0.4, smoothness: 0.1 }
  const setKey = (field: string, patch: Partial<typeof base>): void => edit(clip.id, `ck:${field}`, (c) => void (c.chromaKey = { ...base, ...(c.chromaKey ?? {}), ...patch }))
  return (
    <Group title="Frame">
      <Select label="Fit" value={clip.fit ?? 'contain'} options={FITS} onChange={(v) => edit(clip.id, 'fit', (c) => void (c.fit = v as FitMode))} />
      {SIDES.map((side) => (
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
          onChange={(v) => edit(clip.id, `crop:${side}`, (c) => void (c.crop = { left: 0, top: 0, right: 0, bottom: 0, ...(c.crop ?? {}), [side]: v }))}
        />
      ))}
      <Check label="Remove a color (green screen)" checked={!!k} onChange={(on) => edit(clip.id, 'ck:on', (c) => void (c.chromaKey = on ? { ...base } : null))} />
      {k && (
        <>
          <ColorField label="Color" value={k.color} onChange={(v) => setKey('color', { color: parseColor(v)?.hex ?? k.color })} />
          <NumberField label="Range" value={k.similarity} min={0} max={1} step={0.01} display={100} unit="%" slider onChange={(v) => setKey('sim', { similarity: v })} />
          <NumberField label="Soft edge" value={k.smoothness} min={0} max={1} step={0.01} display={100} unit="%" slider onChange={(v) => setKey('smooth', { smoothness: v })} />
        </>
      )}
    </Group>
  )
}

// ---------- animation, color ----------

const ANIM_OPTIONS = [{ value: 'none', label: 'None' }, ...TRANSITION_TYPES.map((t) => ({ value: t, label: pretty(t) }))]

function AnimationSection({ clips }: { clips: Clip[] }): ReactNode {
  const c0 = clips[0]
  const before = projectState.use((p) => (clips.length === 1 ? p.clips.find((o) => o.trackId === c0.trackId && o.id !== c0.id && Math.abs(ops.clipEnd(o) - c0.start) < 0.02)?.name : undefined))
  const setAnim = (which: 'animIn' | 'animOut', type: string, duration?: number): void => {
    const ids = editable(clips.map((c) => c.id))
    if (!ids.length) return
    commit(
      (p) => {
        for (const id of ids) {
          const c = ops.getClip(p, id)
          c[which] = type === 'none' ? null : { type: type as AnimationType, duration: Math.min(duration ?? c[which]?.duration ?? 0.5, c.duration) }
        }
      },
      `insp:${ids.join(',')}:${which}${duration === undefined ? '' : ':len'}`
    )
  }
  return (
    <Group title={clips.length > 1 ? 'Animation' : undefined}>
      {(['animIn', 'animOut'] as const).map((which) => {
        const a = c0[which]
        return (
          <Fragment key={which}>
            <Select label={which === 'animIn' ? 'In' : 'Out'} value={a?.type ?? 'none'} options={ANIM_OPTIONS} onChange={(v) => setAnim(which, v)} />
            {a && <NumberField label="Duration" value={a.duration} min={0.1} max={3} step={0.05} unit=" s" slider onChange={(v) => setAnim(which, a.type, v)} />}
          </Fragment>
        )
      })}
      {before && <p className="insp-hint">“In” blends from “{before}”, the clip before this one.</p>}
    </Group>
  )
}

const FILTER_ROWS: { key: keyof Filters; label: string; min: number; max: number; step: number; unit?: string; display?: number }[] = [
  { key: 'brightness', label: 'Brightness', min: 0, max: 2, step: 0.01, display: 100, unit: '%' },
  { key: 'contrast', label: 'Contrast', min: 0, max: 2, step: 0.01, display: 100, unit: '%' },
  { key: 'saturation', label: 'Saturation', min: 0, max: 2, step: 0.01, display: 100, unit: '%' },
  { key: 'hue', label: 'Hue', min: -180, max: 180, step: 1, unit: '°' },
  { key: 'sharpen', label: 'Sharpen', min: 0, max: 1, step: 0.01, display: 100, unit: '%' },
  { key: 'blur', label: 'Blur', min: 0, max: 40, step: 0.5, unit: ' px' },
  { key: 'grayscale', label: 'Grayscale', min: 0, max: 1, step: 0.01, display: 100, unit: '%' },
  { key: 'sepia', label: 'Sepia', min: 0, max: 1, step: 0.01, display: 100, unit: '%' },
  { key: 'invert', label: 'Invert', min: 0, max: 1, step: 0.01, display: 100, unit: '%' }
]

function ColorSection({ clip }: { clip: Clip }): ReactNode {
  const look = lookOf(clip.filters)
  const reset = (): void =>
    edit(clip.id, 'color-reset', (c) => {
      c.filters = {}
      delete c.blend
    })
  return (
    <Group title="Color" actions={<Reset label="Reset color" onClick={reset} />}>
      <Select label="Look" value={look} options={lookOptions(look)} onChange={(l) => l !== 'custom' && edit(clip.id, 'look', (c) => void (c.filters = { ...LOOKS[l] }))} />
      {FILTER_ROWS.map(({ key, ...f }) => (
        <NumberField key={key} {...f} value={clip.filters?.[key] ?? FILTER_DEFAULTS[key]} origin={FILTER_DEFAULTS[key]} slider onChange={(v) => edit(clip.id, `f:${key}`, (c) => void (c.filters = { ...c.filters, [key]: v }))} />
      ))}
      <Select
        label="Blend mode"
        value={clip.blend ?? 'source-over'}
        options={BLEND_MODES.map((b) => ({ value: b, label: b === 'source-over' ? 'Normal' : pretty(b) }))}
        onChange={(b) =>
          edit(clip.id, 'blend', (c) => {
            if (b === 'source-over') delete c.blend
            else c.blend = b
          })
        }
      />
    </Group>
  )
}

// ---------- sound, speed ----------

function AudioSection({ clip }: { clip: Clip }): ReactNode {
  const volumeKeys = clip.keyframes?.volume?.length ?? 0
  return (
    <Group>
      <NumberField label="Volume" value={clip.volume ?? 1} min={0} max={2} step={0.01} display={100} unit="%" origin={1} slider onChange={(v) => edit(clip.id, 'volume', (c) => void (c.volume = v))} />
      {volumeKeys > 0 && (
        <div className="row">
          <span className="grow insp-hint">Also changed by {volumeKeys} keyframes.</span>
          <button type="button" className="btn small" onClick={() => edit(clip.id, 'vk-clear', (c) => void delete c.keyframes?.volume)}>
            Remove
          </button>
        </div>
      )}
      <NumberField label="Fade in" value={clip.fadeIn ?? 0} min={0} max={5} step={0.05} unit=" s" slider onChange={(v) => edit(clip.id, 'fadeIn', (c) => void (c.fadeIn = Math.min(v, c.duration)))} />
      <NumberField label="Fade out" value={clip.fadeOut ?? 0} min={0} max={5} step={0.05} unit=" s" slider onChange={(v) => edit(clip.id, 'fadeOut', (c) => void (c.fadeOut = Math.min(v, c.duration)))} />
      <Check label="Mute" checked={!!clip.muted} onChange={(m) => edit(clip.id, 'muted', (c) => void (c.muted = m))} />
      {clip.type === 'video' && (
        <button type="button" className="btn" disabled={clip.muted} title={clip.muted ? 'The clip is muted: its sound is off or already on an audio track' : 'Put the sound on an audio track and mute the video'} onClick={() => edit(clip.id, 'detach', (c, p) => void ops.detachAudio(p, c.id))}>
          <Unlink size={14} /> Detach audio
        </button>
      )}
    </Group>
  )
}

const SPEEDS = [0.5, 1, 1.5, 2, 4]

function SpeedSection({ clip }: { clip: Clip }): ReactNode {
  const speed = clip.speed ?? 1
  const set = (v: number): void => edit(clip.id, 'speed', (c, p) => ops.setSpeed(p, c.id, v))
  return (
    <Group>
      <div className="choice insp-speeds" role="group" aria-label="Speed">
        {SPEEDS.map((s) => (
          <button key={s} type="button" aria-pressed={Math.abs(speed - s) < 1e-6} onClick={() => set(s)}>
            {s}×
          </button>
        ))}
      </div>
      <NumberField label="Speed" value={speed} min={0.1} max={8} step={0.05} unit="×" origin={1} slider lazy onChange={set} />
      <p className="insp-hint num">The clip lasts {clip.duration.toFixed(2)} s. A slower clip pushes the clips after it.</p>
    </Group>
  )
}

// ---------- text ----------

const WEIGHTS = [
  { value: '300', label: 'Light' },
  { value: '400', label: 'Regular' },
  { value: '500', label: 'Medium' },
  { value: '600', label: 'Semibold' },
  { value: '700', label: 'Bold' },
  { value: '800', label: 'Extra bold' },
  { value: '900', label: 'Black' }
]
const ALIGNS = [
  { value: 'left', icon: AlignLeft },
  { value: 'center', icon: AlignCenter },
  { value: 'right', icon: AlignRight }
] as const
const fontOptions = (current: string): string[] => (FONT_FAMILIES.includes(current) ? FONT_FAMILIES : [current, ...FONT_FAMILIES])

type StylePatch = Partial<TextStyle> | ((s: TextStyle) => Partial<TextStyle>)

function TextSection({ clip }: { clip: Clip }): ReactNode {
  const s = clip.style ?? defaultTextStyle()
  const setStyle = (field: string, patch: StylePatch): void =>
    edit(clip.id, `ts:${field}`, (c) => {
      const cur = c.style ?? defaultTextStyle()
      c.style = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }
    })
  return (
    <>
      <Group>
        <textarea
          id="clip-text"
          className="input"
          rows={3}
          value={clip.text ?? ''}
          aria-label="Text"
          onChange={(e) => {
            const v = e.target.value
            edit(clip.id, 'text', (c) => void (c.text = v))
          }}
        />
        <Select label="Font" value={s.fontFamily} options={fontOptions(s.fontFamily)} onChange={(v) => setStyle('font', { fontFamily: v })} />
        <Select label="Weight" value={String(s.fontWeight)} options={WEIGHTS} onChange={(v) => setStyle('weight', { fontWeight: +v })} />
        <NumberField label="Size" value={s.fontSize} min={8} max={400} step={1} slider onChange={(v) => setStyle('size', { fontSize: v })} />
        <ColorField label="Color" value={s.color} onChange={(v) => setStyle('color', { color: v })} />
        <Field label="Align">
          {(id) => (
            <div className="row" id={id}>
              <div className="choice" role="group" aria-label="Align">
                {ALIGNS.map(({ value, icon: Icon }) => (
                  <button key={value} type="button" title={`Align ${value}`} aria-label={`Align ${value}`} aria-pressed={s.align === value} onClick={() => setStyle('align', { align: value })}>
                    <Icon size={15} />
                  </button>
                ))}
              </div>
              <div className="choice" role="group" aria-label="Letters">
                <button type="button" title="Italic" aria-label="Italic" aria-pressed={s.italic} onClick={() => setStyle('italic', { italic: !s.italic })}>
                  <Italic size={15} />
                </button>
                <button type="button" title="Capital letters" aria-label="Capital letters" aria-pressed={s.uppercase} onClick={() => setStyle('upper', { uppercase: !s.uppercase })}>
                  <CaseUpper size={16} />
                </button>
              </div>
            </div>
          )}
        </Field>
        <NumberField label="Letter space" value={s.letterSpacing} min={-10} max={40} step={0.5} origin={0} slider onChange={(v) => setStyle('ls', { letterSpacing: v })} />
        <NumberField label="Line height" value={s.lineHeight} min={0.7} max={3} step={0.05} slider onChange={(v) => setStyle('lh', { lineHeight: v })} />
        <NumberField label="Max width" value={s.maxWidth} min={0.1} max={1} step={0.01} display={100} unit="%" slider onChange={(v) => setStyle('mw', { maxWidth: v })} />
      </Group>
      <Group title="Style">
        <Check label="Outline" checked={!!s.stroke} onChange={(on) => setStyle('stroke-on', { stroke: on ? { color: '#000000', width: 6 } : null })} />
        {s.stroke && (
          <>
            <ColorField label="Color" value={s.stroke.color} onChange={(v) => setStyle('stroke-c', (st) => ({ stroke: { width: st.stroke?.width ?? 6, color: v } }))} />
            <NumberField label="Width" value={s.stroke.width} min={1} max={40} step={0.5} slider onChange={(v) => setStyle('stroke-w', (st) => ({ stroke: { color: st.stroke?.color ?? '#000000', width: v } }))} />
          </>
        )}
        <Check label="Shadow" checked={!!s.shadow} onChange={(on) => setStyle('shadow-on', { shadow: on ? { color: 'rgba(0,0,0,0.6)', blur: 12, x: 0, y: 4 } : null })} />
        {s.shadow && (
          <>
            <ColorField label="Color" value={s.shadow.color} onChange={(v) => setStyle('shadow-c', (st) => ({ shadow: { blur: 12, x: 0, y: 4, ...st.shadow, color: v } }))} />
            <NumberField label="Blur" value={s.shadow.blur} min={0} max={80} step={1} slider onChange={(v) => setStyle('shadow-b', (st) => ({ shadow: { color: 'rgba(0,0,0,0.6)', x: 0, y: 4, ...st.shadow, blur: v } }))} />
            <NumberField label="Distance" value={s.shadow.y} min={-40} max={40} step={1} origin={0} slider onChange={(v) => setStyle('shadow-y', (st) => ({ shadow: { color: 'rgba(0,0,0,0.6)', blur: 12, x: 0, ...st.shadow, y: v } }))} />
          </>
        )}
        <Check label="Background" checked={!!s.background} onChange={(on) => setStyle('bg-on', { background: on ? { color: 'rgba(0,0,0,0.7)', padding: 16, radius: 10 } : null })} />
        {s.background && (
          <>
            <ColorField label="Color" value={s.background.color} onChange={(v) => setStyle('bg-c', (st) => ({ background: { padding: 16, radius: 10, ...st.background, color: v } }))} />
            <NumberField label="Padding" value={s.background.padding} min={0} max={120} step={1} slider onChange={(v) => setStyle('bg-p', (st) => ({ background: { color: 'rgba(0,0,0,0.7)', radius: 10, ...st.background, padding: v } }))} />
            <NumberField label="Corners" value={s.background.radius} min={0} max={100} step={1} slider onChange={(v) => setStyle('bg-r', (st) => ({ background: { color: 'rgba(0,0,0,0.7)', padding: 16, ...st.background, radius: v } }))} />
          </>
        )}
      </Group>
    </>
  )
}

// ---------- shapes, templates ----------

const SHAPES = Object.entries(SHAPE_NAMES).map(([value, label]) => ({ value, label }))

function ShapeSection({ clip }: { clip: Clip }): ReactNode {
  const s = clip.shape ?? defaultShape()
  const setShape = (field: string, patch: Partial<ShapeProps>): void => edit(clip.id, `sh:${field}`, (c) => void (c.shape = { ...(c.shape ?? defaultShape()), ...patch }))
  const setKind = (kind: ShapeKind): void =>
    edit(clip.id, 'sh:kind', (c) => {
      const shape = c.shape ?? defaultShape()
      if (c.name === SHAPE_NAMES[shape.kind]) c.name = SHAPE_NAMES[kind]
      c.shape = { ...shape, kind }
    })
  return (
    <Group>
      <Select label="Shape" value={s.kind} options={SHAPES} onChange={(v) => setKind(v as ShapeKind)} />
      <NumberField label="Width" value={s.width} min={1} max={8000} step={1} unit=" px" onChange={(v) => setShape('w', { width: v })} />
      <NumberField label="Height" value={s.height} min={1} max={8000} step={1} unit=" px" onChange={(v) => setShape('h', { height: v })} />
      {s.kind === 'rect' && <NumberField label="Corners" value={s.radius} min={0} max={500} step={1} slider onChange={(v) => setShape('r', { radius: v })} />}
      <Check label="Fill" checked={s.fill !== null} onChange={(on) => setShape('fill-on', { fill: on ? ACCENT : null })} />
      {s.fill !== null && <ColorField label="Color" value={s.fill} onChange={(v) => setShape('fill', { fill: v })} />}
      <Check label="Outline" checked={s.stroke !== null} onChange={(on) => setShape('stroke-on', { stroke: on ? '#ffffff' : null, strokeWidth: on ? Math.max(s.strokeWidth, 4) : s.strokeWidth })} />
      {s.stroke !== null && (
        <>
          <ColorField label="Color" value={s.stroke} onChange={(v) => setShape('stroke', { stroke: v })} />
          <NumberField label="Width" value={s.strokeWidth} min={0} max={60} step={1} slider onChange={(v) => setShape('sw', { strokeWidth: v })} />
        </>
      )}
    </Group>
  )
}

function ComponentSection({ clip }: { clip: Clip }): ReactNode {
  const def = COMPONENTS[clip.component ?? '']
  if (!def)
    return (
      <Group>
        <p className="insp-hint">This version of Cutwise has no template “{clip.component}”.</p>
      </Group>
    )
  const propDefs = Object.entries(def.props) as [string, PropDef][]
  const defaults = Object.fromEntries(propDefs.map(([k, pd]) => [k, pd.default]))
  return (
    <Group title="Template settings" actions={<Reset label="Reset template" onClick={() => edit(clip.id, 'cp-reset', (c) => void (c.props = { ...defaults }))} />}>
      {propDefs.map(([key, pd]) => (
        <PropControl key={key} pd={pd} value={clip.props?.[key] ?? pd.default} onChange={(v) => edit(clip.id, `cp:${key}`, (c) => void (c.props = { ...c.props, [key]: v }))} />
      ))}
    </Group>
  )
}

function PropControl({ pd, value, onChange }: { pd: PropDef; value: unknown; onChange: (v: unknown) => void }): ReactNode {
  switch (pd.type) {
    case 'number': {
      const ranged = pd.min !== undefined && pd.max !== undefined
      const step = pd.step ?? (ranged && pd.max! - pd.min! <= 2 ? 0.01 : 1)
      return <NumberField label={pd.label} value={Number(value) || 0} min={pd.min} max={pd.max} step={step} slider={ranged} onChange={onChange} />
    }
    case 'color':
      return <ColorField label={pd.label} value={String(value ?? '')} onChange={onChange} />
    case 'boolean':
      return <Check label={pd.label} checked={!!value} onChange={onChange} />
    case 'select':
      return <Select label={pd.label} value={String(value)} options={(pd.options ?? []).map((o) => ({ value: o, label: pretty(o) }))} onChange={onChange} />
    case 'text':
      return (
        <Field label={pd.label} className="stacked">
          {(id) => <textarea id={id} className="input" rows={3} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}
        </Field>
      )
    case 'list':
      return (
        <Field label={`${pd.label}, one per line`} className="stacked">
          {(id) => <textarea id={id} className="input" rows={4} value={Array.isArray(value) ? value.join('\n') : String(value ?? '')} onChange={(e) => onChange(e.target.value.split('\n'))} />}
        </Field>
      )
    default:
      return <Field label={pd.label}>{(id) => <input id={id} className="input" autoComplete="off" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}</Field>
  }
}

// ---------- captions ----------

/** Edit caption text; keep word timings when the word count is unchanged, else spread words evenly. */
function retext(s: CaptionSegment, text: string): void {
  s.text = text
  const tokens = text.split(/\s+/).filter(Boolean)
  if (s.words && s.words.length === tokens.length) {
    s.words = s.words.map((w, i) => ({ ...w, text: tokens[i] }))
    return
  }
  const step = (s.end - s.start) / Math.max(1, tokens.length)
  const old = s.words ?? []
  s.words = tokens.map((w, i) => {
    const color = (old.length === 1 ? old[0] : old.find((o) => o.text === w))?.color
    return { start: ops.round(s.start + i * step), end: ops.round(s.start + (i + 1) * step), text: w, ...(color && { color }) }
  })
}

const CaptionRow = memo(function CaptionRow({ clipId, offset, seg, i }: { clipId: string; offset: number; seg: CaptionSegment; i: number }): ReactNode {
  const at = fmt(offset + seg.start)
  return (
    <li className="insp-caption">
      <button type="button" className="num" title="Go to this caption" onClick={() => seek(offset + seg.start)}>
        {at}
      </button>
      <input
        className="input"
        value={seg.text}
        aria-label={`Caption at ${at}`}
        autoComplete="off"
        onChange={(e) => {
          const v = e.target.value
          edit(clipId, `seg:${i}`, (c) => {
            const s = c.captions?.segments[i]
            if (s) retext(s, v)
          })
        }}
      />
      <IconButton icon={Trash2} size={14} className="small" label={`Delete caption at ${at}`} onClick={() => edit(clipId, `seg-del:${i}`, (c) => void c.captions?.segments.splice(i, 1))} />
    </li>
  )
})

function CaptionList({ clip }: { clip: Clip }): ReactNode {
  const segments = clip.captions?.segments ?? []
  if (!segments.length) return <p className="empty">All captions were deleted. Generate them again from the Captions tab on the left.</p>
  return (
    <ol className="insp-captions">
      {segments.map((seg, i) => (
        <CaptionRow key={i} clipId={clip.id} offset={clip.start} seg={seg} i={i} />
      ))}
    </ol>
  )
}

function CaptionStyle({ clip }: { clip: Clip }): ReactNode {
  const cap = clip.captions
  if (!cap) return null
  const { style } = cap
  const setCap = (field: string, fn: (c: NonNullable<Clip['captions']>) => void): void => edit(clip.id, `cc:${field}`, (c) => void (c.captions && fn(c.captions)))
  const setStyle = (field: string, patch: Partial<TextStyle>): void => setCap(field, (c) => void (c.style = { ...c.style, ...patch }))
  const known = cap.preset in CAPTION_PRESETS
  return (
    <Group>
      <Select
        label="Preset"
        value={known ? cap.preset : ''}
        options={[...(known ? [] : [{ value: '', label: 'Custom' }]), ...Object.entries(CAPTION_PRESETS).map(([id, pr]) => ({ value: id, label: pr.label }))]}
        onChange={(id) => {
          const pr = CAPTION_PRESETS[id]
          if (!pr) return
          edit(clip.id, 'cc:preset', (c) => {
            if (!c.captions) return
            Object.assign(c.captions, { preset: id, mode: pr.mode, highlightColor: pr.highlightColor, style: defaultTextStyle(pr.style), pop: undefined, fade: undefined })
            for (const s of c.captions.segments) for (const w of s.words ?? []) delete w.color
            c.transform.y = pr.y
          })
        }}
      />
      <Select
        label="Words"
        value={cap.mode}
        options={[
          { value: 'karaoke', label: 'Phrase, spoken word highlighted' },
          { value: 'phrase', label: 'Phrase' },
          { value: 'word', label: 'One word at a time' },
          { value: 'build', label: 'Words fade in and stay' }
        ]}
        onChange={(m) => setCap('mode', (c) => void (c.mode = m as CaptionMode))}
      />
      <Select label="Font" value={style.fontFamily} options={fontOptions(style.fontFamily)} onChange={(v) => setStyle('font', { fontFamily: v })} />
      <NumberField label="Size" value={style.fontSize} min={12} max={300} step={1} slider onChange={(v) => setStyle('size', { fontSize: v })} />
      <ColorField label="Color" value={style.color} onChange={(v) => setStyle('color', { color: v })} />
      <ColorField label="Spoken word" value={cap.highlightColor} onChange={(v) => setCap('hl', (c) => void (c.highlightColor = v))} />
      <NumberField label="Height" value={clip.transform.y} min={0} max={1} step={0.005} display={100} unit="%" slider onChange={(v) => edit(clip.id, 'cc:y', (c) => void (c.transform.y = v))} />
      <Check label="Outline" checked={!!style.stroke} onChange={(on) => setStyle('stroke-on', { stroke: on ? { color: '#000000', width: 8 } : null })} />
      {style.stroke && <NumberField label="Width" value={style.stroke.width} min={1} max={30} step={0.5} slider onChange={(v) => setCap('stroke-w', (c) => void (c.style.stroke = { color: c.style.stroke?.color ?? '#000000', width: v }))} />}
    </Group>
  )
}
