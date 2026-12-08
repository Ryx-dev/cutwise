// Built-in MCP server: exposes the editor's tools over Streamable HTTP on 127.0.0.1.
// Tool calls are forwarded to the editor window, which owns the project state.
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { MCP_INSTRUCTIONS, TOOLS, toolTimeout } from '../shared/tools.ts'
import type { ToolResult } from '../shared/types.ts'

export type ToolCaller = (name: string, args: unknown, timeoutMs: number) => Promise<ToolResult>

export interface McpHttp {
  url: string
  close(): Promise<void>
}

const listListeners = new Set<() => void>()
/** Resolves true when an MCP client lists our tools (agents connect after their session starts). */
export function waitForToolsList(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer)
      listListeners.delete(hit)
      resolve(ok)
    }
    const hit = (): void => done(true)
    const timer = setTimeout(() => done(false), timeoutMs)
    listListeners.add(hit)
  })
}

function makeServer(call: ToolCaller, version: string): Server {
  const server = new Server({ name: 'cutwise', version }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS })
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listListeners.forEach((f) => f())
    return {
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: 'object'; [k: string]: unknown },
        ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {})
      }))
    }
  })
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await call(req.params.name, req.params.arguments ?? {}, toolTimeout(req.params.name))
    return {
      content: r.content.map((c) => (c.type === 'image' ? { type: 'image' as const, data: c.data ?? '', mimeType: c.mimeType ?? 'image/jpeg' } : { type: 'text' as const, text: c.text ?? '' })),
      isError: r.isError
    }
  })
  return server
}

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function tokenOk(header: string | undefined, token: string): boolean {
  const got = Buffer.from(/^Bearer\s+(.+)$/i.exec(header ?? '')?.[1]?.trim() ?? '')
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

function listen(srv: HttpServer, first: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = first
    const onError = (e: NodeJS.ErrnoException): void => {
      if (e.code === 'EADDRINUSE' && port < first + 10) {
        port++
        tryPort()
      } else reject(e)
    }
    const tryPort = (): void => {
      srv.once('error', onError)
      srv.listen(port, '127.0.0.1', () => {
        srv.off('error', onError)
        resolve(port)
      })
    }
    tryPort()
  })
}

/** Start the HTTP endpoint at http://127.0.0.1:<port>/mcp (next free port if taken). */
export async function startMcpServer(o: { port: number; token: string; version: string; call: ToolCaller }): Promise<McpHttp> {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== '/mcp') return reply(res, 404, 'Not found')
    // DNS-rebinding protection: loopback Host only, no browser pages (they send Origin), bearer token required
    const host = (req.headers.host ?? '').replace(/:\d+$/, '')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return reply(res, 403, 'Forbidden host')
    if (req.headers.origin) return reply(res, 403, 'Browser origins are not allowed')
    if (!tokenOk(req.headers.authorization, o.token)) return reply(res, 401, 'Missing or wrong bearer token (see Cutwise settings)')
    if (req.method !== 'POST') return reply(res, 405, 'Method not allowed', { Allow: 'POST' })
    const server = makeServer(o.call, o.version)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch (e) {
      if (!res.headersSent) reply(res, 500, e instanceof Error ? e.message : String(e))
    }
  }
  const http = createServer((req, res) => void handle(req, res))
  const port = await listen(http, o.port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections()
        http.close(() => resolve())
      })
  }
}
