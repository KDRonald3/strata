import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ParentQuestions, parentDirectory, type Question } from '../server/parent-questions.ts'
import type { RunEvent } from '../server/runner.ts'
import { SnapshotError } from '../server/snapshot-mcp.ts'
import type { ParentAgent } from '../src/lib/parent-agents.ts'

const parent: ParentAgent = {
  projectId: 'private-parent',
  relation: 'parent',
  distance: 1,
  projectName: 'Orbit OS',
  threadId: 'private-thread',
  title: 'Architecture',
  updatedAt: 1,
  binding: {
    threadId: 'private-native',
    environmentLabel: 'primary',
    instanceId: 'codex',
    model: 'model',
    runtimeMode: 'auto',
    worktreePath: '/private-folder',
  },
  links: [
    {
      boardId: 'system',
      boardTitle: 'System',
      blockId: 'irq',
      title: 'Interrupts',
      versionId: 'private-version',
      versionNumber: 2,
    },
  ],
}
const source = { projectId: 'kernel', threadId: 'routing', runId: 'child', target: parent.binding }
const question = 'Which driver should receive these interrupts?'
const first = 'a'.repeat(32)
const second = 'b'.repeat(32)
const client = new AbortController().signal

function gate() {
  let release!: (answer: string) => void
  const wait = new Promise<string>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

function open(service: ParentQuestions, key = first, agents = [parent]) {
  const completion = gate()
  const controller = new AbortController()
  const events: RunEvent[] = []
  const scope = service.wrap(key, source, agents, { run: () => completion.wait })
  const finished = scope.run({ signal: controller.signal, tools: [], onEvent: (event) => events.push(event) })
  return {
    events,
    controller,
    close: async () => {
      completion.release('done')
      await finished
    },
  }
}

test('pending parent replies can be collected only in the originating turn and after rechecking the link', async () => {
  const answer = gate()
  let linked = true
  const calls: Question[] = []
  const service = new ParentQuestions(
    async (q) => {
      calls.push(q)
      return answer.wait
    },
    () => {
      if (!linked) throw new SnapshotError('Link removed')
    },
    5,
  )
  const a = open(service)
  const b = open(service, second)
  const request = { key: first, question }
  const polling = JSON.parse(await service.ask(request, client))
  assert.equal(polling.status, 'working')
  assert.match(polling.ticket, /^[0-9a-f]{32}$/)
  const ticket = polling.ticket
  await assert.rejects(service.ask({ key: second, ticket }, client), /ticket/)
  assert.deepEqual(
    JSON.parse(await service.ask({ key: first, agent: 1, question: ' ' + question + '  ' }, client)),
    polling,
  )
  assert.deepEqual(JSON.parse(await service.ask({ key: first, ticket }, client)), polling)
  calls[0].onPending(true)
  assert.match(JSON.stringify(a.events), /Input needed/)
  calls[0].onPending(false)
  answer.release('The device driver.')
  const final = JSON.parse(await service.ask({ key: first, ticket }, client))
  assert.equal(final.status, 'answered')
  assert.equal(final.answer, 'The device driver.')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent, parent)
  assert.deepEqual(b.events, [])
  assert.ok(!JSON.stringify(a.events).includes(first))
  assert.ok(!JSON.stringify(a.events).includes(ticket))
  linked = false
  await assert.rejects(service.ask({ key: first, ticket }, client), /Link removed/)
  await a.close()
  await b.close()
  await assert.rejects(service.ask(request, client), /unavailable/)
})

test('the structured fallback reuses a pending tool question and checks its route again before resuming', async () => {
  const answer = gate()
  let linked = true
  let sent = 0
  const service = new ParentQuestions(
    async () => {
      sent++
      return answer.wait
    },
    () => {
      if (!linked) throw new SnapshotError('Link removed')
    },
    5,
  )
  const turn = open(service)
  const pending = JSON.parse(await service.ask({ key: first, question }, client))
  assert.equal(pending.status, 'working')
  const relay = service.relay(first, 1, question, client)
  answer.release('The device driver.')
  const reply = await relay
  assert.deepEqual(reply.data, {
    agent: 1,
    project: parent.projectName,
    discussion: parent.title,
    question,
    answer: 'The device driver.',
  })
  assert.equal(
    JSON.parse(await service.ask({ key: first, ticket: pending.ticket }, client)).answer,
    reply.data.answer,
  )
  assert.equal(sent, 1)
  reply.check()
  linked = false
  assert.throws(reply.check, /Link removed/)
  await turn.close()
  assert.throws(reply.check, /unavailable/)
})

test('a disconnected tool client can retry the question without cancelling or duplicating the parent run', async () => {
  const answer = gate()
  const signals: AbortSignal[] = []
  const service = new ParentQuestions(
    async (_, signal) => {
      signals.push(signal)
      return answer.wait
    },
    () => {},
  )
  const turn = open(service)
  const http = new AbortController()
  const request = { key: first, question }
  const result = service.ask(request, http.signal)
  http.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(signals[0].aborted, false)
  const retry = service.ask(request, client)
  answer.release('Delivered once.')
  assert.equal(JSON.parse(await retry).answer, 'Delivered once.')
  assert.equal(signals.length, 1)
  await turn.close()
  assert.equal(signals[0].aborted, true)
})

test('finishing or stopping the subproject closes outstanding inquiries before a late answer can escape', async () => {
  for (const stop of [true, false]) {
    const late = gate()
    let lifetime!: AbortSignal
    const service = new ParentQuestions(
      async (_, signal) => {
        lifetime = signal
        return late.wait
      },
      () => {},
    )
    const turn = open(service)
    const pending = service.ask({ key: first, question }, client)
    const checked = assert.rejects(pending, { name: 'AbortError' })
    if (stop) turn.controller.abort()
    else await turn.close()
    assert.ok(lifetime.aborted)
    late.release('Private late reply')
    await checked
    await assert.rejects(service.ask({ key: first, question }, client), /unavailable/)
    assert.deepEqual(
      turn.events.map((e) => e.type === 'activity' && e.state),
      ['running', 'failed'],
    )
    assert.doesNotMatch(JSON.stringify(turn.events), /Private late reply/)
    await turn.close()
  }
})

test('ambiguous requests need an exact number and the directory keeps routing information private', async () => {
  const agents = [
    parent,
    {
      ...parent,
      title: 'Drivers',
      threadId: 'other',
      binding: { ...parent.binding, threadId: 'other-native' },
    },
  ]
  const directory = parentDirectory(agents)
  assert.doesNotMatch(JSON.stringify(directory), /private|native/)
  assert.deepEqual(directory[1], {
    agent: 2,
    projectName: 'Orbit OS',
    title: 'Drivers',
    relation: 'parent',
    distance: 1,
    components: [{ title: 'Interrupts', versionNumber: 2 }],
  })
  const service = new ParentQuestions(
    async ({ agent }) => agent.title,
    () => {},
  )
  const turn = open(service, first, agents)
  for (const agent of [undefined, 0, 3])
    await assert.rejects(service.ask({ key: first, question, agent }, client), /number/)
  assert.deepEqual(turn.events, [])
  for (const agent of [2, 1])
    assert.equal(
      JSON.parse(await service.ask({ key: first, agent, question }, client)).answer,
      agents[agent - 1].title,
    )
  await turn.close()
  const empty = open(service, second, [])
  await assert.rejects(service.ask({ key: second, question }, client), /unavailable/)
  await empty.close()
})

test('parent output is bounded, unexpected errors stay private and the per-turn limit still allows retries', async () => {
  const service = new ParentQuestions(
    async ({ question }) => {
      if (question === 'fail') throw new Error('secret folder /private')
      return 'a'.repeat(15999) + '🚀' + 'x'.repeat(100)
    },
    () => {},
  )
  const turn = open(service)
  await assert.rejects(service.ask({ key: first, question: 'fail' }, client), /could not answer/)
  for (let n = 1; n < 12; n++) {
    const { answer } = JSON.parse(await service.ask({ key: first, question: String(n) }, client))
    assert.ok(answer.length < 16100)
    assert.ok(answer.isWellFormed())
    assert.match(answer, /full answer is in the receiving/)
  }
  await assert.rejects(service.ask({ key: first, question: 'one more' }, client), /limit/)
  assert.equal(JSON.parse(await service.ask({ key: first, question: '1' }, client)).status, 'answered')
  assert.doesNotMatch(JSON.stringify(turn.events), /secret folder/)
  await turn.close()
})

test('directory pages keep their numbers and drop removed or rebound destinations', async () => {
  const agents = Array.from({ length: 30 }, (_, i) => ({
    ...parent,
    title: i === 0 ? 'Removed' : 'Design ' + i,
    threadId: 'private-' + i,
    binding: { ...parent.binding, threadId: 'native-' + i },
  }))
  const service = new ParentQuestions(
    async () => assert.fail(),
    () => {},
  )
  const turn = open(service, first, agents)
  const current = structuredClone(agents).reverse()
  const list = (query = '', offset = 0) =>
    JSON.parse(service.list({ key: first, query, offset }, () => current))
  const page = list()
  assert.equal(page.agents.length, 25)
  assert.doesNotMatch(JSON.stringify(page), /private|native/)
  assert.equal(page.nextOffset, 25)
  current.pop()
  current[0].binding.threadId = 'rebound'
  assert.deepEqual(
    list('', page.nextOffset).agents.map((a: { agent: number }) => a.agent),
    [26, 27, 28, 29],
  )
  assert.deepEqual(list('DESIGN 28 orbit').agents, [parentDirectory(agents)[28]])
  assert.deepEqual(list('Removed').agents, [])
  await turn.close()
  assert.throws(() => list(), /unavailable/)
})
