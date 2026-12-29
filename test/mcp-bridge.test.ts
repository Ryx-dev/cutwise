import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { startMcpServer } from '../src/main/mcp-server.ts'

type Reply = { id: number; result?: { tools?: unknown[]; content?: { text: string }[] }; error?: { message: string } }

/** Send lines to the bridge, close stdin, and collect its replies by id once it exits. */
async function talk(url: string, token: string, messages: object[]): Promise<Map<number, Reply>> {
  const proc = spawn(process.execPath, ['resources/mcp-bridge.cjs', url], { env: { ...process.env, CUTWISE_MCP_TOKEN: token }, stdio: ['pipe', 'pipe', 'inherit'] })
  const replies = new Map<number, Reply>()
  createInterface({ input: proc.stdout }).on('line', (l) => {
    const r = JSON.parse(l) as Reply
    replies.set(r.id, r)
  })
  proc.stdin.end(messages.map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join(''))
  await new Promise((resolve) => proc.on('close', resolve))
  return replies
}
const initialize = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }

test('the stdio bridge lists and calls the editor tools', async () => {
  const mcp = await startMcpServer({ port: 47337, token: 'secret', version: '1', call: async (name, args) => ({ content: [{ type: 'text', text: `${name} ${JSON.stringify(args)} ✓` }] }) })
  try {
    const got = await talk(mcp.url, 'secret', [
      initialize,
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'get_project', arguments: { detail: true } } }
    ])
    assert.deepEqual([...got.keys()].sort(), [1, 2, 3])
    assert.ok(got.get(2)!.result!.tools!.length > 20)
    assert.equal(got.get(3)!.result!.content![0].text, 'get_project {"detail":true} ✓')

    const denied = await talk(mcp.url, 'wrong', [initialize])
    assert.match(denied.get(1)!.error!.message, /bearer token/)
  } finally {
    await mcp.close()
  }
  const closed = await talk(mcp.url, 'secret', [initialize])
  assert.match(closed.get(1)!.error!.message, /not running/)
})
