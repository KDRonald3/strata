import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  DesktopIcon,
  GraphIcon,
  PlayIcon,
  SidebarIcon,
  TreeStructureIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react'
import { open, useApp } from '../state'
import { Button, Modal } from './ui'
import '../walkthroughs.css'

type Tour = {
  id: string
  name: string
  icon: Icon
  duration: string
  revision?: number
  description: string
  chapters: [seconds: number, title: string, section?: string][]
}

const tours: Tour[] = [
  {
    id: 'split',
    name: 'Split view',
    icon: SidebarIcon,
    duration: '1:23',
    description: 'Follow a proposal between the diagram and chat, then take a draft into Canvas mode.',
    chapters: [
      [0, 'The Orbit OS workspace'],
      [9.627, 'Resize chat'],
      [16.717, 'Review a proposal'],
      [32.005, 'Find the original decision'],
      [40.665, 'Discuss a component'],
      [52.389, 'Switch layouts'],
      [65.622, 'Work across threads'],
      [74.022, 'Resume a draft'],
    ],
  },
  {
    id: 'canvas',
    name: 'Canvas mode',
    icon: GraphIcon,
    duration: '7:09',
    description:
      'Can one driver restart while the rest of the OS keeps running? Compare two designs. The parallel agent sequence is simulated.',
    chapters: [
      [0, 'The driver restart question', 'Follow a decision'],
      [13.778, 'Move into Canvas mode'],
      [20.205, 'Open the microkernel discussion'],
      [40.135, 'Keep the original words'],
      [52.711, 'Trace earlier designs'],
      [67.056, 'Search by a rough idea'],
      [96.912, 'Edit the hardware', 'Change the design'],
      [110.688, 'Record a decision'],
      [131.458, 'Inspect a proposed change'],
      [144.926, 'Compare the diagrams'],
      [160.493, 'Apply and undo'],
      [168.25, 'Save a version'],
      [178.6, 'Compare versions'],
      [191.736, 'Follow a linked canvas'],
      [206.726, 'Choose a workspace', 'Agents · Simulation'],
      [221.329, 'Run parallel assignments'],
      [245.402, 'Use two computers'],
      [254.809, 'Inspect command output'],
      [262.747, 'Delegate a follow-up'],
      [287.258, 'Review the result'],
      [301.691, 'Return to the working copy'],
      [311.9, 'Create two alternatives', 'Explore alternatives'],
      [347.136, 'Compare proposals'],
      [355.365, 'Save both as versions'],
      [376.729, 'Read the changes from v4 to v5'],
      [392.811, 'Ask about two versions'],
      [422.762, 'Reopen the original proposal'],
    ],
  },
  {
    id: 'linked',
    name: 'T3 Code',
    icon: DesktopIcon,
    duration: '1:48',
    description:
      'Two linked T3 instances on one computer use a scripted model. A real Node process tests what survives a driver restart.',
    chapters: [
      [0, 'Create a blank project', 'Set up T3 Code'],
      [8.755, 'Connect to T3 Code'],
      [16.369, 'Choose a computer and access'],
      [25.913, 'Request a first sketch', 'Test a design'],
      [34.469, 'Inspect the proposal'],
      [43.783, 'Apply the changes'],
      [50.646, 'Ask about the driver host'],
      [56.998, 'Run a restart experiment'],
      [64.203, 'Read the command output'],
      [75.907, 'Move the reply onto the canvas'],
      [82.94, 'Keep the evidence as a decision'],
      [89.563, 'Save the first version'],
      [96.767, 'Return to the experiment'],
    ],
  },
  {
    id: 'subprojects',
    name: 'Subprojects',
    icon: TreeStructureIcon,
    duration: '7:09',
    revision: 2,
    description:
      'Explore a kernel, share versions across two operating systems, draw a car engine and route I/O to an internal part. The last section uses a simulated agent.',
    chapters: [
      [0, 'Orbit OS and the kernel', 'Make a subproject'],
      [8.954, 'Open a component as a project'],
      [18.582, 'Follow a system call inside the kernel'],
      [38.193, 'Look inside the scheduler'],
      [47.472, 'Add a third level'],
      [64.336, 'See how a reply reaches the caller'],
      [74.223, 'Read the project tree'],
      [81.964, 'Save the kernel and update the OS', 'Choose a version'],
      [106.765, 'Keep one kernel across two OS releases'],
      [122.79, 'Change the reply endpoint'],
      [144.168, 'Adopt the new endpoint'],
      [160.806, 'Check for newer versions'],
      [169.748, 'Change the pinned kernel'],
      [185.254, 'Find an OS by kernel version', 'Revisit a saved design'],
      [199.792, 'Open a nested snapshot'],
      [218.294, 'Compare kernel versions'],
      [228.517, 'Start a second OS', 'Reuse a subproject'],
      [236.948, 'Link an existing project'],
      [246.0, 'Identify shared projects'],
      [256.302, 'Find every parent'],
      [272.403, 'Unlink and undo'],
      [282.359, 'Back up the project family'],
      [294.086, 'Start a car design', 'Design your own parts'],
      [302.049, 'Open the engine'],
      [309.252, 'Draw connections while typing'],
      [326.248, 'Sketch a part with T3'],
      [337.079, 'Return to the car'],
      [344.73, 'Find the I/O connection', 'Connect to an internal part'],
      [354.711, 'Reverse the flow'],
      [363.558, 'Choose Interrupts & I/O'],
      [372.192, 'Follow a flow into the kernel'],
      [389.789, 'Turn on Full canvas access', 'Agent edits · Simulation'],
      [400.813, 'Request a design and a saved version'],
      [410.096, 'Inspect the saved changes'],
      [419.071, 'Return to review'],
    ],
  },
]

function timestamp(at: number) {
  const s = Math.round(at)
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

// Keep playback independent of the project. Reopening a video never starts
// audio, changes the selected component or synchronizes anything with T3.
function Video({ tour }: { tour: Tour }) {
  const base = '/walkthroughs/' + tour.id
  const player = useRef<HTMLVideoElement>(null)
  const list = useRef<HTMLElement>(null)
  const [chapter, select] = useState(0)
  const [failed, fail] = useState(false)
  const [playing, play] = useState(false)

  useLayoutEffect(() => {
    const el = player.current!
    const key = 'strata.video.' + tour.id + (tour.revision ? '.' + tour.revision : '')
    function resume() {
      try {
        const at = Number(localStorage.getItem(key))
        if (at > 0 && at < el.duration - 1 && !el.currentTime && el.paused) el.currentTime = at
      } catch {
        // Playback is also available with browser storage disabled.
      }
    }
    function remember() {
      if (el.readyState < 1) return
      try {
        if (el.currentTime > 0 && !el.ended) localStorage.setItem(key, String(el.currentTime))
        else localStorage.removeItem(key)
      } catch {
        // No workspace data depends on this preference.
      }
    }
    el.addEventListener('loadedmetadata', resume)
    el.addEventListener('pause', remember)
    window.addEventListener('pagehide', remember)
    return () => {
      remember()
      el.pause()
      el.removeEventListener('loadedmetadata', resume)
      el.removeEventListener('pause', remember)
      window.removeEventListener('pagehide', remember)
    }
  }, [tour])

  useLayoutEffect(() => {
    const nav = list.current
    const current = nav?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!nav || !current || nav.contains(document.activeElement)) return
    // Follow playback inside the chapter list without moving the video or
    // the workspace underneath it, even in a short landscape window.
    const visible = nav.getBoundingClientRect()
    const row = current.getBoundingClientRect()
    if (row.top < visible.top) nav.scrollTop += row.top - visible.top - 4
    if (row.bottom > visible.bottom) nav.scrollTop += row.bottom - visible.bottom + 4
  }, [chapter])

  function jump(at: number) {
    const el = player.current!
    el.currentTime = at
    void el.play().catch(() => {
      if (el.error) fail(true)
    })
  }

  return (
    <div className="tour-body">
      <div className="tour-film">
        <video
          ref={player}
          src={base + '.mp4'}
          poster={base + '.webp'}
          controls
          tabIndex={0}
          playsInline
          preload="auto"
          aria-label={tour.name + ' walkthrough'}
          onTimeUpdate={({ currentTarget: v }) =>
            select(
              Math.max(
                0,
                tour.chapters.findLastIndex(([at]) => at <= v.currentTime + 0.01),
              ),
            )
          }
          onPlaying={() => play(true)}
          onPause={() => play(false)}
          onError={() => fail(true)}
        >
          <track kind="captions" src={base + '.vtt'} srcLang="en" label="English" />
        </video>
        {failed ? (
          <p role="alert">
            Playback is unavailable in this browser.{' '}
            <a href={base + '.mp4'} download>
              Download the video
            </a>
          </p>
        ) : (
          <p>{tour.description}</p>
        )}
      </div>
      <nav className="tour-chapters" aria-label="Chapters" ref={list}>
        {tour.chapters.map(([at, title, group], i) => (
          <div key={at}>
            {(group || !i) && <h3>{group || 'Chapters'}</h3>}
            <button
              aria-current={chapter === i ? 'true' : undefined}
              onClick={() => jump(at)}
              disabled={failed}
            >
              <span className="tour-time">{timestamp(at)}</span>
              <span className="fill">{title}</span>
              {chapter === i && playing && <PlayIcon weight="fill" size={12} />}
            </button>
          </div>
        ))}
      </nav>
    </div>
  )
}

export function Walkthroughs() {
  const layout = useApp((s) => s.layout)
  const [selected, choose] = useState(() => tours.findIndex((t) => t.id === layout))
  const current = tours[selected]
  function navigate(e: KeyboardEvent<HTMLButtonElement>) {
    const step = { ArrowRight: 1, ArrowLeft: -1, Home: -selected, End: tours.length - 1 - selected }[e.key]
    if (step === undefined) return
    e.preventDefault()
    const next = (selected + step + tours.length) % tours.length
    choose(next)
    e.currentTarget.parentElement?.querySelectorAll('button')[next].focus()
  }
  return (
    <Modal title="Walkthroughs" header={false} className="walkthroughs" onClose={() => open()}>
      <header className="tour-header">
        <h2>Walkthroughs</h2>
        <div role="tablist" aria-label="Videos">
          {tours.map(({ id, name, duration, icon: Icon }, i) => (
            <button
              role="tab"
              key={id}
              id={'tour-' + id}
              aria-controls="tour-panel"
              aria-selected={selected === i}
              data-focus={selected === i ? '' : undefined}
              tabIndex={selected === i ? 0 : -1}
              onClick={() => choose(i)}
              onKeyDown={navigate}
            >
              <Icon size={16} mirrored={id === 'split'} />
              {name}
              <small>{duration}</small>
            </button>
          ))}
        </div>
        <Button label="Close" icon={XIcon} onClick={() => open()} />
      </header>
      <div role="tabpanel" id="tour-panel" aria-labelledby={'tour-' + current.id}>
        <Video key={current.id} tour={current} />
      </div>
    </Modal>
  )
}
