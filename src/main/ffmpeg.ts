// Locating and running the ffmpeg/ffprobe binaries.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getSettings } from './settings.ts'

const req = createRequire(import.meta.url)
const exe = process.platform === 'win32' ? '.exe' : ''

// Packaged apps resolve node_modules inside app.asar, but executables only exist in the unpacked copy
const unpacked = (p: string): string => p.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')

function bundled(load: () => string | null | undefined): string | null {
  try {
    const p = load()
    return p && existsSync(unpacked(p)) ? unpacked(p) : null
  } catch {
    return null
  }
}

/** User-configured ffmpeg, else the bundled ffmpeg-static binary, else `ffmpeg` on PATH. */
export function ffmpegPath(): string {
  const custom = getSettings().ffmpegPath.trim()
  if (custom && existsSync(custom)) return custom
  return bundled(() => req('ffmpeg-static') as string | null) ?? 'ffmpeg'
}

/** ffprobe next to a user-configured ffmpeg, else the bundled ffprobe-static binary, else `ffprobe` on PATH. */
export function ffprobePath(): string {
  const custom = getSettings().ffmpegPath.trim()
  if (custom && existsSync(custom)) {
    const sibling = join(dirname(custom), `ffprobe${exe}`)
    if (existsSync(sibling)) return sibling
  }
  return bundled(() => (req('ffprobe-static') as { path: string }).path) ?? 'ffprobe'
}

const children = new Set<ChildProcess>()

/** Spawn a tool without a console window; tracked so killTools() can stop it on quit. */
export function spawnTool(bin: string, args: string[], stdin: 'pipe' | 'ignore' = 'ignore'): ChildProcess {
  const child = spawn(bin, args, { windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] })
  children.add(child)
  child.once('close', () => children.delete(child))
  child.once('error', () => children.delete(child))
  return child
}

export function killTools(): void {
  for (const c of children) c.kill('SIGKILL')
  children.clear()
}

/** Readable error for a failed spawn (missing binary is the common case). */
export function spawnError(bin: string, err: NodeJS.ErrnoException): Error {
  if (err.code === 'ENOENT') return new Error(`Could not find ${bin}. Install ffmpeg or set its path in Settings.`)
  return new Error(`Could not start ${bin}: ${err.message}`)
}

const STDERR_CAP = 4 * 1024 * 1024

/**
 * Run a tool to completion. Resolves with the exit code (non-zero is not an error here), stdout and stderr;
 * rejects only when the binary cannot start, stdout exceeds `maxBytes`, or `signal` aborts.
 */
export function run(
  bin: string,
  args: string[],
  opts: { input?: Buffer; maxBytes?: number; signal?: AbortSignal } = {}
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error('cancelled'))
    const child = spawnTool(bin, args, opts.input ? 'pipe' : 'ignore')
    const out: Buffer[] = []
    let size = 0
    let stderr = ''
    let failure: Error | null = null
    const fail = (e: Error): void => {
      failure ??= e
      child.kill('SIGKILL')
    }
    const onAbort = (): void => fail(new Error('cancelled'))
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout!.on('data', (d: Buffer) => {
      size += d.length
      if (opts.maxBytes && size > opts.maxBytes) return fail(new Error(`${bin} produced more than ${opts.maxBytes} bytes`))
      out.push(d)
    })
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (d: string) => {
      stderr += d
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP / 2)
    })
    child.once('error', (e) => {
      opts.signal?.removeEventListener('abort', onAbort)
      reject(spawnError(bin, e))
    })
    child.once('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort)
      if (failure) reject(failure)
      else resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr })
    })
    if (opts.input) {
      child.stdin!.on('error', () => undefined) // EPIPE when the tool exits early; the exit code reports it
      child.stdin!.end(opts.input)
    }
  })
}
