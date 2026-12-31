import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CutwiseApi } from '../shared/api.ts'

const listen = <T>(channel: string, cb: (payload: T) => void): (() => void) => {
  const handler = (_e: unknown, payload: T): void => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: CutwiseApi = {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),

  openMediaDialog: () => ipcRenderer.invoke('dialog:openMedia'),
  openProjectDialog: () => ipcRenderer.invoke('dialog:openProject'),
  saveProjectDialog: (name) => ipcRenderer.invoke('dialog:saveProject', name),
  saveExportDialog: (name) => ipcRenderer.invoke('dialog:saveExport', name),
  writeProject: (path, data) => ipcRenderer.invoke('project:write', path, data),
  writeAutosave: (data) => ipcRenderer.invoke('project:writeAutosave', data),
  readAutosave: () => ipcRenderer.invoke('project:readAutosave'),
  writeMediaFile: (name, data) => ipcRenderer.invoke('media:writeFile', name, data),
  defaultExportPath: (name) => ipcRenderer.invoke('export:defaultPath', name),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  showItemInFolder: (path) => ipcRenderer.send('shell:showItem', path),
  openExternal: (url) => ipcRenderer.send('shell:openExternal', url),

  importSources: (sources) => ipcRenderer.invoke('media:import', sources),
  thumbnails: (path, duration, count, height) => ipcRenderer.invoke('media:thumbnails', path, duration, count, height),
  waveform: (path, perSecond) => ipcRenderer.invoke('media:waveform', path, perSecond),
  detectSilences: (path, srcIn, srcDuration, thresholdDb, minDuration) => ipcRenderer.invoke('media:silences', path, srcIn, srcDuration, thresholdDb, minDuration),
  detectScenes: (path, srcIn, srcDuration, threshold) => ipcRenderer.invoke('media:scenes', path, srcIn, srcDuration, threshold),
  transcribe: (path) => ipcRenderer.invoke('media:transcribe', path),
  onTranscribeProgress: (cb) => listen('media:transcribeProgress', cb),

  exportStart: (settings, audio) => ipcRenderer.invoke('export:start', settings, audio),
  exportFrame: (jobId, jpeg) => ipcRenderer.invoke('export:frame', jobId, jpeg),
  exportFinish: (jobId) => ipcRenderer.invoke('export:finish', jobId),
  exportCancel: (jobId) => ipcRenderer.invoke('export:cancel', jobId),
  frameReaderOpen: (opts) => ipcRenderer.invoke('reader:open', opts),
  frameReaderNext: (id, index) => ipcRenderer.invoke('reader:next', id, index),
  frameReaderClose: (id) => ipcRenderer.invoke('reader:close', id),

  onMcpCall: (cb) => listen('mcp:call', cb),
  mcpResult: (id, result) => ipcRenderer.send('mcp:result', id, result),

  agentSend: (text) => ipcRenderer.invoke('agent:send', text),
  agentCancel: () => ipcRenderer.invoke('agent:cancel'),
  agentWarm: () => ipcRenderer.invoke('agent:warm'),
  agentReset: () => ipcRenderer.invoke('agent:reset'),
  agentPermission: (requestId, optionId) => ipcRenderer.send('agent:permission', requestId, optionId),
  onAgentEvent: (cb) => listen('agent:event', cb),

  mimicMeasure: (path, rows) => ipcRenderer.invoke('mimic:measure', path, rows),
  mimicStudy: (path, parts) => ipcRenderer.invoke('mimic:study', path, parts),
  mimicFrames: (path, times, width, rows) => ipcRenderer.invoke('mimic:frames', path, times, width, rows),
  mimicLoudness: (path, from, seconds) => ipcRenderer.invoke('mimic:loudness', path, from, seconds),
  mimicStyles: () => ipcRenderer.invoke('mimic:styles'),
  mimicSave: (style) => ipcRenderer.invoke('mimic:save', style),
  mimicDelete: (id) => ipcRenderer.invoke('mimic:delete', id),
  mimicKit: (id) => ipcRenderer.invoke('mimic:kit', id),
  mimicCheckPath: (keep) => ipcRenderer.invoke('mimic:checkPath', keep),
  mimicClaude: (prompt) => ipcRenderer.invoke('mimic:claude', prompt),
  mimicCancel: (path, study) => ipcRenderer.send('mimic:cancel', path, study),
  onMimicProgress: (cb) => listen('mimic:progress', cb),
  onMimicEvent: (cb) => listen('mimic:event', cb)
}

contextBridge.exposeInMainWorld('api', api)
