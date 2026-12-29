// Claude Code (the installed `claude` CLI) as the chat agent, driven with stream-json over stdio.
// Uses the user's own Claude login; only the editor's MCP tools (plus Glob/Read to find media) are enabled.
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { AgentEvent } from '../../shared/types.ts'
import { type AgentSession, cleanEnv, killTree, shortToolName, spawnCli } from './common.ts'

export interface ClaudeOptions {
  exe: string
  model: string
  effort: string
  mcpConfigPath: string
  systemPromptPath: string
  allowedTools: string[]
  cwd: string
  emit: (e: AgentEvent) => void
  /** Continue an earlier session (e.g. after a model change). */
  resumeId?: string
}

// stream-json lines are untyped JSON from the CLI
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Msg = any

function toolResultEvent(b: Msg, name: string): AgentEvent {
  const parts: Msg[] = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : Array.isArray(b.content) ? b.content : []
  const text = parts
    .filter((p) => p.type === 'text' && !String(p.text).startsWith('[Image: source:')) // the CLI's note on where it saved the image
    .map((p) => p.text)
    .join('\n')
  const img = parts.find((p) => p.type === 'image' && p.source?.data)
  return {
    kind: 'tool',
    id: b.tool_use_id,
    name,
    status: b.is_error ? 'error' : 'done',
    output: text.length > 3000 ? `${text.slice(0, 3000)}…` : text,
    ...(img ? { image: `data:${img.source.media_type ?? 'image/jpeg'};base64,${img.source.data}` } : {})
  }
}

export class ClaudeSession implements AgentSession {
  readonly sessionId: string
  private proc: ChildProcess | null = null
  private created: boolean
  private turn: (() => void) | null = null
  private cancelling = false
  private names = new Map<string, string>()
  private stderr = ''
  private spent = 0 // total_cost_usd of the last result: the CLI reports a running total per process
  private killTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private o: ClaudeOptions) {
    this.sessionId = o.resumeId ?? randomUUID()
    this.created = !!o.resumeId
  }

  private start(): ChildProcess {
    const o = this.o
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--mcp-config', o.mcpConfigPath,
      '--strict-mcp-config',
      '--tools', 'Glob,Read',
      '--allowedTools', o.allowedTools.join(','),
      '--permission-prompts', 'none',
      '--system-prompt-file', o.systemPromptPath,
      // keep the user's global hooks, plugins and settings out of the editor agent
      '--setting-sources', 'local',
      ...(o.model ? ['--model', o.model] : []),
      ...(o.effort ? ['--effort', o.effort] : []),
      ...(this.created ? ['--resume', this.sessionId] : ['--session-id', this.sessionId])
    ]
    o.emit({ kind: 'status', status: 'starting' })
    const proc = spawnCli(o.exe, args, { cwd: o.cwd, env: cleanEnv() })
    this.proc = proc
    this.stderr = ''
    this.spent = 0
    proc.stderr?.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)))
    createInterface({ input: proc.stdout! }).on('line', (line) => {
      let msg: Msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (this.proc === proc) this.handle(msg)
    })
    proc.on('error', (e) => this.fail(`Could not start Claude Code (${o.exe}): ${e.message}`))
    proc.on('exit', (code) => {
      if (this.proc !== proc) return
      this.proc = null
      if (this.turn) this.fail(`Claude Code stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-3).join(' ')}`)
    })
    return proc
  }

  private handle(m: Msg): void {
    const emit = this.o.emit
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.created = true
          const srv = (m.mcp_servers ?? []).find((s: Msg) => s.name === 'cutwise')
          if (srv && srv.status !== 'connected') emit({ kind: 'error', message: `The editor tools did not connect (${srv.status}). Check Settings → MCP.` })
        }
        break
      case 'stream_event': {
        const ev = m.event
        if (m.parent_tool_use_id || !ev) break
        if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta') emit({ kind: 'text', delta: ev.delta.text })
          else if (ev.delta?.type === 'thinking_delta') emit({ kind: 'thought', delta: ev.delta.thinking })
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          this.names.set(ev.content_block.id, shortToolName(ev.content_block.name))
          emit({ kind: 'tool', id: ev.content_block.id, name: shortToolName(ev.content_block.name), status: 'running' })
        }
        break
      }
      case 'assistant':
        if (m.parent_tool_use_id) break
        for (const b of m.message?.content ?? []) {
          if (b.type !== 'tool_use') continue
          this.names.set(b.id, shortToolName(b.name))
          emit({ kind: 'tool', id: b.id, name: shortToolName(b.name), status: 'running', input: b.input })
        }
        break
      case 'user':
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (b.type === 'tool_result') emit(toolResultEvent(b, this.names.get(b.tool_use_id) ?? 'tool'))
        }
        break
      case 'result': {
        const cancelled = this.cancelling
        if (m.is_error && !cancelled) emit({ kind: 'error', message: String(m.result || m.errors?.join(' ') || m.subtype || 'Claude Code reported an error') })
        const total = Number(m.total_cost_usd) || this.spent
        emit({ kind: 'turn_end', stopReason: cancelled ? 'cancelled' : m.subtype, costUsd: total - this.spent })
        this.spent = total
        this.finish()
        break
      }
    }
  }

  private finish(): void {
    const done = this.turn
    this.turn = null
    this.cancelling = false
    clearTimeout(this.killTimer)
    this.o.emit({ kind: 'status', status: 'idle' })
    done?.()
  }

  private fail(message: string): void {
    this.o.emit({ kind: 'error', message })
    this.finish()
  }

  send(text: string): Promise<void> {
    if (this.turn) return Promise.reject(new Error('Claude is still answering. Stop it or wait.'))
    const proc = this.proc ?? this.start()
    return new Promise((resolve) => {
      this.turn = resolve
      this.o.emit({ kind: 'status', status: 'busy' })
      proc.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null })}\n`)
    })
  }

  cancel(): void {
    if (!this.proc || !this.turn) return
    this.cancelling = true
    this.proc.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })}\n`)
    // if the CLI does not stop in time, kill it; the next message resumes the session
    clearTimeout(this.killTimer)
    this.killTimer = setTimeout(() => {
      if (!this.turn) return
      const p = this.proc
      this.proc = null
      killTree(p)
      this.o.emit({ kind: 'turn_end', stopReason: 'cancelled' })
      this.finish()
    }, 4000)
  }

  dispose(): void {
    const p = this.proc
    this.proc = null
    if (this.turn) this.finish()
    p?.stdin?.end()
    killTree(p)
  }

  respondPermission(): void {
    // Claude runs with --permission-prompts none and an explicit allow list
  }
}
