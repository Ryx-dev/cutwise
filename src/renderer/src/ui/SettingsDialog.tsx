// Settings: agent CLIs, the built-in MCP server (with copyable client configs), extra MCP servers, media tools.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Copy } from 'lucide-react'
import type { AppInfo, McpServerConfig, Settings } from '../../../shared/types.ts'
import { loadSettings, updateSettings } from '../ai/chat.ts'
import { ask, attempt, errText, setUi, toast } from '../store.ts'
import { Dialog } from './common.tsx'

const WHISPER = [
  ['tiny', 'Tiny, fastest'],
  ['base', 'Base'],
  ['small', 'Small, most accurate'],
  ['tiny.en', 'Tiny, English only'],
  ['base.en', 'Base, English only'],
  ['small.en', 'Small, English only']
]

/** Text to paste into another app. The token is a password, so it is copied but not shown. */
function Snippet({ label, text, secret }: { label: string; text: string; secret: string }): ReactNode {
  return (
    <div>
      <div className="snippet-head">
        {label}
        <button
          type="button"
          className="btn ghost small"
          aria-label={`Copy for ${label}`}
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => toast('Copied, including your private token'),
              () => toast('Copy failed', 'error')
            )
          }
        >
          <Copy size={14} /> Copy
        </button>
      </div>
      <pre className="snippet">{text.replaceAll(secret, '••••••••')}</pre>
    </div>
  )
}

interface FieldProps {
  label: string
  status?: ReactNode
  hint?: string
  error?: string
  children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true }) => ReactNode
}
function Field({ label, status, hint, error, children }: FieldProps): ReactNode {
  const id = useId()
  const note = error ?? hint
  return (
    <div className="field stacked">
      <label htmlFor={id}>
        {label} {status}
      </label>
      {children({ id, 'aria-describedby': note && `${id}n`, 'aria-invalid': error ? true : undefined })}
      {note && (
        <div id={`${id}n`} className={error ? 'field-error' : 'muted small'}>
          {note}
        </div>
      )}
    </div>
  )
}

const Found = ({ path }: { path: string | null }): ReactNode => (path ? <span className="found">found</span> : <span className="not-found">not found</span>)

/** "Copy as path" in Explorer adds quotes. */
const cleanPath = (s: string): string => s.trim().replace(/^"(.*)"$/, '$1')

function parseServers(text: string): McpServerConfig[] {
  const servers: McpServerConfig[] = JSON.parse(text || '[]')
  if (!Array.isArray(servers)) throw new Error('Write a list: [ { … } ]')
  if (servers.some((m) => !m?.name || (m.type !== 'http' && m.type !== 'stdio'))) throw new Error('Each server needs a "name" and a "type" ("stdio" or "http").')
  return servers.map((m) => ({ ...m, enabled: m.enabled !== false }))
}

type Form = Pick<Settings, 'claudePath' | 'agyPath' | 'ffmpegPath' | 'whisperModel' | 'autoApproveAgentTools'> & { port: string; servers: string }

export default function SettingsDialog(): ReactNode {
  const [form, setForm] = useState<Form | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [errors, setErrors] = useState<{ port?: string; servers?: string }>({})
  const saved = useRef<Form | null>(null)
  const body = useRef<HTMLFormElement>(null)
  useEffect(() => {
    attempt(async () => {
      const [s, i] = await Promise.all([loadSettings(), window.api.getAppInfo()])
      const { claudePath, agyPath, ffmpegPath, whisperModel, autoApproveAgentTools } = s
      saved.current = { claudePath, agyPath, ffmpegPath, whisperModel, autoApproveAgentTools, port: String(s.mcpPort), servers: JSON.stringify(s.extraMcpServers, null, 2) }
      setForm(saved.current)
      setInfo(i)
    })
  }, [])
  // show the first problem after a failed save
  useEffect(() => body.current?.querySelector<HTMLElement>('[aria-invalid]')?.focus(), [errors])
  if (!form || !info) return null

  const set = (patch: Partial<Form>): void => setForm({ ...form, ...patch })
  const close = (): void => setUi({ showSettings: false })
  const leave = async (): Promise<void> => {
    const changed = JSON.stringify(form) !== JSON.stringify(saved.current)
    if (!changed || (await ask({ title: 'Discard your changes?', action: 'Discard', cancel: 'Keep editing', danger: true }))) close()
  }
  const save = async (): Promise<void> => {
    const { port, servers, ...rest } = form
    const mcpPort = Number(port)
    const bad: typeof errors = {}
    if (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535) bad.port = 'Use a number from 1024 to 65535.'
    let extraMcpServers: McpServerConfig[] = []
    try {
      extraMcpServers = parseServers(servers)
    } catch (e) {
      bad.servers = errText(e)
    }
    setErrors(bad)
    if (Object.keys(bad).length) return
    await updateSettings({ ...rest, claudePath: cleanPath(rest.claudePath), agyPath: cleanPath(rest.agyPath), ffmpegPath: cleanPath(rest.ffmpegPath), mcpPort, extraMcpServers })
    toast(String(mcpPort) === saved.current?.port ? 'Settings saved' : 'Settings saved. Restart Cutwise to use the new port.')
    close()
  }

  const running = info.mcpUrl.startsWith('http')
  const bearer = `Bearer ${info.mcpToken}`
  const text = { className: 'input', autoComplete: 'off', spellCheck: false }
  return (
    <Dialog
      className="settings"
      title="Settings"
      onClose={() => void leave()}
      footer={
        <>
          <span className="muted small grow">Cutwise {info.version}</span>
          <button type="button" className="btn" onClick={() => void leave()}>
            Cancel
          </button>
          <button type="submit" form="settings" className="btn primary">
            Save
          </button>
        </>
      }
    >
      <form
        ref={body}
        id="settings"
        className="settings-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          attempt(save)
        }}
      >
        <h3>Chat agents</h3>
        <Field label="Claude Code" status={<Found path={info.claudeFound} />} hint="Leave empty to find it automatically.">
          {(p) => <input {...p} {...text} placeholder={info.claudeFound ?? 'Path to claude.exe…'} value={form.claudePath} onChange={(e) => set({ claudePath: e.target.value })} />}
        </Field>
        <Field label="Antigravity (agy)" status={<Found path={info.agyFound} />} hint="Leave empty to find it automatically.">
          {(p) => <input {...p} {...text} placeholder={info.agyFound ?? 'Path to agy.exe…'} value={form.agyPath} onChange={(e) => set({ agyPath: e.target.value })} />}
        </Field>
        <Field label="Extra MCP servers for the agents (JSON list)" error={errors.servers}>
          {(p) => (
            <textarea
              {...p}
              {...text}
              className="input mono small"
              rows={4}
              value={form.servers}
              onChange={(e) => set({ servers: e.target.value })}
              placeholder='[{ "name": "files", "type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/Videos"] }]'
            />
          )}
        </Field>
        <label className="check">
          <input type="checkbox" checked={form.autoApproveAgentTools} onChange={(e) => set({ autoApproveAgentTools: e.target.checked })} />
          Let Antigravity use tools of those servers without asking. Editor tools never ask.
        </label>

        <h3>MCP server</h3>
        {running ? (
          <p>
            Other AI apps can edit in Cutwise while it is open, at <span className="mono small">{info.mcpUrl}</span>. The commands below contain a private token: anyone who has it can control your editor.
          </p>
        ) : (
          <div className="error-box">The server did not start ({info.mcpUrl.replace('unavailable: ', '')}). Without it the chat cannot edit. Try another port and restart Cutwise.</div>
        )}
        <Field label="Port" hint="Applies after a restart." error={errors.port}>
          {(p) => <input {...p} {...text} style={{ width: 100 }} inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value })} />}
        </Field>
        {running && (
          <>
            <Snippet label="Claude Code" secret={info.mcpToken} text={`claude mcp add --transport http cutwise ${info.mcpUrl} --header "Authorization: ${bearer}"`} />
            <Snippet label="Apps that connect over HTTP" secret={info.mcpToken} text={JSON.stringify({ mcpServers: { cutwise: { type: 'http', url: info.mcpUrl, headers: { Authorization: bearer } } } }, null, 2)} />
            <Snippet
              label="Apps that start a command, such as Claude Desktop"
              secret={info.mcpToken}
              text={JSON.stringify({ mcpServers: { cutwise: { command: info.electronPath, args: [info.bridgePath, info.mcpUrl], env: { ELECTRON_RUN_AS_NODE: '1', CUTWISE_MCP_TOKEN: info.mcpToken } } } }, null, 2)}
            />
          </>
        )}

        <h3>Media</h3>
        <Field label="ffmpeg" status={<Found path={info.ffmpegFound} />} hint="Leave empty to use the one that comes with Cutwise.">
          {(p) => <input {...p} {...text} placeholder={info.ffmpegFound ?? 'Path to ffmpeg.exe…'} value={form.ffmpegPath} onChange={(e) => set({ ffmpegPath: e.target.value })} />}
        </Field>
        <Field label="Speech recognition" hint="Runs on this computer. The model is downloaded the first time it is used.">
          {(p) => (
            <select {...p} className="select" value={form.whisperModel} onChange={(e) => set({ whisperModel: e.target.value })}>
              {WHISPER.map(([id, name]) => (
                <option key={id} value={`Xenova/whisper-${id}`}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Field>
      </form>
    </Dialog>
  )
}
