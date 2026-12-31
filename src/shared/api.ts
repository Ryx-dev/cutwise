// Contract between the preload bridge (window.api) and the renderer.
import type { Measured, Studied } from './measured.ts'
import type { MimicStyle } from './mimic.ts'
import type { AgentEvent, AppInfo, AudioMixInput, ExportSettings, ProbeResult, ProjectFile, Range, Settings, ToolResult, Transcript } from './types.ts'

export interface ImportedSource {
  source: string
  path?: string // local file (downloaded for URLs)
  proxyPath?: string | null // H.264 copy when the original is not playable in Chromium
  probe?: ProbeResult
  error?: string
}

export interface FrameReaderOptions {
  path: string
  srcIn: number
  srcDuration: number
  speed: number
  fps: number
  maxWidth: number
  maxHeight: number
  single: boolean // freeze frame: one frame only
}

export interface McpCall {
  id: string
  name: string
  args: Record<string, unknown>
}

/** What a style brings along on this computer. `level`: dB to add to the loudness of the voice to get the volume. */
export interface MimicKit {
  sounds: Record<string, { path: string; level: number }>
  font: string | null
  music: string | null
  example: string | null // a finished video in this style
}

export interface CutwiseApi {
  getAppInfo(): Promise<AppInfo>
  getSettings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>

  openMediaDialog(): Promise<string[]>
  openProjectDialog(): Promise<{ path: string; data: ProjectFile } | null>
  saveProjectDialog(defaultName: string): Promise<string | null>
  saveExportDialog(defaultName: string): Promise<string | null>
  writeProject(path: string, data: ProjectFile): Promise<void>
  writeAutosave(data: ProjectFile): Promise<void>
  readAutosave(): Promise<ProjectFile | null>
  writeMediaFile(name: string, data: string): Promise<string>
  defaultExportPath(name: string): Promise<string>
  getPathForFile(file: File): string
  showItemInFolder(path: string): void
  openExternal(url: string): void

  importSources(sources: string[]): Promise<ImportedSource[]>
  thumbnails(path: string, duration: number, count: number, height: number): Promise<string | null>
  waveform(path: string, perSecond: number): Promise<number[]>
  detectSilences(path: string, srcIn: number, srcDuration: number, thresholdDb: number, minDuration: number): Promise<Range[]>
  detectScenes(path: string, srcIn: number, srcDuration: number, threshold: number): Promise<number[]>
  transcribe(path: string): Promise<Transcript>
  onTranscribeProgress(cb: (p: { path: string; status: string; progress?: number }) => void): () => void

  exportStart(settings: ExportSettings, audio: AudioMixInput[]): Promise<string>
  exportFrame(jobId: string, jpeg: ArrayBuffer): Promise<void>
  exportFinish(jobId: string): Promise<string>
  exportCancel(jobId: string): Promise<void>
  frameReaderOpen(opts: FrameReaderOptions): Promise<string>
  frameReaderNext(id: string, index: number): Promise<Uint8Array | null>
  frameReaderClose(id: string): Promise<void>

  onMcpCall(cb: (call: McpCall) => void): () => void
  mcpResult(id: string, result: ToolResult): void

  agentSend(text: string): Promise<void>
  agentCancel(): Promise<void>
  agentWarm(): Promise<void>
  agentReset(): Promise<void>
  agentPermission(requestId: string, optionId: string | null): void
  onAgentEvent(cb: (e: AgentEvent) => void): () => void

  mimicMeasure(path: string, rows?: [number, number]): Promise<Measured>
  mimicStudy(path: string, parts: [number, number][]): Promise<Studied>
  mimicFrames(path: string, times: number[], width: number, rows?: [number, number]): Promise<string[]>
  mimicLoudness(path: string, from: number, seconds: number): Promise<number | null>
  mimicStyles(): Promise<MimicStyle[]>
  mimicSave(style: MimicStyle): Promise<void>
  mimicDelete(id: string): Promise<void>
  mimicKit(id: string): Promise<MimicKit>
  /** Where to render the next comparison; the files of older ones go, except `keep`. */
  mimicCheckPath(keep?: string): Promise<string>
  /** Let Claude Code study a video; resolves when it has finished. */
  mimicClaude(prompt: string): Promise<void>
  /** Stop measuring this video; `study`: and Claude, who is looking at it. */
  mimicCancel(path: string, study?: boolean): void
  onMimicProgress(cb: (p: { path: string; status: string; progress: number }) => void): () => void
  onMimicEvent(cb: (e: AgentEvent) => void): () => void
}

/** media:// URL the renderer uses to stream a local file (supports range requests). */
export const mediaUrl = (path: string): string => `media://file/${encodeURIComponent(path)}`
