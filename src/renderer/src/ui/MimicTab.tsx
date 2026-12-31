// Mimic: copy the editing of a finished video into a style, put a style on your own footage, and compare the two.
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { ArrowLeft, Check, Ellipsis, Link, LoaderCircle, Pause, Play, Plus, TriangleAlert } from 'lucide-react'
import { mediaUrl } from '../../../shared/api.ts'
import { newProject } from '../../../shared/defaults.ts'
import type { Studied } from '../../../shared/measured.ts'
import { MIMIC_PRESETS, type MimicStyle } from '../../../shared/mimic.ts'
import { draftEdit, frameShots, placeEdit, replacedBy } from '../../../shared/mimic-edit.ts'
import { projectDuration } from '../../../shared/ops.ts'
import type { Asset, Project } from '../../../shared/types.ts'
import { chatState, sendChat, settingsState } from '../ai/chat.ts'
import { applyStyle, checkEdit, deleteStyle, fixMessage, footage, kitOf, learnFrom, mimicState, renameStyle, riseOf, stopChecking, stopLearning, tailorMessage, tryAgain, withFont, type LearnJob, type MimicState } from '../ai/mimic.ts'
import { fileExists } from '../engine/media-pool.ts'
import { pause } from '../engine/player.ts'
import { renderFrame } from '../engine/render.ts'
import { ask, attempt, errText, projectState, setUi, timeState, toast, uiState } from '../store.ts'
import { Dialog, IconButton, LinkForm, Slider, openMenu } from './common.tsx'
import './mimic.css'

const GONE = 'The video this style was learned from was moved or deleted. The style still works.'
const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches
const set = (patch: Partial<MimicState>): void => mimicState.set((s) => ({ ...s, ...patch }))

export default function MimicTab(): ReactNode {
  const open = mimicState.use((s) => s.open)
  const own = mimicState.use((s) => s.own)
  const compared = mimicState.use((s) => (s.comparing ? s.check?.styleId : undefined))
  const find = (id?: string | null): MimicStyle | undefined => [...own, ...MIMIC_PRESETS].find((s) => s.id === id)
  const style = find(open)
  const other = find(compared) // deleted while its comparison was rendered: nothing to show
  return (
    <>
      {style ? <StyleView key={style.id} style={style} /> : <StyleList own={own} />}
      {other && <CompareDialog style={other} onClose={() => set({ comparing: false })} />}
    </>
  )
}

// ---------- pictures of a style ----------

interface Scene {
  picture: HTMLImageElement | HTMLCanvasElement
  face: { x: number; y: number; width: number }
}

/** Somebody with headphones, until there is footage to show a style on. */
function stranger(): Scene {
  const c = document.createElement('canvas')
  c.width = 960
  c.height = 540
  const g = c.getContext('2d')!
  const wall = g.createLinearGradient(0, 0, 960, 540)
  wall.addColorStop(0, '#6a7482')
  wall.addColorStop(1, '#30353e')
  g.fillStyle = wall
  g.fillRect(0, 0, 960, 540)
  const shapes: [string, string][] = [
    ['#343a45', 'M280 540C286 410 368 374 436 360h88C592 374 674 410 680 540Z'], // hoodie
    ['#262b33', 'M424 366C440 330 520 330 536 366C520 402 440 402 424 366Z'],
    ['#a98771', 'M450 290h60v66C500 372 460 372 450 356Z'], // neck and head
    ['#c9a48a', 'M420 214C420 150 540 150 540 214C540 284 514 322 480 322C446 322 420 284 420 214Z'],
    ['#2b2624', 'M414 226C404 140 452 124 484 126C530 124 556 152 546 226C540 196 528 184 512 180C486 190 446 186 432 184C422 194 418 208 414 226Z'], // hair, brows, eyes
    ['#2b2624', 'M440 216q14 -9 28 -1v5q-14 -6 -28 1ZM492 215q14 -8 28 1v5q-14 -7 -28 -1Z'],
    ['#2b2624', 'M450 234a5 6 0 1 0 10 0a5 6 0 1 0 -10 0M501 234a5 6 0 1 0 10 0a5 6 0 1 0 -10 0'],
    ['#8d4b45', 'M462 286q18 -10 36 0q-6 18 -18 18q-12 0 -18 -18Z'],
    ['#15171b', 'M402 226C396 80 564 80 558 226h-12C552 100 408 100 414 226Z'], // headphones
    ['#15171b', 'M396 220a12 12 0 0 1 24 0v36a12 12 0 0 1 -24 0ZM540 220a12 12 0 0 1 24 0v36a12 12 0 0 1 -24 0Z']
  ]
  for (const [color, d] of shapes) {
    g.fillStyle = color
    g.fill(new Path2D(d))
  }
  return { picture: c, face: { x: 0.5, y: 0.45, width: 0.125 } }
}

const scenes = new Map<string, Scene>()
/** A frame of the footage with a face that shows well. */
async function sceneOf(a: Asset): Promise<Scene> {
  const known = scenes.get(a.path)
  if (known) return known
  let face = { t: a.duration / 3, x: 0.5, y: 0.45, width: 0.14 }
  for (const k of [1 / 3, 1 / 2, 1 / 6, 2 / 3]) {
    const { faces } = await window.api.mimicStudy(a.path, [[k * a.duration, Math.min(a.duration, k * a.duration + 0.3)]])
    const sure = faces.flatMap((l) => l.faces.filter((f) => f[3] > 0.8).map(([x, y, width]) => ({ t: l.t, x, y, width })))
    if (!sure.length) continue
    face = sure.reduce((p, q) => (q.width > p.width ? q : p))
    break
  }
  const picture = new Image()
  ;[picture.src] = await window.api.mimicFrames(a.path, [face.t], 960)
  await picture.decode()
  const scene = { picture, face }
  scenes.set(a.path, scene)
  return scene
}

const SAID: [number, string, number][] = [[0.02, 'Wait...', 1], [0.55, 'no', 1], [0.8, 'way!', 1], [1.5, 'Yes!', 2], [1.95, "Let's", 2], [2.2, 'go!', 2]]
const REST = 1.3 // second of the demo that shows words at rest and no flash

interface Demo {
  project: Project
  picture: Scene['picture']
}
/** A few seconds edited in the style by the same code that edits footage. */
async function demoOf(wanted: MimicStyle, { picture, face }: Scene): Promise<Demo> {
  const style = { ...(await withFont(wanted)), freeze: 0 }
  const asset: Asset = { id: 'demo', name: '', path: '', kind: 'video', duration: 60, width: picture.width, height: picture.height, fps: 60, hasAudio: false }
  const edit = draftEdit(style, asset.id, 60, SAID.map(([start, text]) => ({ start, end: start + 0.24, text })))
  for (const w of edit.words) w.who = SAID.findLast(([t]) => t <= w.t + 0.01)?.[2]
  const seen: Studied = { faces: [0.5, 1.5, 2.5].map((t) => ({ t, faces: [[face.x, face.y, face.width, 0.95]] })), look: style.look, detail: 1, lufs: null, voice: [] } // crisp enough: sharpening does not show in a tile
  const project = newProject()
  project.assets = [asset]
  frameShots(edit, style, { demo: asset }, { demo: seen })
  placeEdit(project, style, edit, { assets: { demo: asset }, seen: { demo: seen }, sounds: {}, rise: riseOf(style), volume: {} }, [])
  return { project, picture }
}

/** A preset, drawn by the real engine on a frame of your own footage. */
function Drawn({ style, playing }: { style: MimicStyle; playing: boolean }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const demo = useRef<Demo>(null)
  const asset = projectState.use(footage)
  const { width, height } = style.canvas
  const scale = 256 / width
  const draw = (t: number): void => {
    const g = ref.current?.getContext('2d')
    if (g && demo.current) renderFrame(g, demo.current.project, t, { scale, media: () => demo.current!.picture, projectDuration: 9 })
  }
  useEffect(() => {
    let live = true
    const show = async (scene: Scene): Promise<void> => {
      const next = await demoOf(style, scene)
      if (!live) return
      demo.current = next
      draw(REST)
    }
    void (async () => {
      if (!asset || !scenes.has(asset.path)) await show(stranger())
      if (asset && live) await show(await sceneOf(asset))
    })().catch((e) => console.warn('no preview', e))
    return () => void (live = false)
  }, [style, asset?.path])
  useEffect(() => {
    if (!playing) return draw(REST)
    const from = performance.now()
    let raf = requestAnimationFrame(function tick() {
      if (demo.current) draw(((performance.now() - from) / 1000) % projectDuration(demo.current.project))
      raf = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(raf)
  }, [playing])
  return <canvas ref={ref} className="lp-poster" width={256} height={Math.round(height * scale)} aria-hidden />
}

/** A learned style: a frame of the video it came from, and the video itself while it plays. */
function Original({ style, playing, sound }: { style: MimicStyle; playing: boolean; sound?: boolean }): ReactNode {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!playing) setReady(false)
  }, [playing])
  return (
    <>
      {style.poster && <img className="lp-poster" src={style.poster} alt="" width={style.canvas.width} height={style.canvas.height} decoding="async" draggable={false} />}
      {playing && (
        <video
          className={ready ? 'lp-poster mm-clip on' : 'lp-poster mm-clip'}
          src={mediaUrl(style.playable ?? style.source!)}
          autoPlay
          loop
          playsInline
          aria-hidden
          muted={!sound}
          onPlaying={() => setReady(true)}
          onError={() => sound && toast(GONE, 'error')}
        />
      )}
    </>
  )
}
const Screen = (o: { style: MimicStyle; playing: boolean; sound?: boolean }): ReactNode => (o.style.source ? <Original {...o} /> : <Drawn {...o} />)

// ---------- all styles ----------

let cameFrom = '' // the style that was just closed gets the focus back
let hadFocus = false // the list, when a style took its place

async function askDelete(style: MimicStyle): Promise<void> {
  if (!(await ask({ title: `Delete “${style.name}”?`, body: 'Edits you made with it stay as they are.', action: 'Delete', danger: true }))) return
  await deleteStyle(style.id)
  requestAnimationFrame(() => document.querySelector<HTMLElement>('.mm-list .tile')?.focus()) // what had the focus is gone
}
async function showVideo(path: string): Promise<void> {
  if (await fileExists(path)) window.api.showItemInFolder(path)
  else toast(GONE, 'error')
}
const styleMenu = (e: MouseEvent, style: MimicStyle): void =>
  openMenu(e, [{ label: 'Show its video in the folder', run: () => showVideo(style.source!) }, 'sep', { label: 'Delete style…', danger: true, run: () => askDelete(style) }])

const StyleTile = memo(function StyleTile({ style }: { style: MimicStyle }): ReactNode {
  const [playing, setPlaying] = useState(false)
  const used = projectState.use((p) => p.mimic?.edit.style === style.id)
  return (
    <button
      type="button"
      className="tile"
      title={style.about}
      autoFocus={style.id === cameFrom}
      onClick={() => set({ open: style.id })}
      onPointerEnter={() => setPlaying(!still())}
      onPointerLeave={() => setPlaying(false)}
      onContextMenu={style.builtin ? undefined : (e) => styleMenu(e, style)}
    >
      <span className="face mm-face">
        <Screen style={style} playing={playing} />
        {used && <span className="lp-tag">In use</span>}
      </span>
      <span className="name">{style.name}</span>
    </button>
  )
})

function Studying({ job }: { job: LearnJob }): ReactNode {
  return (
    <section className="mm-job" aria-label="Copying a style">
      <span className="mm-thumb">{job.poster ? <img src={job.poster} alt="" width={54} height={72} /> : job.error ? <TriangleAlert size={16} /> : <LoaderCircle size={16} className="spin" />}</span>
      <div className="mm-job-text">
        <strong title={job.path}>{job.name}</strong>
        {job.error ? (
          <p className="mm-error" role="alert">
            {job.error}
          </p>
        ) : (
          <>
            <p role="status">{job.status}…</p>
            <progress className="export-progress" aria-label="Progress" value={job.progress} max={1} />
          </>
        )}
        <div className="row">
          {job.error && (
            <button
              type="button"
              className="btn small"
              onClick={(e) => {
                ;(e.currentTarget.nextElementSibling as HTMLElement).focus() // this one goes away
                attempt(tryAgain)
              }}
            >
              Try again
            </button>
          )}
          <button
            type="button"
            className={job.error ? 'btn ghost small' : 'btn small'}
            onClick={(e) => {
              e.currentTarget.closest('.mm-list')?.querySelector<HTMLElement>('.btn')?.focus()
              stopLearning()
            }}
          >
            {job.error ? 'Close' : 'Stop'}
          </button>
        </div>
      </div>
    </section>
  )
}

function StyleList({ own }: { own: MimicStyle[] }): ReactNode {
  const job = mimicState.use((s) => s.job)
  const [link, setLink] = useState(false)
  const [dropping, setDropping] = useState(false)
  const studying = !!job && !job.error
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    cameFrom = ''
    const el = box.current!
    return () => void (hadFocus = el.contains(document.activeElement))
  }, [])
  const pick = async (): Promise<void> => {
    const [path] = await window.api.openMediaDialog()
    if (path) await learnFrom(path)
  }
  const drop = (e: DragEvent): void => {
    setDropping(false)
    const [file] = e.dataTransfer.files
    if (!file) return
    e.preventDefault() // the window would import it as media
    attempt(() => learnFrom(window.api.getPathForFile(file)))
  }
  return (
    <div ref={box} className={dropping ? 'mm-list dropping' : 'mm-list'} onDragOver={(e) => e.dataTransfer.types.includes('Files') && setDropping(true)} onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropping(false)} onDrop={drop}>
      <div className="lp-top">
        <div className="row">
          {/* aria-disabled: the button that was pressed keeps the focus */}
          <button type="button" className="btn grow" aria-disabled={studying} onClick={() => studying || attempt(pick)}>
            <Plus size={16} />
            Copy a video’s style
          </button>
          <IconButton icon={Link} label="Copy from a link" aria-pressed={link && !studying} aria-disabled={studying} onClick={() => studying || setLink(!link)} />
        </div>
        {link && !studying && (
          <LinkForm
            label="Link to a finished video"
            button="Copy"
            onAdd={(url) => {
              setLink(false)
              attempt(() => learnFrom(url))
            }}
          />
        )}
      </div>
      {job && <Studying job={job} />}
      {(own.length > 0 || !job) && (
        <section className="lp-group" aria-label="Your styles">
          <h2 className="section-title">Your styles</h2>
          {own.length ? (
            <div className="lp-grid">
              {own.map((s) => (
                <StyleTile key={s.id} style={s} />
              ))}
            </div>
          ) : (
            <p className="lp-dropzone">Drop a finished short here. Claude studies its cuts, zooms, captions and flashes.</p>
          )}
        </section>
      )}
      <section className="lp-group" aria-label="Presets">
        <h2 className="section-title">Presets</h2>
        <div className="lp-grid">
          {MIMIC_PRESETS.map((s) => (
            <StyleTile key={s.id} style={s} />
          ))}
        </div>
      </section>
    </div>
  )
}

// ---------- one style ----------

const CAPTIONS: Record<MimicStyle['captions']['mode'], string> = { word: 'One word at a time', build: 'Lines, word by word', phrase: 'Whole lines', none: 'None' }
const num = (v: number): string => v.toLocaleString(undefined, { maximumFractionDigits: 2 })
const span = ([a, b]: [number, number]): string => (num(a) === num(b) ? num(a) : a < 0 ? `${num(a)} to ${num(b)}` : `${num(a)}–${num(b)}`)

function StyleView({ style }: { style: MimicStyle }): ReactNode {
  const [playing, setPlaying] = useState(false)
  const head = useRef<HTMLDivElement>(null)
  const tailor = mimicState.use((s) => s.tailor)
  const asset = projectState.use(footage)
  const used = projectState.use((p) => p.mimic?.edit.style === style.id)
  const loses = projectState.use((p) => {
    const goes = replacedBy(p, [], [])
    return !!asset && p.clips.some((x) => goes(x) && x.assetId !== asset.id && !p.mimic?.clips.includes(x.id))
  })
  const rolling = timeState.use((s) => s.playing)
  const applying = mimicState.use((s) => s.applying)
  const checking = mimicState.use((s) => s.checking)
  const chatting = chatState.use((c) => c.busy)
  const agent = settingsState.use((s) => (s?.provider === 'agy' ? 'Antigravity' : 'Claude'))
  const { captions: c, flashes, canvas } = style
  const inks = c.mode === 'none' ? [] : [...new Set([c.color, ...c.colors, ...c.accents.map((a) => a.color)])].slice(0, 5)
  // the focus moves along when it was in the list, not when a study ends while somebody types elsewhere
  useLayoutEffect(() => {
    if (hadFocus) head.current!.querySelector('button')!.focus()
    hadFocus = false
  }, [])
  useEffect(() => {
    if (rolling) setPlaying(false) // one sound at a time
  }, [rolling])

  const use = async (): Promise<void> => {
    await applyStyle({ style: style.id }, true)
    if (!mimicState.get().tailor || chatState.get().busy) return toast(`${style.name} is on your video`)
    setUi({ chatOpen: true })
    await sendChat(tailorMessage(style))
  }
  const compare = async (): Promise<void> => {
    // nothing has changed since the last comparison: show it again
    if (mimicState.get().check?.project !== projectState.get())
      try {
        await checkEdit()
      } catch (e) {
        if (errText(e) === 'cancelled') return
        throw e
      }
    if (!projectState.get().mimic) return // undone in the meantime
    set({ comparing: true })
    if (uiState.get().leftTab !== 'mimic') toast('The comparison is ready in Mimic')
  }
  const back = (): void => {
    cameFrom = style.id
    set({ open: null })
  }
  return (
    <div className="mm-view">
      <div className="lp-top mm-head" ref={head}>
        <IconButton icon={ArrowLeft} label="All styles" className="small" onClick={back} />
        {style.builtin ? (
          <h2>{style.name}</h2>
        ) : (
          <>
            <input
              key={style.name}
              className="tb-name mm-name"
              name="style-name"
              aria-label="Name of the style"
              autoComplete="off"
              spellCheck={false}
              maxLength={60}
              defaultValue={style.name}
              onBlur={(e) => {
                e.target.value = e.target.value.trim() || style.name
                attempt(() => renameStyle(style.id, e.target.value))
              }}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
            />
            <IconButton icon={Ellipsis} label="More" className="small" aria-haspopup="menu" onClick={(e) => styleMenu(e, style)} />
          </>
        )}
      </div>

      <div className="mm-about">
        <button type="button" className="mm-screen" style={{ aspectRatio: `${canvas.width} / ${canvas.height}`, width: canvas.width > canvas.height ? '100%' : undefined }} aria-label={playing ? 'Stop' : `Play ${style.source ? 'the original' : 'a sample'}`} onClick={() => (pause(), setPlaying(!playing))}>
          <Screen style={style} playing={playing} sound />
          {!playing && (
            <span className="mm-play">
              <Play size={16} fill="currentColor" />
            </span>
          )}
        </button>
        <dl className="mm-facts">
          <dt>Length</dt>
          <dd>{span(style.length)}&nbsp;s</dd>
          <dt>Cut or zoom</dt>
          <dd>every {num(style.cuts.every)}&nbsp;s</dd>
          <dt>Captions</dt>
          <dd>{CAPTIONS[c.mode]}</dd>
          {inks.length > 0 && (
            <>
              <dt>Colors</dt>
              <dd className="mm-dots">
                {inks.map((color) => (
                  <i key={color} style={{ background: color }} title={color} />
                ))}
                <span className="sr-only">{inks.join(', ')}</span>
              </dd>
            </>
          )}
          <dt>Flashes</dt>
          <dd className="mm-dots">
            {flashes.map((f) => (
              <i key={f.name} style={{ background: f.color }} title={f.words.length ? `${f.name}: ${f.words.slice(0, 6).join(', ').toLowerCase()}` : f.name} />
            ))}
            <span className={flashes.length ? 'sr-only' : ''}>{flashes.map((f) => f.name).join(', ') || 'None'}</span>
          </dd>
        </dl>
      </div>
      <p className="lp-note">{style.about}</p>

      <div className="mm-use">
        <label className="mm-check">
          <input type="checkbox" name="tailor" checked={tailor && !chatting} disabled={chatting} onChange={(e) => set({ tailor: e.target.checked })} />
          <span>
            Let {agent} tailor it
            <small>{chatting ? 'The chat is busy, so you get the quick draft.' : 'Best moment, framing, words and flashes, in the chat'}</small>
          </span>
        </label>
        <p className="lp-note">{!asset ? 'Put the video you want to edit on the timeline first.' : `Cuts ${asset.name} into a new edit${loses ? ', which replaces the main track and all captions' : ''}. Ctrl+Z undoes it.`}</p>
        <button type="button" className="btn primary" aria-disabled={!asset || applying !== null} onClick={() => asset && applying === null && attempt(use)}>
          {applying !== null && <LoaderCircle size={16} className="spin" />}
          {applying !== null ? `${applying}…` : 'Use style'}
        </button>
        <p role="status" className="sr-only">
          {applying?.replace(/ \d+%$/, '')}
        </p>
        {checking !== null && (
          <div className="row num">
            <progress className="export-progress" aria-label="Comparing" value={checking} max={1} />
            {Math.floor(checking * 100)}%
          </div>
        )}
        {/* one button starts and stops, so it keeps the focus; the second click of a double click does not stop it */}
        {(used || checking !== null) && (
          <button type="button" className="btn" aria-disabled={applying !== null} onClick={(e) => (applying !== null ? undefined : checking === null ? attempt(compare) : e.detail < 2 && stopChecking())}>
            {checking === null ? 'Compare with the style' : 'Stop comparing'}
          </button>
        )}
      </div>
    </div>
  )
}

// ---------- side by side ----------

const clock = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}.${Math.floor((t % 1) * 10)}`

/** Plays both videos together. */
function Transport({ videos }: { videos: () => HTMLVideoElement[] }): ReactNode {
  const [playing, setPlaying] = useState(false)
  const [t, setT] = useState(0)
  const end = Math.max(0.1, ...videos().map((v) => v.duration || 0))
  const seek = (to: number): void => {
    setT(to)
    for (const v of videos()) v.currentTime = Math.min(to, v.duration || 0)
  }
  useEffect(() => {
    if (!playing) return
    const all = videos()
    if (all.every((v) => v.currentTime >= v.duration - 0.05)) seek(0)
    for (const v of all) if (v.currentTime < v.duration - 0.05) void v.play().catch(() => undefined)
    let raf = requestAnimationFrame(function tick() {
      setT(Math.max(...all.map((v) => v.currentTime)))
      if (all.every((v) => v.ended)) return setPlaying(false)
      raf = requestAnimationFrame(tick)
    })
    return () => {
      cancelAnimationFrame(raf)
      for (const v of all) v.pause()
    }
  }, [playing])
  return (
    <div className="mm-transport">
      <IconButton icon={playing ? Pause : Play} label={playing ? 'Pause both' : 'Play both'} className="small" onClick={() => setPlaying(!playing)} />
      <Slider aria-label="Time" min={0} max={end} step={1 / 60} value={Math.min(t, end)} onChange={(e) => (setPlaying(false), seek(Number(e.target.value)))} />
      <span className="num small">{clock(t)}</span>
    </div>
  )
}

function CompareDialog({ style, onClose }: { style: MimicStyle; onClose: () => void }): ReactNode {
  const check = mimicState.use((s) => s.check)!
  const [reference, setReference] = useState(style.playable ?? style.source)
  const [hear, setHear] = useState<'style' | 'yours'>('yours')
  const [, setLoaded] = useState(0) // the slider learns the length when the videos have loaded
  const box = useRef<HTMLDivElement>(null)
  const chatting = chatState.use((c) => c.busy)
  const agent = settingsState.use((s) => (s?.provider === 'agy' ? 'Antigravity' : 'Claude'))
  useEffect(pause, []) // one sound at a time
  useEffect(() => {
    if (!style.source) kitOf(style.id).then((k) => k.example && setReference(k.example), () => undefined)
  }, [style])
  const off = check.rows.filter((r) => !r.ok).length
  const video = (who: 'style' | 'yours', src: string, label: string): ReactNode => (
    <figure style={{ '--ratio': style.canvas.width / style.canvas.height } as CSSProperties}>
      <figcaption>{label}</figcaption>
      <video src={src} muted={hear !== who} preload="auto" playsInline onLoadedMetadata={() => setLoaded((n) => n + 1)} onError={() => who === 'style' && setReference(undefined)} />
    </figure>
  )
  return (
    <Dialog
      className="mm-compare"
      title={off ? `${check.rows.length - off} of ${check.rows.length} numbers match ${style.name}` : `Matches ${style.name}`}
      onClose={onClose}
      footer={
        off > 0 && (
          <>
            {chatting && <p className="lp-note">The chat is busy.</p>}
            <button
              type="button"
              className="btn primary"
              disabled={chatting}
              onClick={() => {
                onClose()
                setUi({ chatOpen: true })
                void sendChat(fixMessage(style))
              }}
            >
              Let {agent} fix it
            </button>
          </>
        )
      }
    >
      <div className="mm-sides">
        <div className="mm-watch">
          <div className="mm-videos" ref={box}>
            {reference && video('style', mediaUrl(reference), style.name)}
            {video('yours', `${mediaUrl(check.file)}?v=${check.at}`, 'Your edit')}
          </div>
          <Transport videos={() => [...(box.current?.querySelectorAll('video') ?? [])]} />
          {reference && (
            <div className="choice" role="group" aria-label="Sound">
              <button type="button" aria-pressed={hear === 'style'} onClick={() => setHear('style')}>
                Hear the style
              </button>
              <button type="button" aria-pressed={hear === 'yours'} onClick={() => setHear('yours')}>
                Hear your edit
              </button>
            </div>
          )}
        </div>
        <table className="mm-table num">
          <thead>
            <tr>
              <th scope="col">Measured</th>
              <th scope="col">Style</th>
              <th scope="col">Yours</th>
              <th scope="col">
                <span className="sr-only">Match</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {check.rows.map((r) => (
              <tr key={r.name} className={r.ok ? undefined : 'off'}>
                <th scope="row">
                  {r.name}
                  {r.unit && <small> {r.unit}</small>}
                </th>
                <td>{span(r.want)}</td>
                <td>{r.got === null ? 'none' : num(r.got)}</td>
                <td>
                  {r.ok ? <Check size={14} aria-hidden /> : <TriangleAlert size={14} aria-hidden />}
                  <span className="sr-only">{r.ok ? 'in range' : 'out of range'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Dialog>
  )
}
