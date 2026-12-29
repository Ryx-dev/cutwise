// Chat transcript state for the AI side panel, fed by agent events from the main process.
import type { AgentEvent, Settings } from '../../../shared/types.ts'
import { projectDuration } from '../../../shared/ops.ts'
import { errText, projectState, slice, timeState, uiState } from '../store.ts'

export type ChatItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; name: string; status: 'running' | 'done' | 'error'; input?: unknown; output?: string; image?: string }
  | { kind: 'permission'; requestId: string; title: string; options: { id: string; name: string; kind?: string }[]; answer?: string }
  | { kind: 'error'; text: string }

export interface ChatState {
  items: ChatItem[]
  busy: boolean
  status: string
  costUsd: number
}

export const chatState = slice<ChatState>({ items: [], busy: false, status: '', costUsd: 0 })
/** The message being written; kept here so it survives closing the panel. `pasting` counts pasted files still being imported. */
export const draftState = slice({ text: '', pasting: 0 })

const STATUS_TEXT: Record<string, string> = { starting: 'Starting agent…', ready: 'Connected', busy: 'Working…', idle: '', error: 'Error', stopped: '' }

function apply(e: AgentEvent): void {
  if (e.kind === 'options') {
    // remember what agy offers so the pickers are filled next time too
    const s = settingsState.get()
    const has = (list: { value: string }[], v = ''): boolean => !v || !list.length || list.some((c) => c.value === v)
    // drop a saved pick agy no longer offers
    void updateSettings({ agyModels: e.models, agyEfforts: e.efforts, ...(has(e.models, s?.agyModel) ? {} : { agyModel: '' }), ...(has(e.efforts, s?.agyEffort) ? {} : { agyEffort: '' }) })
    return
  }
  chatState.set((s) => {
    const items = [...s.items]
    const last = items[items.length - 1]
    switch (e.kind) {
      case 'text':
        if (last?.kind === 'assistant') items[items.length - 1] = { ...last, text: last.text + e.delta }
        else items.push({ kind: 'assistant', text: e.delta })
        return { ...s, items, status: 'Writing…' }
      case 'thought':
        if (last?.kind === 'thought') items[items.length - 1] = { ...last, text: last.text + e.delta }
        else items.push({ kind: 'thought', text: e.delta })
        return { ...s, items, status: 'Thinking…' }
      case 'tool': {
        const i = items.findIndex((x) => x.kind === 'tool' && x.id === e.id)
        const prev = i >= 0 ? (items[i] as Extract<ChatItem, { kind: 'tool' }>) : null
        const next: ChatItem = { kind: 'tool', id: e.id, name: e.name || prev?.name || 'tool', status: e.status, input: e.input ?? prev?.input, output: e.output ?? prev?.output, image: e.image ?? prev?.image }
        if (i >= 0) items[i] = next
        else items.push(next)
        return { ...s, items, status: 'Working…' }
      }
      case 'permission':
        items.push({ kind: 'permission', requestId: e.requestId, title: e.title, options: e.options })
        return { ...s, items, status: 'Waiting for your approval' }
      case 'error':
        // starting the agent is retried whenever the panel opens; do not repeat what is already there
        if (last?.kind === 'error' && last.text === e.message) return s
        items.push({ kind: 'error', text: e.message })
        return { ...s, items }
      case 'turn_end':
        return { ...s, busy: false, status: '', costUsd: s.costUsd + (e.costUsd ?? 0) }
      case 'status':
        return { ...s, busy: e.status === 'idle' || e.status === 'stopped' || e.status === 'error' ? false : s.busy, status: e.message ?? STATUS_TEXT[e.status] ?? '' }
    }
    return s
  })
}

let installed = false
export function installChatEvents(): void {
  if (installed) return
  installed = true
  window.api.onAgentEvent(apply)
}

/** One line of editor context so "here" and "this clip" mean something to the agent. */
function editorContext(): string {
  const p = projectState.get()
  const sel = uiState.get().selection
  const desc = sel
    .slice(0, 6)
    .map((id) => {
      const c = p.clips.find((x) => x.id === id)
      if (!c) return id
      const label = c.type === 'text' ? `"${(c.text ?? '').slice(0, 30)}"` : c.name
      return `${id}(${c.type} ${label} ${c.start.toFixed(2)}-${(c.start + c.duration).toFixed(2)}s)`
    })
    .join(', ')
  return `<editor>playhead=${timeState.get().t.toFixed(2)}s duration=${projectDuration(p).toFixed(2)}s canvas=${p.width}x${p.height} clips=${p.clips.length} selection=[${desc}]</editor>`
}

export async function sendChat(text: string): Promise<void> {
  const msg = text.trim()
  if (!msg || chatState.get().busy) return
  chatState.set((s) => ({ ...s, busy: true, status: 'Sending…', items: [...s.items, { kind: 'user', text: msg }] }))
  try {
    await window.api.agentSend(`${editorContext()}\n${msg}`)
  } catch (e) {
    apply({ kind: 'error', message: errText(e) })
  } finally {
    // the turn is over: a tool or question it left open will not get an answer any more
    const close = (x: ChatItem): ChatItem => {
      if (x.kind === 'tool' && x.status === 'running') return { ...x, status: 'error', output: x.output ?? 'Stopped before it finished.' }
      return x.kind === 'permission' && x.answer === undefined ? { ...x, answer: 'No answer' } : x
    }
    chatState.set((s) => ({ ...s, busy: false, status: s.status === 'Sending…' ? '' : s.status, items: s.items.map(close) }))
  }
}

export const stopChat = (): Promise<void> => window.api.agentCancel()

export async function newChat(): Promise<void> {
  await window.api.agentReset()
  chatState.set({ items: [], busy: false, status: '', costUsd: 0 })
}

export function answerPermission(requestId: string, optionId: string | null, label: string): void {
  window.api.agentPermission(requestId, optionId)
  chatState.set((s) => ({ ...s, items: s.items.map((x) => (x.kind === 'permission' && x.requestId === requestId ? { ...x, answer: label } : x)) }))
}

export const settingsState = slice<Settings | null>(null)
export async function loadSettings(): Promise<Settings> {
  const s = await window.api.getSettings()
  settingsState.set(s)
  return s
}
export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  settingsState.set(await window.api.saveSettings(patch))
}
