import type { Activity, Message } from '../src/lib/model.ts'

export type DesignTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  call: (args: unknown) => Promise<string>
}
export type RunEvent = { type: 'text'; delta: string } | ({ type: 'activity' } & Activity)
export type RunOptions = {
  signal: AbortSignal
  onEvent: (event: RunEvent) => void
  // The handler is valid only while the original, steerable turn is active.
  onSteer?: (send?: (message: Message) => Promise<void>) => void
  tools: DesignTool[]
  model?: string
}
export type Runner = { run(options: RunOptions): Promise<string> }
