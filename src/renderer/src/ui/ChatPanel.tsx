// AI side panel: chat with Claude Code or Antigravity, which edit the project through the MCP tools.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AudioLines, Brain, Captions, Check, ChevronDown, ChevronRight, Eye, LoaderCircle, Palette, Plus, Scissors, Send, Sparkles, Square, Type, X, Zap } from 'lucide-react'
import type { AgentChoice, AgentProvider, AppInfo } from '../../../shared/types.ts'
import { answerPermission, chatState, installChatEvents, loadSettings, newChat, sendChat, settingsState, stopChat, updateSettings, type ChatItem } from '../ai/chat.ts'
import { setUi } from '../store.ts'
import { startResize } from './resize.ts'
import './chat.css'

const QUICK = [
  { icon: Scissors, label: 'Cut pauses', prompt: 'Remove the silent pauses from my talking clips.' },
  { icon: Captions, label: 'Captions', prompt: 'Add bold animated captions to the speech.' },
  { icon: Type, label: 'Hook title', prompt: 'Add a short, punchy hook title at the start that fits this video.' },
  { icon: Zap, label: 'Make it punchy', prompt: 'Make this video more engaging: tighten the pauses, add captions, a hook title and a few zoom punch-ins on key moments.' },
  { icon: Palette, label: 'Color grade', prompt: 'Give the footage a cinematic color grade.' },
  { icon: AudioLines, label: 'Duck music', prompt: 'Lower the music whenever someone is speaking.' },
  { icon: Eye, label: 'Review edit', prompt: 'Look through my edit with snapshots and tell me the 3 most useful improvements.' }
]
const CLAUDE_MODELS = [
  ['', 'Default model'],
  ['opus', 'Opus'],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku']
]
const EFFORTS = [
  ['', 'Auto effort'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max']
]

// shortcut: guesses until agy reports its real choices on the first session start (then saved in settings)
const AGY_MODELS: AgentChoice[] = ['Gemini 3 Pro', 'Gemini 3 Flash', 'Claude Sonnet 4.5', 'Claude Opus 4.5', 'GPT-OSS 120B'].map((n) => ({ value: n, name: n }))
const AGY_EFFORTS: AgentChoice[] = ['low', 'medium', 'high'].map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1) }))

function ChoiceSelect({ value, label, choices, disabled, onChange }: { value: string; label: string; choices: AgentChoice[]; disabled: boolean; onChange: (v: string) => void }): ReactNode {
  // keep a saved value visible even when it is not in the list
  const all = value && !choices.some((c) => c.value === value) ? [...choices, { value, name: value }] : choices
  return (
    <select className="select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{label}</option>
      {all.map((c) => (
        <option key={c.value} value={c.value}>
          {c.name}
        </option>
      ))}
    </select>
  )
}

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

/** Just enough markdown for chat replies: paragraphs, lists, bold, inline code. */
function Markdown({ text }: { text: string }): ReactNode {
  const list = /^\s*([-*•]|\d+\.)\s+/
  return (
    <>
      {text
        .trim()
        .split(/\n{2,}/)
        .map((block, i) => {
          const lines = block.split('\n').map((l) => l.replace(/^#+\s*/, ''))
          if (lines.every((l) => list.test(l)))
            return (
              <ul key={i}>
                {lines.map((l, j) => (
                  <li key={j}>{inline(l.replace(list, ''))}</li>
                ))}
              </ul>
            )
          return (
            <p key={i}>
              {lines.map((l, j) => (
                <span key={j}>
                  {j > 0 && <br />}
                  {inline(l)}
                </span>
              ))}
            </p>
          )
        })}
    </>
  )
}

function ToolChip({ item }: { item: Extract<ChatItem, { kind: 'tool' }> }): ReactNode {
  const [open, setOpen] = useState(false)
  const [zoom, setZoom] = useState(false)
  const summary = item.output?.split('\n')[0].slice(0, 80) ?? ''
  return (
    <div className={`chat-tool ${item.status}`}>
      <button className="chat-tool-head" onClick={() => setOpen(!open)}>
        {item.status === 'running' ? <LoaderCircle size={13} className="spin" /> : item.status === 'done' ? <Check size={13} /> : <X size={13} />}
        <span className="mono chat-tool-name">{item.name}</span>
        <span className="chat-tool-summary">{summary}</span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {item.image && <img className="chat-snap" src={item.image} alt="Snapshot the AI looked at" onClick={() => setZoom(true)} />}
      {open && (
        <pre className="chat-tool-body">
          {item.input !== undefined ? `→ ${JSON.stringify(item.input, null, 1)}\n` : ''}
          {item.output ? `← ${item.output}` : ''}
        </pre>
      )}
      {zoom && item.image && (
        <div className="modal-backdrop" onClick={() => setZoom(false)}>
          <img className="chat-snap-full" src={item.image} alt="Snapshot" />
        </div>
      )}
    </div>
  )
}

function Thought({ text }: { text: string }): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <div className="chat-thought">
      <button onClick={() => setOpen(!open)}>
        <Brain size={13} /> Thinking {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <div className="chat-thought-body">{text}</div>}
    </div>
  )
}

function Item({ item }: { item: ChatItem }): ReactNode {
  switch (item.kind) {
    case 'user':
      return <div className="chat-msg user">{item.text}</div>
    case 'assistant':
      return (
        <div className="chat-msg assistant">
          <Markdown text={item.text} />
        </div>
      )
    case 'thought':
      return <Thought text={item.text} />
    case 'tool':
      return <ToolChip item={item} />
    case 'error':
      return <div className="chat-error">{item.text}</div>
    case 'permission':
      return (
        <div className="chat-permission">
          <div>
            Allow <b>{item.title}</b>?
          </div>
          {item.answer ? (
            <div className="muted small">{item.answer}</div>
          ) : (
            <div className="row">
              {item.options.map((o) => (
                <button key={o.id} className={`btn small ${o.kind?.startsWith('allow') ? 'primary' : ''}`} onClick={() => answerPermission(item.requestId, o.id, o.name)}>
                  {o.name}
                </button>
              ))}
              <button className="btn small ghost" onClick={() => answerPermission(item.requestId, null, 'Cancelled')}>
                Cancel
              </button>
            </div>
          )}
        </div>
      )
  }
}

function Welcome({ info, provider }: { info: AppInfo | null; provider: AgentProvider }): ReactNode {
  const missing = info && (provider === 'claude' ? !info.claudeFound : !info.agyFound)
  return (
    <div className="chat-welcome">
      <Sparkles size={22} />
      <p>Ask for edits in plain words. The AI reads your timeline and transcript, looks at frames, and edits live. Ctrl+Z undoes anything.</p>
      <p className="muted small">Try: “cut the ums and long pauses”, “add a lower third for Sam, Product Lead at 0:05”, “make a 9:16 version with captions”.</p>
      {missing && (
        <p className="chat-error">
          {provider === 'claude' ? 'Claude Code (claude) was not found. Install it and sign in, or set its path in Settings.' : 'Antigravity CLI (agy) was not found. Install it, or set its path in Settings.'}
        </p>
      )}
    </div>
  )
}

export default function ChatPanel(): ReactNode {
  const chat = chatState.use()
  const settings = settingsState.use()
  const [text, setText] = useState('')
  const [info, setInfo] = useState<AppInfo | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    installChatEvents()
    void loadSettings()
    void window.api.getAppInfo().then(setInfo)
  }, [])
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [chat.items, chat.status])

  const provider = settings?.provider ?? 'claude'
  const submit = (): void => {
    if (!text.trim() || chat.busy) return
    void sendChat(text)
    setText('')
  }
  return (
    <aside className="chat-area chat">
      <div className="chat-resizer" onPointerDown={(e) => startResize(e, '--chat-w', 300, 720)} />
      <header className="chat-head">
        <Sparkles size={16} className="chat-logo" />
        <b>AI editor</b>
        <div className="grow" />
        <button className="btn ghost icon small" title="New chat" onClick={() => void newChat()}>
          <Plus size={15} />
        </button>
        <button className="btn ghost icon small" title="Hide chat" onClick={() => setUi({ chatOpen: false })}>
          <X size={15} />
        </button>
      </header>
      <div className="chat-config">
        <select className="select" value={provider} disabled={chat.busy} onChange={(e) => void updateSettings({ provider: e.target.value as AgentProvider })}>
          <option value="claude">Claude Code</option>
          <option value="agy">Antigravity (agy)</option>
        </select>
        {provider === 'claude' ? (
          <>
            <select className="select" value={settings?.claudeModel ?? ''} disabled={chat.busy} onChange={(e) => void updateSettings({ claudeModel: e.target.value })}>
              {[...CLAUDE_MODELS, ...(settings && !CLAUDE_MODELS.some(([v]) => v === settings.claudeModel) ? [[settings.claudeModel, settings.claudeModel]] : [])].map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <select className="select" value={settings?.claudeEffort ?? ''} disabled={chat.busy} onChange={(e) => void updateSettings({ claudeEffort: e.target.value })}>
              {EFFORTS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </>
        ) : (
          <>
            <ChoiceSelect value={settings?.agyModel ?? ''} label="Default model" choices={settings?.agyModels.length ? settings.agyModels : AGY_MODELS} disabled={chat.busy} onChange={(v) => void updateSettings({ agyModel: v })} />
            <ChoiceSelect value={settings?.agyEffort ?? ''} label="Auto thinking" choices={settings?.agyEfforts.length ? settings.agyEfforts : AGY_EFFORTS} disabled={chat.busy} onChange={(v) => void updateSettings({ agyEffort: v })} />
          </>
        )}
      </div>
      <div className="chat-list" ref={listRef}>
        {chat.items.length === 0 && <Welcome info={info} provider={provider} />}
        {chat.items.map((it, i) => (
          <Item key={i} item={it} />
        ))}
        {chat.busy && (
          <div className="chat-status">
            <LoaderCircle size={13} className="spin" /> {chat.status || 'Working…'}
          </div>
        )}
      </div>
      <div className="chat-quick">
        {QUICK.map((q) => (
          <button key={q.label} className="chip" disabled={chat.busy} onClick={() => void sendChat(q.prompt)} title={q.prompt}>
            <q.icon size={13} /> {q.label}
          </button>
        ))}
      </div>
      <div className="chat-input">
        <textarea
          className="input"
          value={text}
          rows={3}
          placeholder="Ask the AI to edit… (Enter to send, Shift+Enter for a new line)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {chat.busy ? (
          <button className="btn danger icon" title="Stop" onClick={() => void stopChat()}>
            <Square size={14} />
          </button>
        ) : (
          <button className="btn primary icon" title="Send" disabled={!text.trim()} onClick={submit}>
            <Send size={14} />
          </button>
        )}
      </div>
      {chat.costUsd > 0 && <div className="chat-cost muted small">Session cost ${chat.costUsd.toFixed(3)}</div>}
    </aside>
  )
}
