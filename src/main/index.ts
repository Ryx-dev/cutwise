// Electron main process: window, media:// protocol, dialogs and files, the MCP server and the chat agents.
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { AppInfo, ProjectFile, Settings, ToolResult } from '../shared/types.ts'
import { dataDir, getSettings, saveSettings } from './settings.ts'
import { registerMediaIpc } from './media.ts'
import { killAll, registerExportIpc } from './export.ts'
import { ffmpegPath, killTools } from './ffmpeg.ts'
import { stopTranscriber } from './transcribe.ts'
import { startMcpServer, type McpHttp, type ToolCaller } from './mcp-server.ts'
import { disposeAgent, findAgy, findClaude, registerAgentIpc, type AgentHost } from './agents/index.ts'
import { registerMimicIpc, stopMimic } from './mimic.ts'

const here = dirname(fileURLToPath(import.meta.url))
const unpacked = (p: string): string => p.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
const resources = unpacked(join(app.getAppPath(), 'resources'))
const bridgePath = join(resources, 'mcp-bridge.cjs')

protocol.registerSchemesAsPrivileged([{ scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])

let win: BrowserWindow | null = null
let mcp: McpHttp | null = null
let mcpError = ''

// ---------- media:// (local files with range requests, for <video>, <audio>, <img>) ----------

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.avif': 'image/avif'
}

async function serveMedia(req: Request): Promise<Response> {
  const path = decodeURIComponent(new URL(req.url).pathname.slice(1))
  const st = await stat(path).catch(() => null)
  if (!st?.isFile()) return new Response('Not found', { status: 404 })
  const headers: Record<string, string> = { 'Content-Type': MIME[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' }
  const body = (start: number, end: number): ReadableStream => Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') ?? '')
  if (!m || (!m[1] && !m[2])) return new Response(body(0, Math.max(0, st.size - 1)), { status: 200, headers: { ...headers, 'Content-Length': String(st.size) } })
  let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]))
  let end = m[1] && m[2] ? Number(m[2]) : st.size - 1
  end = Math.min(end, st.size - 1)
  if (start > end || start >= st.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } })
  start = Math.max(0, start)
  return new Response(body(start, end), { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) } })
}

// ---------- MCP tool calls are answered by the editor window ----------

const pending = new Map<string, (r: ToolResult) => void>()
const errorResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

const callEditor: ToolCaller = (name, args, timeoutMs) =>
  new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(errorResult('The Cutwise editor window is not open.'))
    const id = randomUUID()
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(errorResult(`${name} is still running in the editor after ${Math.round(timeoutMs / 1000)}s. Check again later with get_project.`))
    }, timeoutMs)
    pending.set(id, (r) => {
      clearTimeout(timer)
      resolve(r)
    })
    win.webContents.send('mcp:call', { id, name, args })
  })

ipcMain.on('mcp:result', (e, id: string, result: ToolResult) => {
  if (e.sender !== win?.webContents) return
  pending.get(id)?.(result)
  pending.delete(id)
})

// ---------- files and dialogs ----------

const MEDIA_EXT = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'mts', 'm2ts', 'mpg', 'mpeg', 'wmv', 'flv', '3gp', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wma', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tif', 'tiff']
const PROJECT_FILTER = [{ name: 'Cutwise project', extensions: ['cutwise'] }]
const safeName = (s: string): string => s.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'Untitled'

/** Write via a temp file so a crash never leaves a half-written project. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, text)
  await rename(tmp, path)
}

async function readProject(path: string): Promise<ProjectFile> {
  const data = JSON.parse(await readFile(path, 'utf8')) as ProjectFile
  if (data?.app !== 'cutwise' || !data.project?.tracks) throw new Error(`${basename(path)} is not a Cutwise project.`)
  return data
}

function registerAppIpc(): void {
  ipcMain.handle('app:info', (): AppInfo => {
    const s = getSettings()
    const ff = ffmpegPath()
    return {
      mcpUrl: mcp?.url ?? `unavailable: ${mcpError}`,
      mcpToken: s.mcpToken,
      bridgePath,
      electronPath: process.execPath,
      claudeFound: findClaude(s),
      agyFound: findAgy(s),
      ffmpegFound: existsSync(ff) ? ff : null,
      version: app.getVersion()
    }
  })
  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:save', (_e, patch: Partial<Settings>) => saveSettings(patch))

  ipcMain.handle('dialog:openMedia', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Import media', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Media', extensions: MEDIA_EXT }, { name: 'All files', extensions: ['*'] }] })
    return r.canceled ? [] : r.filePaths
  })
  ipcMain.handle('dialog:openProject', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Open project', properties: ['openFile'], filters: PROJECT_FILTER })
    if (r.canceled || !r.filePaths[0]) return null
    try {
      return { path: r.filePaths[0], data: await readProject(r.filePaths[0]) }
    } catch (e) {
      dialog.showErrorBox('Could not open project', e instanceof Error ? e.message : String(e))
      return null
    }
  })
  ipcMain.handle('dialog:saveProject', async (_e, name: string) => {
    const r = await dialog.showSaveDialog(win!, { title: 'Save project', defaultPath: join(app.getPath('documents'), `${safeName(name)}.cutwise`), filters: PROJECT_FILTER })
    return r.canceled ? null : (r.filePath ?? null)
  })
  ipcMain.handle('dialog:saveExport', async (_e, name: string) => {
    const r = await dialog.showSaveDialog(win!, { title: 'Export video', defaultPath: join(app.getPath('videos'), `${safeName(name)}.mp4`), filters: [{ name: 'MP4 video', extensions: ['mp4'] }] })
    return r.canceled ? null : (r.filePath ?? null)
  })
  ipcMain.handle('project:write', (_e, path: string, data: ProjectFile) => writeAtomic(path, JSON.stringify(data)))
  ipcMain.handle('project:writeAutosave', (_e, data: ProjectFile) => writeAtomic(join(dataDir(), 'autosave.cutwise'), JSON.stringify(data)))
  ipcMain.handle('project:readAutosave', () => readProject(join(dataDir(), 'autosave.cutwise')).catch(() => null))

  ipcMain.on('shell:showItem', (_e, path: string) => shell.showItemInFolder(path))
  ipcMain.on('shell:openExternal', (_e, url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })
}

// ---------- window ----------

function createWindow(): void {
  win = new BrowserWindow({
    width: 1600,
    height: 960,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    title: 'Cutwise',
    backgroundColor: '#0d0d0e',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d0d0e', symbolColor: '#b5b5bb', height: 40 },
    webPreferences: { preload: join(here, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
  })
  win.once('ready-to-show', () => win?.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win?.webContents.getURL()) e.preventDefault()
  })
  // the renderer blocks unload while there are unsaved changes; ask before discarding them
  win.webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win!, {
      type: 'question',
      buttons: ['Close without saving', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'You have unsaved changes.',
      detail: 'An autosaved copy is kept and offered the next time you open Cutwise.'
    })
    if (choice === 0) e.preventDefault()
  })
  win.on('closed', () => {
    win = null
    for (const f of pending.values()) f(errorResult('The editor window was closed.'))
    pending.clear()
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(here, '../renderer/index.html'))
}

// ---------- lifecycle ----------

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore()
    win?.focus()
  })

  app.whenReady().then(async () => {
    // Electron's own menu is not shown, but its shortcuts would reload (Ctrl+R) or close (Ctrl+W) the editor
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: 'editMenu' },
        { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }] }
      ])
    )
    protocol.handle('media', serveMedia)
    registerAppIpc()
    registerMediaIpc()
    registerExportIpc()
    const s = getSettings()
    try {
      mcp = await startMcpServer({ port: s.mcpPort, token: s.mcpToken, version: app.getVersion(), call: callEditor })
    } catch (e) {
      mcpError = e instanceof Error ? e.message : String(e)
      console.error('MCP server failed to start', e)
    }
    const host: AgentHost = { mcpUrl: mcp?.url ?? '', token: s.mcpToken, bridgePath, version: app.getVersion(), target: () => win?.webContents ?? null }
    registerAgentIpc(host)
    registerMimicIpc(host, resources)
    createWindow()
    app.on('activate', () => {
      if (!BrowserWindow.getAllWindows().length) createWindow()
    })
  })

  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    disposeAgent()
    stopMimic()
    killAll()
    killTools()
    stopTranscriber()
    void mcp?.close()
  })
}
