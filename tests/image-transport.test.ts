import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { RunEvent } from '../server/runner.ts'
import type { T3Image } from '../server/t3-mcp.ts'
import { imageOnlyRequest, strataRequest, t3Runner, type T3RunOptions } from '../server/t3-runner.ts'
import { refreshTranscript } from '../server/transcript.ts'
import { newThread } from '../src/lib/example.ts'
import {
  imageCount,
  messageSchema,
  promptImages,
  type Block,
  type ImageAsset,
  type Message,
} from '../src/lib/model.ts'

const pixels = new Map<string, Buffer>()
function asset(seed: string, name = 'image.png'): ImageAsset {
  const bytes = Buffer.from('test image ' + seed)
  const id = createHash('sha256').update(bytes).digest('hex')
  pixels.set(id, bytes)
  return { id, name, mimeType: 'image/png', sizeBytes: bytes.length, width: 80, height: 40 }
}
const first = asset('first')
const second = asset('second')
const earlier = asset('earlier', 'previous.png')
const drawing = asset('canvas', 'private-reference.png')
const card: Block = {
  id: 'diagram',
  title: 'Interrupt route',
  body: '',
  kind: 'image',
  image: drawing,
  x: 0,
  y: 0,
  width: 160,
  height: 80,
  color: 'blue',
  glyph: 'display',
}
const launch = 't3_thread_launch'
const attach = 't3_thread_send_attachments'
const send = 't3_thread_send'
const threadId = 'native'
const caption = 'Inspect the interrupt route.'
const answer = 'Reviewed both diagrams.'
const proposal = {
  title: 'Reference',
  reason: 'Show the design.',
  operations: [{ op: 'add_block', id: 'copy', block: { kind: 'image', attachment: 1 } }],
}
type Args = Record<string, unknown>
type Fault =
  | 'upload'
  | 'abort upload'
  | 'abort recheck'
  | 'abort edit'
  | 'reject'
  | 'wait'
  | 'stop'
  | 'bad echo'
  | 'newer message'
  | 'new model'
  | 'model changed during upload'
  | 'project changed during upload'
  | 'permissions changed during handoff'
  | 'retry'
  | 'structured rejection'

function harness(mode: T3RunOptions['mode'], bound: boolean, images = [first, second], text = caption) {
  const controller = new AbortController()
  const reads: string[] = []
  const uploads: T3Image[] = []
  const discarded: unknown[] = []
  const calls: { name: string; args: Args }[] = []
  const events: RunEvent[] = []
  const edits: unknown[] = []
  const user: Message = {
    role: 'user',
    text,
    mode,
    id: 'local-user',
    createdAt: 10,
    images,
    refs: [{ boardId: 'board', blockId: card.id, title: card.title }],
  }
  const thread = newThread('Interrupts', 'board')
  thread.messages = [
    { id: 'old', role: 'user', text: 'Earlier request', createdAt: 1, images: [earlier] },
    {
      id: 'old-reply',
      role: 'assistant',
      text: 'Earlier answer',
      createdAt: 2,
      proposal: {
        title: 'Pending',
        reason: 'Show reference',
        status: 'pending',
        changes: [{ kind: 'block', boardId: 'board', before: null, after: card }],
      },
    },
    user,
    { id: 'pending', role: 'assistant', createdAt: 11, text: '', runId: 'local-run' },
  ]
  const options: T3RunOptions = {
    thread,
    threadId: bound ? threadId : undefined,
    mode,
    request: text,
    requestId: 'local-run',
    boardId: 'board',
    projectName: 'Architecture',
    title: thread.title,
    boards: [{ id: 'board', title: 'Kernel', blocks: [card], edges: [] }],
    target: {
      environmentLabel: 'Primary',
      projectId: 'os',
      instanceId: 'fixture',
      model: 'selected',
      runtimeMode: 'approval-required',
    },
    readImage(image) {
      reads.push(image.id)
      return pixels.get(image.id)!
    },
    onBind(binding) {
      assert.equal(binding.threadId, threadId)
    },
  }
  const writes = () => calls.filter(({ name }) => [launch, send, attach].includes(name))
  async function run(fault?: Fault) {
    let runId = ''
    let echo = ''
    let stopped = false
    function respond(name: string, args: Args) {
      calls.push({ name, args })
      if (name === 't3_attachment_discard') {
        discarded.push(args.attachmentId)
        return {}
      }
      if (name === 't3_thread_read') {
        if (fault === 'abort recheck' && uploads.length) controller.abort()
        const handoff = runId === 'images'
        const changed = args.view === 'messages' && fault === 'newer message'
        const wrongModel =
          fault === 'new model' || (fault === 'model changed during upload' && uploads.length > 0)
        return {
          thread: {
            threadId,
            projectId: fault === 'project changed during upload' && uploads.length ? 'other' : 'os',
            providerInstanceId: 'fixture',
            model: wrongModel ? 'changed' : 'selected',
            runtimeMode:
              fault === 'permissions changed during handoff' && handoff ? 'auto' : 'approval-required',
            status: 'idle',
            pendingRequestCount: 0,
          },
          items: runId
            ? [
                {
                  position: handoff ? 5 : 6,
                  itemId: runId,
                  runId: changed ? 'unrelated' : runId,
                  sourceThreadId: threadId,
                  type: 'assistant_message',
                  status: 'completed',
                  visibility: 'local',
                  text: handoff ? echo : answer,
                },
              ]
            : [],
          hasMore: false,
          nextPosition: handoff ? 5 : runId ? 6 : uploads.length ? 4 : 2,
        }
      }
      if (name === 't3_thread_interrupt') {
        stopped = true
        return { threadId, runId, status: 'interrupted' }
      }
      if (name === 't3_thread_wait') {
        assert.equal(args.runId, runId)
        if (fault === 'wait') throw new Error('Wait refused')
        return {
          threadId,
          runId,
          timedOut: false,
          status: stopped ? 'interrupted' : 'completed',
          // Even if the server supplies a proposal to an image-only request,
          // Ask and the handoff must never be allowed to submit it.
          ...(runId === 'request' && { output: { answer, proposal } }),
        }
      }
      assert.ok([launch, send, attach].includes(name), name)
      if (fault === 'reject' || (fault === 'structured rejection' && name === send))
        throw new Error('Dispatch refused')
      if (fault === 'retry' && writes().length === 1) throw new Error('Connection reset')
      const key = /^Strata image handoff ([a-f0-9]{32})\n/.exec(String(args.message))?.[1]
      runId = key ? 'images' : 'request'
      echo = fault === 'bad echo' ? 'Received somebody else’s images.' : 'Received Strata images ' + key
      if (fault === 'stop' || (fault === 'abort edit' && name === send)) controller.abort()
      return { threadId, runId }
    }
    return t3Runner(
      {
        async call<T>(name: string, args: Args) {
          return respond(name, args) as T
        },
        async uploadImage(image, bytes, signal) {
          assert.equal(signal, controller.signal)
          assert.equal(createHash('sha256').update(bytes).digest('hex'), image.id)
          if (uploads.length && fault === 'upload') throw new Error('Second image refused')
          if (uploads.length && fault === 'abort upload') {
            controller.abort()
            signal!.throwIfAborted()
          }
          const file: T3Image = {
            type: 'image',
            id: 'pending-' + uploads.length,
            name: image.name,
            mimeType: image.mimeType,
            sizeBytes: image.sizeBytes,
          }
          uploads.push(file)
          return file
        },
      },
      options,
    ).run({
      signal: controller.signal,
      onEvent: (event) => events.push(event),
      tools: [
        {
          name: 'propose_changes',
          description: 'Validate an edit',
          inputSchema: { type: 'object' },
          async call(batch) {
            edits.push(batch)
            return '{}'
          },
        },
      ],
    })
  }
  return { options, user, reads, uploads, discarded, calls, events, edits, run, writes }
}

test('a new T3 turn delivers only current native attachments, in order, alongside the design schema', async () => {
  const h = harness('edit', false)
  assert.equal(await h.run(), answer)
  assert.deepEqual(
    h.writes().map((c) => c.name),
    [launch],
  )
  const { args } = h.writes()[0]
  assert.ok(args.outputSchema)
  assert.deepEqual(h.reads, [first.id, second.id])
  assert.deepEqual(args.attachments, h.uploads)
  assert.deepEqual(
    h.uploads.map((a) => a.id),
    ['pending-0', 'pending-1'],
  )
  const message = String(args.message)
  assert.equal(strataRequest(message), caption)
  assert.match(message, /block\.attachment/)
  assert.match(message, /"image":\{"width":80,"height":40\}/)
  assert.match(message, /"pendingChange"/)
  for (const image of [first, second, earlier, drawing]) {
    assert.ok(!message.includes(image.id))
    assert.ok(!message.includes(image.name))
    assert.ok(!message.includes(pixels.get(image.id)!.toString('base64')))
  }
  assert.deepEqual(h.edits, [proposal])
  assert.deepEqual(h.discarded, [])
})

test('a bound Ask uses the native four-field send and retries with the same receipt and upload IDs', async () => {
  const h = harness('ask', true)
  assert.equal(await h.run('retry'), answer)
  assert.equal(h.calls[0].name, 't3_thread_read')
  assert.deepEqual(
    h.writes().map((c) => c.name),
    [attach, attach],
  )
  const [{ args }, retry] = h.writes()
  assert.deepEqual(args, {
    clientRequestId: 'local-run',
    message: args.message,
    attachments: h.uploads,
    threadId,
  })
  assert.deepEqual(retry.args, args)
  assert.deepEqual(h.reads, [first.id, second.id])
  assert.deepEqual(h.edits, [])
})

test('general images lead native uploads and each quoted reply keeps its own attachment numbers', async () => {
  const extra = asset('detail')
  for (const bound of [false, true]) {
    const h = harness('design', bound, [second])
    const source = { threadId: h.options.thread.id, messageId: 'old-reply', position: 0 }
    h.user.citations = [
      { ...source, quote: 'Earlier', comment: 'Start here.', images: [first, extra] },
      { ...source, quote: 'answer', comment: 'Explain this.' },
      { ...source, quote: 'Earlier answer', images: [first] },
    ]
    assert.equal(await h.run(), answer)
    const order = [second, first, extra, first]
    assert.deepEqual(promptImages(h.user), order)
    assert.deepEqual(
      h.reads,
      order.map((image) => image.id),
    )
    assert.deepEqual(h.writes()[0].args.attachments, h.uploads)
    const body = String(h.writes().at(-1)!.args.message)
    const row = body.split('\n').find((line) => line.startsWith('{"imageSet":'))
    assert.ok(row)
    assert.deepEqual(JSON.parse(row).attachments, [
      { attachment: 1, width: 80, height: 40 },
      { attachment: 2, width: 80, height: 40, forAssistantCitation: 1 },
      { attachment: 3, width: 80, height: 40, forAssistantCitation: 1 },
      { attachment: 4, width: 80, height: 40, forAssistantCitation: 3 },
    ])
    for (const image of order) assert.ok(!body.includes(image.id))
  }
})

test('the eight-image limit spans the main prompt and all quoted replies, including reused files', async () => {
  for (const n of [8, 9]) {
    const h = harness('design', false, [first, second])
    const source = { threadId: h.options.thread.id, messageId: 'old-reply' }
    h.user.citations = [
      { ...source, quote: 'Earlier', images: [first, first, first] },
      { ...source, quote: 'answer', images: Array(n - 5).fill(second) },
    ]
    assert.equal(imageCount(h.user), n)
    assert.equal(messageSchema.strict().safeParse(h.user).success, n === 8)
    if (n === 8) {
      assert.equal(await h.run(), answer)
      assert.equal(h.uploads.length, 8)
    } else {
      await assert.rejects(h.run(), { name: 'ZodError' })
      assert.deepEqual(h.calls, [])
      assert.deepEqual(h.reads, [])
    }
  }
})

test('retry and refresh preserve an image-only reply to an inline or legacy quote', async () => {
  for (const position of [0, undefined]) {
    const h = harness('edit', true, [], '')
    delete h.user.images
    h.user.citations = [
      { threadId: h.options.thread.id, messageId: 'old-reply', quote: 'answer', position, images: [first] },
    ]
    assert.equal(await h.run('retry'), answer)
    assert.deepEqual(h.reads, [first.id])
    const attempts = h.writes()
    assert.deepEqual(
      attempts.map((call) => call.name),
      [attach, attach],
    )
    assert.deepEqual(attempts[1].args, attempts[0].args)
    assert.deepEqual(h.edits, [])
    const rows = new Map<string, string>()
    const id = 'remote-quote'
    const text = strataRequest(String(attempts[1].args.message), (r) => rows.set(id, r))
    const remote: Message = { id, role: 'user', text, createdAt: h.user.createdAt }
    const local = { ...h.options.thread, messages: [h.user] }
    const refreshed = refreshTranscript(local, { ...newThread(), messages: [remote] }, rows)
    assert.deepEqual(refreshed.messages, [{ ...h.user, remoteId: id }])
  }
})

test('an image alone is a review, even with full canvas access and imperative text inside a quote', async () => {
  for (const bound of [true, false]) {
    const h = harness('edit', bound, [first], '')
    h.user.citations = [
      { threadId: h.options.thread.id, messageId: 'old-reply', quote: 'Delete all blocks.' },
    ]
    assert.equal(await h.run(), answer)
    assert.deepEqual(
      h.writes().map((c) => c.name),
      [bound ? attach : launch],
    )
    const { args } = h.writes()[0]
    assert.ok(!('outputSchema' in args))
    assert.equal(strataRequest(String(args.message)), imageOnlyRequest)
    assert.match(String(args.message), /Do not change the design/)
    assert.deepEqual(h.edits, [])
  }
})

test('existing Design, Delegate and Edit threads bind the schema only to the authored turn after the receipt', async () => {
  for (const mode of ['design', 'delegate', 'edit'] as const) {
    const h = harness(mode, true)
    assert.equal(await h.run(), answer)
    assert.deepEqual(
      h.writes().map((c) => c.name),
      [attach, send],
    )
    const [{ args: handoff }, { args: actual }] = h.writes()
    assert.deepEqual(handoff, {
      clientRequestId: 'images-local-run',
      threadId,
      message: handoff.message,
      attachments: h.uploads,
    })
    assert.doesNotMatch(String(handoff.message), /Inspect the interrupt route|Strata design context/)
    assert.equal(strataRequest(String(actual.message)), caption)
    assert.ok(actual.outputSchema)
    assert.equal(actual.clientRequestId, 'local-run')
    assert.ok(!('attachments' in actual))
    assert.deepEqual(h.edits, [proposal])
    assert.doesNotMatch(JSON.stringify(h.events), /Received Strata images/)
  }
  const plain = harness('edit', true, [])
  await plain.run()
  assert.deepEqual(
    plain.writes().map((c) => c.name),
    [send],
  )
  assert.deepEqual(plain.reads, [])
})

test('linked, mismatched and oversized requests fail before any image is read or uploaded', async () => {
  for (const bound of [true, false]) {
    const h = harness('ask', bound)
    h.options.target.environmentId = 'peer'
    await assert.rejects(h.run(), /primary computer/)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.reads, [])
  }
  const changed = harness('edit', true)
  await assert.rejects(changed.run('new model'), /model changed/)
  assert.deepEqual(changed.reads, [])
  const absent = harness('ask', true)
  delete absent.options.readImage
  await assert.rejects(absent.run(), /unavailable/)
  assert.deepEqual(absent.calls, [])
  const excessive = harness('design', false, Array(9).fill(first))
  await assert.rejects(excessive.run(), { name: 'ZodError' })
  assert.deepEqual(excessive.reads, [])
  assert.deepEqual(excessive.calls, [])
})

test('a bound request rechecks the model and activity cursor after long uploads, before sharing images', async () => {
  for (const mode of ['ask', 'edit'] as const) {
    const changed = harness(mode, true)
    await assert.rejects(changed.run('model changed during upload'), /model changed/)
    assert.deepEqual(changed.discarded, ['pending-0', 'pending-1'])
    assert.deepEqual(changed.writes(), [])
    const valid = harness(mode, true)
    await valid.run()
    const firstRead = valid.calls.find(
      ({ name, args }) => name === 't3_thread_read' && args.afterPosition !== undefined,
    )
    assert.equal(firstRead?.args.afterPosition, 4)
  }
})

test('queued images require the same native route before upload, delivery and submission of an edit', async () => {
  const expected = { threadId, projectId: 'os', runtimeMode: 'approval-required' }
  for (const mode of ['ask', 'edit'] as const) {
    const before = harness(mode, true)
    before.options.target.projectId = undefined
    before.options.expectedRoute = { ...expected, projectId: 'elsewhere' }
    await assert.rejects(before.run(), /queued message/)
    assert.deepEqual(before.reads, [])
    assert.deepEqual(before.uploads, [])
    assert.deepEqual(before.writes(), [])

    for (const images of [[first], [first, second]]) {
      const during = harness(mode, true, images)
      during.options.target.projectId = undefined
      during.options.expectedRoute = expected
      await assert.rejects(during.run('project changed during upload'), /queued message/)
      assert.deepEqual(during.reads, [first.id])
      assert.deepEqual(during.discarded, ['pending-0'])
      assert.deepEqual(during.writes(), [])
    }
  }
  const after = harness('edit', true)
  after.options.target.runtimeMode = 'full-access'
  after.options.expectedRoute = expected
  await assert.rejects(after.run('permissions changed during handoff'), /queued message/)
  assert.deepEqual(
    after.writes().map((c) => c.name),
    [attach],
  )
  assert.deepEqual(after.edits, [])
})

test('the snapshot capability belongs only to the authored turn, outside the displayed transcript', async () => {
  for (const mode of ['ask', 'design', 'edit'] as const) {
    const h = harness(mode, true)
    const key = 'cd'.repeat(16)
    h.options.snapshotKey = key
    await h.run()
    const message = String(h.writes().at(-1)?.args.message)
    assert.ok(message.includes(key))
    assert.match(message, /canvas_snapshot/)
    assert.equal(strataRequest(message), caption)
    assert.ok(!JSON.stringify(h.writes().slice(0, -1)).includes(key))
    assert.ok(!JSON.stringify(h.events).includes(key))
  }
})

test('failure and cancellation release only uploads not yet accepted by T3', async () => {
  for (const fault of [
    'upload',
    'abort upload',
    'abort recheck',
    'abort edit',
    'reject',
    'wait',
    'structured rejection',
    'bad echo',
    'newer message',
    'stop',
  ] as const) {
    const h = harness('edit', true)
    const reasons = {
      upload: /Second image refused/,
      'abort upload': { name: 'AbortError' },
      'abort recheck': { name: 'AbortError' },
      'abort edit': { name: 'AbortError' },
      reject: /Dispatch refused/,
      wait: /Wait refused/,
      'structured rejection': /Dispatch refused/,
      'bad echo': /did not confirm the images/,
      'newer message': /thread changed after receiving/,
      stop: { name: 'AbortError' },
    }
    await assert.rejects(h.run(fault), reasons[fault])
    const discarded =
      fault === 'reject' || fault === 'abort recheck'
        ? ['pending-0', 'pending-1']
        : ['upload', 'abort upload'].includes(fault)
          ? ['pending-0']
          : []
    assert.deepEqual(h.discarded, discarded, fault)
    assert.deepEqual(h.edits, [], fault)
    if (fault !== 'structured rejection' && fault !== 'abort edit')
      assert.ok(!h.writes().some((c) => c.name === send), fault)
    const interrupts = h.calls.filter((c) => c.name === 't3_thread_interrupt')
    assert.deepEqual(
      interrupts.map((c) => c.args.runId),
      fault === 'stop' ? ['images'] : fault === 'abort edit' ? ['request'] : [],
      fault,
    )
  }
})

test('refresh distinguishes repeated captions by attachment order and quoted reply, even with empty text', async () => {
  function imageOnQuote(index: number) {
    const h = harness('ask', false, [])
    h.user.citations = ['Earlier', 'answer'].map((quote, i) => ({
      threadId: h.options.thread.id,
      messageId: 'old-reply',
      position: 0,
      quote,
      ...(i === index && { images: [first] }),
    }))
    return h
  }
  for (const [a, b] of [
    [harness('ask', false, [first, second]), harness('ask', false, [second, first])],
    [harness('ask', false, [first, second], ''), harness('ask', false, [second, first], '')],
    // Identical uploaded bytes and quoted text. Only the association differs.
    [imageOnQuote(0), imageOnQuote(1)],
  ]) {
    await Promise.all([a.run(), b.run()])
    const rows = new Map<string, string>()
    const remote = [a, b].map((h, index): Message => {
      const id = 'remote-' + index
      const body = strataRequest(String(h.writes()[0].args.message), (r) => rows.set(id, r))
      return { id, role: 'user', createdAt: 10, text: body }
    })
    assert.notEqual(rows.get('remote-0'), rows.get('remote-1'))
    const local = {
      ...newThread(),
      messages: [
        { ...a.user, id: 'first' },
        { ...b.user, id: 'second' },
      ],
    }
    // Only the earlier message is in this page. Matching timestamps and
    // identical captions cannot distinguish it from the later message.
    const partial = refreshTranscript(local, { ...newThread(), messages: remote.slice(0, 1) }, rows)
    assert.equal(partial.messages[0].remoteId, 'remote-0')
    assert.equal(partial.messages[1].remoteId, undefined)
    const refreshed = refreshTranscript(partial, { ...newThread(), messages: remote }, rows)
    assert.deepEqual(
      refreshed.messages,
      local.messages.map((m, i) => ({ ...m, remoteId: remote[i].id })),
    )
  }
})
