// stdio to HTTP bridge for MCP clients that cannot use Cutwise's HTTP endpoint directly.
// Usage: node mcp-bridge.cjs <url>, with the bearer token in CUTWISE_MCP_TOKEN.
// One JSON-RPC message per line on stdin becomes one POST; the reply goes to stdout as one line.
const { request } = require('node:http')
const { createInterface } = require('node:readline')

const url = process.argv[2]
const token = process.env.CUTWISE_MCP_TOKEN
if (!url || !token) {
  console.error('Usage: node mcp-bridge.cjs <url> (token in CUTWISE_MCP_TOKEN)')
  process.exit(1)
}

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

/** Requests wait as long as the editor needs: transcribing can take many minutes. */
function post(line) {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, 'Content-Length': Buffer.byteLength(line) } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', reject)
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').trim()
          if (res.statusCode === 202 || !body) return resolve(null)
          try {
            resolve(JSON.parse(body))
          } catch {
            reject(new Error(`Cutwise answered HTTP ${res.statusCode} with something other than JSON`))
          }
        })
      }
    )
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error('Cutwise is not running. Open it and try again.') : e))
    req.end(line)
  })
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return
  let id
  try {
    id = JSON.parse(line).id
    const reply = await post(line)
    // errors from the HTTP layer carry no id; give them the one the client is waiting for
    if (reply && id !== undefined) write(Array.isArray(reply) ? reply : { ...reply, id: reply.id ?? id })
  } catch (e) {
    if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message } })
    else console.error(e.message)
  }
})
