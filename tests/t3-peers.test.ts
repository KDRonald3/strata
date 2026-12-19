import assert from 'node:assert/strict'
import { test } from 'node:test'
import { linkedMachines } from './fixtures/t3-machines.ts'

const binary = process.env.STRATA_TEST_T3_BINARY

// Opt in with the absolute path to an installed T3 executable. Both peers and the
// one-way link exist only for this test. It never starts a thread or invokes a model.
test(
  'T3 routes catalog reads to a linked computer and caps its access',
  {
    skip: !binary,
    timeout: 90000,
  },
  async (t) => {
    assert(binary)
    const { host, peer } = await linkedMachines(t, binary)

    for (const access of ['read-only', 'approval-required', 'full-access'] as const) {
      t.signal.throwIfAborted()
      await host.client.connect(access)
      const machines = await host.catalog.machines()
      assert.equal(machines.length, 2)
      assert.equal(machines.find((m) => m.local)?.access, access)
      const remote = machines.find((m) => m.id === peer.environmentId)
      assert(remote?.id)
      assert.equal(remote.status, 'reachable')
      assert.equal(remote.access, 'auto')
      const catalog = await host.catalog.catalog(remote.id)
      assert.equal(catalog.runtimeMode, access === 'full-access' ? 'auto' : 'approval-required')
      const project = catalog.projects.find((p) => p.path === peer.cwd)
      assert(project)
      assert(!catalog.projects.some((p) => p.path === host.cwd))
      assert.deepEqual(await host.catalog.threads(remote.id, project.id), [])
    }
    const cancel = new AbortController()
    const pending = host.client.call('t3_project_list', { environmentId: peer.environmentId }, cancel.signal)
    cancel.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    assert((await host.catalog.catalog()).projects.some((p) => p.path === host.cwd))
    await host.client.disconnect()
    assert.equal((await host.client.discover()).connected, false)
  },
)
