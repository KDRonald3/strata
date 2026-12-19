// Opt in at process launch only. This file is never imported by Strata.
// STRATA_DATA_DIR=$(mktemp -d) STRATA_SIMULATE_T3=1 node --import tsx \
//   --import ./e2e/support/simulated-t3.ts server/index.ts --port 4388
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { T3Mcp, type T3Image } from '../../server/t3-mcp.ts'
import { imageHandoff, imageReceipt, strataRequest } from '../../server/t3-runner.ts'
import type { Access, RuntimeMode } from '../../src/lib/remote.ts'

if (process.env.STRATA_SIMULATE_T3 !== '1' || !process.env.STRATA_DATA_DIR)
  throw new Error('The simulation needs STRATA_SIMULATE_T3=1 and a disposable STRATA_DATA_DIR.')
const data = realpathSync(process.env.STRATA_DATA_DIR)
const path = relative(realpathSync(tmpdir()), data)
if (!path || isAbsolute(path) || path.split(sep)[0] === '..')
  throw new Error('Refusing to simulate T3 outside a dedicated temporary directory.')
process.env.STRATA_DATA_DIR = data
process.env.T3CODE_HOME = join(data, 'no-live-t3')
process.env.STRATA_T3_BINARY = join(data, 'no-live-t3', 'missing')

const local = 'demo-laptop'
// Only the simulated primary has a canvas connector. Discard its private key.
const readers = join(data, 'canvas-readers')
mkdirSync(readers, { recursive: true })
writeFileSync(
  join(readers, local + '.pem'),
  generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
)
const labels = new Map([
  [local, 'Demo Laptop'],
  ['demo-studio', 'Demo Workstation'],
  ['demo-compute', 'Demo Compute'],
])
const model = 'codex-demo'
const providerInstanceId = 'demo'
const project = {
  id: 'orbit',
  title: 'Orbit OS',
  workspaceRoot: '/demo/projects/orbit-os',
  defaultModelSelection: { instanceId: providerInstanceId, model },
}
const runtimeModes = ['approval-required', 'auto-accept-edits', 'auto'] as const
let access: Access = 'auto'
let connected = true
let counter = 0
const clock = () => new Date().toISOString()
const tick = Math.min(1200, Math.max(20, Number(process.env.STRATA_SIMULATION_TICK_MS) || 1000))

type Item = {
  type: string
  text: string
  title?: string
  status: string
  runId: string
  itemId: string
  messageId?: string
  updatedAt: string
}
type Output = { answer: string; proposal?: typeof memoryProposal | typeof recoveryDesign }
type Run = {
  id: string
  step: number
  duration: number
  status: 'running' | 'completed' | 'interrupted'
  output: Output
  memory: boolean
  delegate: boolean
  waiting: boolean
  awaitingSteer: boolean
}
type Thread = {
  threadId: string
  environmentId: string
  projectId: string
  title: string
  runtimeMode: RuntimeMode
  createdAt: string
  worktreePath?: string
  messages: Item[]
  run?: Run
}
const threads = new Map<string, Thread>()
const uploads = new Map<string, T3Image>()
const receipts = new Map<string, { threadId: string; runId: string; read?: boolean }>()
function addThread(environmentId: string, title: string, runtimeMode: RuntimeMode, worktree = false) {
  const thread: Thread = {
    threadId: 'demo-thread-' + ++counter,
    environmentId,
    projectId: project.id,
    title,
    runtimeMode,
    createdAt: clock(),
    ...(worktree && { worktreePath: '/demo/worktrees/orbit-' + counter }),
    messages: [],
  }
  threads.set(thread.threadId, thread)
  return thread
}
function item(thread: Thread, type: string, text: string, title?: string, status = 'completed'): Item {
  const entry = {
    type,
    text,
    title,
    status,
    runId: thread.run?.id ?? 'seed',
    itemId: 'item-' + thread.messages.length,
    updatedAt: clock(),
  }
  thread.messages.push(entry)
  return entry
}
for (const id of labels.keys()) {
  const seed = addThread(id, 'Boot handoff · demo', 'approval-required')
  item(seed, 'user_message', 'What does the bootloader pass to the kernel?')
  item(
    seed,
    'assistant_message',
    'Use a versioned handoff with the final memory map and boot volume. The kernel validates it before enabling interrupts.',
  )
}
function describe({ run, messages, ...t }: Thread) {
  return {
    ...t,
    model,
    providerInstanceId,
    updatedAt: messages.at(-1)?.updatedAt ?? t.createdAt,
    status: run?.status ?? 'completed',
    archived: false,
    activeRunId: run?.status === 'running' ? run.id : null,
    pendingRequestCount: run?.waiting && run.status === 'running' ? 1 : 0,
  }
}

const memoryProposal = {
  title: 'Guard shared memory',
  reason: 'A shared buffer needs explicit access rights so a reader cannot overwrite the producer’s data.',
  operations: [
    {
      op: 'update_block',
      boardId: 'system',
      id: 'virtual-memory',
      block: {
        title: 'Page isolation',
        body: 'One page table per process. Require an explicit capability to share a frame. Map it writable for the producer and read-only for the consumer.',
      },
    },
  ],
}
const memoryAnswer =
  '**Keep page tables private.** Give the producer a writable mapping and expose the same frame read-only to the consumer. Revoke both mappings before the frame is reused.'
const driverAnswer =
  '**The kernel stays up.** In this simulated crash test, the supervisor restarted the driver and issued a fresh endpoint. Requests to the old endpoint failed cleanly.\n\nKeep the restart policy in user space so one driver can recover independently.'
const recoveryAnswer =
  '**Separate driver recovery.** A supervisor restarts failed drivers in user space. Both Microkernel references use the same first version of the new project.'

// A single direct edit which spans canvases and a new, independently versioned
// subproject. Only emit these operations when T3 is actually offered the schema.
const recoveryDesign = {
  title: 'Separate driver recovery',
  reason: 'Keep the restart path outside the trusted core.',
  operations: [
    { op: 'add_canvas', boardId: 'recovery', title: 'Driver recovery' },
    { op: 'add_block', boardId: 'recovery', id: 'supervisor', block: { title: 'Supervisor' } },
    { op: 'add_block', boardId: 'recovery', id: 'driver', block: { title: 'Driver' } },
    {
      op: 'add_edge',
      boardId: 'recovery',
      id: 'restart',
      edge: { from: 'supervisor', to: 'driver', label: 'Restart' },
    },
    { op: 'update_block', boardId: 'system', id: 'services', block: { linkedBoardId: 'recovery' } },
    { op: 'create_subproject', boardId: 'system', id: 'kernel', name: 'Microkernel', includeCanvas: true },
    { op: 'link_project', boardId: 'ipc', id: 'gate', projectName: 'Microkernel', versionNumber: 1 },
    { op: 'save_version', name: 'Restartable drivers', note: 'The supervisor replaces failed drivers.' },
  ],
}

// Read only the serialized design, keeping the prompt and reference fields
// separate. The rest of the canvas mentions both memory and drivers.
function taskFor(message: string, schema: unknown) {
  const prompt = strataRequest(message)
  const context = message.split('\n```json\n').at(-1)!.split('\n```')[0]
  const rows: {
    board?: string
    block?: { id: string; title: string }
    references?: { blockId?: string }[]
    pendingChange?: { boardId: string; id: string; fields?: { title?: string; body?: string } }
  }[] = context.split('\n').map((row) => JSON.parse(row))
  const target = rows.find((row) => row.board === 'system' && row.block?.id === 'virtual-memory')?.block
  // A follow-up can refer to the proposal without repeating any design details.
  // Only recognize it if the actual changed fields reached the model.
  const pending = rows.find(({ pendingChange: c }) => c?.boardId === 'system' && c.id === 'virtual-memory')
    ?.pendingChange?.fields
  const agreed =
    prompt.startsWith('Implement the changes we agreed on') &&
    pending?.title === memoryProposal.operations[0].block.title &&
    pending?.body === memoryProposal.operations[0].block.body
  const memory =
    !/driver|restart|crash/i.test(prompt) &&
    (agreed ||
      /memory|pages?|mappings?|address space|frame|isolation|shared buffer/i.test(prompt) ||
      rows[0]?.references?.[0]?.blockId === 'virtual-memory')
  const change = memory && !!schema && target && target.title !== memoryProposal.operations[0].block.title
  const recovery =
    prompt.startsWith('Split out the microkernel') &&
    JSON.stringify(schema ?? {}).includes('create_subproject')
  const output: Output = {
    answer: recovery ? recoveryAnswer : memory ? memoryAnswer : driverAnswer,
    ...(recovery ? { proposal: recoveryDesign } : change ? { proposal: memoryProposal } : {}),
  }
  return { memory, output }
}
function advance(thread: Thread, run: Run) {
  // Pause at the command until guidance arrives, independent of browser speed.
  if (run.awaitingSteer && run.step >= (run.delegate ? 2 : 1)) return
  run.step++
  const delegated = run.delegate && run.step === 1
  const task = run.memory ? 'Review shared page permissions' : 'Simulate a driver crash and restart'
  if (delegated)
    item(thread, 'subagent', 'Simulated subagent. No model or computer was contacted.', task, 'running')
  if (run.step === (run.delegate ? 2 : 1)) {
    const command = run.memory ? 'cargo test shared_page_permissions' : 'cargo test driver_restart'
    item(thread, 'command_execution', 'Simulated terminal\n$ ' + command, task, 'running')
  }
  if (run.step === run.duration - 2) {
    const command = thread.messages.findLast(
      (row) => row.runId === run.id && row.type === 'command_execution',
    )!
    command.status = 'completed'
    command.text +=
      '\n' +
      (run.memory
        ? 'reader write denied · producer write allowed'
        : 'driver stopped · stale endpoint revoked · replacement ready') +
      '\n1 passed, 0 failed'
    command.updatedAt = clock()
    item(thread, 'assistant_message', run.output.answer.split('** ')[0] + '**', undefined, 'running')
  }
  if (run.step === run.duration) {
    const reply = thread.messages.findLast((row) => row.runId === run.id && row.type === 'assistant_message')!
    reply.text = run.output.answer
    for (const row of thread.messages)
      if (row.runId === run.id && row.status === 'running') {
        row.status = 'completed'
        row.updatedAt = clock()
      }
    run.status = 'completed'
  }
}

type Args = Record<string, unknown>
async function simulate(name: string, args: Args, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!connected) throw new Error('Reconnect the simulated T3 workspace.')
  const environmentId = String(args.environmentId ?? local)
  if (!labels.has(environmentId)) throw new Error('Unknown demo computer.')
  const list = [...threads.values()].filter((t) => t.environmentId === environmentId)
  const thread = threads.get(String(args.threadId))
  switch (name) {
    case 't3_environment_read':
      return { environmentId, label: labels.get(environmentId) }
    case 't3_environment_links':
      return {
        links: [...labels]
          .filter(([id]) => id !== local)
          .map(([id, label]) => ({
            label,
            environmentId: id,
            access: 'auto',
            status: 'reachable',
          })),
      }
    case 't3_project_list':
      return { projects: [project], nextCursor: null }
    case 't3_project_read':
      return project
    case 'orchestrator_capabilities':
      return {
        runtimeMode: 'auto',
        providers: [
          {
            providerInstanceId,
            driverKind: 'codex',
            canRunChildTask: true,
            runtimeModes,
            models: [{ id: model, label: 'Codex (simulation)' }],
          },
        ],
      }
    case 't3_thread_list':
      return {
        threads: list
          .filter(
            (t) =>
              (!args.projectId || args.projectId === t.projectId) &&
              t.title.toLowerCase().includes(String(args.titleContains ?? '').toLowerCase()),
          )
          .map(describe)
          .reverse(),
        nextCursor: null,
      }
  }
  if (name === 't3_attachment_discard') return uploads.delete(String(args.attachmentId))
  if (name !== 't3_thread_launch' && (!thread || thread.environmentId !== environmentId))
    throw new Error('This thread belongs to another demo computer.')
  if (name === 't3_thread_launch' || name === 't3_thread_send' || name === 't3_thread_send_attachments') {
    const key = environmentId + '/' + String(args.clientRequestId)
    if (receipts.has(key)) return receipts.get(key)
    if (access === 'read-only') throw new Error('Read-only demo connection.')
    if (args.mode === 'steer') {
      if (name !== 't3_thread_send' || !thread || thread.run?.status !== 'running')
        throw new Error('This thread has no running turn that can be steered.')
      if (args.outputSchema || args.freshContext || args.attachments || !args.clientRequestId)
        throw new Error('Guidance must preserve the active turn and its schema.')
      const messageId = 'demo-steer:' + ++counter
      const row = item(thread, 'user_message', String(args.message))
      row.messageId = messageId
      row.itemId = 'turn-item:message:' + encodeURIComponent(messageId)
      thread.run.awaitingSteer = false
      thread.run.output.answer += '\n\nGuidance received during the same turn.'
      const receipt = {
        threadId: thread.threadId,
        runId: thread.run.id,
        messageId,
        status: 'running',
        delivery: 'steered',
      }
      receipts.set(key, { ...receipt, read: true })
      return { ...receipt, read: false }
    }
    const current =
      thread ??
      addThread(
        environmentId,
        String(args.title),
        args.runtimeMode as RuntimeMode,
        (args.workspaceStrategy as { type?: string })?.type === 'worktree',
      )
    if (current.run?.status === 'running') throw new Error('Demo task already running.')
    const message = String(args.message)
    const attachments = (args.attachments as T3Image[] | undefined) ?? []
    if (args.environmentId && attachments.length) throw new Error('No linked T3 image support.')
    if (name === 't3_thread_send_attachments' && (!attachments.length || args.outputSchema || args.mode))
      throw new Error('Invalid attachment request.')
    if (name === 't3_thread_send' && attachments.length) throw new Error('Unexpected attachments.')
    for (const attachment of attachments) {
      if (JSON.stringify(uploads.get(attachment.id)) !== JSON.stringify(attachment))
        throw new Error('Missing image bytes.')
      uploads.delete(attachment.id)
    }
    const handoff = /^Strata image handoff ([0-9a-f]{32})\n/.exec(message)?.[1]
    const { memory, output } =
      handoff && message === imageHandoff(handoff) && attachments.length
        ? { memory: false, output: { answer: imageReceipt(handoff) } }
        : taskFor(message, args.outputSchema)
    current.run = {
      id: 'demo-run-' + ++counter,
      step: 0,
      duration: memory ? 7 : 5,
      memory,
      output,
      status: 'running',
      delegate: message.includes('Delegate independent parts to subagents'),
      waiting: strataRequest(message).startsWith('Pause for a test question'),
      awaitingSteer: strataRequest(message).startsWith('Wait for guidance'),
    }
    item(current, 'user_message', message)
    if (current.run.waiting)
      item(
        current,
        'user_input_request',
        JSON.stringify([
          { question: 'Which driver should the experiment restart?', options: ['Network', 'Disk'] },
        ]),
        'Choose a driver',
        'pending',
      )
    const receipt = { threadId: current.threadId, runId: current.run.id }
    receipts.set(key, receipt)
    return receipt
  }
  if (thread && name === 't3_thread_read') {
    const rows = thread.messages.map((entry, position) => ({
      ...entry,
      sourceThreadId: thread.threadId,
      position,
      visibility: 'visible',
      textTruncated: false,
    }))
    const matching = rows.filter(
      (row) =>
        (!args.itemId || args.itemId === row.itemId) &&
        (args.view !== 'messages' || row.type.endsWith('_message')) &&
        row.position > Number(args.afterPosition ?? -1) &&
        row.position < Number(args.beforePosition ?? Infinity),
    )
    const limit = Number(args.limit ?? 100)
    const items = args.afterPosition === undefined ? matching.slice(-limit) : matching.slice(0, limit)
    return {
      thread: describe(thread),
      items,
      hasMore: items.length < matching.length,
      nextPosition: items.at(-1)?.position ?? null,
    }
  }
  const run = thread?.run
  if (!run || !thread || args.runId !== run.id) throw new Error('Unknown demo run.')
  if (name === 't3_thread_interrupt') {
    if (run.status === 'running') {
      run.status = 'interrupted'
      for (const entry of thread.messages)
        if (entry.runId === run.id && entry.status === 'running') entry.status = 'interrupted'
    }
    return { threadId: thread.threadId, runId: run.id, status: run.status }
  }
  if (name === 't3_thread_wait') {
    if (run.status === 'running') {
      await delay(tick, undefined, { signal })
      if (run.status === 'running' && !run.waiting) advance(thread, run)
    }
    return {
      threadId: thread.threadId,
      runId: run.id,
      status: run.status,
      timedOut: run.status === 'running',
      resultRun: { runId: run.id, status: run.status },
      ...(run.status === 'completed' ? { output: run.output } : {}),
    }
  }
  throw new Error('Unsupported simulated tool ' + name)
}

// Keep all of Strata's real routing, persistence, validation, cancellation,
// and event delivery. Replace only the boundary that could reach T3.
T3Mcp.prototype.discover = async () => ({
  available: true,
  connected,
  ...(connected && {
    environmentId: local,
    access,
    origin: 'https://t3.example.invalid',
    expiresAt: Date.now() + 86_400_000,
  }),
})
T3Mcp.prototype.connect = async (next) => {
  access = next
  connected = true
}
T3Mcp.prototype.disconnect = async () => {
  connected = false
}
T3Mcp.prototype.uploadImage = async (image, bytes, signal) => {
  signal?.throwIfAborted()
  if (createHash('sha256').update(bytes).digest('hex') !== image.id || bytes.length !== image.sizeBytes)
    throw new Error('Wrong image bytes.')
  const { name, mimeType, sizeBytes } = image
  const item: T3Image = { type: 'image', id: randomUUID(), name, mimeType, sizeBytes }
  uploads.set(item.id, item)
  return item
}
T3Mcp.prototype.call = async <T>(name: string, args: Args, signal?: AbortSignal) =>
  (await simulate(name, args, signal)) as T
