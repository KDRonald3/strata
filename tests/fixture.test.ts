import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { newThread } from '../src/lib/example.ts'
import type { Job, Workspace } from '../src/lib/model.ts'
import type { Machine, RemoteCatalog, RemoteThread, T3Status } from '../src/lib/remote.ts'

const preload = ['--import', 'tsx', '--import', './e2e/support/simulated-t3.ts']
const cwd = new URL('../', import.meta.url)
const env = {
  PATH: process.env.PATH,
  TMPDIR: tmpdir(),
  TEMP: tmpdir(),
  STRATA_SIMULATE_T3: '1',
  STRATA_DATA_DIR: tmpdir(),
}

test('T3 demo preload requires explicit opt-in and a dedicated temporary directory', () => {
  for (const overrides of [{ STRATA_SIMULATE_T3: '0' }, {}]) {
    const result = spawnSync(process.execPath, [...preload, '-e', ''], {
      cwd,
      env: { ...env, ...overrides },
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, overrides.STRATA_SIMULATE_T3 ? /STRATA_SIMULATE_T3=1/ : /temporary directory/)
  }
})

test(
  'the offline demo runs two independent agents, a proposal and a cancelled task through the live HTTP routes',
  { timeout: 15000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'strata-demo-'))
    const dev = !existsSync(new URL('../dist/index.html', import.meta.url))
    const server = spawn(
      process.execPath,
      [...preload, 'server/index.ts', '--port', '0', ...(dev ? ['--dev'] : [])],
      {
        cwd,
        env: {
          ...env,
          HOME: folder,
          STRATA_DATA_DIR: folder,
          STRATA_MODEL_DIR: join(folder, 'missing-model'),
          STRATA_SIMULATION_TICK_MS: '100',
        },
      },
    )
    t.after(async () => {
      if (server.exitCode === null && server.signalCode === null) {
        const exit = once(server, 'exit')
        server.kill()
        await exit
      }
      await rm(folder, { recursive: true, force: true })
    })
    let log = ''
    server.stderr.on('data', (chunk) => {
      log += chunk
    })
    const url = await new Promise<string>((resolve, reject) => {
      server.on('error', reject)
      server.on('exit', () => reject(new Error('Demo did not start. ' + log)))
      server.stdout.on('data', (chunk) => {
        log += chunk
        const address = log.match(/Strata running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
        if (address) resolve(address + '/api/')
      })
    })
    async function post<T>(path: string, input: object = {}): Promise<T> {
      const res = await fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-strata': '1' },
        body: JSON.stringify(input),
      })
      const data = await res.json()
      assert.equal(res.status, 200, JSON.stringify(data).slice(0, 300))
      return data as T
    }
    type State = { workspace: Workspace; revision: number; jobs: Job[] }
    assert.equal((await post<T3Status>('t3/status')).connected, true)
    const machines = await post<Machine[]>('t3/machines')
    assert.equal(machines.length, 3)
    assert(machines.every((m) => m.label.includes('Demo')))
    const [{ id: externalId }] = await post<RemoteThread[]>('t3/threads')
    const state = await post<State>('state')
    const project = state.workspace.projects[0]
    const projectId = project.id
    const requests = await Promise.all(
      machines.map(async (machine, i) => {
        const environmentId = machine.id
        const {
          projects: [repo],
          models: [provider],
        } = await post<RemoteCatalog>('t3/catalog', { environmentId })
        const id = ['driver', 'memory', 'cancel'][i]
        const thread = newThread(id, 'system')
        thread.messages.push(
          { role: 'user', text: 'Test ' + id, id: 'q', createdAt: Date.now() },
          { role: 'assistant', text: '', runId: id, id: 'a', createdAt: Date.now() },
        )
        project.threads.push(thread)
        return {
          id,
          threadId: thread.id,
          projectId,
          boardId: 'system',
          mode: 'delegate',
          target: {
            environmentId,
            environmentLabel: machine.label,
            model: provider.model,
            instanceId: provider.instanceId,
            projectId: repo.id,
            runtimeMode: 'approval-required',
          },
        }
      }),
    )
    const { revision } = await post<State>('save', {
      workspace: state.workspace,
      revision: state.revision,
      client: 'demo',
    })
    await Promise.all(requests.map((r) => post('run', { ...r, revision })))
    await post('cancel', { id: 'cancel' })
    async function settled() {
      let next = await post<State>('state')
      while (next.jobs.length) {
        await delay(70)
        next = await post<State>('state')
      }
      return next
    }
    const next = await settled()
    const [driver, memory, cancelled] = requests.map((r) =>
      next.workspace.projects[0].threads.find((t) => t.id === r.threadId)!.messages.at(-1)!,
    )
    assert.match(driver.text, /simulated crash/)
    assert(driver.activities?.some((a) => a.kind === 'command' && a.state === 'completed'))
    assert(driver.activities?.some((a) => a.kind === 'agent' && a.state === 'completed'))
    assert.equal(memory.proposal?.changes[0].after?.id, 'virtual-memory')
    assert.equal(memory.proposal?.status, 'pending')
    assert.equal(cancelled.stopped, true)
    await post('t3/attach', { projectId, externalId })
    const imported = await post<State>('state')
    const thread = imported.workspace.projects[0].threads[0]
    assert.equal(thread.messages.length, 2)
    thread.messages.push(
      { role: 'user', text: 'What about page isolation?', id: 'q', createdAt: Date.now() },
      { role: 'assistant', id: 'a', text: '', runId: 'continue', createdAt: Date.now() },
    )
    const saved = await post<State>('save', {
      workspace: imported.workspace,
      revision: imported.revision,
      client: 'demo',
    })
    await post('run', {
      id: 'continue',
      mode: 'ask',
      boardId: 'system',
      threadId: thread.id,
      projectId,
      revision: saved.revision,
    })
    const answer = (await settled()).workspace.projects[0].threads[0].messages.at(-1)!
    assert.match(answer.text, /page tables private/)
    assert.equal(answer.proposal, undefined)
  },
)
