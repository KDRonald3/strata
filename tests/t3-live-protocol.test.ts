import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { networkInterfaces } from 'node:os'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { designTools } from '../server/design-tools.ts'
import type { RunEvent } from '../server/runner.ts'
import { t3Runner } from '../server/t3-runner.ts'
import { refreshTranscript } from '../server/transcript.ts'
import { resolveComparison } from '../server/version-context.ts'
import { exampleProject, newThread } from '../src/lib/example.ts'
import type { ImageAsset, Proposal, VersionComparison } from '../src/lib/model.ts'
import type { T3Target } from '../src/lib/remote.ts'
import { linkedMachines } from './fixtures/t3-machines.ts'

// Run with STRATA_TEST_T3_BINARY set in a private network namespace with
// loopback enabled. No live provider or non-loopback network is needed.
const binary = process.env.STRATA_TEST_T3_BINARY
const isolated = () =>
  process.platform === 'linux' &&
  Object.values(networkInterfaces())
    .flat()
    .every((n) => n?.internal)

// Clipboard pastes often all have the same filename.
function png(base64: string) {
  const bytes = Buffer.from(base64, 'base64')
  const asset: ImageAsset = {
    id: createHash('sha256').update(bytes).digest('hex'),
    name: 'image.png',
    mimeType: 'image/png',
    width: 1,
    height: 1,
    sizeBytes: bytes.length,
  }
  return { asset, bytes }
}

test(
  'installed T3 separates assignments, scopes comparisons, stages a proposal, settles a child and delivers images',
  {
    skip: !binary || (!isolated() && 'Requires a loopback-only Linux network namespace'),
    timeout: 90000,
  },
  async (t) => {
    assert(binary && isolated())
    const { host, peer } = await linkedMachines(t, binary, true)
    await host.client.connect('approval-required')
    async function targetFor(machine: typeof host): Promise<T3Target> {
      const environmentId = machine === peer ? peer.environmentId : undefined
      const catalog = () => host.catalog.catalog(environmentId)
      let listings = await catalog()
      const testModel = () =>
        listings.models.find((m) => m.model === 'strata-protocol-test' && m.instanceId === 'codex')
      for (let i = 0; i < 30 && !testModel(); i++) {
        await delay(200, undefined, { signal: t.signal })
        listings = await catalog()
      }
      const model = testModel()
      const project = listings.projects.find((p) => p.path === machine.cwd)
      assert(model && project, 'No isolated test provider. Refusing to start a run.')
      return {
        instanceId: model.instanceId,
        model: model.model,
        projectId: project.id,
        environmentId,
        environmentLabel: environmentId ? 'Remote' : 'Main',
        runtimeMode: 'approval-required',
      }
    }
    const [remote, local] = await Promise.all([targetFor(peer), targetFor(host)])
    const activeProbes = new Set<string>()
    const { name, boards, versions } = exampleProject()
    // Distinguish both saved snapshots from the mutable design.
    boards[0].blocks.find((b) => b.id === 'kernel')!.title = 'Working prototype'
    function assignment(title: string, target: T3Target) {
      const thread = newThread(title, 'system')
      const proposals: Proposal[] = []
      const events: RunEvent[] = []
      let remoteId: string | undefined

      async function run(
        mode: 'ask' | 'design' | 'delegate',
        request: string,
        {
          comparison,
          replies,
          images,
        }: {
          comparison?: VersionComparison
          replies?: { quote: string; comment: string }[]
          images?: ReturnType<typeof png>[]
        } = {},
      ) {
        const prior = thread.messages.at(-1)
        const attachments = images?.map(({ asset }) => asset)
        const tools = designTools(
          boards,
          'system',
          (proposal) => proposals.push(proposal),
          undefined,
          attachments,
        )
        thread.messages.push({
          role: 'user',
          id: crypto.randomUUID(),
          text: request,
          createdAt: Date.now(),
          mode,
          comparison,
          images: attachments,
          citations: replies?.map(({ quote, comment }) => {
            assert(prior?.role === 'assistant' && prior.text.includes(quote))
            return { threadId: thread.id, messageId: prior.id, quote, comment, position: 0 }
          }),
        })
        const runner = t3Runner(host.client, {
          projectName: name,
          boards,
          boardId: 'system',
          target,
          requestId: crypto.randomUUID(),
          title: thread.title,
          mode,
          threadId: remoteId,
          comparison: comparison && resolveComparison(versions, comparison),
          request,
          thread,
          readImage(image: ImageAsset) {
            const fixture = images?.find(({ asset }) => asset.id === image.id)
            assert(fixture, 'Only read images attached to this turn')
            return fixture.bytes
          },
          onBind(binding) {
            if (remoteId) assert.equal(binding.threadId, remoteId)
            remoteId = binding.threadId
          },
        })
        const answer = await runner.run({
          signal: t.signal,
          tools,
          onEvent(event) {
            events.push(event)
            if (event.type !== 'activity' || event.state !== 'running') return
            const folder = target.environmentId ? peer.cwd : host.cwd
            // Neither first command can finish until both are visibly running.
            if (event.kind === 'command' && event.title.includes('process.cwd()') && activeProbes.size < 2) {
              activeProbes.add(folder)
              if (activeProbes.size === 2)
                for (const cwd of activeProbes) writeFileSync(join(cwd, '.both-running'), '')
            }
            if (event.kind === 'agent') writeFileSync(join(folder, '.child-running'), '')
          },
        })
        thread.messages.push({
          role: 'assistant',
          id: crypto.randomUUID(),
          text: answer,
          createdAt: Date.now(),
          mode,
        })
        return answer
      }
      return {
        run,
        thread,
        events,
        proposals,
        get remoteId() {
          return remoteId
        },
      }
    }
    const scheduler = assignment('Scheduler review', remote)
    const memory = assignment('Memory review', local)
    const question = 'How did the kernel change?'
    const memoryQuestion = 'Which part isolates address spaces?'
    const answers = await Promise.all([
      scheduler.run('ask', question, { comparison: { from: 'v1', to: 'v3' } }),
      memory.run('ask', memoryQuestion),
    ])
    assert.deepEqual(answers, [
      'v1 (First sketch) Kernel → v3 (Microkernel architecture) Microkernel',
      'A plain text reply.',
    ])
    assert(scheduler.remoteId && memory.remoteId)
    assert.equal(activeProbes.size, 2)
    assert.notEqual(scheduler.remoteId, memory.remoteId)
    function assertProbe(events: RunEvent[], own: string, other: string) {
      const output = events
        .flatMap((e) =>
          e.type === 'activity' && e.kind === 'command' && e.state === 'completed' && e.detail
            ? [e.detail]
            : [],
        )
        .join('\n')
      assert(output.includes('strata-test:' + own))
      assert(!output.includes(other))
    }
    assertProbe(scheduler.events, peer.cwd, host.cwd)
    assertProbe(memory.events, host.cwd, peer.cwd)
    const replies = [
      { quote: 'First sketch', comment: 'Retain this variant.' },
      { quote: 'Microkernel architecture', comment: 'Review scheduler latency.' },
    ]
    assert.equal(
      await scheduler.run('ask', '', { replies }),
      'First sketch → Retain this variant. / Microkernel architecture → Review scheduler latency.',
    )
    const { proposals } = scheduler

    assert.equal(proposals.length, 0)
    assert.equal(await scheduler.run('design', 'Propose the edit.'), 'A structured reply.')
    assert.equal(proposals.length, 1)
    assert.deepEqual(memory.proposals, [])
    assert.equal(proposals[0].status, 'pending')
    const change = proposals[0].changes[0]
    assert(change.kind === 'block')
    assert.equal(change.after?.body, 'Track queue latency.')
    assert.notEqual(boards[0].blocks.find((b) => b.id === 'scheduler')?.body, change.after.body)
    async function imported(environmentId: string | undefined, id: string) {
      const threads = await host.catalog.threads(environmentId)
      assert.deepEqual(
        threads.map((t) => t.id),
        [id],
      )
      const result = await host.catalog.transcript(environmentId, id)
      const followUp = result.thread.messages.find(
        (m) => m.role === 'user' && m.text.includes('Review scheduler latency.'),
      )
      if (environmentId === peer.environmentId) {
        assert(followUp)
        assert.equal(
          result.citationRows.get(followUp.id),
          replies.map(({ quote }, i) => JSON.stringify({ assistantCitation: i + 1, quote })).join('\n'),
        )
      } else assert.equal(result.citationRows.size, 0)
      return result.thread.messages.filter((m) => m.role === 'user').map((m) => m.text)
    }
    assert.deepEqual(await imported(peer.environmentId, scheduler.remoteId), [
      question,
      '[assistant-quote-1][assistant-quote-2]\n\n**Reply to [assistant-quote-1]**\n\nRetain this variant.\n\n**Reply to [assistant-quote-2]**\n\nReview scheduler latency.',
      'Propose the edit.',
    ])
    assert.deepEqual(await imported(undefined, memory.remoteId), [memoryQuestion])
    // A delegated child is a T3 run under the original assignment. It
    // should surface only in the initiating thread and settle before return.
    const delegated = await memory.run('delegate', 'Check the delegated memory probe.')
    assert.equal(delegated, 'Memory probe settled.')
    const child = memory.events.filter(
      (e) => e.type === 'activity' && e.kind === 'agent' && e.title === 'Memory probe',
    )
    assert(child[0]?.type === 'activity' && child[0].state === 'running')
    const last = child.at(-1)
    assert(last?.type === 'activity' && last.id === child[0].id && last.state === 'completed')
    assert(!scheduler.events.some((e) => e.type === 'activity' && e.kind === 'agent'))
    assert.deepEqual(memory.proposals, [])

    // Exercise both T3 launch and attachment follow-ups. The provider hashes
    // actual image inputs so a filename or reference in the prompt cannot pass.
    const black = png(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
    )
    const gray = png(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==',
    )
    const white = png(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==',
    )
    const review = assignment('Screenshot review', local)
    // An image without authored instructions grants no permission to edit.
    assert.equal(await review.run('design', '', { images: [black] }), black.asset.id)
    assert(review.remoteId)
    assert.equal(
      await review.run('ask', 'Compare these screenshots.', { images: [white, gray] }),
      'Compare these screenshots. ' + white.asset.id + ' ' + gray.asset.id,
    )
    assert.equal(await review.run('ask', 'Summarize the differences.'), 'A plain text reply.')
    assert.equal(review.proposals.length, 0)
    const incoming = await host.catalog.transcript(undefined, review.remoteId)
    const refreshed = refreshTranscript(review.thread, incoming.thread, incoming.citationRows)
    assert.deepEqual(
      refreshed.messages.filter((m) => m.role === 'user').map((m) => [m.text, m.images]),
      [
        ['', [black.asset]],
        ['Compare these screenshots.', [white.asset, gray.asset]],
        ['Summarize the differences.', undefined],
      ],
    )
    // This T3 version needs separate attachment and structured output turns.
    // Only the design question and reply should appear in Strata.
    const edit = 'Place the screenshot on the canvas.'
    assert.equal(await review.run('design', edit, { images: [gray] }), 'A structured reply.')
    assert.equal(review.proposals.length, 1)
    const proposal = review.proposals[0]
    assert.equal(proposal.status, 'pending')
    assert.equal(proposal.reason, gray.asset.id)
    const screenshot = proposal.changes[0]
    assert(screenshot.kind === 'block' && screenshot.after?.kind === 'image')
    assert.deepEqual(screenshot.after.image, gray.asset)
    const after = await host.catalog.transcript(undefined, review.remoteId)
    const added = after.thread.messages.slice(incoming.thread.messages.length)
    assert.deepEqual(
      added.map((m) => m.role),
      ['user', 'assistant'],
    )
    assert.equal(added[0].text, edit)
    assert.doesNotMatch(added[1].text, /Received Strata images/)
    assert.doesNotMatch(
      review.events.map((event) => (event.type === 'text' ? event.delta : '')).join(''),
      /Received Strata images/,
    )
    await host.client.disconnect()
  },
)
