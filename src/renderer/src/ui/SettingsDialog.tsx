// Settings: agent CLIs, the built-in MCP server (with copyable client configs), extra MCP servers, media tools.
import { useEffect, useState } from 'react'
import { Copy, X } from 'lucide-react'
import type { AppInfo, McpServerConfig, Settings } from '../../../shared/types.ts'
import { loadSettings, updateSettings } from '../ai/chat.ts'
import { setUi, toast } from '../store.ts'

const WHISPER = ['Xenova/whisper-tiny', 'Xenova/whisper-base', 'Xenova/whisper-small', 'Xenova/whisper-tiny.en', 'Xenova/whisper-base.en', 'Xenova/whisper-small.en']

function Snippet({ label, text }: { label: string; text: string }): React.ReactNode {
  return (
    <div className="field">
      <span className="row">
        {label}
        <button
          className="btn ghost small"
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => toast('Copied'),
              () => toast('Copy failed', 'error')
            )
          }
        >
          <Copy size={13} /> Copy
        </button>
      </span>
      <pre className="snippet">{text}</pre>
    </div>
  )
}

export default function SettingsDialog(): React.ReactNode {
  const [s, setS] = useState<Settings | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [extra, setExtra] = useState('[]')
  useEffect(() => {
    void loadSettings().then((v) => {
      setS(v)
      setExtra(JSON.stringify(v.extraMcpServers, null, 2))
    })
    void window.api.getAppInfo().then(setInfo)
  }, [])
  const close = (): void => setUi({ showSettings: false })
  if (!s || !info) return null
  const set = (patch: Partial<Settings>): void => setS({ ...s, ...patch })

  const save = async (): Promise<void> => {
    let servers: McpServerConfig[]
    try {
      servers = JSON.parse(extra || '[]')
      if (!Array.isArray(servers) || servers.some((m) => !m?.name || (m.type !== 'http' && m.type !== 'stdio'))) throw new Error('Each server needs "name" and "type" ("stdio" or "http").')
    } catch (e) {
      return toast(`Extra MCP servers: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }
    await updateSettings({ ...s, extraMcpServers: servers.map((m) => ({ ...m, enabled: m.enabled !== false })) })
    toast('Settings saved')
    close()
  }

  const bearer = `Bearer ${info.mcpToken}`
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal settings">
        <div className="modal-header">
          Settings
          <button className="btn ghost icon small" onClick={close} title="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          <div className="section-title">AI agents</div>
          <label className="field">
            <span>Claude Code CLI {info.claudeFound ? <span className="tag">found</span> : <span className="tag warn">not found</span>}</span>
            <input className="input" placeholder={info.claudeFound ?? 'Path to claude (auto-detect)'} value={s.claudePath} onChange={(e) => set({ claudePath: e.target.value })} />
          </label>
          <label className="field">
            <span>Antigravity CLI (agy) {info.agyFound ? <span className="tag">found</span> : <span className="tag warn">not found</span>}</span>
            <input className="input" placeholder={info.agyFound ?? 'Path to agy (auto-detect)'} value={s.agyPath} onChange={(e) => set({ agyPath: e.target.value })} />
          </label>
          <label className="row small">
            <input type="checkbox" checked={s.autoApproveAgentTools} onChange={(e) => set({ autoApproveAgentTools: e.target.checked })} />
            Let Antigravity run tools from other MCP servers without asking (editor tools never ask)
          </label>

          <div className="section-title">MCP server</div>
          <div className="muted small">
            Other apps can edit in Cutwise through this endpoint while Cutwise is open. Endpoint: <span className="mono">{info.mcpUrl}</span>
          </div>
          <label className="field">
            <span>Port (applies after restart)</span>
            <input className="input" type="number" min={1024} max={65535} value={s.mcpPort} onChange={(e) => set({ mcpPort: Number(e.target.value) || 7337 })} />
          </label>
          <Snippet label="Claude Code" text={`claude mcp add --transport http cutwise ${info.mcpUrl} --header "Authorization: ${bearer}"`} />
          <Snippet label="HTTP clients (mcpServers JSON)" text={JSON.stringify({ mcpServers: { cutwise: { type: 'http', url: info.mcpUrl, headers: { Authorization: bearer } } } }, null, 2)} />
          <Snippet
            label="stdio clients, e.g. Claude Desktop"
            text={JSON.stringify({ mcpServers: { cutwise: { command: info.electronPath, args: [info.bridgePath, info.mcpUrl], env: { ELECTRON_RUN_AS_NODE: '1', CUTWISE_MCP_TOKEN: info.mcpToken } } } }, null, 2)}
          />
          <div className="muted small">The token is a password for your editor. Keep it private.</div>

          <label className="field">
            <span>Extra MCP servers for the chat agent (JSON list)</span>
            <textarea
              className="input mono"
              rows={5}
              spellCheck={false}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
              placeholder='[{ "name": "files", "type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/Videos"] }]'
            />
          </label>

          <div className="section-title">Media</div>
          <label className="field">
            <span>ffmpeg {info.ffmpegFound ? <span className="tag">bundled</span> : ''}</span>
            <input className="input" placeholder={info.ffmpegFound ?? 'Path to ffmpeg.exe'} value={s.ffmpegPath} onChange={(e) => set({ ffmpegPath: e.target.value })} />
          </label>
          <label className="field">
            <span>Speech-to-text model (runs locally; downloaded on first use)</span>
            <select className="select" value={s.whisperModel} onChange={(e) => set({ whisperModel: e.target.value })}>
              {WHISPER.map((m) => (
                <option key={m} value={m}>
                  {m.replace('Xenova/', '')}
                </option>
              ))}
            </select>
          </label>
          <div className="muted small">Cutwise {info.version}</div>
        </div>
        <div className="modal-footer">
          <button className="btn ghost" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void save()}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
