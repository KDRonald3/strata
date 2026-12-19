import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SemanticIndex, modelDirectory, modelFiles } from '../server/semantic.ts'
import { semanticQuery } from '../src/lib/search.ts'

const installed = Object.keys(modelFiles).every((file) => existsSync(join(modelDirectory(), file)))
const model = { skip: !installed && 'Install the model with node scripts/prepare-search.mjs' }

function useEnv(t: TestContext, name: string, value: string) {
  const old = process.env[name]
  process.env[name] = value
  t.after(() => {
    if (old === undefined) delete process.env[name]
    else process.env[name] = old
  })
}

async function waitUntil(done: () => boolean) {
  const deadline = Date.now() + 15_000
  while (!done()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for the local search index')
    await delay(10)
  }
}

test('missing or damaged assets disable embeddings without initiating a download', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'strata-search-'))
  useEnv(t, 'STRATA_MODEL_DIR', dir)
  const db = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const missing = new SemanticIndex(db)
  assert.equal(missing.status().available, false)
  assert.match(missing.status().error ?? '', /prepare-search/)
  assert.deepEqual(await missing.search('disk'), [])
  missing.close()

  for (const file of Object.keys(modelFiles)) writeFileSync(join(dir, file), 'corrupt')
  const damaged = new SemanticIndex(db)
  damaged.update([{ id: 'bad', text: 'Disk access' }])
  assert.deepEqual(await damaged.search('disk'), [])
  await waitUntil(() => !damaged.status().available)
  assert.match(damaged.status().error ?? '', /prepare-search/)
  damaged.close()
})

test(
  'an idle index keeps vectors, reuses identical queries and applies the latest pins and scope',
  model,
  async (t) => {
    useEnv(t, 'STRATA_SEARCH_IDLE_MS', '25')
    const db = new DatabaseSync(':memory:')
    let index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    const here = { projectId: 'here', kind: 'message' as const, pinned: true }
    const away = { ...here, projectId: 'away' }
    const docs = [
      { id: 'a', text: 'Boot the kernel from the internal drive.', metadata: here },
      { id: 'b', text: 'Boot the kernel from removable storage.', metadata: away },
    ]
    const query = 'Where does the OS start?'
    const pinned = { projectId: 'here', filter: 'Pinned' as const }
    assert.equal(index.resident, false)
    index.update(docs)
    assert.equal(index.resident, true)
    const [a, b] = await Promise.all([
      index.search(query, 1, pinned),
      index.search(query, 1, { ...pinned, projectId: 'away' }),
    ])
    assert.deepEqual(
      a.map((hit) => hit.id),
      ['a'],
    )
    assert.deepEqual(
      b.map((hit) => hit.id),
      ['b'],
    )
    await waitUntil(() => !index.resident)
    assert.deepEqual(index.status(), { available: true, ready: true, indexed: 2, total: 2 })
    const writes = db.prepare('SELECT total_changes() AS n').get()?.n
    index.update([
      { ...docs[0], metadata: { ...here, pinned: false } },
      { ...docs[1], metadata: here },
    ])
    assert.deepEqual(await index.search(query, 1, pinned), b)
    assert.equal(index.resident, false)
    index.close()

    index = new SemanticIndex(db)
    index.update(docs)
    assert.equal(index.status().ready, true)
    assert.equal(index.resident, false)
    assert.equal(db.prepare('SELECT total_changes() AS n').get()?.n, writes)
    assert.deepEqual(await index.search('No matching scope', 10, { ...pinned, projectId: 'none' }), [])
    assert.equal(index.resident, false)
    assert.deepEqual(await index.search(query, 1, pinned), a)
    await waitUntil(() => !index.resident)
    assert.equal(index.enabled, true)
    const pending = [index.search('First unknown query'), index.search('Another'), index.search('Another')]
    assert.equal(index.resident, true)
    index.close()
    assert.deepEqual(await Promise.all(pending), [[], [], []])
    assert.equal(index.resident, false)
  },
)

test(
  'preparing an empty search releases unused inference and a real query can join warmup',
  model,
  async (t) => {
    useEnv(t, 'STRATA_SEARCH_IDLE_MS', '80')
    const db = new DatabaseSync(':memory:')
    const index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    index.prepare()
    assert.equal(index.resident, false)
    index.update([{ id: 'kernel', text: 'Kernel services are independently replaceable.' }])
    await waitUntil(() => !index.resident)
    const writes = db.prepare('SELECT total_changes() AS n').get()?.n
    index.prepare()
    index.prepare()
    assert.equal(index.resident, true)
    await waitUntil(() => !index.resident)
    assert.equal(index.status().ready, true)
    index.prepare()
    const hits = await index.search('modular kernel')
    assert.equal(hits[0]?.id, 'kernel')
    assert.equal(db.prepare('SELECT total_changes() AS n').get()?.n, writes)
    await waitUntil(() => !index.resident)
    index.close()
    index.prepare()
    assert.equal(index.resident, false)
  },
)

test('repeated cold starts survive edits that supersede a complete in-flight batch', model, async (t) => {
  useEnv(t, 'STRATA_SEARCH_IDLE_MS', '15')
  const db = new DatabaseSync(':memory:')
  const index = new SemanticIndex(db)
  t.after(() => {
    index.close()
    db.close()
  })
  for (let i = 0; i < 3; i++) {
    index.update([{ id: 'old', text: 'Obsolete driver design' }])
    const query = index.search('Replaceable driver')
    const id = 'new-' + i
    index.update([{ id, text: 'Isolate replaceable drivers in revision ' + i }])
    assert.deepEqual(
      (await query).map((hit) => hit.id),
      [id],
    )
    await waitUntil(() => !index.resident)
    assert.equal(index.status().ready, true)
    assert.equal(db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n, 1)
    index.update([])
    assert.equal(index.resident, false)
    assert.deepEqual(await index.search('Replaceable driver'), [])
  }
})

test('a damaged model on the next wake disables embeddings and settles all requests', model, async (t) => {
  useEnv(t, 'STRATA_SEARCH_IDLE_MS', '20')
  const original = modelDirectory()
  const dir = mkdtempSync(join(tmpdir(), 'strata-search-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const file of Object.keys(modelFiles)) copyFileSync(join(original, file), join(dir, file))
  useEnv(t, 'STRATA_MODEL_DIR', dir)
  const db = new DatabaseSync(':memory:')
  const index = new SemanticIndex(db)
  t.after(() => {
    index.close()
    db.close()
  })
  index.update([{ id: 'boot', text: 'Restarting the kernel' }])
  await waitUntil(() => !index.resident)
  assert.equal(index.status().ready, true)
  writeFileSync(join(dir, 'model_quantized.onnx'), 'corrupt')
  assert.deepEqual(await Promise.all([index.search('disk'), index.search('boot')]), [[], []])
  assert.equal(index.enabled, false)
  assert.equal(index.resident, false)
  assert.match(index.status().error ?? '', /prepare-search/)
})

test(
  'paraphrases beat competing discussions of physical granularity and unrelated kernels',
  model,
  async (t) => {
    const db = new DatabaseSync(':memory:')
    let index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    const docs = [
      'The kernel is currently booting from UEFI in about 100 ms.',
      'We need to map RAM at page granularity for the kernel. Exact page size is 4 KiB.',
      'Should the kernel design use one global queue for dispatch, or a per-core queue?',
      'For disk devices, we plan to make each driver removable and independently upgradable.',
      'We should change the background of the window manager to charcoal.',
      'Run drivers in separate, independent processes. This lets us swap a disk driver or replace a file server without stopping applications.',
      'Graceful supervisor restart allowed without disturbing unrelated userspace services.',
      'Swap a red widget with a green widget in the color palette.',
      'The kernel architecture makes our code faster.',
      'A kernel needs fine-grained locks to increase throughput across CPU cores.',
      'When power fails, a write-ahead log lets us replay committed transactions on restart.',
      'Store secrets in a dedicated secure element.',
    ].map((text, i) => ({ id: String(i), text }))
    index.update(docs)
    await waitUntil(() => index.status().ready || !index.status().available)
    assert.equal(index.status().indexed, docs.length, index.status().error)
    for (const query of [
      'granular kernel architecture',
      'How do we make the kernel modular and replace components independently?',
    ]) {
      const hits = await index.search(semanticQuery(query), 4)
      assert.equal(hits.length, 4)
      assert.equal(hits[0].id, '5')
      assert.ok(hits[0].score > hits[1].score)
      assert.ok(hits.every(({ score }) => score > -1 && score <= 1))
    }

    // These have no topical expansion or literal keyword overlap.
    assert.equal((await index.search('Where should we keep our cryptographic keys?', 1))[0].id, '11')
    assert.equal((await index.search('Will a sudden blackout damage my data?', 1))[0].id, '10')

    // Reopening does not need to infer the saved passages again.
    index.close()
    index = new SemanticIndex(db)
    index.update(docs)
    assert.equal(index.status().indexed, docs.length)
    const [boot, color] = await Promise.all([
      index.search('How fast can we boot?', 1),
      index.search('Which color did we pick for the widget?', 1),
    ])
    assert.equal(boot[0].id, '0')
    assert.equal(color[0].id, '7')
    assert.deepEqual(await index.search('   '), [])
    assert.deepEqual(await index.search('kernel', 0), [])
  },
)

test(
  'superseded in-flight passages are discarded, duplicates share a vector, and deletion clears it',
  model,
  async (t) => {
    const db = new DatabaseSync(':memory:')
    const index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    const count = () => db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n
    index.update([{ id: 'a', text: 'A now obsolete kernel configuration.' }])
    const text = 'Load the boot manager and wait for the signal.'
    index.update([
      { id: 'a', text },
      { id: 'b', text },
    ])
    await waitUntil(() => index.status().ready || !index.status().available)
    assert.equal(index.status().indexed, 2)
    assert.equal(count(), 1)
    assert.deepEqual(
      (await index.search('boot')).map((hit) => hit.id),
      ['a', 'b'],
    )
    index.update([])
    assert.equal(count(), 0)
    assert.deepEqual(await index.search('boot'), [])
    index.update([{ id: 'c', text: 'A new driver.' }])
    const query = index.search('driver')
    index.close()
    assert.deepEqual(await query, [])
  },
)

test(
  'scope and pins apply before ranking, repeated passages count once, and repinning reuses vectors',
  model,
  async (t) => {
    const db = new DatabaseSync(':memory:')
    const index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    const match = 'Our kernel uses a separate process for every device driver.'
    const near = 'The supervisor can restart a single service on its own.'
    const topic = 'How does the kernel run device drivers?'
    const here = { projectId: 'here', kind: 'message' as const, pinned: true }
    const elsewhere = { ...here, projectId: 'elsewhere' }
    const archive = Array.from({ length: 125 }, (_, i) => ({
      id: 'outside-' + i + '#0',
      text: match,
      metadata: elsewhere,
    }))
    const long = Array.from({ length: 120 }, (_, i) => ({
      id: 'answer#' + i * 900,
      text: match,
      metadata: { ...here, pinned: false },
    }))
    const other = { id: 'separate#0', text: near, metadata: here }
    const docs = [...archive, ...long, other]
    index.update(docs)
    await waitUntil(() => index.status().ready || !index.status().available)
    assert.equal(index.status().indexed, docs.length)
    assert.equal(db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n, 2)
    const scope = { filter: 'Pinned' as const, projectId: 'here' }
    const pinned = await index.search(topic, 1, scope)
    assert.deepEqual(
      pinned.map((h) => h.id),
      [other.id],
    )
    const top = await index.search(topic, 2, { ...scope, filter: 'All' })
    assert.deepEqual(
      top.map((h) => h.id),
      ['answer#0', other.id],
    )
    const previousWrites = db.prepare('SELECT total_changes() AS n').get()?.n
    index.update([
      ...archive,
      ...long.map((d) => ({ ...d, metadata: here })),
      { ...other, metadata: { ...here, pinned: false } },
    ])
    assert.ok(index.status().ready)
    assert.deepEqual(
      (await index.search(topic, 2, scope)).map((h) => h.id),
      ['answer#0'],
    )
    assert.deepEqual(await index.search(topic, 2, { ...scope, filter: 'Canvas' }), [])
    assert.equal(db.prepare('SELECT total_changes() AS n').get()?.n, previousWrites)
  },
)

test('top matches preserve ties and refresh on reorder, even when the prompt is cached', model, async (t) => {
  const db = new DatabaseSync(':memory:')
  const index = new SemanticIndex(db)
  t.after(() => {
    index.close()
    db.close()
  })
  const query = 'How do we replace an individual driver?'
  const texts = ['A driver is a replaceable process.', 'Render a red checkbox.', 'Queue disk operations.']
  const docs = Array.from({ length: 360 }, (_, i) => ({ id: 'm' + i + '#0', text: texts[i % 3] }))
  const extra = { id: 'm1#900', text: texts[0] }
  index.update([...docs, extra])
  await waitUntil(() => index.status().ready || !index.enabled)

  const all = await index.search(query, 500)
  assert.equal(all.length, docs.length)
  assert.deepEqual(
    all.slice(0, 3).map((h) => h.id),
    ['m0#0', extra.id, 'm3#0'],
  )
  const expected = all.slice(0, 100)
  const hits = await index.search(query, 100)
  assert.deepEqual(hits, expected)
  hits[0].score = -1
  hits.pop()
  const cached = await index.search(query, 100)
  assert.deepEqual(cached, expected)
  cached[0].id = 'edited'
  assert.deepEqual(await index.search(query, 100), expected)
  assert.deepEqual(await index.search(query, 1), expected.slice(0, 1))

  index.update([...docs.toReversed(), extra])
  assert.equal((await index.search(query, 100))[0].id, 'm357#0')
  index.close()
  const empty = new SemanticIndex(db)
  empty.update([])
  assert.equal(db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n, 0)
  empty.close()
})

test(
  'a partial ranking expires as new vectors arrive and counts all current duplicates',
  model,
  async (t) => {
    const db = new DatabaseSync(':memory:')
    const index = new SemanticIndex(db)
    t.after(() => {
      index.close()
      db.close()
    })
    const first = { id: 'a', text: 'Draw a disk icon.' }
    const query = 'Kernel boot'
    index.update([first])
    await waitUntil(() => index.status().ready || !index.enabled)
    const initial = await index.search(query)
    assert.equal(initial.length, 1)
    const missing = { id: 'b', text: 'Boot the kernel.' }
    index.update([first, missing])
    index.update([first, missing, { ...missing, id: 'c' }, { ...first, id: 'd' }])
    assert.equal(index.status().indexed, 2)
    assert.equal(index.status().total, 4)
    // The prompt is already in RAM, so the partial ranking completes before IPC.
    const partial = await index.search(query)
    assert.deepEqual(
      partial.map((hit) => hit.id),
      ['a', 'd'],
    )
    await waitUntil(() => index.status().ready || !index.enabled)
    assert.equal(index.status().indexed, 4)
    assert.deepEqual(
      (await index.search(query)).map((hit) => hit.id),
      ['b', 'c', 'a', 'd'],
    )
    assert.equal(db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n, 2)
  },
)

test('an interrupted batch leaves the vector table intact and SQLite usable', model, async (t) => {
  const db = new DatabaseSync(':memory:')
  const index = new SemanticIndex(db)
  t.after(() => {
    index.close()
    db.close()
  })
  db.exec(`CREATE TRIGGER fail_batch BEFORE INSERT ON semantic_vectors
    WHEN (SELECT count(*) FROM semantic_vectors) > 0
    BEGIN SELECT RAISE(ABORT, 'test batch failure'); END`)
  index.update([
    { id: 'first', text: 'Restart the disk.' },
    { id: 'second', text: 'Power up the CPU.' },
  ])
  await waitUntil(() => !index.enabled)
  assert.equal(db.prepare('SELECT count(*) AS n FROM semantic_vectors').get()?.n, 0)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(await index.search('CPU'), [])
})
