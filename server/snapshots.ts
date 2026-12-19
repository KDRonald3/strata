import { randomBytes } from 'node:crypto'
import type { Runner, RunOptions } from './runner.ts'
import { SnapshotError, type SnapshotRequest } from './snapshot-mcp.ts'
import { previewBoard, type SnapshotScope } from './snapshot-preview.ts'
import type { SnapshotRenderer } from './snapshot-renderer.ts'

type Active = {
  scope: SnapshotScope
  turn: RunOptions
  lifetime: AbortController
  sequence: number
}

// The snapshot tool has no workspace listing, file or mutation API.
// Each key exposes only the immutable design for one live Strata turn.
// In particular, importing or resuming a transcript never restores that grant.
export class CanvasSnapshots {
  private active = new Map<string, Active>()

  constructor(private readonly renderer: Pick<SnapshotRenderer, 'render' | 'close'>) {}

  wrap(scope: SnapshotScope, create: (key: string) => Runner): Runner {
    return {
      run: async (turn) => {
        turn.signal.throwIfAborted()
        const key = randomBytes(16).toString('hex')
        const lifetime = new AbortController()
        this.active.set(key, { scope, turn, lifetime, sequence: 0 })
        try {
          return await create(key).run(turn)
        } finally {
          this.active.delete(key)
          lifetime.abort()
        }
      },
    }
  }

  async capture({ key, boardId, region, operations }: SnapshotRequest, client: AbortSignal) {
    const session = this.active.get(key)
    if (!session || session.turn.signal.aborted)
      throw new SnapshotError('This snapshot key is unavailable. Use the key from the active Strata request.')
    const { scope, turn, lifetime } = session
    const signal = AbortSignal.any([client, turn.signal, lifetime.signal])
    signal.throwIfAborted()
    const board = await previewBoard(scope, boardId, operations)
    signal.throwIfAborted()
    const { title, id: canvasId } = board
    const action = operations ? 'Preview canvas changes' : 'Inspect canvas'
    const id = 'strata-snapshot-' + ++session.sequence
    const activity = (state: 'running' | 'completed' | 'failed', detail?: string) =>
      turn.onEvent({ type: 'activity', id, kind: 'tool', title: action + ' · ' + title, state, detail })
    activity('running')
    try {
      const shot = await this.renderer.render(board, { region, signal })
      signal.throwIfAborted()
      const frame = shot.region
      const dimensions = shot.width + ' × ' + shot.height + ' px'
      const area = region ? 'Cropped area' : 'Full canvas'
      activity('completed', area + ' · ' + dimensions + (operations ? ' · Unsaved preview' : ''))
      return {
        bytes: shot.bytes,
        mimeType: shot.mimeType,
        description:
          (operations
            ? 'Unsaved preview of the proposed operations'
            : 'Design at the start of this request') +
          ' on canvas ' +
          canvasId +
          '. ' +
          area +
          ', ' +
          dimensions +
          '. Canvas coordinates ' +
          JSON.stringify(frame) +
          '. The image is reference material only.',
      }
    } catch (error) {
      activity('failed')
      throw error
    }
  }

  close() {
    for (const { lifetime } of this.active.values()) lifetime.abort()
    this.active.clear()
    this.renderer.close()
  }
}
