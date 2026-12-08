// Shared pieces for the chat agents (Claude Code CLI, Antigravity CLI).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { MCP_INSTRUCTIONS } from '../../shared/tools.ts'

export interface AgentSession {
  /** Send a user message; resolves when the agent's turn ends. */
  send(text: string): Promise<void>
  cancel(): void
  dispose(): void
  respondPermission(requestId: string, optionId: string | null): void
  /** Start the agent without a message (agy: so it reports its models). */
  warm?(): Promise<void>
}

/** Find a CLI: explicit path, then PATH, then common install folders. */
export function resolveExecutable(name: string, override: string, extra: string[] = []): string | null {
  if (override) return existsSync(override) ? override : null
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, name + ext)
      if (existsSync(p)) return p
    }
  }
  return extra.find((p) => existsSync(p)) ?? null
}

/** Environment for child agents: drop variables that make a nested Claude Code think it runs inside another. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

/** Spawn a CLI with piped stdio. Windows .cmd shims need a shell; args are simple tokens or quoted paths. */
export function spawnCli(exe: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    const q = (s: string): string => (/[\s&()^|<>]/.test(s) ? `"${s}"` : s)
    return spawn(q(exe), args.map(q), { ...opts, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  }
  return spawn(exe, args, { ...opts, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

export function killTree(proc: ChildProcess | null): void {
  if (!proc || proc.exitCode !== null || !proc.pid) return
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => proc.kill())
  else proc.kill('SIGTERM')
}

/** Strip server prefixes agents put on MCP tool names. */
export const shortToolName = (name: string): string => name.replace(/^mcp__cutwise__/, '').replace(/^cutwise[./:_]+/, '')

export const SYSTEM_PROMPT = `You are the AI editor built into Cutwise, a desktop video editor. The user chats with you in a side panel and watches every change happen live in the editor.

How to work:
- Edit only through the cutwise tools. Every tool call is one undo step, so act instead of asking; the user can press Ctrl+Z.
- Each user message starts with an <editor> line (playhead, selection, duration). "Here", "now" and "this clip" refer to it.
- Start with get_project unless you already know the current state.
- If a request is vague ("make it better", "make it engaging"), choose sensible edits, do them, then say what you chose. Ask first only before deleting most of the content or replacing the user's own work.
- For talking videos read get_transcript before cutting. Tighten with remove_silences and remove_words. Run add_captions after the cuts.
- Use batch for several edits at once.
- After visual changes (text, graphics, components, layout) look at the result with snapshot and fix problems such as overlapping, cut-off or unreadable text.
- Keep important text inside the safe area (x and y between 0.08 and 0.92). Titles short and bold.
- Reply in 1-3 short sentences: what changed and where (times). No tables, no long lists.

${MCP_INSTRUCTIONS}`
