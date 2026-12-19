import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { readFile } from 'node:fs/promises'

// Only the second, explicitly configured systemd socket trusts Serve's headers.
// The first one remains a desktop-only endpoint, even if Host is rewritten.
export async function loadTailnet(path: string) {
  const config: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!config || typeof config !== 'object') throw new Error('Invalid Tailscale configuration.')
  const { dns, login, port, t3Proxy } = config as Record<string, unknown>
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  if (
    typeof dns !== 'string' ||
    !new RegExp('^' + label + '[.]' + label + '[.]ts[.]net$').test(dns) ||
    typeof login !== 'string' ||
    !/^[\x21-\x2b\x2d-\x7e]+$/.test(login) ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535
  )
    throw new Error('Invalid Tailscale configuration.')
  const host = dns + ':4317'
  // Only rewrite browser links when the root Serve route points to this
  // exact local T3 runtime. A pinned remote T3 supplies its own HTTPS origin.
  const t3Link = typeof t3Proxy === 'string' ? { proxy: t3Proxy, origin: 'https://' + dns } : undefined
  return { dns, short: dns.split('.')[0], login, port, host, origin: 'https://' + host, t3Link }
}
export type Tailnet = Awaited<ReturnType<typeof loadTailnet>>

function tailnetAddress(ip: string) {
  if (isIP(ip) === 6) return ip.toLowerCase().startsWith('fd7a:115c:a1e0:')
  if (isIP(ip) !== 4) return false
  const [first, second] = ip.split('.').map(Number)
  return first === 100 && second >= 64 && second < 128
}

export function tailnetRequest(req: IncomingMessage, config: Tailnet) {
  const h = req.headers
  const host = h.host
  if (
    !host ||
    h['x-forwarded-host'] !== host ||
    h['tailscale-user-login'] !== config.login ||
    !tailnetAddress(String(h['x-forwarded-for'] ?? ''))
  )
    return 'deny'
  if (
    host === config.host &&
    h['x-forwarded-proto'] === 'https' &&
    (h.origin === undefined || h.origin === config.origin)
  )
    return 'workspace'
  // Serve strips the /strata mount and omits X-Forwarded-Proto for HTTP.
  // Never reflect a request target, query string, or header in the redirect.
  if (
    (host === config.short || host === config.dns) &&
    h['x-forwarded-proto'] === undefined &&
    (h.origin === undefined || h.origin === 'http://' + host) &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    req.url === '/'
  )
    return 'shortcut'
  return 'deny'
}
