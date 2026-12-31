// AI side panel: chat with Claude Code or Antigravity, which edit the project through the MCP tools.
import { memo, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type ReactNode } from 'react'
import { ArrowUp, Check, ChevronRight, LoaderCircle, SquarePen, Square, X } from 'lucide-react'
import type { AgentChoice, AgentProvider, AppInfo } from '../../../shared/types.ts'
import { answerPermission, chatState, draftState, installChatEvents, loadSettings, newChat, sendChat, settingsState, stopChat, updateSettings, type ChatItem } from '../ai/chat.ts'
import { importSources } from '../actions.ts'
import { attempt, errText, projectState, setUi, toast } from '../store.ts'
import { Dialog, IconButton, openMenu } from './common.tsx'
import './chat.css'

const PROMPTS = [
  ['Cut pauses', 'Remove the silent pauses from my talking clips.'],
  ['Captions', 'Add bold animated captions to the speech.'],
  ['Hook title', 'Add a short, punchy hook title at the start that fits this video.'],
  ['Make it punchy', 'Make this video more engaging: tighten the pauses, add captions, a hook title and a few zoom punch-ins on key moments.'],
  ['Color grade', 'Give the footage a cinematic color grade.'],
  ['Duck music', 'Lower the music whenever someone is speaking.'],
  ['Review edit', 'Look through my edit with snapshots and tell me the 3 most useful improvements.']
]
const CLAUDE_MODELS = [
  { value: 'opus', name: 'Opus' },
  { value: 'sonnet', name: 'Sonnet' },
  { value: 'haiku', name: 'Haiku' }
]
const EFFORTS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra high' },
  { value: 'max', name: 'Max' }
]

function ChoiceSelect({ value, label, none, choices, disabled, onChange }: { value: string; label: string; none: string; choices: AgentChoice[]; disabled: boolean; onChange: (v: string) => void }): ReactNode {
  // keep a saved value visible even when it is not in the list
  const all = value && !choices.some((c) => c.value === value) ? [...choices, { value, name: value }] : choices
  return (
    <select className="chat-pick" aria-label={label} title={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {all.map((c) => (
        <option key={c.value} value={c.value}>
          {c.name}
        </option>
      ))}
    </select>
  )
}

const readDataUrl = (f: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(f)
  })

/** Import pasted images/videos into the project; returns a note naming each new asset for the AI. */
async function importPasted(files: File[]): Promise<string> {
  const paths: string[] = []
  for (const f of files) {
    // files copied in Explorer have a path; screenshots and browser images only have bytes
    const path = window.api.getPathForFile(f)
    paths.push(path || (await window.api.writeMediaFile(f.name && f.name !== 'image.png' ? f.name : `pasted-${Date.now()}.${f.type.split('/')[1] || 'png'}`, await readDataUrl(f))))
  }
  const { ids } = await importSources(paths)
  const assets = projectState.get().assets
  return ids
    .map((id) => assets.find((a) => a.id === id))
    .filter((a) => !!a)
    .map((a) => `[Pasted ${a.kind} "${a.name}", asset id ${a.id}]`)
    .join('\n')
}

// ---------- messages ----------

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(m[0].startsWith('**') ? <strong key={m.index}>{m[0].slice(2, -2)}</strong> : <code key={m.index}>{m[0].slice(1, -1)}</code>)
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const LIST = /^\s*(?:[-*•]|(\d+)\.)\s+/
/** Just enough markdown for chat replies: paragraphs, lists, bold, inline code. */
function Markdown({ text }: { text: string }): ReactNode {
  const blocks: { tag: 'p' | 'ul' | 'ol'; start?: number; lines: string[] }[] = []
  let gap = true
  for (const line of text.trim().split('\n')) {
    if (!line.trim()) {
      gap = true
      continue
    }
    const m = LIST.exec(line)
    const tag = !m ? 'p' : m[1] ? 'ol' : 'ul'
    const body = line.slice(m?.[0].length ?? 0).replace(/^#+\s+/, '')
    const last = blocks.at(-1)
    // a blank line starts a new paragraph, but list items may have one between them
    if (last?.tag === tag && (tag !== 'p' || !gap)) last.lines.push(body)
    else blocks.push({ tag, start: m?.[1] ? Number(m[1]) : undefined, lines: [body] })
    gap = false
  }
  return blocks.map(({ tag: Tag, start, lines }, i) =>
    Tag === 'p' ? (
      <p key={i}>{inline(lines.join('\n'))}</p>
    ) : (
      <Tag key={i} start={start}>
        {lines.map((l, j) => (
          <li key={j}>{inline(l)}</li>
        ))}
      </Tag>
    )
  )
}

/** remove_silences -> Remove silences */
const words = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' ')

function ToolStep({ item }: { item: Extract<ChatItem, { kind: 'tool' }> }): ReactNode {
  const [zoom, setZoom] = useState(false)
  const first = item.output?.split('\n')[0].slice(0, 100) ?? ''
  const Icon = item.status === 'running' ? LoaderCircle : item.status === 'done' ? Check : X
  return (
    <div className={`chat-step ${item.status}`}>
      <details>
        <summary>
          <Icon size={14} className={item.status === 'running' ? 'spin' : undefined} aria-label={{ running: 'Running', done: 'Done', error: 'Failed' }[item.status]} />
          <span>{words(item.name)}</span>
          {/* most results are data for the AI; only show text a person can read */}
          <span className="chat-step-note">{/^[[{]/.test(first) ? '' : first}</span>
          <ChevronRight size={14} className="chat-more" />
        </summary>
        <pre className="snippet">
          {item.input !== undefined && `${JSON.stringify(item.input, null, 1)}\n\n`}
          {item.output}
        </pre>
      </details>
      {item.image && (
        <button type="button" className="chat-snap" title="Show larger" onClick={() => setZoom(true)}>
          <img src={item.image} alt="Frames the AI looked at" />
        </button>
      )}
      {zoom && (
        <Dialog className="picture" title="Frames the AI looked at" onClose={() => setZoom(false)}>
          <img src={item.image} alt="" />
        </Dialog>
      )}
    </div>
  )
}

const Item = memo(function Item({ item }: { item: ChatItem }): ReactNode {
  switch (item.kind) {
    case 'user':
      return <div className="chat-msg user">{item.text}</div>
    case 'assistant':
      return (
        <div className="chat-msg">
          <Markdown text={item.text} />
        </div>
      )
    case 'thought':
      return (
        <details className="chat-step">
          <summary>
            Thinking <ChevronRight size={14} className="chat-more" />
          </summary>
          <div className="chat-thought">{item.text.trim()}</div>
        </details>
      )
    case 'tool':
      return <ToolStep item={item} />
    case 'error':
      return <div className="error-box">{item.text}</div>
    case 'permission': {
      const main = item.options.find((o) => o.kind?.startsWith('allow'))
      return (
        <div className="chat-ask">
          <div>
            Allow <b>{item.title}</b>?
          </div>
          {item.answer ? (
            <div className="muted small">{item.answer}</div>
          ) : (
            <div className="row">
              {item.options.map((o) => (
                <button key={o.id} type="button" className={`btn small${o === main ? ' primary' : ''}`} onClick={() => answerPermission(item.requestId, o.id, o.name)}>
                  {o.name}
                </button>
              ))}
              <button type="button" className="btn small ghost" onClick={() => answerPermission(item.requestId, null, 'Cancelled')}>
                Cancel
              </button>
            </div>
          )}
        </div>
      )
    }
  }
})

function Welcome({ missing }: { missing: string }): ReactNode {
  return (
    <div className="chat-welcome">
      {missing ? (
        <div className="error-box">
          {missing}
          <button type="button" className="btn small" onClick={() => setUi({ showSettings: true })}>
            Open settings
          </button>
        </div>
      ) : (
        <p>Say what to change and watch it happen on the timeline. Ctrl+Z undoes any edit.</p>
      )}
      <ul>
        {PROMPTS.map(([label, prompt]) => (
          <li key={label}>
            <button type="button" disabled={!!missing} onClick={() => void sendChat(prompt)}>
              {prompt}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Messages({ missing }: { missing: string }): ReactNode {
  const { items, busy, status } = chatState.use()
  const ref = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const top = useRef(0)
  // follow the conversation, unless the user scrolled up to read
  const follow = (): void => {
    if (atEnd.current) ref.current!.scrollTop = ref.current!.scrollHeight
  }
  useLayoutEffect(() => {
    if (!items.length) return
    if (items.at(-1)?.kind === 'user') atEnd.current = true
    follow()
  }, [items, status])
  return (
    <div
      ref={ref}
      className="chat-list"
      role="log"
      aria-label="Conversation"
      aria-busy={busy}
      onScroll={(e) => {
        const el = e.currentTarget
        const end = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        // further from the end without going up: a picture got its height, and its load event is still to come
        if (end || el.scrollTop < top.current) atEnd.current = end
        top.current = el.scrollTop
      }}
      onLoadCapture={follow} // pictures get their height when they load
    >
      {items.length === 0 && <Welcome missing={missing} />}
      {items.map((it, i) => (
        <Item key={i} item={it} />
      ))}
      {busy && (
        <div className="chat-status">
          <LoaderCircle size={14} className="spin" /> {status || 'Working…'}
        </div>
      )}
    </div>
  )
}

// ---------- composer ----------

function paste(e: ClipboardEvent): void {
  const files = [...e.clipboardData.files].filter((f) => /^(image|video)\//.test(f.type))
  if (!files.length) return // plain text paste
  e.preventDefault()
  draftState.set((d) => ({ ...d, pasting: d.pasting + 1 }))
  importPasted(files)
    .then((note) => note && draftState.set((d) => ({ ...d, text: d.text.trim() ? `${d.text.trimEnd()}\n${note}\n` : `${note}\n` })))
    .catch((err) => toast(`Paste failed: ${errText(err)}`, 'error'))
    .finally(() => draftState.set((d) => ({ ...d, pasting: d.pasting - 1 })))
}

function Composer(): ReactNode {
  const { text, pasting } = draftState.use()
  const busy = chatState.use((c) => c.busy)
  const empty = chatState.use((c) => c.items.length === 0)
  const settings = settingsState.use()
  const ready = !!text.trim() && !pasting && !busy
  const submit = (): void => {
    if (!ready) return
    void sendChat(text)
    draftState.set((d) => ({ ...d, text: '' }))
  }
  return (
    <div className="chat-composer">
      <textarea
        aria-label="Message"
        value={text}
        placeholder={pasting ? 'Importing pasted media…' : 'Describe an edit, or paste an image or video…'}
        onChange={(e) => {
          const v = e.target.value
          draftState.set((d) => ({ ...d, text: v }))
        }}
        onPaste={paste}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.currentTarget.blur()
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
          e.preventDefault()
          submit()
        }}
      />
      <div className="row">
        {settings?.provider === 'agy' ? (
          <>
            <ChoiceSelect label="Model" none="Default model" value={settings.agyModel} choices={settings.agyModels} disabled={busy} onChange={(v) => attempt(() => updateSettings({ agyModel: v }))} />
            <ChoiceSelect label="Thinking" none="Auto thinking" value={settings.agyEffort} choices={settings.agyEfforts} disabled={busy} onChange={(v) => attempt(() => updateSettings({ agyEffort: v }))} />
          </>
        ) : (
          <>
            <ChoiceSelect label="Model" none="Default model" value={settings?.claudeModel ?? ''} choices={CLAUDE_MODELS} disabled={busy} onChange={(v) => attempt(() => updateSettings({ claudeModel: v }))} />
            <ChoiceSelect label="Effort" none="Auto effort" value={settings?.claudeEffort ?? ''} choices={EFFORTS} disabled={busy} onChange={(v) => attempt(() => updateSettings({ claudeEffort: v }))} />
          </>
        )}
        <div className="grow" />
        {!empty && (
          <button
            type="button"
            className="btn ghost small"
            aria-haspopup="menu"
            disabled={busy}
            onClick={(e) => openMenu(e, PROMPTS.map(([label, prompt]) => ({ label, title: prompt, run: () => sendChat(prompt) })))}
          >
            Prompts
          </button>
        )}
        {busy ? (
          <button type="button" className="btn small icon" aria-label="Stop" title="Stop" onClick={() => attempt(stopChat)}>
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button type="button" className="btn primary small icon" aria-label="Send" title="Send (Enter)" disabled={!ready} onClick={submit}>
            <ArrowUp size={16} strokeWidth={2.25} />
          </button>
        )}
      </div>
    </div>
  )
}

export default function ChatPanel(): ReactNode {
  const settings = settingsState.use()
  const busy = chatState.use((c) => c.busy)
  const cost = chatState.use((c) => c.costUsd)
  const empty = chatState.use((c) => c.items.length === 0)
  const [info, setInfo] = useState<AppInfo | null>(null)
  useEffect(() => {
    installChatEvents()
    attempt(loadSettings)
  }, [])
  useEffect(() => {
    attempt(() => window.api.getAppInfo().then(setInfo))
  }, [settings?.claudePath, settings?.agyPath])

  const provider = settings?.provider ?? 'claude'
  const found = info && (provider === 'claude' ? info.claudeFound : info.agyFound)
  const missing = info && !found ? `${provider === 'claude' ? 'Claude Code (claude)' : 'Antigravity CLI (agy)'} was not found. Install it and sign in, or set its path in Settings.` : ''
  // start agy so it reports its models and the chosen model's thinking levels for the pickers
  const agyModel = provider === 'agy' && found ? (settings?.agyModel ?? null) : null
  useEffect(() => {
    if (agyModel !== null) attempt(window.api.agentWarm)
  }, [agyModel])
  return (
    <div className="panel chat">
      <header className="chat-head">
        <select className="chat-pick" aria-label="AI agent" title="AI agent" value={provider} disabled={busy} onChange={(e) => attempt(() => updateSettings({ provider: e.target.value as AgentProvider }))}>
          <option value="claude">Claude Code</option>
          <option value="agy">Antigravity</option>
        </select>
        <div className="grow" />
        {cost > 0 && (
          <span className="muted small num" title="Estimated API cost of this chat">
            ${cost.toFixed(2)}
          </span>
        )}
        <IconButton icon={SquarePen} label="New chat" className="small" disabled={empty && !busy} onClick={() => attempt(newChat)} />
      </header>
      <Messages missing={missing} />
      <Composer />
    </div>
  )
}
