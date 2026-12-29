// Library: media, text, templates, shapes, captions, transitions and effects to put on the timeline.
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { Blend, Captions, FileQuestionMark, Film, Image, LayoutTemplate, Link, LoaderCircle, Music, Plus, Search, Shapes, SquarePlay, Type, type LucideIcon } from 'lucide-react'
import type { AnimationType, Asset, CaptionMode, Clip, Filters, ShapeKind, TextStyle } from '../../../shared/types.ts'
import { CAPTION_PRESETS, LOOKS, TEXT_PRESETS, TRANSITION_TYPES, defaultTextStyle } from '../../../shared/defaults.ts'
import * as ops from '../../../shared/ops.ts'
import { COMPONENTS } from '../engine/components.ts'
import { filterString } from '../engine/render.ts'
import { addCaptions } from '../ai/tool-exec.ts'
import { addAssetToTimeline, addComponentClip, addShapeClip, addTextClip, applyAnimation, applyLook, editable, findMedia, importDialog, importSources } from '../actions.ts'
import { attempt, commit, mediaCache, projectState, selectedClips, setUi, timeState, toast, uiState, type MediaInfo, type UiState } from '../store.ts'
import { IconButton, Slider, Tabs, Transition, openMenu } from './common.tsx'
import { lookOf, pretty } from './Inspector.tsx'
import './left-panel.css'

type Tab = UiState['leftTab']

const TABS: { id: Tab; label: string; icon: LucideIcon; Body: () => ReactNode }[] = [
  { id: 'media', label: 'Media', icon: SquarePlay, Body: MediaTab },
  { id: 'text', label: 'Text', icon: Type, Body: TextTab },
  { id: 'elements', label: 'Elements', icon: LayoutTemplate, Body: ElementsTab },
  { id: 'shapes', label: 'Shapes', icon: Shapes, Body: ShapesTab },
  { id: 'captions', label: 'Captions', icon: Captions, Body: CaptionsTab },
  { id: 'transitions', label: 'Transitions', icon: Transition, Body: TransitionsTab },
  { id: 'effects', label: 'Effects', icon: Blend, Body: EffectsTab }
]

export default function LeftPanel(): ReactNode {
  const tab = uiState.use((u) => u.leftTab)
  const { label, Body } = TABS.find((t) => t.id === tab)!
  return (
    <aside className="panel lp" aria-label="Library">
      <Tabs vertical className="lp-rail" label="Library" panel="lp-panel" tabs={TABS} value={tab} onChange={(leftTab) => setUi({ leftTab })} />
      <div key={tab} id="lp-panel" role="tabpanel" aria-label={label} className="lp-panel">
        <Body />
      </div>
    </aside>
  )
}

// ---------- helpers ----------

const fmtDur = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

/** Part of the first selected clip; renders again when it changes. */
function useSelected<R>(pick: (c: Clip | undefined) => R): R {
  const id = uiState.use((u) => u.selection[0])
  return projectState.use((p) => pick(p.clips.find((c) => c.id === id)))
}

function TargetNote({ children }: { children?: ReactNode }): ReactNode {
  const sel = uiState.use((u) => u.selection)
  const n = projectState.use((p) => p.clips.filter((c) => sel.includes(c.id) && hasPicture(c)).length)
  return (
    <p className="lp-note">
      {n === 0 ? `Select a clip${sel.length ? ' with a picture' : ''} in the timeline first.` : n === 1 ? 'Applies to the selected clip.' : `Applies to ${n} selected clips.`} {children}
    </p>
  )
}

/** A still of a video or image; `at` picks the moment of a video (0..1). */
function Poster({ asset, info, at = 0, style, className = '' }: { asset: Asset; info: MediaInfo; at?: number; style?: CSSProperties; className?: string }): ReactNode {
  const n = asset.kind === 'video' ? (info.filmCount ?? 1) : 1
  const i = Math.min(n - 1, Math.floor(at * n))
  // a video's stills come as one strip, so show only the i-th part of it
  const view = { objectViewBox: `inset(0 ${(100 * (n - 1 - i)) / n}% 0 ${(100 * i) / n}%)` } as CSSProperties
  return <img className={`lp-poster ${className}`} src={info.thumb} alt="" loading="lazy" decoding="async" draggable={false} style={{ ...view, ...style }} />
}

/** Up to two pictures of the project, the selected clip's first, to show looks and transitions on the user's own footage. */
function usePictures(): { asset: Asset; info: MediaInfo }[] {
  const selected = useSelected((c) => c?.assetId)
  const assets = projectState.use((p) => p.assets)
  const media = mediaCache.use()
  return [...assets]
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
    .filter((a) => a.kind !== 'audio' && media[a.id]?.thumb)
    .slice(0, 2)
    .map((asset) => ({ asset, info: media[asset.id] }))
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

// ---------- media ----------

/** Waveform peaks as one path of vertical strokes on an n × 2 grid. */
function wavePath(wave: number[] | undefined, n = 32): string | null {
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
  return out.map((v, i) => `M${i + 0.5} ${1 - Math.max(0.06, v / peak)}V${1 + Math.max(0.06, v / peak)}`).join('')
}

const KIND_ICON: Record<Asset['kind'], LucideIcon> = { video: Film, audio: Music, image: Image }

const AssetTile = memo(function AssetTile({ asset: a }: { asset: Asset }): ReactNode {
  const info = mediaCache.use((m) => m[a.id])
  const used = projectState.use((p) => p.clips.some((c) => c.assetId === a.id))
  const busy = uiState.use((u) => u.busy[a.id])
  const wave = useMemo(() => (a.kind === 'audio' ? wavePath(info?.waveform) : null), [a.kind, info?.waveform])
  const missing = !!info?.missing
  const KindIcon = missing ? FileQuestionMark : KIND_ICON[a.kind]
  const add = (): void => attempt(() => addAssetToTimeline(a.id))
  const find = (): void => attempt(() => findMedia(a))
  const onMenu = (e: MouseEvent): void =>
    openMenu(e, [
      ...(missing
        ? [{ label: 'Find file…', run: find }]
        : [
            { label: 'Add to the end', run: add },
            { label: 'Add at playhead', run: () => addAssetToTimeline(a.id, { start: timeState.get().t }) },
            { label: 'Show in folder', run: () => window.api.showItemInFolder(a.path) }
          ]),
      'sep',
      { label: 'Remove from project', danger: true, disabled: used, title: used ? 'Delete its clips from the timeline first' : undefined, run: () => commit((p) => void (p.assets = p.assets.filter((x) => x.id !== a.id))) }
    ])
  return (
    <div
      className={missing ? 'lp-asset missing' : 'lp-asset'}
      draggable={!missing}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-cutwise-asset', a.id)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onContextMenu={onMenu}
    >
      <button
        type="button"
        className="tile"
        title={missing ? `Not found: ${a.path}` : a.path}
        aria-label={missing ? `Find ${a.name}, its file is missing` : `Add ${a.name} to the timeline`}
        disabled={missing && !!busy}
        onDoubleClick={missing ? undefined : add}
        // a press on Enter has no click count; a single mouse click only focuses the tile
        onClick={(e) => (missing ? find() : e.detail === 0 && add())}
      >
        <span className={`face ${a.kind}`}>
          {a.kind !== 'audio' && info?.thumb ? (
            <Poster asset={a} info={info} />
          ) : wave ? (
            <svg className="lp-wave" viewBox="0 0 32 2" preserveAspectRatio="none" aria-hidden>
              <path d={wave} />
            </svg>
          ) : (
            <KindIcon size={20} />
          )}
          {missing ? <span className="lp-tag">Not found</span> : used && <span className="lp-tag">Added</span>}
          {a.kind !== 'image' && <span className="lp-tag time num">{fmtDur(a.duration)}</span>}
          {busy && (
            <span className="lp-busy">
              <LoaderCircle size={16} className="spin" />
              {busy}
            </span>
          )}
        </span>
        <span className="name">{a.name}</span>
      </button>
      {!missing && (
        <button type="button" className="lp-add" title="Add to the end of the timeline" aria-hidden tabIndex={-1} onClick={add}>
          <Plus size={16} />
        </button>
      )}
    </div>
  )
})

function MediaTab(): ReactNode {
  const assets = projectState.use((p) => p.assets)
  const importing = uiState.use((u) => 'import' in u.busy)
  const [link, setLink] = useState<string | null>(null) // null: the field is closed
  const [dropping, setDropping] = useState(false)
  return (
    <div
      className={dropping ? 'lp-media dropping' : 'lp-media'}
      // the app window imports what is dropped; this only shows that it will
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && setDropping(true)}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropping(false)}
      onDrop={() => setDropping(false)}
    >
      <div className="lp-top">
        <div className="row">
          <button type="button" className="btn grow" onClick={() => attempt(importDialog)} disabled={importing}>
            {importing ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}
            {importing ? 'Importing…' : 'Import'}
          </button>
          <IconButton icon={Link} label="Import from a link" aria-pressed={link !== null} onClick={() => setLink(link === null ? '' : null)} />
        </div>
        {link !== null && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              setLink(null)
              attempt(() => importSources([link.trim()]))
            }}
          >
            <input className="input grow" type="url" name="media-link" required autoFocus autoComplete="off" pattern="https?://.+" title="A link that starts with http:// or https://" placeholder="https://…" aria-label="Link to a media file" value={link} onChange={(e) => setLink(e.target.value)} />
            <button className="btn" type="submit" disabled={importing}>
              Add
            </button>
          </form>
        )}
      </div>
      {assets.length ? (
        <div className="lp-grid">
          {assets.map((a) => (
            <AssetTile key={a.id} asset={a} />
          ))}
        </div>
      ) : (
        <p className="lp-dropzone">Drop video, audio or images here</p>
      )}
    </div>
  )
}

// ---------- text ----------

function TextTab(): ReactNode {
  return (
    <div className="lp-grid">
      {Object.entries(TEXT_PRESETS).map(([id, p]) => (
        <button key={id} type="button" className="tile" onClick={() => attempt(() => addTextClip(id))} title={`Add ${p.label.toLowerCase()} text at the playhead`}>
          <span className="face">
            <span className="lp-sample" style={textCss(defaultTextStyle(p.style), 0.22)}>
              {p.text}
            </span>
          </span>
          <span className="name">{p.label}</span>
        </button>
      ))}
    </div>
  )
}

// ---------- elements ----------

const CATEGORY_ORDER = ['Titles', 'Lower thirds', 'Social', 'Data', 'Overlays', 'Stickers', 'Effects']
const rank = (c: string): number => {
  const i = CATEGORY_ORDER.indexOf(c)
  return i < 0 ? 99 : i
}

// templates are drawn for a 1280×720 frame and shown on 240×150 tiles
const FRAME_W = 1280
const FRAME_H = 720
const TILE_W = 240
const TILE_H = 150

function drawTemplate(ctx: CanvasRenderingContext2D, name: string, t: number): void {
  const def = COMPONENTS[name]
  def.render({ ctx, W: FRAME_W, H: FRAME_H, t, duration: def.defaultDuration, progress: t / def.defaultDuration, props: {}, projectTime: t, projectDuration: def.defaultDuration })
}
const stillAt = (name: string): number => COMPONENTS[name].defaultDuration * 0.6

const views = new Map<string, { x: number; y: number; w: number }>()
/** The part of the frame a template draws on, widened to the shape of a tile. */
function viewOf(name: string): { x: number; y: number; w: number } {
  let view = views.get(name)
  if (view) return view
  const w = FRAME_W / 4
  const h = FRAME_H / 4
  const cv = document.createElement('canvas')
  cv.width = w
  cv.height = h
  const ctx = cv.getContext('2d', { willReadFrequently: true })!
  ctx.scale(0.25, 0.25)
  drawTemplate(ctx, name, stillAt(name))
  const px = ctx.getImageData(0, 0, w, h).data
  let [x0, y0, x1, y1] = [w, h, 0, 0]
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (px[(y * w + x) * 4 + 3] > 40) {
        x0 = Math.min(x0, x)
        x1 = Math.max(x1, x + 1)
        y0 = Math.min(y0, y)
        y1 = Math.max(y1, y + 1)
      }
  const ratio = TILE_W / TILE_H
  const full = FRAME_H * ratio // widest view that still fills the tile
  const width = x1 > x0 ? Math.min(full, Math.max(x1 - x0, (y1 - y0) * ratio) * 4 * 1.2) : full
  const fit = (center: number, size: number, max: number): number => Math.max(0, Math.min(max - size, center - size / 2))
  view = { x: fit((x0 + x1) * 2, width, FRAME_W), y: fit((y0 + y1) * 2, width / ratio, FRAME_H), w: width }
  views.set(name, view)
  return view
}

const templateFonts = (): Promise<unknown> => Promise.all(['400 1em "Bebas Neue"', ...[400, 600, 800, 900].map((w) => `${w} 1em Montserrat`)].map((f) => document.fonts.load(f)))

const TemplateTile = memo(function TemplateTile({ name }: { name: string }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const raf = useRef(0)
  const def = COMPONENTS[name]
  const draw = (t: number): void => {
    const ctx = ref.current?.getContext('2d')
    if (!ctx) return
    const view = viewOf(name)
    const k = TILE_W / view.w
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, TILE_W, TILE_H)
    ctx.setTransform(k, 0, 0, k, -view.x * k, -view.y * k)
    ctx.save()
    drawTemplate(ctx, name, t)
    ctx.restore()
  }
  useEffect(() => {
    let live = true
    void templateFonts().then(() => live && draw(stillAt(name)))
    return () => {
      live = false
      cancelAnimationFrame(raf.current)
    }
  }, [])
  const play = (): void => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const t0 = performance.now()
    const tick = (): void => {
      draw(((performance.now() - t0) / 1000) % def.defaultDuration)
      raf.current = requestAnimationFrame(tick)
    }
    raf.current = requestAnimationFrame(tick)
  }
  const stop = (): void => {
    cancelAnimationFrame(raf.current)
    draw(stillAt(name))
  }
  return (
    <button
      type="button"
      className="tile"
      draggable
      title={def.description}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-cutwise-component', name)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onPointerEnter={play}
      onPointerLeave={stop}
      onClick={() => attempt(() => addComponentClip(name))}
    >
      <span className="face lp-template">
        <canvas ref={ref} width={TILE_W} height={TILE_H} aria-hidden />
      </span>
      <span className="name">{def.label}</span>
    </button>
  )
})

function ElementsTab(): ReactNode {
  const [q, setQ] = useState('')
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const map = new Map<string, string[]>()
    for (const name of Object.keys(COMPONENTS)) {
      const def = COMPONENTS[name]
      if (needle && !`${name} ${def.label} ${def.description} ${def.category}`.toLowerCase().includes(needle)) continue
      map.set(def.category, [...(map.get(def.category) ?? []), name])
    }
    return [...map.entries()].sort((a, b) => rank(a[0]) - rank(b[0]))
  }, [q])
  return (
    <>
      <div className="lp-top">
        <div className="lp-search">
          <Search size={14} />
          <input className="input" type="search" name="element-search" autoComplete="off" spellCheck={false} placeholder="Search elements…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search elements" />
        </div>
      </div>
      {groups.length === 0 && <p className="empty">No elements match “{q}”.</p>}
      {groups.map(([category, names]) => (
        <section key={category} className="lp-group" aria-label={category}>
          <h3 className="section-title">{category}</h3>
          <div className="lp-grid">
            {names.map((name) => (
              <TemplateTile key={name} name={name} />
            ))}
          </div>
        </section>
      ))}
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
    <div className="lp-grid three">
      {SHAPES.map((s) => (
        <button key={s.kind} type="button" className="tile" onClick={() => attempt(() => addShapeClip(s.kind))} title={`Add ${s.label.toLowerCase()} at the playhead`}>
          <span className="face square">
            <svg className="lp-shape" viewBox="0 0 48 48" aria-hidden>
              {s.svg}
            </svg>
          </span>
          <span className="name">{s.label}</span>
        </button>
      ))}
    </div>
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
  const [preset, setPreset] = useState('bold')
  const [mode, setMode] = useState<CaptionMode>(CAPTION_PRESETS.bold.mode)
  const speech = projectState.use((p) => p.clips.some((c) => (c.type === 'video' || c.type === 'audio') && !c.muted && p.assets.find((a) => a.id === c.assetId)?.hasAudio))
  const listening = uiState.use((u) => Object.keys(u.busy).some((id) => id !== 'import'))
  const generate = (): void =>
    attempt(async () => {
      await addCaptions({ preset, mode })
      toast('Captions added')
    })
  return (
    <div className="lp-stack">
      <div className="lp-grid">
        {Object.entries(CAPTION_PRESETS).map(([id, p]) => (
          <button
            key={id}
            type="button"
            className="tile"
            aria-pressed={preset === id}
            onClick={() => {
              setPreset(id)
              setMode(p.mode)
            }}
          >
            <span className="face">
              <CaptionSample id={id} />
            </span>
            <span className="name">{p.label}</span>
          </button>
        ))}
      </div>
      <div className="field stacked">
        <label htmlFor="lp-cap-mode">Words on screen</label>
        <select id="lp-cap-mode" className="select" value={mode} onChange={(e) => setMode(e.target.value as CaptionMode)}>
          <option value="karaoke">Phrase, spoken word highlighted</option>
          <option value="phrase">Phrase</option>
          <option value="word">One word at a time</option>
        </select>
      </div>
      <button type="button" className="btn primary" disabled={!speech || listening} onClick={generate}>
        {listening && <LoaderCircle size={16} className="spin" />}
        {listening ? 'Listening…' : 'Generate captions'}
      </button>
      <p className="lp-note">{speech ? 'Speech is recognized on this computer. The first run downloads a 150 MB model.' : 'Add a clip with speech to the timeline first.'}</p>
    </div>
  )
}

// ---------- transitions ----------

function TransitionsTab(): ReactNode {
  const [side, setSide] = useState<'in' | 'out'>('in')
  const [dur, setDur] = useState(0.5)
  const current = useSelected((c) => c && ((side === 'in' ? c.animIn : c.animOut)?.type ?? 'none'))
  const [a, b = a] = usePictures()
  const apply = (type: AnimationType | null): void => attempt(() => applyAnimation(uiState.get().selection, type, side, dur))
  return (
    <div className="lp-stack">
      <div className="lp-controls">
        <div className="choice" role="group" aria-label="Where it plays">
          <button type="button" aria-pressed={side === 'in'} onClick={() => setSide('in')}>
            In
          </button>
          <button type="button" aria-pressed={side === 'out'} onClick={() => setSide('out')}>
            Out
          </button>
        </div>
        <Slider aria-label="Duration" min={0.2} max={2} step={0.1} value={dur} onChange={(e) => setDur(Number(e.target.value))} />
        <span className="lp-value num small">{dur.toFixed(1)} s</span>
      </div>
      <TargetNote>{side === 'in' && 'Between two clips that touch, it blends one into the other.'}</TargetNote>
      <div className="lp-grid">
        <button type="button" className="tile" aria-pressed={current === 'none'} onClick={() => apply(null)}>
          <span className="face muted">None</span>
          <span className="name">No {side === 'in' ? 'entrance' : 'exit'}</span>
        </button>
        {TRANSITION_TYPES.map((t) => (
          <button key={t} type="button" className={`tile lp-tr t-${t}`} aria-pressed={current === t} onClick={() => apply(t)}>
            <span className="face" aria-hidden>
              {a ? <Poster asset={a.asset} info={a.info} at={0.4} className="a" /> : <span className="a" />}
              {t === 'typewriter' ? <span className="b">Type</span> : b ? <Poster asset={b.asset} info={b.info} at={a === b ? 0.95 : 0.4} className="b" /> : <span className="b" />}
            </span>
            <span className="name">{pretty(t)}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

// ---------- effects ----------

/** Selected clips that pass `test` and are not on a locked track; says what is missing when there are none. */
function targets(test: (c: Clip) => boolean, missing: string): string[] {
  const sel = selectedClips()
  const fit = sel.filter(test).map((c) => c.id)
  if (!fit.length) toast(sel.length ? missing : 'Select a clip first')
  return editable(fit)
}
const hasPicture = (c: Clip): boolean => c.type !== 'audio'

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

function slowZoom(): void {
  const ids = targets(hasPicture, 'A zoom needs a clip with a picture')
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      const s = c.transform.scale
      ops.setKeyframes(p, id, 'scale', [
        { t: 0, v: s, ease: 'ease-in-out' },
        { t: c.duration, v: ops.round(s * 1.15) }
      ])
    }
  })
}

function shake(): void {
  const ids = targets(hasPicture, 'A shake needs a clip with a picture')
  commit((p) => {
    for (const id of ids) {
      const c = ops.getClip(p, id)
      const pts = SHAKE.filter(([t]) => t <= c.duration)
      ops.setKeyframes(p, id, 'x', pts.map(([t, dx]) => ({ t, v: ops.round(c.transform.x + dx, 4) })))
      ops.setKeyframes(p, id, 'y', pts.map(([t, , dy]) => ({ t, v: ops.round(c.transform.y + dy, 4) })))
    }
  })
}

function fadeBoth(): void {
  const ids = targets(() => true, '')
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
}

function freeze(): void {
  const t = timeState.get().t
  const [id] = targets((c) => c.type === 'video' && !c.freeze && c.start < t && ops.clipEnd(c) > t, 'Move the playhead over the selected video clip')
  if (!id) return
  let frozen = ''
  commit((p) => {
    frozen = ops.freezeFrame(p, id, t, 2).id
  })
  setUi({ selection: [frozen] })
}

const MOVES: { label: string; title: string; run: () => void }[] = [
  { label: 'Slow zoom', title: 'Zoom in by 15% over the whole clip', run: slowZoom },
  { label: 'Shake', title: 'A short shake at the start of the clip', run: shake },
  { label: 'Fade in and out', title: 'Fade picture and sound at both ends', run: fadeBoth },
  { label: 'Freeze frame', title: 'Hold the frame under the playhead for 2 seconds', run: freeze }
]

function EffectsTab(): ReactNode {
  const current = useSelected((c) => c && lookOf(c.filters))
  const [pic] = usePictures()
  const lookCss = (f: Partial<Filters>): CSSProperties => ({ filter: filterString(f, 0, 1) })
  return (
    <div className="lp-stack">
      <TargetNote />
      <section className="lp-group" aria-label="Looks">
        <h3 className="section-title">Looks</h3>
        <div className="lp-grid three">
          {Object.entries(LOOKS).map(([id, f]) => (
            <button key={id} type="button" className="tile" aria-pressed={current === id} onClick={() => attempt(() => applyLook(uiState.get().selection, id))}>
              <span className="face square">{pic ? <Poster asset={pic.asset} info={pic.info} at={0.4} style={lookCss(f)} /> : <span className="lp-scene" style={lookCss(f)} />}</span>
              <span className="name">{pretty(id)}</span>
            </button>
          ))}
        </div>
      </section>
      <section className="lp-group" aria-label="Movement">
        <h3 className="section-title">Movement</h3>
        <div className="lp-moves">
          {MOVES.map((m) => (
            <button key={m.label} type="button" className="btn" title={m.title} onClick={() => attempt(m.run)}>
              {m.label}
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}
