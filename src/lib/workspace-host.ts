// Display only. The server authenticates the connection independently.
const origin = globalThis.location
export const remoteHost =
  origin?.protocol === 'https:' && origin.hostname.endsWith('.ts.net')
    ? origin.hostname.split('.')[0]
    : undefined
export const workspaceComputer = remoteHost ?? 'this computer'
export const savedLabel = remoteHost ? 'Saved to ' + remoteHost : 'Saved locally'
export const offlineHelp = remoteHost
  ? 'Can’t reach Strata on ' + remoteHost + '. Check Tailscale and try again.'
  : 'The local server is offline. Start it again to resume saving.'
