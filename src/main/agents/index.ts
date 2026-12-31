// Chat agent manager: one session at a time, recreated when the provider or its settings change.
import { ipcMain, type WebContents } from 'electron'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { AgentEvent, McpServerConfig, Settings } from '../../shared/types.ts'
import { dataDir, getSettings } from '../settings.ts'
import { waitForToolsList } from '../mcp-server.ts'
import { AgySession } from './agy.ts'
import { ClaudeSession } from './claude.ts'
import { type AgentSession, STUDY_PROMPT, SYSTEM_PROMPT, resolveExecutable } from './common.ts'

export interface AgentHost {
  mcpUrl: string
  token: string
  bridgePath: string
  version: string
  target: () => WebContents | null
}

const home = homedir()
const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')

export const findClaude = (s: Settings): string | null =>
  resolveExecutable('claude', s.claudePath, [join(home, '.local', 'bin', 'claude.exe'), join(home, '.local', 'bin', 'claude'), join(appData, 'npm', 'claude.cmd'), join(home, '.claude', 'local', 'claude')])

export const findAgy = (s: Settings): string | null =>
  resolveExecutable('agy', s.agyPath, [join(localAppData, 'agy', 'bin', 'agy.exe'), join(home, '.local', 'bin', 'agy.exe'), join(home, '.local', 'bin', 'agy'), join(localAppData, 'Programs', 'agy', 'agy.exe'), join(appData, 'npm', 'agy.cmd')])

const toAcp = (m: McpServerConfig): McpServer =>
  m.type === 'http'
    ? { type: 'http', name: m.name, url: m.url ?? '', headers: Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })) }
    : { name: m.name, command: m.command ?? '', args: m.args ?? [], env: Object.entries(m.env ?? {}).map(([name, value]) => ({ name, value })) }

const toClaude = (m: McpServerConfig): Record<string, unknown> =>
  m.type === 'http' ? { type: 'http', url: m.url, headers: m.headers ?? {} } : { command: m.command, args: m.args ?? [], env: m.env ?? {} }

let session: AgentSession | null = null
let sessionKey = ''
let owner = {} // identifies the current session: a stopped one may still report errors while it shuts down
let claudeId: string | undefined // keeps the Claude conversation across model/effort changes

const NO_CLAUDE = 'Claude Code (claude) was not found. Install it from https://claude.com/product/claude-code, or set its path in Settings.'
const editorServer = (host: AgentHost): Record<string, unknown> => ({ type: 'http', url: host.mcpUrl, headers: { Authorization: `Bearer ${host.token}` } })

/** Claude Code for one job of the Mimic tab: it sees a video and saves its style, and cannot touch the project. */
export function studySession(host: AgentHost, emit: (e: AgentEvent) => void): AgentSession {
  const s = getSettings()
  const exe = findClaude(s)
  if (!exe) throw new Error(NO_CLAUDE)
  const cwd = dataDir('agent')
  const mcpConfigPath = join(cwd, 'mimic-mcp.json')
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { cutwise: editorServer(host) } }, null, 2))
  const systemPromptPath = join(cwd, 'mimic-prompt.md')
  writeFileSync(systemPromptPath, STUDY_PROMPT)
  return new ClaudeSession({ exe, model: s.claudeModel, effort: s.claudeEffort, mcpConfigPath, systemPromptPath, allowedTools: ['mimic_measure', 'mimic_frames', 'mimic_save'].map((t) => `mcp__cutwise__${t}`), cwd, emit })
}

function createSession(host: AgentHost, s: Settings, emit: (e: AgentEvent) => void): AgentSession {
  const cwd = dataDir('agent')
  const extra = s.extraMcpServers.filter((m) => m.enabled && m.name && m.name !== 'cutwise')
  if (s.provider === 'agy') {
    const exe = findAgy(s)
    if (!exe) throw new Error('Antigravity CLI (agy) was not found. Install it, or set its path in Settings.')
    return new AgySession({
      exe,
      model: s.agyModel,
      effort: s.agyEffort,
      cwd,
      version: host.version,
      mcpHttp: { type: 'http', name: 'cutwise', url: host.mcpUrl, headers: [{ name: 'Authorization', value: `Bearer ${host.token}` }] },
      mcpStdio: {
        name: 'cutwise',
        command: process.execPath,
        args: [host.bridgePath, host.mcpUrl],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'CUTWISE_MCP_TOKEN', value: host.token }
        ]
      },
      extraMcp: extra.map(toAcp),
      systemPrompt: SYSTEM_PROMPT,
      autoApprove: s.autoApproveAgentTools,
      waitForTools: waitForToolsList,
      emit
    })
  }
  const exe = findClaude(s)
  if (!exe) throw new Error(NO_CLAUDE)
  const mcpConfigPath = join(cwd, 'claude-mcp.json')
  const servers = { cutwise: editorServer(host), ...Object.fromEntries(extra.map((m) => [m.name, toClaude(m)])) }
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: servers }, null, 2))
  const systemPromptPath = join(cwd, 'system-prompt.md')
  writeFileSync(systemPromptPath, `${SYSTEM_PROMPT}\n\nYou may use Glob and Read to find or look at media files on the user's computer when they mention folders or files.`)
  const claude = new ClaudeSession({
    exe,
    model: s.claudeModel,
    effort: s.claudeEffort,
    mcpConfigPath,
    systemPromptPath,
    allowedTools: ['mcp__cutwise', 'Glob', 'Read', ...extra.map((m) => `mcp__${m.name}`)],
    cwd,
    emit,
    resumeId: claudeId
  })
  claudeId = claude.sessionId
  return claude
}

export function registerAgentIpc(host: AgentHost): void {
  const emit = (e: AgentEvent): void => {
    const wc = host.target()
    if (wc && !wc.isDestroyed()) wc.send('agent:event', e)
  }
  // returns null after reporting the error when the agent cannot be created
  const current = (): AgentSession | null => {
    const s = getSettings()
    const key = JSON.stringify([s.provider, s.claudeModel, s.claudeEffort, s.agyModel, s.agyEffort, s.claudePath, s.agyPath, s.extraMcpServers, s.autoApproveAgentTools])
    if (key !== sessionKey) disposeAgent()
    try {
      if (!session) {
        const me = (owner = {})
        session = createSession(host, s, (e) => me === owner && emit(e))
      }
    } catch (e) {
      emit({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
      emit({ kind: 'status', status: 'idle' })
      return null
    }
    sessionKey = key
    return session
  }
  ipcMain.handle('agent:send', async (_e, text: string) => {
    await current()?.send(String(text))
  })
  ipcMain.handle('agent:warm', async () => {
    if (getSettings().provider === 'agy') await current()?.warm?.()
  })
  ipcMain.handle('agent:cancel', () => session?.cancel())
  ipcMain.handle('agent:reset', () => {
    disposeAgent()
    claudeId = undefined
  })
  ipcMain.on('agent:permission', (_e, requestId: string, optionId: string | null) => session?.respondPermission(requestId, optionId))
}

export function disposeAgent(): void {
  owner = {}
  session?.dispose()
  session = null
}
