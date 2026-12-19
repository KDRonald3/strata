import assert from 'node:assert/strict'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Api } from '../server/api.ts'
import { changeProjectLink } from '../src/lib/component-projects.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import type { Project, Thread } from '../src/lib/model.ts'
import type { WorkspaceData } from '../src/lib/startup.ts'
import { linkedMachines } from './fixtures/t3-machines.ts'

const binary = process.env.STRATA_TEST_T3_BINARY
const isolated = () =>
  process.platform === 'linux' &&
  Object.values(networkInterfaces())
    .flat()
    .every((n) => n?.internal)

test(
  'installed T3 preserves parent exchanges in both directions across a machine link',
  {
    skip: !binary || (!isolated() && 'Requires a loopback-only Linux network namespace'),
    timeout: 90000,
  },
  async (t) => {
    assert(binary && isolated())
    const { host, peer } = await linkedMachines(t, binary, true)
    await host.client.connect('approval-required')
    // Reuse the temporary primary's session and keep all model files isolated.
    const names = ['T3CODE_HOME', 'STRATA_T3_BINARY', 'STRATA_MODEL_DIR']
    const previous = names.map((name) => [name, process.env[name]] as const)
    t.after(() => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    process.env.T3CODE_HOME = host.baseDir
    process.env.STRATA_T3_BINARY = binary
    process.env.STRATA_MODEL_DIR = join(host.data, 'no-model')
    const api = new Api(host.data)
    const server = createServer((req, res) => api.handle(req, res, req.url!))
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      assert(address && typeof address === 'object')
      const base = 'http://127.0.0.1:' + address.port + '/api/'
      const port = String(address.port)
      async function post<T>(path: string, data: unknown = {}) {
        const response = await fetch(base + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-strata': '1' },
          body: JSON.stringify(data),
          signal: t.signal,
        })
        const result = await response.json()
        assert.equal(response.status, 200, result.error)
        return result as T
      }
      async function exercise(parentMachine: typeof host, childMachine: typeof host, structuredOnly = false) {
        const os = exampleProject()
        os.threads = [{ ...newThread('Architecture', 'system'), agent: true }]
        const linked = changeProjectLink(
          { schema: 1, projects: [os] },
          { projectId: os.id, boardId: 'system', blockId: 'kernel' },
          undefined,
          { kind: 'create', name: 'Microkernel', includeCanvas: true },
        )
        const workspace = structuredClone(linked.workspace)
        const parent = workspace.projects.find((p) => p.id === os.id)!
        const child = workspace.projects.find((p) => p.id === linked.link!.projectId)!
        for (const project of [parent, child]) {
          const text = project === parent ? 'Review the OS.' : 'Consult the parent architect.'
          const createdAt = Date.now()
          project.threads[0].messages = [
            { id: 'request', role: 'user', mode: 'ask', text, createdAt },
            { id: 'reply', role: 'assistant', text: '', runId: project.id, createdAt },
          ]
        }
        let { revision } = await post<{ revision: number }>('save', {
          workspace,
          revision: (await post<WorkspaceData>('state')).revision,
          client: 'editor',
        })
        async function launch(project: Project, machine: typeof host) {
          const environmentId = machine === peer ? peer.environmentId : undefined
          let catalog = await host.catalog.catalog(environmentId)
          const model = () =>
            catalog.models.find((m) => m.model === 'strata-protocol-test' && m.instanceId === 'codex')
          for (let i = 0; i < 30 && !model(); i++) {
            await delay(200, undefined, { signal: t.signal })
            catalog = await host.catalog.catalog(environmentId)
          }
          const workspace = catalog.projects.find((p) => p.path === machine.cwd)
          const provider = model()
          assert(provider && workspace, 'Only the isolated provider can run this test.')
          await post('run', {
            revision,
            id: project.id,
            mode: 'ask',
            viaEnvironmentId: host.environmentId,
            projectId: project.id,
            threadId: project.threads[0].id,
            boardId: project.boards[0].id,
            target: {
              environmentId,
              environmentLabel: environmentId ? 'Remote' : 'Main',
              projectId: workspace.id,
              runtimeMode: 'approval-required',
              model: provider.model,
              instanceId: provider.instanceId,
            },
          })
          for (;;) {
            await delay(100, undefined, { signal: t.signal })
            const state = await post<WorkspaceData>('state')
            if (state.jobs.length) continue
            revision = state.revision
            const saved = state.workspace.projects.find((p) => p.id === project.id)!
            assert.equal(saved.threads[0].messages.at(-1)?.error, undefined)
            return state
          }
        }
        // Only the ordinary opening turn needs the fixed working-directory probe.
        const probe = join(parentMachine.cwd, '.both-running')
        await writeFile(probe, '')
        await launch(parent, parentMachine).finally(() => rm(probe))
        const endpoint = join(childMachine.cwd, '.strata-port')
        if (!structuredOnly) await writeFile(endpoint, port, { flag: 'wx', mode: 0o600 })
        const state = await launch(child, childMachine).finally(() => {
          if (!structuredOnly) return rm(endpoint)
        })
        async function refresh(project: Project, machine: typeof host) {
          const { threadId, environmentId } = state.connections[project.id].bindings[project.threads[0].id]
          assert.equal(environmentId, machine === peer ? peer.environmentId : undefined)
          const { thread } = await post<{ thread: Thread }>('t3/attach', {
            projectId: project.id,
            environmentId,
            externalId: threadId,
          })
          assert.equal(thread.id, project.threads[0].id)
          return thread.messages
        }
        const answer = (parentMachine === peer ? 'Remote' : 'Main') + ' answered Microkernel'
        const source = await refresh(child, childMachine)
        assert.equal(source.length, 2)
        assert.equal(source[0].text, 'Consult the parent architect.')
        assert.equal(source[1].text, 'Parent replied: ' + answer)
        if (structuredOnly) {
          // Confirm both native turns ran on the original child. A fresh
          // import must hide the transport pair even without any local IDs.
          const { environmentId, threadId } = state.connections[child.id].bindings[child.threads[0].id]
          const raw = await host.client.call<{ items: { type: string; text: string }[] }>('t3_thread_read', {
            environmentId,
            threadId,
            view: 'messages',
            afterPosition: -1,
            limit: 10,
            maxCharsPerItem: 2000,
          })
          const lines = raw.items.filter((m) => m.type === 'assistant_message' || m.type === 'user_message')
          assert.equal(lines.length, 4)
          assert.equal(lines[1].text, 'Consulting the parent.')
          assert.ok(lines[2].text.startsWith('Agent reply from Strata'))
          assert.equal(lines[3].text, source[1].text)
          const fresh = await host.catalog.transcript(environmentId, threadId)
          assert.deepEqual(
            fresh.thread.messages.map((m) => m.text),
            source.map((m) => m.text),
          )
        }
        const contact = source[1].activities?.find((a) => a.consultation)
        assert.equal(contact?.state, 'completed')
        assert.equal(contact.consultation?.direction, 'toParent')
        const destination = await refresh(parent, parentMachine)
        assert.equal(destination.length, 4)
        assert.equal(destination[2].text, 'Who owns the IRQ boundary?')
        assert.equal(destination[3].text, answer)
        for (const message of destination.slice(-2)) {
          assert.ok(message.remoteId)
          assert.equal(message.consultation?.direction, 'fromChild')
          assert.equal(message.consultation.exchangeId, contact.consultation.exchangeId)
        }
      }
      await t.test('primary child to linked parent', () => exercise(peer, host))
      await t.test('linked child to primary parent, with no snapshot access', () => exercise(host, peer))
      await t.test('linked child without Strata tools receives the reply in its original T3 thread', () =>
        exercise(host, peer, true),
      )
    } finally {
      api.close()
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await host.client.disconnect()
    }
  },
)
