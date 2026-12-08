// Google Antigravity CLI (`agy acp`) as the chat agent, over the Agent Client Protocol.
// The editor's MCP server is passed to the session (HTTP when agy supports it, else the stdio bridge).
import type { ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client, ndJsonStream, PROTOCOL_VERSION, type ClientConnection, type McpServer, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification, type ToolCallContent } from '@agentclientprotocol/sdk'
import type { AgentChoice, AgentEvent } from '../../shared/types.ts'
import { TOOL_NAMES } from '../../shared/tools.ts'
import { type AgentSession, cleanEnv, killTree, shortToolName, spawnCli } from './common.ts'

export interface AgyOptions {
  exe: string
  model: string
  effort: string
  cwd: string
  version: string
  mcpHttp: McpServer
  mcpStdio: McpServer
  extraMcp: McpServer[]
  systemPrompt: string
  autoApprove: boolean
  /** Resolves when an MCP client listed the editor tools (agy connects MCP after session/new returns). */
  waitForTools: (ms: number) => Promise<boolean>
  emit: (e: AgentEvent) => void
}

type ConfigOption = { id: string; name: string; category?: string | null; type: string; options?: unknown }

const findOption = (options: ConfigOption[], category: string): ConfigOption | undefined =>
  options.find((x) => x.type === 'select' && x.category === category) ?? options.find((x) => x.type === 'select' && !x.category && new RegExp(category === 'model' ? 'model' : 'thought|thinking|effort|reason', 'i').test(x.id))

// select options may be flat or grouped
const choices = (opt: ConfigOption): AgentChoice[] =>
  ((opt.options ?? []) as { value?: string; name?: string; options?: { value: string; name: string }[] }[])
    .flatMap((x) => x.options ?? [x])
    .filter((x): x is { value: string; name: string } => !!x.value)
    .map((x) => ({ value: x.value, name: x.name || x.value }))

const STATUS: Record<string, 'running' | 'done' | 'error'> = { pending: 'running', in_progress: 'running', completed: 'done', failed: 'error' }

function contentText(content: ToolCallContent[] | null | undefined): { text: string; image?: string } {
  let text = ''
  let image: string | undefined
  for (const c of content ?? []) {
    if (c.type !== 'content') continue
    if (c.content.type === 'text') text += (text ? '\n' : '') + c.content.text
    else if (c.content.type === 'image') image = `data:${c.content.mimeType};base64,${c.content.data}`
  }
  return { text: text.length > 3000 ? `${text.slice(0, 3000)}…` : text, image }
}

export class AgySession implements AgentSession {
  private proc: ChildProcess | null = null
  private conn: ClientConnection | null = null
  private sessionId: string | null = null
  private starting: Promise<void> | null = null
  private busy = false
  private prefix = '' // system prompt sent with the first message when the agent ignores session systemPrompt
  private stderr = ''
  private names = new Map<string, string>()
  private permissions = new Map<string, (optionId: string | null) => void>()
  private nextPermission = 0

  constructor(private o: AgyOptions) {}

  private async ensure(): Promise<void> {
    if (this.sessionId && this.conn && !this.conn.signal.aborted) return
    this.starting ??= this.start().finally(() => (this.starting = null))
    await this.starting
  }

  private async start(): Promise<void> {
    const o = this.o
    o.emit({ kind: 'status', status: 'starting' })
    this.dispose()
    const proc = spawnCli(o.exe, ['acp'], { cwd: o.cwd, env: cleanEnv() })
    this.proc = proc
    this.stderr = ''
    proc.stderr?.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)))
    const exited = new Promise<never>((_, reject) => {
      proc.on('error', (e) => reject(new Error(`Could not start Antigravity CLI (${o.exe}): ${e.message}`)))
      proc.on('exit', (code) => {
        if (this.proc === proc) {
          this.proc = null
          this.sessionId = null
          this.conn?.close()
          this.denyPending()
        }
        reject(new Error(`Antigravity CLI stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-3).join(' ')}`))
      })
    })
    exited.catch(() => undefined)
    const stream = ndJsonStream(Writable.toWeb(proc.stdin!) as unknown as WritableStream<Uint8Array>, Readable.toWeb(proc.stdout!) as unknown as ReadableStream<Uint8Array>)
    const conn = client({ name: 'cutwise' })
      .onRequest('session/request_permission', (ctx) => this.onPermission(ctx.params))
      .onNotification('session/update', (ctx) => this.onUpdate(ctx.params))
      .connect(stream)
    this.conn = conn
    const init = await Promise.race([
      conn.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'cutwise', version: o.version } }),
      exited
    ])
    const mcpServers = [init.agentCapabilities?.mcpCapabilities?.http ? o.mcpHttp : o.mcpStdio, ...o.extraMcp]
    const listed = o.waitForTools(8000)
    let res
    try {
      res = await Promise.race([conn.agent.request('session/new', { cwd: o.cwd, mcpServers, systemPrompt: { mode: 'append', content: [{ type: 'text', text: o.systemPrompt }] } }), exited])
    } catch (e) {
      if (!this.proc) throw e
      res = await Promise.race([conn.agent.request('session/new', { cwd: o.cwd, mcpServers }), exited])
      this.prefix = `${o.systemPrompt}\n\n---\n\n`
    }
    this.sessionId = res.sessionId
    let config = (res.configOptions ?? []) as ConfigOption[]
    const model = findOption(config, 'model')
    // thinking levels differ per model, so read them after the model is set
    if (o.model) config = (await this.setOption(model, o.model, 'model')) ?? config
    const effort = findOption(config, 'thought_level')
    o.emit({ kind: 'options', models: model ? choices(model) : [], efforts: effort ? choices(effort) : [] })
    if (o.effort) await this.setOption(effort, o.effort, 'thinking level')
    if (!(await listed)) o.emit({ kind: 'error', message: 'Antigravity did not load the editor tools yet; it may answer without editing. Check Settings → MCP.' })
    o.emit({ kind: 'status', status: 'ready' })
  }

  /** Returns the agent's updated config options. */
  private async setOption(opt: ConfigOption | undefined, value: string, label: string): Promise<ConfigOption[] | void> {
    if (!this.conn || !this.sessionId) return
    if (!opt) return this.o.emit({ kind: 'error', message: `Antigravity has no ${label} setting; using its default.` })
    const flat = choices(opt)
    const want = value.toLowerCase()
    const hit = flat.find((x) => x.value.toLowerCase() === want) ?? flat.find((x) => x.name.toLowerCase().includes(want))
    if (!hit) return this.o.emit({ kind: 'error', message: `Antigravity has no ${label} "${value}". Available: ${flat.map((x) => x.name).join(', ')}` })
    const res = await this.conn.agent.request('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value: hit.value }).catch((e: Error) => this.o.emit({ kind: 'error', message: `Changing the ${label} failed: ${e.message}` }))
    return res?.configOptions as ConfigOption[] | undefined
  }

  private onUpdate(n: SessionNotification): void {
    const u = n.update
    const emit = this.o.emit
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content.type === 'text') emit({ kind: 'text', delta: u.content.text })
        break
      case 'agent_thought_chunk':
        if (u.content.type === 'text') emit({ kind: 'thought', delta: u.content.text })
        break
      case 'tool_call': {
        const name = shortToolName(u.name ?? u.title)
        this.names.set(u.toolCallId, name)
        emit({ kind: 'tool', id: u.toolCallId, name, status: STATUS[u.status ?? 'pending'] ?? 'running', input: u.rawInput })
        break
      }
      case 'tool_call_update': {
        const name = u.name || u.title ? shortToolName(u.name ?? u.title ?? '') : (this.names.get(u.toolCallId) ?? 'tool')
        const { text, image } = contentText(u.content)
        emit({ kind: 'tool', id: u.toolCallId, name, status: STATUS[u.status ?? 'in_progress'] ?? 'running', ...(text ? { output: text } : {}), ...(image ? { image } : {}) })
        break
      }
    }
  }

  private onPermission(req: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const name = shortToolName(req.toolCall.name ?? req.toolCall.title ?? this.names.get(req.toolCall.toolCallId) ?? '')
    const allow = req.options.find((x) => x.kind === 'allow_always') ?? req.options.find((x) => x.kind === 'allow_once')
    // the editor's own tools are safe and undoable: approve them without asking
    if (allow && (TOOL_NAMES.has(name) || this.o.autoApprove)) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
    const requestId = `perm-${++this.nextPermission}`
    this.o.emit({ kind: 'permission', requestId, title: req.toolCall.title ?? name ?? 'Tool call', options: req.options.map((x) => ({ id: x.optionId, name: x.name, kind: x.kind })) })
    return new Promise((resolve) => {
      this.permissions.set(requestId, (optionId) => resolve({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }))
    })
  }

  private denyPending(): void {
    for (const f of this.permissions.values()) f(null)
    this.permissions.clear()
  }

  respondPermission(requestId: string, optionId: string | null): void {
    this.permissions.get(requestId)?.(optionId)
    this.permissions.delete(requestId)
  }

  async send(text: string): Promise<void> {
    if (this.busy) throw new Error('Antigravity is still answering. Stop it or wait.')
    this.busy = true
    try {
      await this.ensure()
      this.o.emit({ kind: 'status', status: 'busy' })
      const prompt = this.prefix + text
      this.prefix = ''
      const res = await this.conn!.agent.request('session/prompt', { sessionId: this.sessionId!, prompt: [{ type: 'text', text: prompt }] })
      this.o.emit({ kind: 'turn_end', stopReason: res.stopReason })
    } catch (e) {
      this.o.emit({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
    } finally {
      this.busy = false
      this.o.emit({ kind: 'status', status: 'idle' })
    }
  }

  async warm(): Promise<void> {
    try {
      await this.ensure()
    } catch (e) {
      this.o.emit({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
    }
  }

  cancel(): void {
    this.denyPending()
    if (this.conn && this.sessionId && this.busy) void this.conn.agent.notify('session/cancel', { sessionId: this.sessionId }).catch(() => undefined)
  }

  dispose(): void {
    this.denyPending()
    const p = this.proc
    this.proc = null
    this.sessionId = null
    this.conn?.close()
    this.conn = null
    killTree(p)
  }
}


