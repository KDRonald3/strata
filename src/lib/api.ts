import { offlineHelp, remoteHost } from './workspace-host'

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export async function post<T>(route: string, data: unknown = {}, signal?: AbortSignal): Promise<T> {
  const text = JSON.stringify(data)
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Strata': '1' }
  let body: BodyInit = text
  // Avoid compressing the desktop loopback path, live commands or small edits.
  if (
    route === 'save' &&
    text.length >= 65536 &&
    globalThis.location?.protocol === 'https:' &&
    typeof CompressionStream !== 'undefined'
  ) {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
    const compressed = await new Response(stream).blob()
    if (compressed.size < text.length) {
      body = compressed
      headers['Content-Encoding'] = 'gzip'
    }
  }
  const response = await fetch('/api/' + route, {
    method: 'POST',
    headers,
    body,
    signal,
  })
  if (response.headers.get('content-type')?.includes('application/json')) {
    const json = await response.json()
    if (!response.ok) throw new ApiError(json.error || 'The operation failed.', response.status)
    return json as T
  }
  throw new Error(
    remoteHost ? 'Open Strata using its Tailscale link.' : 'Open Strata through its local server.',
  )
}

export function errorText(error: unknown) {
  if (error instanceof TypeError && error.message.includes('fetch'))
    return remoteHost ? offlineHelp : 'The local Strata server is unreachable.'
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

export function download(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.download = name.replace(/[\\/<>:"|?*]+/g, '-')
  a.href = URL.createObjectURL(blob)
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 3000)
}

export function downloadText(text: string, name: string, type = 'application/json') {
  download(new Blob([text], { type }), name)
}
