import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { SearchIndex, semanticQuery, type SearchDocument, type HighlightRange } from '../src/lib/search.ts'

function marked(text: string, ranges: HighlightRange[]) {
  let last = 0
  return ranges.map(([start, end]) => {
    assert.ok(start >= last && end > start && end <= text.length)
    last = end
    return text.slice(start, end)
  })
}

test('recovers the kernel rationale across threads, even when the wording and age differ', () => {
  const decision = {
    id: 'answer',
    title: 'Kernel strategy',
    thread: 'early-design',
    updatedAt: 10,
    body: 'We chose a microkernel architecture because it isolates driver faults and keeps privileged code small.',
  }
  const index = new SearchIndex([
    decision,
    { id: 'question', title: 'Kernel strategy', body: 'What shape should the kernel have?', updatedAt: 40 },
    { id: 'other', title: 'Networking', body: 'Packets are small because this avoids fragmentation.' },
    { id: 'status', title: 'Kernel strategy', body: 'Show the kernel process table.', updatedAt: 50 },
    { id: 'layout', title: 'Compiler shape', body: 'The IR needs an explicit node layout.' },
  ])
  for (const query of [
    'Why did we pick that kernel shape?',
    'What was the reasoning behind the shape of the kernel?',
    'kernel tradeoffs',
  ]) {
    const hits = index.search(query)
    assert.equal(hits[0].doc, decision)
    assert.ok(!hits.some((hit) => hit.doc.id === 'other'))
  }
  const hits = index.search('remind me about the kernel shape')
  assert.ok(hits.some((hit) => hit.doc === decision))
  assert.ok(hits.every((hit) => ['question', 'answer'].includes(hit.doc.id)))
  assert.deepEqual(index.search('why did we decide on flatbuffers?'), [])
})

test('expands terms and multiword OS concepts without matching isolated filler words', () => {
  const index = new SearchIndex([
    { id: 'ipc', title: 'Queues', body: 'Try message passing between workers.' },
    { id: 'process', title: 'Process control', body: 'Show a process in the list.' },
    { id: 'memory', title: 'MMU', body: 'Maintain the page tables.' },
    { id: 'syscalls', title: 'Syscalls', body: 'Expose an ABI from ring 3.' },
  ])
  for (const [query, expected] of [
    ['inter-process communication', 'ipc'],
    ['IPC', 'ipc'],
    ['messaging', 'ipc'],
    ['virtual memory', 'memory'],
    ['RAM', 'memory'],
    ['user space', 'syscalls'],
    ['system call', 'syscalls'],
    ['application binary interface', 'syscalls'],
  ]) {
    assert.deepEqual(
      index.search(query).map((r) => r.doc.id),
      [expected],
      query,
    )
  }
  const hit = index.search('ipc')[0]
  assert.deepEqual(marked(hit.snippet, hit.snippetRanges), ['message passing'])
})

test('prefixes, inflections, and one transposition, substitution, insertion or deletion', () => {
  const index = new SearchIndex([
    { id: 'a', title: 'Scheduler', body: 'Rescheduling jobs and mapping queues.' },
    { id: 'b', title: 'Kernel', body: 'Drivers allocate buffers.' },
  ])
  for (const query of ['sched', 'scheduling', 'scheduler', 'mapped', 'mappings']) {
    assert.equal(index.search(query)[0].doc.id, 'a', query)
  }
  for (const query of ['kenrel', 'kernal', 'kerneel', 'kernl', 'drivers', 'allocating']) {
    assert.equal(index.search(query)[0].doc.id, 'b', query)
  }
  assert.deepEqual(index.search('unrelated terminology'), [])
})

test('quotes enforce literal whole phrases within one field, including stop words', () => {
  const index = new SearchIndex([
    { id: 'exact', title: 'IPC', body: 'Start at the kernel   boundary. Measure time.' },
    { id: 'split', title: 'kernel', body: 'boundary at the layer' },
    { id: 'gap', title: 'microkernel boundary', body: 'the kernel trust boundary' },
    { id: 'other', title: 'IPC', body: 'The kernel/boundary' },
  ])
  assert.deepEqual(
    index
      .search('"the kernel boundary"')
      .map((h) => h.doc.id)
      .sort(),
    ['exact', 'other'],
  )
  assert.deepEqual(
    index.search('“kernel boundary” "at the"').map((h) => h.doc.id),
    ['exact'],
  )
  assert.deepEqual(index.search('"kernel boundary" "cannot match"'), [])
  const [hit] = index.search('"kernel boundary" "measure"')
  assert.deepEqual(marked(hit.snippet, hit.snippetRanges), ['kernel', 'boundary', 'Measure'])
})

test('coverage and title relevance beat scattered mentions and repetition', () => {
  const index = new SearchIndex([
    { id: 'body', title: 'Plans', body: 'scheduler '.repeat(80) },
    { id: 'title', title: 'Scheduler', body: 'Process accounting' },
    { id: 'full', title: 'Other', body: 'Round-robin scheduler with affinity.' },
    { id: 'partial', title: 'CPU affinity', body: 'Handling cores.' },
  ])
  assert.equal(index.search('scheduler')[0].doc.id, 'title')
  assert.deepEqual(
    index.search('scheduler affinity').map((r) => r.doc.id),
    ['full'],
  )
})

test('navigation metadata, filtering before limiting and stable recency ordering', () => {
  const docs = [
    { id: '1', title: 'Timer', body: 'ISR', updatedAt: 30, kind: 'message', keywords: ['Kestrel'] },
    { id: '1', title: 'Timer', body: 'ISR', updatedAt: 20, kind: 'component' },
    { id: '2', title: 'Timer', body: 'ISR', updatedAt: 40, kind: 'message' },
  ]
  const index = new SearchIndex(docs)
  assert.deepEqual(
    index.search('  ').map((r) => r.doc),
    [docs[2], docs[0], docs[1]],
  )
  assert.deepEqual(
    index.search('timer', { limit: 2 }).map((r) => r.doc),
    [docs[2], docs[0]],
  )
  assert.equal(index.search('timer', { filter: (d) => d.kind === 'component', limit: 1 })[0].doc, docs[1])
  assert.equal(index.search('Kestrel')[0].doc, docs[0])
  assert.deepEqual(index.search('timer', { limit: 0 }), [])
  assert.deepEqual(index.search('...'), [])
  assert.deepEqual(new SearchIndex<SearchDocument>([]).search('anything'), [])
})

test('localized excerpt finds the best passage and reports safe offsets, without markup', () => {
  const body = [
    'Scheduling the bootstrap.',
    'Earlier notes. '.repeat(24),
    'We switched to scheduler affinity using café_core. <tag>𐐀</tag>',
    'Later notes. '.repeat(24),
  ].join('\n')
  const index = new SearchIndex([{ id: 'notes', title: '𐐀 Cafe\u0301 / CPU', body }])
  const [hit] = index.search('scheduler affinity cafe')
  assert.ok(hit.snippet.startsWith('…') && hit.snippet.endsWith('…'))
  assert.ok(hit.snippet.length <= 160)
  assert.ok(hit.snippet.includes('<tag>𐐀</tag>'))
  assert.deepEqual(marked(hit.doc.title, hit.titleRanges), ['Cafe\u0301'])
  assert.deepEqual(marked(hit.snippet, hit.snippetRanges), ['scheduler', 'affinity', 'café'])
})

test('searches code names, punctuation, versions and Unicode without regex interpretation', () => {
  const doc = { id: 'node', title: 'v0.4.2 / 日本語', body: 'Use spawnThread from alloc_pages in C++.' }
  const index = new SearchIndex([doc])
  for (const query of ['spawnThread', 'spawn thread', 'alloc_pages', 'C++', 'v0.4.2', '日本語']) {
    assert.equal(index.search(query)[0].doc, doc)
  }
  assert.deepEqual(index.search('.*[]$^()|'), [])
})

test('distinguishes dotted versions and will not autocorrect numbers', () => {
  const index = new SearchIndex([
    { id: 'release', title: 'OS v0.4.2', body: 'Archive' },
    { id: 'later', title: 'OS v0.4.3', body: 'Draft' },
    { id: 'different', title: 'OS v0.40.2', body: 'Archive' },
  ])
  assert.deepEqual(
    index.search('v0.4').map((r) => r.doc.id),
    ['release', 'later'],
  )
  assert.deepEqual(index.search('v0.4.0'), [])
  const [hit] = index.search('0.4.2')
  assert.equal(hit.doc.id, 'release')
  assert.deepEqual(marked(hit.doc.title, hit.titleRanges), ['v0.4.2'])
})

test('granular software design retrieves a paraphrase ahead of literal kernel page granularity', () => {
  const answer = {
    id: 'old-message',
    title: 'Early notes',
    body: 'Run drivers in separate, independent processes. This lets us swap a disk driver or replace a file server without stopping applications.',
  }
  const index = new SearchIndex([
    {
      id: 'pages',
      title: 'Granular kernel design',
      body: 'The kernel uses granular 4 KiB pages. A smaller page size reduces fragmentation.',
    },
    { id: 'overview', title: 'Kernel design', body: 'Use a hybrid kernel architecture.' },
    { id: 'swap', title: 'Swap', body: 'The kernel swaps pages to disk under pressure.' },
    { id: 'unrelated', title: 'Art', body: 'The central part was divided into cells for a grid.' },
    answer,
  ])
  const query = 'granular kernel architecture.'
  const results = index.search(query)
  const [first] = results
  assert.equal(first.doc, answer)
  assert.deepEqual(marked(first.snippet, first.snippetRanges), ['separate', 'independent', 'swap', 'replace'])
  assert.ok(!results.some((r) => ['swap', 'unrelated'].includes(r.doc.id)))
  assert.equal(index.search('loosely coupled architecture')[0].doc, answer)
  assert.equal(index.search('kernel page granularity')[0].doc.id, 'pages')
  assert.ok(!index.search('"granular"').some((r) => r.doc === answer))
  assert.match(semanticQuery(query), /independent components/)
  assert.doesNotMatch(semanticQuery('kernel page granularity'), /independent components/)
})

test('retrieves related concepts from separate evidence and distinguishes decisions from mentions', () => {
  const index = new SearchIndex([
    { id: 'portable', title: 'Wider deployment', body: 'Build the same code for ARM and x86 machines.' },
    {
      id: 'fault',
      title: 'Robustness',
      body: 'If a driver crashes, the other processes should keep running. Restart it on its own.',
    },
    { id: 'transport', title: 'Transport', body: 'Services can talk by exchanging requests and replies.' },
    {
      id: 'reason',
      title: 'Initial sketch',
      body: 'We opted for message passing to avoid sharing writable state.',
    },
    { id: 'mention', title: 'IPC', body: 'Add IPC support in the next version.' },
    { id: 'other', title: 'Task list', body: 'Remember to save the document.' },
  ])
  for (const [query, expected] of [
    ['hardware agnostic kernel', 'portable'],
    ['cross-platform', 'portable'],
    ['fault containment', 'fault'],
    ['crash isolation', 'fault'],
    ['how should our services communicate?', 'transport'],
    ['why did we choose IPC?', 'reason'],
  ]) {
    const results = index.search(query)
    assert.equal(results[0].doc.id, expected, query)
    assert.ok(!results.some((r) => r.doc.id === 'other'))
  }
  assert.ok(index.search('interprocess communication').some((r) => r.doc.id === 'transport'))
})

test('embedding text is concise, preserves the query and leaves quoted-only searches alone', () => {
  assert.equal(semanticQuery(''), '')
  assert.equal(semanticQuery('"fault containment"'), '"fault containment"')
  assert.equal(semanticQuery('C++17'), 'C++17')
  assert.match(semanticQuery('MMU'), /memory/i)
  assert.match(semanticQuery('user space'), /userspace/i)
  const query = 'why did we choose IPC?'
  const expanded = semanticQuery(query)
  assert.ok(expanded.startsWith(query))
  assert.ok(expanded.includes('processes') && expanded.includes('trade-offs'))
  assert.ok(expanded.length < 230)
})
