// A stdio test double for T3's provider boundary. The app under test talks
// only to the real T3 servers. This file never starts a model or runs input.
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { readFileSync, realpathSync, existsSync, watch, writeFileSync } = require('node:fs')
const { once } = require('node:events')
const { basename, dirname, join } = require('node:path')
const { createInterface } = require('node:readline')

const home = process.env.HOME
if (
  !home ||
  __filename !== join(home, 'bin', 'codex') ||
  !basename(dirname(home)).startsWith('strata-peers-')
)
  throw Error('This provider fixture only runs in an isolated test home')
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.164.0')
  process.exit()
}
if (process.argv[2] !== 'app-server') process.exit(1)
if (process.argv.includes('--help')) process.exit()

const send = (msg) => console.log(JSON.stringify(msg))
const notify = (method, params) => send({ method, params })
const model = 'strata-protocol-test'
const nullable = (keys) => Object.fromEntries(keys.split(' ').map((key) => [key, null]))
const threads = new Map()
const task = 'strata-test-child-memory'
const parentQuestion = 'Who owns the IRQ boundary?'

// Codex announces user messages when it actually incorporates them. T3 may
// otherwise move unread guidance into a separate turn when the first ends.
function acknowledge(session, input, clientId) {
  const { turn } = session.probe
  const item = {
    id: crypto.randomUUID(),
    type: 'userMessage',
    clientId: clientId ?? null,
    content: input.map((i) => ({ ...i, text_elements: [] })),
  }
  const data = { threadId: session.thread.id, turnId: turn.id, item }
  notify('item/started', { ...data, startedAtMs: Date.now() })
  notify('item/completed', { ...data, completedAtMs: Date.now() })
  turn.items.push(item)
}

// Release the fixed probes once Strata has observed their native progress.
// This avoids timing assumptions about T3 polling.
async function waitForProgress(cwd, marker) {
  const watcher = watch(cwd)
  const signal = AbortSignal.timeout(10000)
  try {
    while (!existsSync(join(cwd, marker))) await once(watcher, 'change', { signal })
  } finally {
    watcher.close()
  }
}

function imageHashes(input) {
  const images = input.filter((item) => item.type === 'localImage' || item.type === 'image')
  return images.map((item) => {
    let bytes
    if (item.type === 'localImage') {
      const file = realpathSync(item.path)
      if (!file.startsWith(join(home, 't3/userdata/attachments') + '/'))
        throw Error('Unexpected image location')
      bytes = readFileSync(file)
    } else {
      const prefix = 'data:image/png;base64,'
      if (!item.url.startsWith(prefix)) throw Error('Unexpected image URL')
      bytes = Buffer.from(item.url.slice(prefix.length), 'base64')
    }
    return createHash('sha256').update(bytes).digest('hex')
  })
}

// Derive the reply from the current provider input. The host can then verify
// the saved design arrived and was omitted from later turns on this thread.
function contextReply(prompt, hashes) {
  if (hashes.length) {
    const caption = 'Compare these screenshots.'
    return (prompt.includes(caption) ? caption + ' ' : '') + hashes.join(' ')
  }
  const quotes = prompt.split('\n').filter((line) => line.startsWith('{"assistantCitation":'))
  if (quotes.length) {
    if (prompt.includes('savedComparison')) throw Error('Previous comparison leaked into follow-up')
    const comments = new Map(
      [...prompt.matchAll(/^\*\*Reply to \[assistant-quote-(\d+)\]\*\*\n\n([^\n]+)/gm)].map(
        ([, n, reply]) => [Number(n), reply],
      ),
    )
    return quotes
      .map((line) => {
        const { assistantCitation, quote } = JSON.parse(line)
        return quote + ' → ' + comments.get(assistantCitation)
      })
      .join(' / ')
  }
  if (!prompt.includes('savedComparison')) return 'A plain text reply.'
  const rows = prompt.split('\n').filter((line) => line.startsWith('{"savedComparison":'))
  if (rows.length !== 1) throw Error('Expected one saved comparison')
  const { from, to, changes } = JSON.parse(rows[0]).savedComparison
  const kernel = changes.find((row) => row.boardId === 'system' && row.id === 'kernel')
  return `${from.id} (${from.name}) ${kernel.before.title} → ${to.id} (${to.name}) ${kernel.after.title}`
}

// The isolated child uses Strata's real tool endpoint. Only the fixture can
// supply a port. Never use a URL from the prompt or forward T3 credentials.
async function consult(prompt, directory, cwd) {
  const port = Number(readFileSync(join(cwd, '.strata-port'), 'utf8'))
  const key = /key="([0-9a-f]{32})"/.exec(prompt)?.[1]
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !key) throw Error('Missing test endpoint')
  if (!prompt.includes('list_project_agents') || !prompt.includes('ask_project_agent'))
    throw Error('Missing Strata tool instructions')
  let id = 0
  async function call(name, args) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/agent/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(16000),
    })
    const { result } = await res.json()
    return result
  }
  if (basename(home) === 'peer') {
    if (prompt.includes('canvas_snapshot')) throw Error('Linked child received snapshot instructions')
    // Ask for a nonexistent board to avoid rendering even if the authorization regresses.
    const denied = await call('canvas_snapshot', { key, boardId: 'not-in-workspace' })
    if (!denied?.isError || !denied.content[0].text.includes('snapshot key is unavailable'))
      throw Error('Parent-only key was accepted by the snapshot tool')
  }
  const list = await call('list_project_agents', { key, query: 'Orbit architecture' })
  const { agents } = JSON.parse(list.content[0].text)
  const [{ agent, projectName, title }] = agents
  if (
    agents.length !== 1 ||
    projectName !== 'Orbit OS' ||
    title !== 'Architecture' ||
    agent !== JSON.parse(directory).linkedAgent.agent
  )
    throw Error('Unverified Strata destination')
  let args = { key, agent, question: parentQuestion }
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await call('ask_project_agent', args)
    if (result?.isError) return result.content[0].text
    const reply = JSON.parse(result.content[0].text)
    if (reply.status === 'answered') return 'Parent replied: ' + reply.answer
    if (!reply.ticket) throw Error('Missing parent reply')
    args = { key, ticket: reply.ticket }
  }
  throw Error('Parent did not answer')
}

// Exercise T3's real response schema using the same thread-scoped tool an
// agent receives. Never print or forward the server-provided session headers.
async function tools(mcp) {
  const local = JSON.parse(readFileSync(join(home, 't3/userdata/server-runtime.json'), 'utf8'))
  const url = new URL(mcp.url)
  if (url.origin !== 'http://127.0.0.1:' + local.port) throw Error('Unexpected fixture endpoint')
  const headers = {
    ...mcp.http_headers,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  }
  async function rpc(method, params) {
    const id = method === 'notifications/initialized' ? undefined : crypto.randomUUID()
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(16000),
    })
    if (!res.ok) throw Error('T3 fixture RPC failed')
    const session = res.headers.get('mcp-session-id')
    if (session) headers['mcp-session-id'] = session
    const raw = await res.text()
    if (!id) return
    const data = res.headers.get('content-type')?.includes('text/event-stream')
      ? raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5))
      : [raw]
    const reply = data.map((l) => JSON.parse(l)).find((entry) => entry.id === id)
    if (!reply?.result || reply.result.isError) throw Error('T3 rejected ' + method)
    return reply.result
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'Strata test', version: '1.0.0' },
    capabilities: {},
  })
  headers['mcp-protocol-version'] = init.protocolVersion
  await rpc('notifications/initialized')
  return async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args })
    return result.structuredContent ?? JSON.parse(result.content[0].text)
  }
}
async function submit(mcp, delegated, images) {
  const call = await tools(mcp)
  const proposal = images
    ? {
        title: 'Add screenshot',
        reason: images.join(' '),
        operations: [
          { op: 'add_block', id: 'screenshot', block: { kind: 'image', title: 'Screenshot', attachment: 1 } },
        ],
      }
    : {
        title: 'Scheduler latency',
        reason: 'Limit wakeup delay.',
        operations: [{ op: 'update_block', id: 'scheduler', block: { body: 'Track queue latency.' } }],
      }
  const answer = delegated ?? 'A structured reply.'
  const json = JSON.stringify(delegated ? { answer } : { answer, proposal })
  await call('t3_submit_output', { json })
  return answer
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params: p } = JSON.parse(line)
  if (!method || id == null) return
  const reply = (result) => send({ id, result })
  const now = Math.floor(Date.now() / 1000)
  switch (method) {
    case 'initialize':
      return reply({
        userAgent: 'codex-cli/0.164.0',
        codexHome: home,
        platformFamily: 'unix',
        platformOs: 'linux',
      })
    case 'account/read':
      return reply({
        account: { type: 'apiKey' },
        requiresOpenaiAuth: true,
        userId: null,
        workspaceRouting: null,
      })
    case 'config/read':
      return reply({ config: { model, mcp_servers: {} }, origins: {}, layers: null })
    case 'model/list':
      return reply({
        data: [
          {
            id: model,
            model,
            displayName: 'Strata protocol test',
            description: 'Test model',
            hidden: false,
            ...nullable('upgrade upgradeInfo availabilityNux'),
            supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'medium' }],
            defaultReasoningEffort: 'medium',
            inputModalities: ['text', 'image'],
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            isDefault: true,
          },
        ],
        nextCursor: null,
      })
    case 'thread/start':
    case 'thread/resume': {
      const id = p.threadId ?? crypto.randomUUID()
      const cwd = p.cwd
      const expected = join(home, basename(home) === 'peer' ? 'Remote' : 'Main')
      if (cwd !== expected || p.model !== model) throw Error('Wrong provider target')
      const thread = {
        id,
        sessionId: id,
        cwd,
        createdAt: now,
        updatedAt: now,
        model,
        turns: [],
        ...nullable(
          'extra environments forkedFromId attachedToThreadId parentThreadId section sectionEnteredAt projectId reasoningEffort recencyAt path originator canAcceptDirectInput threadSource agentNickname agentRole gitInfo name daybreakEnabled daybreakProgramPropagationEnrolled',
        ),
        preview: 'Test',
        ephemeral: false,
        historyMode: 'legacy',
        status: { type: 'idle' },
        source: 'cli',
        modelProvider: 'openai',
        cliVersion: '0.164.0',
      }
      threads.set(id, {
        thread,
        mcp: p.config['mcp_servers.t3-code'],
        direct: p.config['mcp_servers.t3-code-direct'],
      })
      reply({
        thread,
        model,
        modelProvider: 'openai',
        cwd,
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
        serviceTier: null,
        reasoningEffort: 'medium',
        activePermissionProfile: null,
        multiAgentMode: 'explicitRequestOnly',
        disabledPluginIds: [],
        runtimeWorkspaceRoots: [cwd],
        instructionSources: [],
      })
      return notify('thread/started', { thread })
    }
    case 'thread/read':
      return reply({ thread: threads.get(p.threadId)?.thread })
    case 'turn/steer': {
      const session = threads.get(p.threadId)
      if (!session.probe || p.expectedTurnId !== session.probe.turn.id)
        throw Error('Unexpected steering target')
      const text = p.input
        .filter((i) => i.type === 'text')
        .map((i) => i.text)
        .join('\n')
      const guidance = /Request from Strata\n\n([^\n]+)\n\n---\n\n<details>/.exec(text)
      if (!guidance || !text.includes('steeringKey')) throw Error('Missing Strata guidance')
      session.probe.steers.push(guidance[1])
      reply({ turnId: session.probe.turn.id })
      return acknowledge(session, p.input, p.clientUserMessageId)
    }
    case 'turn/start': {
      const turn = {
        id: crypto.randomUUID(),
        status: 'inProgress',
        items: [],
        itemsView: 'full',
        startedAt: now,
        ...nullable('error clientTurnId rootTurnId completedAt durationMs'),
      }
      const session = threads.get(p.threadId)
      const { thread, mcp, direct } = session
      const threadId = thread.id
      const params = { threadId, turnId: turn.id }
      const prompt = p.input
        .filter((i) => i.type === 'text')
        .map((i) => i.text)
        .join('\n')
      const images = imageHashes(p.input)
      const handoff = prompt.match(/^Strata image handoff ([0-9a-f]{32})\n/m)?.[1]
      const child = prompt.includes(task)
      const rows = prompt.split('\n')
      const directory = rows.find((line) => line.startsWith('{"linkedAgent":'))
      const inquiry = rows.find((line) => line.startsWith('{"inquiryFrom":'))
      const replyRow = rows.find((line) => line.startsWith('{"agentReply":'))
      if (handoff) {
        if (!images.length || prompt.includes('Strata design context') || prompt.includes('t3_submit_output'))
          throw Error('Expected an image-only handoff')
        session.handoffImages = images
      } else if (
        !child &&
        !directory &&
        !replyRow &&
        (!prompt.includes('Strata design context') || !prompt.includes('"id":"scheduler"'))
      )
        throw Error('Missing design context')
      reply({ turn })
      notify('turn/started', { threadId, turn })
      if (child) await waitForProgress(thread.cwd, '.child-running')
      let delegated
      if (!handoff && !child && prompt.includes('Delegate independent parts to subagents')) {
        const caps = await tools(mcp)
        await caps('orchestrator_capabilities', {})
        const delegate = await tools(direct ?? mcp)
        const result = await delegate('delegate_task', {
          mode: 'wait',
          timeoutMs: 12000,
          title: 'Memory probe',
          task,
          target: { providerInstanceId: 'codex', model },
          isolation: 'shared',
        })
        if (result.status !== 'completed' || result.workState !== 'result_available' || !result.summary)
          throw Error('The test child did not produce a settled result')
        delegated = result.summary
      }
      let consultation, structuredAnswer
      if (prompt.includes('Request from Strata\n\nstrata-steer-probe\n')) {
        session.probe = { turn, steers: [] }
        acknowledge(session, p.input, p.clientUserMessageId)
        writeFileSync(join(thread.cwd, '.steer-ready'), '')
        await waitForProgress(thread.cwd, '.finish-steer')
        consultation = 'Guidance received: ' + session.probe.steers.join(' / ')
        delete session.probe
        if (prompt.includes('t3_submit_output')) await submit(mcp, consultation)
      } else if ((directory && prompt.includes('Consult the parent architect.')) || replyRow) {
        let askAgent
        if (replyRow) {
          const { agentReply } = JSON.parse(replyRow)
          if (
            !/^Agent reply from Strata/m.test(prompt) ||
            agentReply.agent !== 1 ||
            agentReply.project !== 'Orbit OS' ||
            agentReply.discussion !== 'Architecture' ||
            agentReply.question !== parentQuestion ||
            agentReply.answer !== 'Main answered Microkernel'
          )
            throw Error('Incorrect parent response in T3 follow-up')
          consultation = 'Parent replied: ' + agentReply.answer
        } else if (existsSync(join(thread.cwd, '.strata-port'))) {
          consultation = await consult(prompt, directory, thread.cwd)
        } else {
          // This linked provider has T3's output tool but no Strata server.
          if (
            basename(home) !== 'peer' ||
            !prompt.includes('t3_submit_output') ||
            !prompt.includes('askAgent')
          )
            throw Error('Missing parent output schema on the linked machine')
          consultation = 'Consulting the parent.'
          askAgent = { agent: 1, question: parentQuestion }
        }
        if (prompt.includes('t3_submit_output')) {
          const call = await tools(mcp)
          await call('t3_submit_output', { json: JSON.stringify({ answer: consultation, askAgent }) })
        }
      } else if (inquiry) {
        if (!prompt.includes(parentQuestion) || prompt.includes('canvas_snapshot'))
          throw Error('Unexpected parent consultation')
        consultation = basename(thread.cwd) + ' answered ' + JSON.parse(inquiry).inquiryFrom.projectName
      } else if (!child && prompt.includes('t3_submit_output')) {
        // Keep the user-facing message identical to the structured answer
        // so Strata can reconcile it on a later native transcript refresh.
        structuredAnswer = await submit(mcp, delegated, session.handoffImages)
        delete session.handoffImages
      } else if (!handoff) {
        // Run only this fixed probe, with an empty environment, in the
        // disposable project. Exercise T3's native command activity path.
        const probe = '"strata-test:" + process.cwd()'
        const command = {
          type: 'commandExecution',
          id: crypto.randomUUID(),
          command: "node -p '" + probe + "'",
          source: 'agent',
          status: 'inProgress',
          cwd: thread.cwd,
          commandActions: [],
          ...nullable('pluginId scriptPath processId aggregatedOutput exitCode durationMs'),
        }
        notify('item/started', { ...params, item: command, startedAtMs: Date.now() })
        if (!child) await waitForProgress(thread.cwd, '.both-running')
        command.aggregatedOutput = execFileSync(process.execPath, ['-p', probe], {
          cwd: thread.cwd,
          env: {},
          encoding: 'utf8',
          timeout: 5000,
        })
        command.status = 'completed'
        command.exitCode = 0
        notify('item/completed', { ...params, item: command, completedAtMs: Date.now() })
        turn.items.push(command)
      }
      const item = {
        type: 'agentMessage',
        id: crypto.randomUUID(),
        text: '',
        phase: 'final_answer',
        ...nullable('moderation memoryCitation delivery questions'),
      }
      notify('item/started', { ...params, item, startedAtMs: Date.now() })
      item.text = handoff
        ? 'Received Strata images ' + handoff
        : child
          ? 'Memory probe settled.'
          : (consultation ?? structuredAnswer ?? delegated ?? contextReply(prompt, images))
      notify('item/agentMessage/delta', { ...params, itemId: item.id, delta: item.text })
      notify('item/completed', { ...params, item, completedAtMs: Date.now() })
      turn.status = 'completed'
      turn.items.push(item)
      thread.turns.push(turn)
      return notify('turn/completed', { threadId, turn })
    }
    default:
      return reply({ data: [], nextCursor: null })
  }
})
