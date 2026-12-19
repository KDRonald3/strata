import type { Block, Board, Color, Glyph, Project } from './model.ts'

// Each pair is a row. Keep the short first line visible on a tile and
// the implementation notes in the editable description.
type Diagram = {
  parts: [id: string, title: string, glyph: Glyph, color: Color, subtitle: string, description: string][]
  paths: [from: string, to: string, label: string, color?: Color][]
  detailPart?: string
}

const kernel: Diagram = {
  parts: [
    [
      'trap',
      'Trap handler',
      'cpu',
      'violet',
      'Calls and interrupts',
      'Save the current registers and decode the trap. Route system calls through capability checks and hardware interrupts to their registered handlers.',
    ],
    [
      'capabilities',
      'Capability checks',
      'security',
      'mint',
      'Object and access rights',
      'Look up the handle in the caller’s capability table. Check the object type and the requested rights before granting access to an endpoint or a frame.',
    ],
    [
      'interrupts',
      'Interrupts & I/O',
      'drive',
      'sky',
      'Device and timer events',
      'Acknowledge the interrupt and signal the driver’s endpoint. Keep device protocols in user space. A timer interrupt ends the current time slice.',
    ],
    [
      'ipc',
      'IPC',
      'message',
      'violet',
      'Messages and replies',
      'Interprocess communication matches a sender to a receiver, transfers the message and wakes the waiting thread. Pass a frame capability for large buffers so the payload can stay in place.',
    ],
    [
      'scheduler',
      'Scheduler',
      'clock',
      'amber',
      'Runnable threads',
      'Pick the highest-priority ready thread when a time slice ends or IPC wakes a receiver. Change address spaces if the next thread belongs to another process.',
    ],
    [
      'memory',
      'Memory management',
      'memory',
      'blue',
      'Address spaces and pages',
      'Install a page table for each process. Map a shared buffer only when the recipient holds an appropriate frame capability. Enforce read, write and execute rights.',
    ],
  ],
  paths: [
    ['trap', 'capabilities', 'Syscall', 'violet'],
    ['trap', 'interrupts', 'Interrupt vector'],
    ['capabilities', 'ipc', 'Permit send', 'violet'],
    ['interrupts', 'ipc', 'Notify'],
    ['interrupts', 'scheduler', 'Timer tick'],
    ['ipc', 'memory', 'Map shared page', 'violet'],
    ['scheduler', 'memory', 'Switch'],
  ],
  detailPart: 'ipc',
}

const endpoint: Diagram = {
  parts: [
    [
      'slot',
      'Reply slot',
      'layers',
      'violet',
      'One waiting caller',
      'Reserve a slot for the blocked thread and its response buffer. Increment the generation each time the slot is reused.',
    ],
    [
      'token',
      'Reply capability',
      'security',
      'mint',
      'One use per call',
      'Give the server a handle to this slot and generation. Consume the handle atomically on reply so two attempts cannot complete the same call.',
    ],
    [
      'wake',
      'Wake signal',
      'clock',
      'amber',
      'Resume the caller',
      'Mark the thread runnable after its response is visible. Release the slot only after the result belongs to the caller.',
    ],
    [
      'delivery',
      'Reply delivery',
      'message',
      'blue',
      'Status and payload',
      'Check the response length against the reserved buffer. Write the result and completion status before making the thread runnable.',
    ],
  ],
  paths: [
    ['slot', 'token', 'Issue', 'violet'],
    ['token', 'delivery', 'Consume once', 'violet'],
    ['delivery', 'wake', 'Signal', 'violet'],
    ['wake', 'slot', 'Release slot'],
  ],
}

const ipc: Diagram = {
  parts: [
    [
      'lookup',
      'Endpoint lookup',
      'security',
      'mint',
      'Resolve the destination',
      'Use the checked send capability to find the endpoint. Reject revoked handles before touching the wait queue.',
    ],
    [
      'waiters',
      'Wait queue',
      'layers',
      'amber',
      'Senders and receivers',
      'Pair the request with a waiting receiver. If there is no match, park the thread until its peer arrives or the request is cancelled.',
    ],
    [
      'reply',
      'Reply endpoint',
      'message',
      'mint',
      'Return path for a call',
      'For a synchronous call, let the receiver reply once and wake the sender. A notification needs no return path.',
    ],
    [
      'transfer',
      'Message transfer',
      'chipset',
      'blue',
      'Registers or shared pages',
      'Copy short payloads between saved registers. For a large buffer, transfer a restricted frame capability and let the receiver map it.',
    ],
  ],
  paths: [
    ['lookup', 'waiters', 'Route'],
    ['waiters', 'transfer', 'Peer ready', 'violet'],
    ['transfer', 'reply', 'Arm'],
  ],
  detailPart: 'transfer',
}

const memory: Diagram = {
  parts: [
    [
      'mapping',
      'Mapping request',
      'memory',
      'blue',
      'Virtual page and frame',
      'Check the page alignment, address range and requested permissions before changing an address space.',
    ],
    [
      'rights',
      'Frame rights',
      'security',
      'mint',
      'Allowed access modes',
      'Check the caller’s authority over both the frame and the target address space. Reject a writable, executable mapping.',
    ],
    [
      'fault',
      'Fault delivery',
      'message',
      'amber',
      'Ask the user pager',
      'Suspend the faulting thread and send the address and access type to its pager. The pager can supply a frame or reject the access.',
    ],
    [
      'tables',
      'Page tables',
      'layers',
      'violet',
      'Per-process translations',
      'Install the permitted translation and invalidate stale entries on any processor using this address space before the thread resumes.',
    ],
  ],
  paths: [
    ['mapping', 'rights', 'Check', 'violet'],
    ['rights', 'tables', 'Install mapping', 'violet'],
    ['tables', 'fault', 'Fault'],
    ['fault', 'mapping', 'Pager reply'],
  ],
  detailPart: 'tables',
}

const scheduler: Diagram = {
  parts: [
    [
      'ready',
      'Ready queue',
      'layers',
      'violet',
      'One queue per priority',
      'Enqueue a thread when a message arrives, its timer expires or a lock is released. Keep blocked threads out of the runnable set.',
    ],
    [
      'pick',
      'Thread selection',
      'cpu',
      'blue',
      'Highest priority first',
      'Choose the first thread in the highest nonempty queue. Rotate peers at the same priority on each time slice.',
    ],
    [
      'timer',
      'Slice timer',
      'clock',
      'amber',
      'Bound the running time',
      'Program a deadline for the selected thread. If it is still runnable at expiry, move it to the tail of its priority queue.',
    ],
    [
      'switch',
      'Context switch',
      'chipset',
      'mint',
      'Registers and page table',
      'Save the outgoing thread’s registers. Select the incoming address space, restore its registers and arm the timer before returning to user space.',
    ],
  ],
  paths: [
    ['ready', 'pick', 'Select', 'violet'],
    ['pick', 'switch', 'Next thread', 'violet'],
    ['switch', 'timer', 'Arm'],
    ['timer', 'ready', 'Time slice ends'],
  ],
}

const interrupts: Diagram = {
  parts: [
    [
      'vector',
      'Vector table',
      'cpu',
      'violet',
      'Identify the source',
      'Resolve the interrupt number to a timer or a device. Ignore unregistered vectors and record unexpected events.',
    ],
    [
      'routing',
      'Device routing',
      'drive',
      'sky',
      'Driver registrations',
      'Find the notification endpoint bound to this interrupt. Mask the source until the driver clears the pending event.',
    ],
    [
      'deadlines',
      'Timer queue',
      'clock',
      'amber',
      'Pending deadlines',
      'Expire the current time slice and wake any threads whose deadlines have passed. Program the next timer event.',
    ],
    [
      'notification',
      'Driver notification',
      'message',
      'mint',
      'Signal a user process',
      'Notify the waiting driver through its endpoint. Re-enable the interrupt when the driver acknowledges that the device is ready.',
    ],
  ],
  paths: [
    ['vector', 'routing', 'Device', 'violet'],
    ['vector', 'deadlines', 'Clock tick'],
    ['routing', 'notification', 'Signal endpoint', 'violet'],
  ],
}

const trap: Diagram = {
  parts: [
    [
      'entry',
      'Entry stub',
      'cpu',
      'violet',
      'Switch to a kernel stack',
      'Enter through the architecture’s trap vector and select the current thread’s protected kernel stack.',
    ],
    [
      'registers',
      'Register frame',
      'chipset',
      'blue',
      'Saved processor state',
      'Save the interrupted instruction pointer, status and general registers. Preserve the arguments for the system call handler.',
    ],
    [
      'return',
      'Return path',
      'code',
      'mint',
      'Restore user state',
      'Check the saved privilege bits and return address. Restore the selected thread’s registers before leaving kernel mode.',
    ],
    [
      'dispatch',
      'Trap dispatch',
      'services',
      'amber',
      'Call, fault or interrupt',
      'Read the trap cause. Send a system call to the capability checker, a page fault to memory management or a device event to the interrupt handler.',
    ],
  ],
  paths: [
    ['entry', 'registers', 'Save'],
    ['registers', 'dispatch', 'Decode cause', 'violet'],
    ['dispatch', 'return', 'Resume'],
  ],
}

const capabilities: Diagram = {
  parts: [
    [
      'handles',
      'Handle lookup',
      'layers',
      'violet',
      'Per-process table',
      'Resolve the caller’s handle to a slot in its own table. Reject out-of-range slots before reading an entry.',
    ],
    [
      'generation',
      'Generation check',
      'clock',
      'amber',
      'Reject stale handles',
      'Compare the handle generation with the live slot. Reusing a slot after revocation must invalidate every previous handle.',
    ],
    [
      'object',
      'Object reference',
      'box',
      'blue',
      'A checked kernel object',
      'Keep a reference to the resolved object for this operation. Release it once the request completes.',
    ],
    [
      'mask',
      'Rights mask',
      'security',
      'mint',
      'Type and permissions',
      'Match the expected object type and ensure the granted rights include every permission the operation requires.',
    ],
  ],
  paths: [
    ['handles', 'generation', 'Slot'],
    ['generation', 'mask', 'Valid handle', 'violet'],
    ['mask', 'object', 'Allow'],
  ],
}

const subsystems = new Map(Object.entries({ trap, capabilities, interrupts, ipc, scheduler, memory }))

// Offer a matching starter in a personal project only when the designer
// explicitly chooses the Orbit example. Never infer their architecture.
function matchingDiagram(title: string) {
  const name = title.trim().toLowerCase()
  if (name === 'microkernel') return kernel
  if (name === 'memory manager') return memory
  if (name === 'reply endpoint') return endpoint
  const part = kernel.parts.find(([, label]) => label.toLowerCase() === name)
  return part && subsystems.get(part[0])
}

// Match an original Orbit OS component or a known part of an example
// interior. A project name or a title in a user's design is never enough.
function diagramFor(source: Project, boardId: string, block: Block) {
  if (block.kind !== 'component' || (!source.sample && !source.interior?.example)) return
  const { id, title } = block
  if (boardId === 'ipc' && id === 'endpoint' && title === 'Reply endpoint') return endpoint
  if (source.interior?.example && boardId === 'ipc' && id === 'gate' && title === 'IPC dispatcher') return ipc
  if (source.sample) {
    if (boardId === 'ipc' && id === 'gate' && title === 'Microkernel') return kernel
    if (boardId !== 'system') return
    if (id === 'kernel' && title === 'Microkernel') return kernel
    if (id === 'scheduler' && title === 'Scheduler') return scheduler
    if (id === 'virtual-memory' && title === 'Memory manager') return memory
  }
  if (!source.interior?.example || boardId !== source.boards[0]?.id) return
  if (id === 'reply' && title === 'Reply endpoint') return endpoint
  if (kernel.parts.some(([key, name]) => id === key && title === name)) return subsystems.get(id)
}

export function exampleInterior(
  source: Project,
  boardId: string,
  block: Block,
  homeId: string,
  detailId?: string,
  requested = false,
): Board | undefined {
  const original = diagramFor(source, boardId, block)
  const design = original ?? (requested && matchingDiagram(block.title))
  if (!design) return
  return {
    id: homeId,
    title: 'Internals',
    blocks: design.parts.map(([id, title, glyph, color, subtitle, description], i) => ({
      id,
      kind: 'component',
      title,
      glyph,
      color,
      body: subtitle + '\n\n' + description,
      style: 'tile',
      x: (i % 2) * 452,
      y: Math.floor(i / 2) * 206,
      width: 296,
      height: 104,
      ...(original && detailId && id === design.detailPart && { linkedBoardId: detailId }),
    })),
    edges: design.paths.map(([from, to, label, color]) => ({
      id: from + '-' + to,
      from,
      to,
      label,
      ...(color && { color }),
    })),
  }
}
