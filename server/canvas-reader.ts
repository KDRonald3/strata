import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectConnection } from '../src/lib/remote.ts'
import type { Storage } from './storage.ts'
import { SnapshotError } from './snapshot-error.ts'

const denied =
  'No canvas read access for this T3 agent. Ask the owner to issue a key in Strata under Agents → Canvas read access.'

// Only public keys live on the Strata host. The connector signs the exact
// MCP request with T3's own thread ID, outside the model's tool arguments.
export class CanvasReaders {
  private trusted = new Map<string, KeyObject>()
  private seen = new Map<string, number>()

  constructor(
    data: string,
    private readonly store: Storage,
  ) {
    const dir = join(data, 'canvas-readers')
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/^[\w-]+\.pem$/.test(file.name)) continue
      try {
        const key = createPublicKey(readFileSync(join(dir, file.name)))
        if (key.asymmetricKeyType === 'ed25519') this.trusted.set(file.name.slice(0, -4), key)
      } catch {
        console.warn('Strata ignored an invalid canvas reader public key.')
      }
    }
  }

  configured(machine: string) {
    return this.trusted.has(machine)
  }

  connection(projectId: string): ProjectConnection {
    const config = this.store.config(projectId)
    const primary = this.store.primaryId()
    for (const [id, binding] of Object.entries(config.bindings)) {
      config.canvasReaders ??= [...this.trusted.keys()]
      const machine = binding.environmentId ?? primary
      const key = machine && this.store.canvasKey(machine, binding.threadId)
      if (key) (config.canvasKeys ??= {})[id] = key
    }
    return config
  }

  authorize(header: string | string[] | undefined, body: unknown) {
    const parts = typeof header === 'string' ? header.split('.') : []
    const [machine, encoded, time, nonce, signature] = parts
    const key = this.trusted.get(machine)
    const now = Date.now()
    if (
      parts.length !== 5 ||
      !key ||
      !/^\d+$/.test(time) ||
      Math.abs(now - Number(time)) > 60_000 ||
      !/^[\da-f-]{36}$/.test(nonce) ||
      this.seen.has(nonce) ||
      !verify(
        null,
        Buffer.from(parts.slice(0, 4).join('.') + '.' + JSON.stringify(body)),
        key,
        Buffer.from(signature, 'base64url'),
      )
    )
      throw new SnapshotError('Use the Strata canvas connector in a T3 agent session.')
    for (const [id, expires] of this.seen) if (expires < now) this.seen.delete(id)
    this.seen.set(nonce, Number(time) + 60_000)
    const native = Buffer.from(encoded, 'base64url').toString()
    const grant = this.store.canvasKey(machine, native)
    if (!grant) throw new SnapshotError(denied)
    return () => {
      if (this.store.canvasKey(machine, native)?.id !== grant.id) throw new SnapshotError(denied)
      return grant
    }
  }
}
