import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Settings } from '../shared/types.ts'

const file = (): string => join(app.getPath('userData'), 'settings.json')

const defaults = (): Settings => ({
  provider: 'claude',
  claudeModel: 'opus',
  claudeEffort: '',
  agyModel: '',
  agyEffort: '',
  agyModels: [],
  agyEfforts: [],
  claudePath: '',
  agyPath: '',
  ffmpegPath: '',
  mcpPort: 7337,
  mcpToken: randomBytes(24).toString('hex'),
  extraMcpServers: [],
  whisperModel: 'Xenova/whisper-base',
  autoApproveAgentTools: false
})

let cache: Settings | null = null

export function getSettings(): Settings {
  if (cache) return cache
  let saved: Partial<Settings> = {}
  try {
    if (existsSync(file())) saved = JSON.parse(readFileSync(file(), 'utf8'))
  } catch (e) {
    console.warn('settings unreadable, using defaults', e)
  }
  cache = { ...defaults(), ...saved }
  if (!saved.mcpToken) persist(cache) // keep the generated token stable across launches
  return cache
}

export function saveSettings(patch: Partial<Settings>): Settings {
  cache = { ...getSettings(), ...patch }
  persist(cache)
  return cache
}

function persist(s: Settings): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(file(), JSON.stringify(s, null, 2))
}

export const dataDir = (...parts: string[]): string => {
  const dir = join(app.getPath('userData'), ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}
