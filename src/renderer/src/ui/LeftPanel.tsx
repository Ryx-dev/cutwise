import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import {
  Blend,
  Captions,
  Film,
  Image,
  ImagePlus,
  Link,
  LoaderCircle,
  Music,
  Rabbit,
  Search,
  Shapes,
  Snowflake,
  Sparkles,
  Turtle,
  Type,
  Upload,
  Vibrate,
  Video,
  WandSparkles,
  ZoomIn,
  type LucideIcon
} from 'lucide-react'
import type { AnimationType, Asset, CaptionMode, Filters, ShapeKind, TextStyle } from '../../../shared/types.ts'
import { CAPTION_PRESETS, LOOKS, TEXT_PRESETS, TRANSITION_TYPES, defaultTextStyle } from '../../../shared/defaults.ts'
import { mediaUrl } from '../../../shared/api.ts'
import * as ops from '../../../shared/ops.ts'
import { COMPONENTS, componentIcon } from '../engine/components.ts'
import { addAssetToTimeline, addComponentClip, addShapeClip, addTextClip, applyAnimation, applyLook, importDialog, importSources } from '../actions.ts'
import { commit, mediaCache, projectState, setUi, timeState, toast, uiState, type MediaInfo, type UiState } from '../store.ts'
import './left-panel.css'

type Tab = UiState['leftTab']

const TABS: { id: Tab; label: string; icon: LucideIcon }[] = [
  { id: 'media', label: 'Media', icon: Film },
  { id: 'text', label: 'Text', icon: Type },
  { id: 'elements', label: 'Elements', icon: Sparkles },
  { id: 'shapes', label: 'Shapes', icon: Shapes },
  { id: 'captions', label: 'Captions', icon: Captions },
  { id: 'transitions', label: 'Transition', icon: Blend },
  { id: 'effects', label: 'Effects', icon: WandSparkles }
]

export default function LeftPanel(): ReactNode {
  const tab = uiState.use().leftTab
  return (
    <aside className="panel left-panel">
      <nav className="lp-rail" aria-label="Library">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button key={id} className={`lp-tab${tab === id ? ' active' : ''}`} onClick={() => setUi({ leftTab: id })} aria-pressed={tab === id} title={label}>
            <Icon size={18} />
            <span>{label}</span>
          </button>
        ))}
      </nav>
      <div className="lp-content">
        {tab === 'media' && <MediaTab />}
        {tab === 'text' && <TextTab />}
        {tab === 'elements' && <ElementsTab />}
        {tab === 'shapes' && <ShapesTab />}
        {tab === 'captions' && <CaptionsTab />}
        {tab === 'transitions' && <TransitionsTab />}
        {tab === 'effects' && <EffectsTab />}
      </div>
    </aside>
  )
}

// ---------- helpers ----------

const fmtDur = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const pretty = (id: string): string => (id === 'bw' ? 'B&W' : id === 'dip-black' ? 'Dip to black' : id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' '))

function safe(fn: () => void): void {
  try {
    fn()
  } catch (e) {
    toast((e as Error).message, 'error')
  }
}

function withSelection(fn: (ids: string[]) => void): void {
  const ids = uiState.get().selection
  if (!ids.length) return toast('Select a clip first')
  safe(() => fn(ids))
}

function Head({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  return (
    <div className="lp-head">
      <h2>{title}</h2>
      {children}
    </div>
  )
}

function SelectionTag(): ReactNode {
  const n = uiState.use().selection.length
  return <span className="tag">{n ? `${n} selected` : 'No selection'}</span>
}

/** CSS approximation of a TextStyle for preview tiles; sizes scale with the font. */
function textCss(s: TextStyle, scale: number): CSSProperties {
  const size = Math.max(12, Math.min(22, s.fontSize * scale))
  const k = size / s.fontSize
  return {
    fontFamily: `"${s.fontFamily}"`,
    fontSize: size,
    fontWeight: s.fontWeight,
    fontStyle: s.italic ? 'italic' : undefined,
    color: s.color,
    letterSpacing: s.letterSpacing ? s.letterSpacing * k : undefined,
    textTransform: s.uppercase ? 'uppercase' : undefined,
    WebkitTextStroke: s.stroke ? `${Math.max(1, s.stroke.width * k)}px ${s.stroke.color}` : undefined,
    paintOrder: s.stroke ? 'stroke fill' : undefined,
    textShadow: s.shadow ? `${s.shadow.x * k}px ${s.shadow.y * k}px ${s.shadow.blur * k}px ${s.shadow.color}` : undefined,
    background: s.background?.color,
    padding: s.background ? `${s.background.padding * k}px ${s.background.padding * k * 1.4}px` : undefined,
    borderRadius: s.background ? s.background.radius * k : undefined
  }
}

function ContextMenu({ x, y, onClose, children }: { x: number; y: number; onClose: () => void; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.querySelector('button')?.focus(), [])
  useEffect(() => {
    const down = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])
  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left: Math.min(x, window.innerWidth - 200), top: Math.min(y, window.innerHeight - 150) }}>
      {children}
    </div>
  )
}

// ---------- media ----------

function waveBars(wave: number[] | undefined, n = 24): number[] | null {
  if (!wave?.length) return null
  const out: number[] = []
  const step = wave.length / n
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * step)
    const to = Math.max(from + 1, Math.floor((i + 1) * step))
    let m = 0
    for (let j = from; j < to && j < wave.length; j++) m = Math.max(m, wave[j])
    out.push(m)
  }
  const peak = Math.max(...out, 0.001)
  return out.map((v) => v / peak)
}

function AssetTile({ asset: a, info, used, busy, onMenu }: { asset: Asset; info?: MediaInfo; used: boolean; busy?: string; onMenu: (x: number, y: number) => void }): ReactNode {
  const bars = useMemo(() => (a.kind === 'audio' ? waveBars(info?.waveform) : null), [a.kind, info?.waveform])
  const KindIcon = a.kind === 'video' ? Video : a.kind === 'audio' ? Music : Image
  let style: CSSProperties | undefined
  if (a.kind === 'video' && info?.filmstrip) style = { backgroundImage: `url("${info.filmstrip}")`, backgroundSize: `${(info.filmCount ?? 1) * 100}% 100%`, backgroundPosition: '0 0' }
  if (a.kind === 'image') style = { backgroundImage: `url("${info?.thumb ?? mediaUrl(a.path)}")` }
  const add = (): void => safe(() => addAssetToTimeline(a.id))
  return (
    <div
      className="lp-asset"
      role="button"
      tabIndex={0}
      draggable
      title={`${a.path}\nDouble-click to add to the timeline`}
      aria-label={`${a.name}, ${a.kind}`}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-cutwise-asset', a.id)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onDoubleClick={add}
      onKeyDown={(e) => {
        if (e.key === 'Enter') add()
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu(e.clientX, e.clientY)
      }}
    >
      <div className={`lp-thumb${a.kind === 'audio' ? ' audio' : ''}`} style={style}>
        {bars ? (
          <div className="lp-wave">
            {bars.map((v, i) => (
              <i key={i} style={{ height: `${Math.max(6, v * 100)}%` }} />
            ))}
          </div>
        ) : (
          !style && <KindIcon size={22} />
        )}
        <span className="lp-kind">
          <KindIcon size={11} />
        </span>
        {a.kind !== 'image' && <span className="lp-dur">{fmtDur(a.duration)}</span>}
        {!used && <span className="lp-unused" title="Not used in the timeline" />}
        {busy && (
          <span className="lp-busy">
            <LoaderCircle size={14} className="lp-spin" />
            {busy}
          </span>
        )}
      </div>
      <div className="lp-name">{a.name}</div>
    </div>
  )
}

function MediaTab(): ReactNode {
  const project = projectState.use()
  const media = mediaCache.use()
  const busy = uiState.use().busy
  const [dropping, setDropping] = useState(false)
  const [url, setUrl] = useState('')
  const [importing, setImporting] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; asset: Asset } | null>(null)
  const used = useMemo(() => new Set(project.clips.map((c) => c.assetId)), [project.clips])

  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setImporting(true)
    try {
      await work()
    } catch (e) {
      toast(`Import failed: ${(e as Error).message}`, 'error')
    } finally {
      setImporting(false)
    }
  }
  const hasFiles = (e: DragEvent): boolean => e.dataTransfer.types.includes('Files')
  const onDrop = (e: DragEvent): void => {
    if (!hasFiles(e)) return
    e.preventDefault()
    setDropping(false)
    const paths = [...e.dataTransfer.files].map((f) => window.api.getPathForFile(f)).filter(Boolean)
    if (paths.length) void run(() => importSources(paths))
  }
  const importUrl = (): void => {
    const u = url.trim()
    if (!/^https?:\/\/\S+$/i.test(u)) return toast('Enter an http(s) URL', 'error')
    setUrl('')
    void run(() => importSources([u]))
  }
  const closeMenu = useCallback(() => setMenu(null), [])
  const act = (fn: () => void): void => {
    setMenu(null)
    safe(fn)
  }

  return (
    <div
      className={`lp-tabbody${dropping ? ' lp-drop' : ''}`}
      onDragOver={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={onDrop}
    >
      <Head title="Media">
        <button className="btn primary small" onClick={() => void run(importDialog)} disabled={importing}>
          {importing ? <LoaderCircle size={14} className="lp-spin" /> : <Upload size={14} />}
          Import
        </button>
      </Head>
      <div className="lp-body">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            importUrl()
          }}
        >
          <div className="lp-search grow">
            <Link size={13} />
            <input className="input" placeholder="Import from URL…" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Media URL" />
          </div>
          <button className="btn small" type="submit" disabled={!url.trim() || importing}>
            Add
          </button>
        </form>
        {project.assets.length === 0 ? (
          <div className="lp-empty">
            <ImagePlus size={28} />
            <p>
              Drop video, audio or images here, or use <b>Import</b>.
            </p>
            <p className="muted small">Tip: ask the AI chat to import media from a file path or URL.</p>
          </div>
        ) : (
          <>
            <p className="lp-hint">Drag to the timeline or double-click to append. Right-click for more.</p>
            <div className="lp-assets">
              {project.assets.map((a) => (
                <AssetTile key={a.id} asset={a} info={media[a.id]} used={used.has(a.id)} busy={busy[a.id]} onMenu={(x, y) => setMenu({ x, y, asset: a })} />
              ))}
            </div>
          </>
        )}
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={closeMenu}>
          <button role="menuitem" onClick={() => act(() => addAssetToTimeline(menu.asset.id))}>
            Add to timeline
          </button>
          <button role="menuitem" onClick={() => act(() => addAssetToTimeline(menu.asset.id, { start: timeState.get().t }))}>
            Add at playhead
          </button>
          <button role="menuitem" onClick={() => act(() => window.api.showItemInFolder(menu.asset.path))}>
            Show in folder
          </button>
          <hr />
          <button
            role="menuitem"
            className="danger"
            disabled={used.has(menu.asset.id)}
            title={used.has(menu.asset.id) ? 'Used in the timeline' : undefined}
            onClick={() =>
              act(() =>
                commit((p) => {
                  p.assets = p.assets.filter((x) => x.id !== menu.asset.id)
                })
              )
            }
          >
            Remove from project
          </button>
        </ContextMenu>
      )}
    </div>
  )
}

// ---------- text ----------

function TextTab(): ReactNode {
  return (
    <>
      <Head title="Text" />
      <div className="lp-body">
        <p className="lp-hint">Click a style to add it at the playhead. Edit words, font and color in the inspector.</p>
        <div className="lp-text-grid">
          {Object.entries(TEXT_PRESETS).map(([id, p]) => (
            <button key={id} className="lp-text-tile" onClick={() => safe(() => addTextClip(id))} title={`Add ${p.label} text`}>
              <span className="lp-sample" style={textCss(defaultTextStyle(p.style), 0.22)}>
                {p.text}
              </span>
              <span className="lp-tile-label">{p.label}</span>
            </button>
          ))}
        </div>
      </div>
    </>
  )
}

// ---------- elements ----------

const CATEGORY_ORDER = ['Titles', 'Lower thirds', 'Social', 'Data', 'Overlays', 'Stickers', 'Effects']
const rank = (c: string): number => {
  const i = CATEGORY_ORDER.indexOf(c)
  return i < 0 ? 99 : i
}

function ElementsTab(): ReactNode {
  const [q, setQ] = useState('')
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const map = new Map<string, string[]>()
    for (const name of Object.keys(COMPONENTS)) {
      const def = COMPONENTS[name]
      if (needle && !`${name} ${def.label} ${def.description}`.toLowerCase().includes(needle)) continue
      map.set(def.category, [...(map.get(def.category) ?? []), name])
    }
    return [...map.entries()].sort((a, b) => rank(a[0]) - rank(b[0]))
  }, [q])
  return (
    <>
      <Head title="Elements" />
      <div className="lp-body">
        <div className="lp-search">
          <Search size={13} />
          <input className="input" placeholder="Search elements" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search elements" />
        </div>
        <p className="lp-hint">Animated templates. Click to add at the playhead; the AI can add and tweak these too.</p>
        {groups.length === 0 && <div className="empty">No elements match “{q}”.</div>}
        {groups.map(([category, names]) => (
          <div key={category} className="col">
            <div className="section-title">{category}</div>
            <div className="grid-tiles">
              {names.map((name) => (
                <button
                  key={name}
                  className="tile lp-comp"
                  draggable
                  title={COMPONENTS[name].description}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/x-cutwise-component', name)
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                  onClick={() => safe(() => addComponentClip(name))}
                >
                  <span className="lp-comp-icon" aria-hidden>
                    {componentIcon(name)}
                  </span>
                  <span>{COMPONENTS[name].label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

// ---------- shapes ----------

const SHAPES: { kind: ShapeKind; label: string; svg: ReactNode }[] = [
  { kind: 'rect', label: 'Rectangle', svg: <rect x="6" y="12" width="36" height="24" rx="5" className="f" /> },
  { kind: 'ellipse', label: 'Ellipse', svg: <circle cx="24" cy="24" r="15" className="f" /> },
  { kind: 'line', label: 'Line', svg: <line x1="6" y1="24" x2="42" y2="24" className="s" /> },
  { kind: 'arrow', label: 'Arrow', svg: <path d="M6 24h30M29 15l9 9-9 9" className="s" /> },
  { kind: 'triangle', label: 'Triangle', svg: <path d="M24 9 41 38H7z" className="f" /> },
  { kind: 'star', label: 'Star', svg: <polygon points="24,8 28.4,18.9 40.2,19.7 31.1,27.3 34,38.7 24,32.5 14,38.7 16.9,27.3 7.8,19.7 19.6,18.9" className="f" /> }
]

function ShapesTab(): ReactNode {
  return (
    <>
      <Head title="Shapes" />
      <div className="lp-body">
        <p className="lp-hint">Click to add at the playhead. Change fill, stroke and size in the inspector.</p>
        <div className="grid-tiles lp-grid3">
          {SHAPES.map((s) => (
            <button key={s.kind} className="tile lp-shape" onClick={() => safe(() => addShapeClip(s.kind))} title={`Add ${s.label.toLowerCase()}`}>
              <svg viewBox="0 0 48 48" aria-hidden>
                {s.svg}
              </svg>
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      </div>
    </>
  )
}

// ---------- captions ----------

function CaptionSample({ id }: { id: string }): ReactNode {
  const p = CAPTION_PRESETS[id]
  const words = p.mode === 'word' ? ['WORD'] : ['This', 'is', 'it']
  return (
    <span className="lp-sample" style={textCss(defaultTextStyle(p.style), 0.22)}>
      {words.map((w, i) => (
        <span key={i} style={p.mode === 'karaoke' && i === 1 ? { color: p.highlightColor } : undefined}>
          {w}
          {i < words.length - 1 ? ' ' : ''}
        </span>
      ))}
    </span>
  )
}

function CaptionsTab(): ReactNode {
  const project = projectState.use()
  const [preset, setPreset] = useState('bold')
  const [mode, setMode] = useState<CaptionMode>(CAPTION_PRESETS.bold.mode)
  const speech = useMemo(
    () => project.clips.some((c) => (c.type === 'video' || c.type === 'audio') && !c.muted && project.assets.find((a) => a.id === c.assetId)?.hasAudio),
    [project]
  )
  const pick = (id: string): void => {
    setPreset(id)
    setMode(CAPTION_PRESETS[id].mode)
  }
  return (
    <>
      <Head title="Captions" />
      <div className="lp-body">
        <p className="lp-hint">Transcribes speech locally with Whisper, then adds styled captions synced to every word. Run it after cutting.</p>
        <div className="lp-text-grid">
          {Object.entries(CAPTION_PRESETS).map(([id, p]) => (
            <button key={id} className={`lp-cap-tile${preset === id ? ' active' : ''}`} onClick={() => pick(id)} aria-pressed={preset === id}>
              <CaptionSample id={id} />
              <span className="lp-tile-label">{p.label}</span>
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor="lp-cap-mode">Mode</label>
          <select id="lp-cap-mode" className="select" value={mode} onChange={(e) => setMode(e.target.value as CaptionMode)}>
            <option value="karaoke">Karaoke (highlight word)</option>
            <option value="phrase">Phrase</option>
            <option value="word">One word at a time</option>
          </select>
        </div>
        <button
          className="btn primary"
          disabled={!speech}
          title={speech ? undefined : 'Add a clip with speech first'}
          onClick={() => window.dispatchEvent(new CustomEvent('cutwise:captions', { detail: { preset, mode } }))}
        >
          <Captions size={15} />
          Generate captions
        </button>
        <p className="lp-hint">The first run downloads a ~150 MB speech model. Audio never leaves this computer.</p>
      </div>
    </>
  )
}

// ---------- transitions ----------

function TransitionsTab(): ReactNode {
  const [side, setSide] = useState<'in' | 'out'>('in')
  const [dur, setDur] = useState(0.5)
  const apply = (type: AnimationType | null): void => safe(() => applyAnimation(uiState.get().selection, type, side, dur))
  return (
    <>
      <Head title="Transitions">
        <div className="lp-seg" role="group" aria-label="Apply to">
          <button className={side === 'in' ? 'active' : ''} onClick={() => setSide('in')} aria-pressed={side === 'in'}>
            In
          </button>
          <button className={side === 'out' ? 'active' : ''} onClick={() => setSide('out')} aria-pressed={side === 'out'}>
            Out
          </button>
        </div>
      </Head>
      <div className="lp-body">
        <div className="row">
          <SelectionTag />
        </div>
        <p className="lp-hint">
          Select a clip, then pick an {side === 'in' ? 'entrance' : 'exit'}. On a clip that starts where another ends, the entrance becomes a transition between them.
        </p>
        <div className="field">
          <label htmlFor="lp-tr-dur">Duration</label>
          <div className="row">
            <input id="lp-tr-dur" type="range" min={0.2} max={2} step={0.1} value={dur} onChange={(e) => setDur(Number(e.target.value))} />
            <span className="lp-val mono">{dur.toFixed(1)}s</span>
          </div>
        </div>
        <div className="lp-tr-grid">
          {TRANSITION_TYPES.map((t) => (
            <button key={t} className={`lp-tr t-${t}`} onClick={() => apply(t)} title={`Apply ${pretty(t).toLowerCase()} (${side})`}>
              <span className="lp-tr-box" aria-hidden>
                <span className="a" />
                <span className="b">{t === 'typewriter' ? 'Type' : null}</span>
              </span>
              <span>{pretty(t)}</span>
            </button>
          ))}
        </div>
        <button className="btn ghost small" onClick={() => apply(null)}>
          Remove {side === 'in' ? 'entrance' : 'exit'}
        </button>
      </div>
    </>
  )
}

// ---------- effects ----------

function filterCss(f: Partial<Filters>): string {
  const parts: string[] = []
  if (f.brightness !== undefined) parts.push(`brightness(${f.brightness})`)
  if (f.contrast !== undefined) parts.push(`contrast(${f.contrast})`)
  if (f.saturation !== undefined) parts.push(`saturate(${f.saturation})`)
  if (f.hue) parts.push(`hue-rotate(${f.hue}deg)`)
  if (f.blur) parts.push(`blur(${f.blur}px)`)
  if (f.grayscale) parts.push(`grayscale(${f.grayscale})`)
  if (f.sepia) parts.push(`sepia(${f.sepia})`)
  if (f.invert) parts.push(`invert(${f.invert})`)
  return parts.join(' ') || 'none'
}

// [t, dx, dy]: a short decaying jitter
const SHAKE: [number, number, number][] = [
  [0, 0, 0],
  [0.1, 0.012, -0.01],
  [0.2, -0.01, 0.012],
  [0.3, 0.008, -0.007],
  [0.4, -0.006, 0.005],
  [0.5, 0.003, -0.002],
  [0.6, 0, 0]
]

function visualOnly(ids: string[]): string[] {
  const p = projectState.get()
  return ids.filter((id) => {
    const c = p.clips.find((x) => x.id === id)
    return c && c.type !== 'audio'
  })
}

const kenBurns = (): void =>
  withSelection((ids) => {
    const vis = visualOnly(ids)
    if (!vis.length) return toast('Ken Burns needs a visual clip')
    commit((p) => {
      for (const id of vis) {
        const c = ops.getClip(p, id)
        const s = c.transform.scale
        ops.setKeyframes(p, id, 'scale', [
          { t: 0, v: s, ease: 'ease-in-out' },
          { t: c.duration, v: ops.round(s * 1.15) }
        ])
      }
    })
  })

const shake = (): void =>
  withSelection((ids) => {
    const vis = visualOnly(ids)
    if (!vis.length) return toast('Shake needs a visual clip')
    commit((p) => {
      for (const id of vis) {
        const c = ops.getClip(p, id)
        const pts = SHAKE.filter(([t]) => t <= c.duration)
        ops.setKeyframes(p, id, 'x', pts.map(([t, dx]) => ({ t, v: ops.round(c.transform.x + dx, 4) })))
        ops.setKeyframes(p, id, 'y', pts.map(([t, , dy]) => ({ t, v: ops.round(c.transform.y + dy, 4) })))
      }
    })
  })

const fadeBoth = (): void =>
  withSelection((ids) =>
    commit((p) => {
      for (const id of ids) {
        const c = ops.getClip(p, id)
        const d = Math.min(0.5, c.duration / 2)
        c.animIn = { type: 'fade', duration: d }
        c.animOut = { type: 'fade', duration: d }
        if (ops.hasTime(c)) {
          c.fadeIn = d
          c.fadeOut = d
        }
      }
    })
  )

const speed = (s: number): void =>
  withSelection((ids) => {
    const p0 = projectState.get()
    const timed = ids.filter((id) => {
      const c = p0.clips.find((x) => x.id === id)
      return c && ops.hasTime(c) && !c.freeze
    })
    if (!timed.length) return toast('Speed applies to video and audio clips')
    commit((p) => {
      for (const id of timed) ops.setSpeed(p, id, s)
    })
  })

const freeze = (): void =>
  withSelection((ids) => {
    const p0 = projectState.get()
    const t = timeState.get().t
    const c = ids.map((id) => p0.clips.find((x) => x.id === id)).find((x) => x?.type === 'video' && x.start < t && ops.clipEnd(x) > t)
    if (!c) return toast('Move the playhead over a selected video clip')
    let frozen = ''
    commit((p) => {
      frozen = ops.freezeFrame(p, c.id, t, 2).id
    })
    setUi({ selection: [frozen] })
  })

const QUICK_FX: { label: string; icon: LucideIcon; run: () => void }[] = [
  { label: 'Ken Burns zoom', icon: ZoomIn, run: kenBurns },
  { label: 'Shake', icon: Vibrate, run: shake },
  { label: 'Fade in/out', icon: Blend, run: fadeBoth },
  { label: 'Speed 2×', icon: Rabbit, run: () => speed(2) },
  { label: 'Speed 0.5×', icon: Turtle, run: () => speed(0.5) },
  { label: 'Freeze frame', icon: Snowflake, run: freeze }
]

function EffectsTab(): ReactNode {
  return (
    <>
      <Head title="Effects">
        <SelectionTag />
      </Head>
      <div className="lp-body">
        <div className="section-title">Color looks</div>
        <div className="lp-look-grid">
          {Object.entries(LOOKS).map(([id, f]) => (
            <button key={id} className="lp-look" onClick={() => safe(() => applyLook(uiState.get().selection, id))} title={`Apply ${pretty(id)} look to the selection`}>
              <span className="lp-look-swatch" style={{ filter: filterCss(f) }} />
              <span>{pretty(id)}</span>
            </button>
          ))}
        </div>
        <div className="section-title">Quick effects</div>
        <div className="grid-tiles">
          {QUICK_FX.map(({ label, icon: Icon, run }) => (
            <button key={label} className="tile" onClick={run} title={label === 'Freeze frame' ? 'Hold the frame under the playhead for 2 s' : undefined}>
              <Icon size={18} />
              {label}
            </button>
          ))}
        </div>
        <p className="lp-hint">Effects apply to the selected clips and can be undone with Ctrl+Z.</p>
      </div>
    </>
  )
}
