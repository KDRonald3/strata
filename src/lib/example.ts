import {
  type Block,
  type Board,
  type Color,
  type Edge,
  type Glyph,
  type Message,
  type Project,
  type Thread,
  type Version,
  uid,
} from './model.ts'

export function blankBoard(title = 'System overview'): Board {
  return { id: uid(), title, blocks: [], edges: [] }
}

export function newThread(title = 'New thread', boardId?: string): Thread {
  const now = Date.now()
  return { id: uid(), title, boardId, createdAt: now, updatedAt: now, messages: [] }
}

export function blankProject(name: string, color: Color = 'violet'): Project {
  const board = blankBoard()
  return {
    id: uid(),
    name,
    color,
    boards: [board],
    versions: [],
    baseVersionId: null,
    threads: [newThread('New thread', board.id)],
    createdAt: Date.now(),
  }
}

function node(
  id: string,
  title: string,
  glyph: Glyph,
  color: Color,
  x: number,
  y: number,
  body: string,
  extras?: Partial<Block>,
): Block {
  return {
    id,
    kind: 'component',
    title,
    glyph,
    color,
    x,
    y,
    body,
    width: 202,
    height: 80,
    style: 'tile',
    ...extras,
  }
}

function frame(id: string, title: string, color: Color, y: number, height: number): Block {
  return node(id, title, 'layers', color, 0, y, '', { kind: 'group', width: 968, height })
}

function line(from: string, to: string, label = '', options: Partial<Edge> = {}): Edge {
  return { id: from + '-' + to, from, to, label, ...options }
}

function overview(): Board {
  const down = { fromSide: 'bottom', toSide: 'top' } as const
  return {
    id: 'system',
    title: 'System overview',
    blocks: [
      frame('user-space', 'User space', 'slate', 0, 164),
      frame('kernel-space', 'Kernel space', 'violet', 221, 205),
      frame('hardware', 'Hardware', 'slate', 482, 164),
      node(
        'applications',
        'Applications',
        'apps',
        'blue',
        24,
        43,
        'Isolated processes\n\nApplications start with explicit capabilities and use a small runtime to request services.',
        { width: 256, height: 98 },
      ),
      node(
        'shell',
        'Shell',
        'terminal',
        'violet',
        356,
        43,
        'Commands and pipes\n\nThe command interpreter starts programs, builds pipes and passes capabilities to children.',
        { width: 256, height: 98 },
      ),
      node(
        'services',
        'System services',
        'services',
        'mint',
        688,
        43,
        'User-mode servers\n\nServices own names, file access and device protocols. Restart a server independently after a fault.',
        { width: 256, height: 98 },
      ),
      node(
        'scheduler',
        'Scheduler',
        'clock',
        'amber',
        24,
        287,
        'Choose runnable threads by priority. A bounded time slice keeps interactive work responsive.',
        { width: 194 },
      ),
      node(
        'kernel',
        'Microkernel',
        'chip',
        'violet',
        301,
        255,
        'Keep scheduling, address spaces and IPC in the trusted core.\n\nThe core routes messages, validates capabilities and coordinates scheduling and address spaces. Policy stays in user space.',
        { style: 'tile', width: 366, height: 144, linkedBoardId: 'ipc' },
      ),
      node(
        'virtual-memory',
        'Memory manager',
        'memory',
        'blue',
        750,
        287,
        'Map physical frames into isolated virtual address spaces. Enforce page permissions during each mapping operation.',
        { linkedBoardId: 'memory', width: 194 },
      ),
      node(
        'processor',
        'Processor',
        'cpu',
        'slate',
        24,
        525,
        'Traps and interrupts\n\nTimer interrupts drive scheduling. Privilege transitions enter the kernel through a checked trap vector.',
        { width: 256, height: 98 },
      ),
      node(
        'ram',
        'Physical memory',
        'chipset',
        'mint',
        356,
        525,
        'Page frames\n\nPage frames are owned by a capability. Shared mappings require an explicit grant.',
        { width: 256, height: 98 },
      ),
      node(
        'devices',
        'I/O devices',
        'drive',
        'sky',
        688,
        525,
        'Storage and peripherals\n\nDevice interrupts arrive at the kernel, which notifies the corresponding driver endpoint.',
        { width: 256, height: 98 },
      ),
    ],
    edges: [
      line('applications', 'kernel', '', down),
      line('shell', 'kernel', 'System calls', down),
      line('services', 'kernel', '', down),
      line('scheduler', 'kernel', '', { arrow: 'both', color: 'violet' }),
      line('kernel', 'virtual-memory', '', { arrow: 'both', color: 'violet' }),
      line('kernel', 'processor', '', down),
      line('kernel', 'ram', 'Hardware access', down),
      line('kernel', 'devices', '', down),
    ],
  }
}

function memory(): Board {
  return {
    id: 'memory',
    title: 'Memory model',
    blocks: [
      node('editor', 'Process A', 'apps', 'blue', 0, 0, 'Private address space for an editor.'),
      node(
        'server',
        'Process B',
        'services',
        'mint',
        418,
        0,
        'User-mode document server with an independent address space.',
      ),
      node(
        'pt-a',
        'Page table A',
        'layers',
        'violet',
        0,
        182,
        'User access only. Code pages are executable and read-only.',
      ),
      node(
        'pt-b',
        'Page table B',
        'layers',
        'violet',
        418,
        182,
        'The shared mapping is explicit and can be revoked.',
      ),
      node('private-a', 'Private frames', 'memory', 'blue', 0, 388, 'Anonymous pages, private to A.', {
        width: 178,
      }),
      node(
        'shared',
        'Shared buffer',
        'chipset',
        'amber',
        221,
        388,
        'Both processes hold a capability to this frame range.',
        { width: 178 },
      ),
      node('private-b', 'Private frames', 'memory', 'mint', 442, 388, 'Anonymous pages, private to B.', {
        width: 178,
      }),
      node(
        'access',
        'Mapping rule',
        'security',
        'amber',
        60,
        541,
        'A page that a process can write must never be executable in the same mapping.',
        { kind: 'note', width: 500, height: 110 },
      ),
    ],
    edges: [
      line('editor', 'pt-a', 'Translate'),
      line('server', 'pt-b', 'Translate'),
      line('pt-a', 'private-a'),
      line('pt-b', 'private-b'),
      line('pt-a', 'shared', 'Write', { fromSide: 'bottom', toSide: 'top' }),
      line('pt-b', 'shared', 'Read', { fromSide: 'bottom', toSide: 'top' }),
    ],
  }
}
export function exampleGate() {
  return node(
    'gate',
    'Microkernel',
    'chip',
    'violet',
    227,
    210,
    'Validate the caller’s send rights, resolve the destination and block the caller until a reply.',
  )
}
function ipc(): Board {
  return {
    id: 'ipc',
    title: 'IPC flow',
    blocks: [
      node(
        'client',
        'Client',
        'apps',
        'blue',
        0,
        20,
        'Send an operation, a reply endpoint and optional shared frame capabilities.',
      ),
      exampleGate(),
      node(
        'file-service',
        'File server',
        'files',
        'amber',
        454,
        20,
        'Read metadata or copy data to a shared buffer. Return a short status message.',
      ),
      node(
        'endpoint',
        'Reply endpoint',
        'message',
        'mint',
        227,
        422,
        'A single-use capability transfers the result back to the original caller.',
      ),
    ],
    edges: [
      line('client', 'gate', 'Send', { fromSide: 'bottom', toSide: 'left' }),
      line('gate', 'file-service', 'Deliver', { fromSide: 'right', toSide: 'bottom' }),
      line('file-service', 'endpoint', 'Reply', { fromSide: 'bottom', toSide: 'right', path: 'curve' }),
      line('endpoint', 'client', 'Wake', { fromSide: 'left', toSide: 'bottom', path: 'curve', dashed: true }),
    ],
  }
}
function boot(): Board {
  return {
    id: 'boot',
    title: 'Boot sequence',
    blocks: [
      node(
        'firmware',
        'UEFI firmware',
        'chipset',
        'slate',
        48,
        0,
        'Locate a signed EFI executable and transfer control.',
      ),
      node(
        'loader',
        'Bootloader',
        'drive',
        'blue',
        48,
        169,
        'Read the kernel image and memory map, then exit boot services.',
      ),
      node(
        'early',
        'Kernel entry',
        'chip',
        'violet',
        48,
        338,
        'Install the trap vector and allocator before enabling interrupts.',
      ),
      node(
        'init',
        'Init process',
        'terminal',
        'mint',
        48,
        507,
        'Start the first user process and hand off the initial capabilities.',
      ),
      node(
        'handoff',
        'Handoff contract',
        'code',
        'amber',
        355,
        123,
        'Pass the final memory map, the boot volume and a read-only device tree. Keep the handoff structure versioned.',
        { kind: 'note', width: 230, height: 198 },
      ),
      node(
        'device-service',
        'Driver host',
        'services',
        'blue',
        383,
        507,
        'Enumerate devices and start a service for each driver.',
      ),
    ],
    edges: [
      line('firmware', 'loader', 'Load EFI image'),
      line('loader', 'early', 'Exit boot services'),
      line('early', 'init', 'Start user space'),
      line('init', 'device-service', 'Launch'),
    ],
  }
}

export function exampleProject({ now = Date.now(), alternatives = false } = {}): Project {
  const ago = (minutes: number) => now - 60000 * minutes
  const board = overview()
  const boards = [board, boot(), memory(), ipc()]
  const prior = structuredClone(boards.slice(0, 3))
  const core = prior[0].blocks.find((b) => b.id === 'kernel')!
  delete core.linkedBoardId
  core.title = 'Kernel'
  core.body =
    'A shared kernel runs all trusted services.\n\nA small core runs file, memory and scheduling services in a shared address space.'
  prior[0].blocks.find((b) => b.id === 'services')!.title = 'System libraries'
  const first = structuredClone(prior.slice(0, 2))
  delete first[0].blocks.find((b) => b.id === 'virtual-memory')!.linkedBoardId
  first[0].blocks = first[0].blocks.filter((b) => b.id !== 'shell')
  first[0].edges = first[0].edges.filter((e) => e.from !== 'shell')
  const versions: Version[] = [
    {
      id: 'v1',
      name: 'First sketch',
      note: 'Trace the path from an application to the hardware.',
      createdAt: ago(7 * 1440),
      parentId: null,
      boards: first,
    },
    {
      id: 'v2',
      name: 'Memory isolation',
      note: 'Separate virtual and physical memory. Add a shell and a page table model.',
      createdAt: ago(4 * 1440),
      parentId: 'v1',
      boards: prior,
    },
    {
      id: 'v3',
      name: 'Microkernel architecture',
      note: 'Move services into user space and document the IPC path.',
      createdAt: ago(128),
      parentId: 'v2',
      boards: structuredClone(boards),
    },
  ]
  const msg = (role: Message['role'], text: string, mins: number, extra?: Partial<Message>): Message => ({
    id: uid(),
    role,
    text,
    createdAt: ago(mins),
    ...extra,
  })
  function discussion(title: string, boardId: string, messages: Message[]): Thread {
    return {
      ...newThread(title, boardId),
      messages,
      createdAt: messages[0].createdAt,
      updatedAt: messages.at(-1)!.createdAt,
    }
  }
  const services = board.blocks.find((b) => b.id === 'services')!
  const kernel = board.blocks.find((b) => b.id === 'kernel')!
  const serviceBoundary =
    'Run drivers in separate, independent processes. This lets us swap a disk driver or replace a file server without stopping applications.'
  const threads = [
    discussion('Kernel architecture', 'system', [
      msg('user', 'What belongs in the kernel if we want replaceable services?', 32, {
        refs: [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }],
        versionId: 'v3',
      }),
      msg(
        'assistant',
        'I’d keep three things in the trusted core.\n\n- **Scheduling** picks the next thread.\n- **Memory management** isolates processes.\n- **IPC** carries messages between them.\n\nDrivers can then fail independently.',
        31,
        { versionId: 'v3' },
      ),
      msg('user', 'Show me that boundary in the design.', 18, { versionId: 'v3' }),
      msg(
        'assistant',
        'Give each driver its own process and IPC endpoint so it can restart without a reboot.',
        17,
        {
          versionId: 'v3',
          proposal: {
            title: 'Isolate device drivers',
            reason:
              'Give each driver its own failure boundary and make the path for device requests visible.',
            status: 'pending',
            changes: [
              {
                kind: 'block',
                boardId: 'system',
                before: services,
                after: {
                  ...services,
                  title: 'Driver host',
                  glyph: 'server',
                  body: 'Isolated processes\n\nStart each driver in an isolated process. Revoke its device capabilities on exit, then restart it through the supervisor.',
                },
              },
              {
                kind: 'edge',
                boardId: 'system',
                before: board.edges[2],
                after: { ...board.edges[2], label: 'Driver IPC', color: 'mint' },
              },
              {
                kind: 'block',
                boardId: 'system',
                before: kernel,
                after: {
                  ...kernel,
                  body: 'Deliver interrupts to isolated driver processes.\n\nValidate capabilities, schedule threads and own address spaces. Deliver interrupts as IPC to driver processes in user space.',
                },
              },
            ],
          },
        },
      ),
    ]),
    discussion('Memory isolation', 'memory', [
      msg('user', 'Can two isolated processes share a file buffer?', 330, {
        refs: [{ boardId: 'memory', blockId: 'shared', title: 'Shared buffer' }],
        versionId: 'v3',
      }),
      msg(
        'assistant',
        'Map the same physical frames into both page tables. Give the producer write access and the consumer read access. Revoke both mappings before reusing the pages.',
        329,
      ),
    ]),
    discussion('Bootloader handoff', 'boot', [
      msg('user', 'When is it safe to exit boot services?', 1590),
      msg(
        'assistant',
        'Take the last memory map immediately before ExitBootServices. Avoid allocating between those steps, since an allocation can invalidate the map key. Retry with a fresh key if the firmware rejects it.',
        1587,
      ),
    ]),
    discussion('Service boundaries', 'system', [
      msg('user', serviceBoundary, 4310, {
        versionId: 'v2',
        refs: [{ boardId: 'system', blockId: 'kernel', title: 'Kernel' }],
        decisions: [
          {
            id: uid(),
            createdAt: ago(129),
            refs: [{ boardId: 'system', blockId: 'kernel', title: 'Microkernel' }],
            quote: serviceBoundary,
          },
        ],
      }),
      msg(
        'assistant',
        'Define a stable message contract for each service. Keep the policy in a separate process, and give other services a handle instead of a pointer into its implementation.',
        4308,
      ),
    ]),
    discussion('IPC trade-offs', 'ipc', [
      msg('user', 'Should a call always copy its payload?', 3120),
      msg(
        'assistant',
        'Copy short messages directly into registers. For larger buffers, pass a capability to a shared memory region and spell out who releases it.',
        3118,
      ),
    ]),
  ]
  // A copy created from the project menu can replay the comparison walkthrough
  // offline. Keep the first launch focused on a single proposal.
  if (alternatives) {
    const reason =
      'Use one process for related devices to reduce context switches. A fault now restarts the whole group.'
    threads.push(
      discussion('Driver resource budget', 'system', [
        msg('user', 'Could several drivers share a process?', 16, {
          versionId: 'v3',
          refs: [{ boardId: 'system', blockId: services.id, title: services.title }],
        }),
        msg('assistant', reason, 15, {
          versionId: 'v3',
          proposal: {
            title: 'Share one driver service',
            reason,
            status: 'pending',
            changes: [
              {
                kind: 'block',
                boardId: 'system',
                before: services,
                after: {
                  ...services,
                  title: 'Driver pool',
                  body: 'One shared process\n\nRun related drivers as a group. A fault restarts them together.',
                },
              },
              {
                kind: 'edge',
                boardId: 'system',
                before: board.edges[2],
                after: { ...board.edges[2], label: 'Group IPC', color: 'mint' },
              },
              {
                kind: 'block',
                boardId: 'system',
                before: kernel,
                after: {
                  ...kernel,
                  body: 'Send interrupts to one endpoint per group.\n\nThe driver pool routes each request within its shared address space.',
                },
              },
            ],
          },
        }),
      ]),
    )
  }
  return {
    id: uid(),
    name: 'Orbit OS',
    color: 'violet',
    createdAt: ago(8 * 1440),
    boards,
    versions,
    baseVersionId: 'v3',
    threads,
    sample: true,
  }
}
