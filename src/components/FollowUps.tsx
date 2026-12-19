import { useId, useMemo, useState } from 'react'
import {
  ArrowBendUpRightIcon,
  ArrowElbowDownLeftIcon,
  CaretDownIcon,
  PauseCircleIcon,
  PencilSimpleIcon,
  QueueIcon,
  SpinnerGapIcon,
  XIcon,
} from '@phosphor-icons/react'
import type { QueuedMessage } from '../lib/follow-ups'
import { promptPreview } from '../lib/citation-text'
import { currentProject, removeQueuedMessage, report, useApp, versionLabel } from '../state'
import { UserPrompt } from './Citations'
import { Button } from './ui'
import '../follow-ups.css'

type Action = 'steer' | 'queue'
const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'

export function Steered() {
  return (
    <small className="steer-label">
      <ArrowBendUpRightIcon weight="bold" size={14} />
      Steered
    </small>
  )
}

export function FollowUpActions({
  send,
  ready,
  busy,
  unavailable,
  queueOnly,
  queueMode,
}: {
  send: (action: Action) => void
  ready: boolean
  busy?: Action
  unavailable?: string
  queueOnly?: string
  queueMode: string
}) {
  const steer =
    unavailable ||
    queueOnly ||
    'Guide this turn. If it finishes before the agent reads your message, T3 may deliver it next.'
  const queue = unavailable || 'Send after this turn in ' + queueMode + '.'
  const enabled = ready && !busy && !unavailable
  return (
    <div className="follow-up-actions" role="group" aria-label="Follow-up options">
      <button
        type="button"
        className="steer-now"
        aria-label="Steer"
        aria-description={steer}
        aria-keyshortcuts="Control+Enter Meta+Enter"
        aria-busy={busy === 'steer'}
        title={steer + ' (' + modifier + '+Enter)'}
        disabled={!enabled || !!queueOnly}
        onClick={() => send('steer')}
      >
        {busy === 'steer' ? (
          <SpinnerGapIcon className="spin" size={15} />
        ) : (
          <ArrowBendUpRightIcon size={15} weight="bold" />
        )}
        Steer
        <kbd aria-hidden="true" data-modifier={modifier}>
          <ArrowElbowDownLeftIcon size={12} weight="bold" />
        </kbd>
      </button>
      <button
        type="button"
        className="queue-next"
        aria-label="Queue"
        aria-description={queue}
        aria-keyshortcuts="Enter"
        aria-busy={busy === 'queue'}
        title={queue + ' (Enter)'}
        disabled={!enabled}
        onClick={() => send('queue')}
      >
        {busy === 'queue' ? (
          <SpinnerGapIcon className="spin" size={15} />
        ) : (
          <QueueIcon size={15} weight="bold" />
        )}
        Queue
        <kbd aria-hidden="true">
          <ArrowElbowDownLeftIcon size={12} weight="bold" />
        </kbd>
      </button>
    </div>
  )
}

function QueueEntry({ item, position, reason }: { item: QueuedMessage; position: number; reason?: string }) {
  const project = useApp(currentProject)
  const [open, expand] = useState(false)
  const [pending, change] = useState(false)
  const label = useId()
  const summary = promptPreview(item)
  const mode =
    item.mode === 'edit'
      ? item.delegate
        ? 'Delegate · Autosave'
        : 'Design · Autosave'
      : item.mode === 'ask'
        ? 'Ask'
        : item.mode === 'delegate'
          ? 'Delegate'
          : 'Design'
  const pair = item.comparison
  const about = [
    project.boards.find((board) => board.id === item.boardId)?.title,
    pair && versionLabel(project, pair.from) + ' → ' + versionLabel(project, pair.to),
    ...item.refs.map((r) => r.title),
  ]
    .filter(Boolean)
    .join(' · ')
  async function remove(restore = false) {
    if (pending) return
    change(true)
    try {
      await removeQueuedMessage(item.id, restore)
    } catch (error) {
      report(error)
    } finally {
      change(false)
    }
  }
  return (
    <li aria-busy={pending}>
      <div className="queued-row">
        <button
          type="button"
          className="queued-preview"
          title={open ? 'Hide message details' : 'Show message details'}
          aria-expanded={open}
          onClick={() => expand(!open)}
        >
          <span className="queued-position">{position}</span>
          <span className="truncate" id={label}>
            {open ? mode : summary}
          </span>
          <CaretDownIcon size={12} />
        </button>
        <Button
          label="Edit queued message"
          aria-describedby={label}
          title="Move this message back into the composer"
          icon={PencilSimpleIcon}
          disabled={pending}
          onClick={() => void remove(true)}
        />
        <Button
          label="Remove queued message"
          aria-describedby={label}
          icon={XIcon}
          disabled={pending}
          onClick={() => void remove()}
        />
      </div>
      {open && (
        <div className="queued-detail">
          {reason && <p className="queue-reason">{reason}</p>}
          {about && <small>{about}</small>}
          <UserPrompt message={{ ...item, role: 'user' }} />
        </div>
      )}
    </li>
  )
}

function QueueGroup({ items, paused }: { items: QueuedMessage[]; paused?: boolean }) {
  const [expanded, toggle] = useState(() => !!paused || window.innerHeight >= 620)
  if (!items.length) return null
  const sharedReason = paused && items.every((item) => item.paused === items[0].paused)
  return (
    <div className={'queue-group' + (paused ? ' paused' : '')}>
      <button
        type="button"
        className="queue-heading"
        aria-expanded={expanded}
        onClick={() => toggle(!expanded)}
      >
        {paused ? <PauseCircleIcon size={15} /> : <QueueIcon size={15} />}
        <span aria-live="polite">{paused ? 'Queue paused · ' + items.length : items.length + ' queued'}</span>
        <CaretDownIcon size={12} />
      </button>
      {expanded && (
        <>
          {paused && (
            <p className="queue-reason">
              {sharedReason ? items[0].paused : 'Open a message to see why it paused.'} Edit to review and
              resend.
            </p>
          )}
          <ol>
            {items.map((item, index) => (
              <QueueEntry
                key={item.id}
                item={item}
                position={index + 1}
                reason={sharedReason ? undefined : item.paused}
              />
            ))}
          </ol>
        </>
      )}
    </div>
  )
}

export function useAgentQueues() {
  const queue = useApp((s) => s.queue)
  const projectId = useApp((s) => s.projectId)
  return useMemo(() => {
    const counts = new Map<string, { queued: number; paused: number }>()
    for (const item of queue) {
      if (item.projectId !== projectId) continue
      const entry = counts.get(item.threadId) ?? { queued: 0, paused: 0 }
      if (item.paused) entry.paused++
      else entry.queued++
      counts.set(item.threadId, entry)
    }
    return counts
  }, [queue, projectId])
}

export function AgentQueue({ queued, paused }: { queued: number; paused: number }) {
  return (
    <small className="agent-queue" data-paused={!!paused || undefined}>
      {paused ? <PauseCircleIcon size={14} /> : <QueueIcon size={14} />}
      {[queued && queued + ' queued', paused && paused + ' paused'].filter(Boolean).join(' · ')}
    </small>
  )
}

export function QueuedMessages() {
  const queue = useApp((s) => s.queue)
  const projectId = useApp((s) => s.projectId)
  const threadId = useApp((s) => s.threadId)
  const [active, paused] = useMemo(() => {
    const entries = queue.filter((item) => item.projectId === projectId && item.threadId === threadId)
    return [entries.filter((item) => !item.paused), entries.filter((item) => item.paused)]
  }, [queue, projectId, threadId])
  if (!active.length && !paused.length) return null
  return (
    <div role="group" aria-label="Queued messages" className="queued-messages">
      <QueueGroup items={active} />
      <QueueGroup items={paused} paused />
    </div>
  )
}
