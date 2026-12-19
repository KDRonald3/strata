// A stdio server is launched by T3 for a specific native thread. Keep the
// signing key here, outside the model's tools, arguments and conversation.
import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [origin, machine, file] = process.argv.slice(2)
if (origin === '--init') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(machine, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  process.stdout.write(publicKey.export({ type: 'spki', format: 'pem' }))
  process.exit(0)
}

const url = new URL('/api/agent/reader', origin)
if (
  url.origin !== origin ||
  !(
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
  ) ||
  !/^[\w-]+$/.test(machine)
)
  throw new Error('Use a private HTTPS or loopback Strata origin and a T3 environment ID.')
const stat = statSync(file)
if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)))
  throw new Error('Keep the Strata connector key private to this user.')
const privateKey = createPrivateKey(readFileSync(file))
const thread = process.env.T3CODE_MCP_SERVER === '1' && process.env.T3CODE_THREAD_ID
const active = new Map()
async function forward(line) {
  let message
  try {
    message = JSON.parse(line)
    const { id, method } = message
    if (id === undefined) {
      if (method === 'notifications/cancelled') active.get(message.params?.requestId)?.abort()
      return
    }
    const headers = { 'content-type': 'application/json' }
    const body = JSON.stringify(message)
    if (method === 'tools/call' && thread) {
      const proof = [machine, Buffer.from(thread).toString('base64url'), Date.now(), randomUUID()].join('.')
      const signature = sign(null, Buffer.from(proof + '.' + body), privateKey)
      headers['x-strata-reader'] = proof + '.' + signature.toString('base64url')
    }
    const controller = new AbortController()
    active.set(id, controller)
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
    })
    const result = await res.json()
    if (result.jsonrpc !== '2.0' || result.id !== id) throw new Error()
    console.log(JSON.stringify(result))
  } catch {
    if (message?.id !== undefined && !active.get(message.id)?.signal.aborted)
      console.log(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: 'Cannot reach the Strata canvas reader.' },
        }),
      )
  } finally {
    active.delete(message?.id)
  }
}
const input = createInterface({ input: process.stdin })
input.on('line', forward)
input.on('close', () => {
  for (const controller of active.values()) controller.abort()
})
