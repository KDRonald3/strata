import { useRef, useState, useLayoutEffect, useMemo } from 'react'
import {
  CornersOutIcon,
  ArrowsInSimpleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowSquareOutIcon,
  ArrowCounterClockwiseIcon,
  BookmarkSimpleIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChatCircleDotsIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockCounterClockwiseIcon,
  CopyIcon,
  DotsThreeIcon,
  FlaskIcon,
  GitDiffIcon,
  GitBranchIcon,
  LinkIcon,
  ListBulletsIcon,
  PencilSimpleIcon,
  SpinnerGapIcon,
  StopIcon,
  TreeStructureIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  retryMessage,
  beginQuestion,
  closeLens,
  inspectContext,
  currentBoard,
  currentBinding,
  currentProject,
  currentThread,
  currentVersion,
  decideProposal,
  focusComposer,
  leavePreview,
  locked,
  open,
  openComponentProject,
  previewProposal,
  report,
  selectThread,
  set,
  showVersion,
  viewMessageVersion,
  stopJob,
  traceVersion,
  unkeepDecision,
  useApp,
  versionLabel,
  type ProposalView,
} from '../state'
import { Button, Menu } from './ui'
import {
  Activities,
  CanvasEditResult,
  ComparisonTag,
  PendingRequest,
  ResponseText,
  copy,
  keepFromMessage,
  messageRole,
  T3ThreadLink,
} from './Chat'
import { Part } from '../art/parts'
import { type Evidence, type Passage, findPassage, itemFor, reference, jobStatus } from '../lib/context'
import { describeChanges, pinLabel } from '../lib/changes'
import type { Area } from '../lib/projection'
import type { Board, Consultation, Reference, Job } from '../lib/model'
import { reviewFields } from '../lib/review'
import { decisionTarget } from '../lib/discussions'
import { revealPassage } from '../lib/passage-highlight'
import { UserPrompt, PassageActions } from './Citations'
import { ConsultationLink } from './ParentAgents'
import { Steered } from './FollowUps'
import { promptPreview, promptText } from '../lib/citation-text'
import { attachThread } from './remote-actions'

function date(at: number) {
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: new Date().getFullYear() !== new Date(at).getFullYear() ? 'numeric' : undefined,
  })
}
function ItemIcon({ board, itemId }: { board: Board; itemId?: string }) {
  const n = board.blocks.find((n) => n.id === itemId)
  return n ? (
    <Part glyph={n.glyph} color={n.color} size={44} />
  ) : (
    <span className="focus-glyph">{itemId ? <LinkIcon size={23} /> : <TreeStructureIcon size={24} />}</span>
  )
}
function cut(text: string) {
  return text.replace(/[*#_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160)
}
function Outline({ subject, items, board }: { subject: Reference; items: Passage[]; board: Board }) {
  const project = useApp(currentProject)
  const version = useApp(currentVersion)
  const id = itemFor(subject)
  const block = board.blocks.find((n) => n.id === id)
  const [limit, load] = useState(60)
  const [filter, changeFilter] = useState('')
  const stops = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => {
    const text = filter.toLowerCase().trim()
    return items
      .toReversed()
      .filter(
        ({ message, thread, decision }) =>
          !text ||
          [
            thread.title,
            promptText(message),
            decision?.quote,
            message.proposal?.title,
            message.edit?.title,
            message.edit?.reason,
          ].some((v) => v?.toLowerCase().includes(text)),
      )
  }, [items, filter])
  useLayoutEffect(() => {
    const el = stops.current
    if (!el) return
    const active = el.querySelector<HTMLElement>('.here')
    if (active) {
      const box = active.getBoundingClientRect(),
        track = el.getBoundingClientRect()
      if (box.left < track.left || box.right > track.right)
        el.scrollLeft += box.left - track.left - track.width / 2 + box.width / 2
    } else el.scrollLeft = 0
  }, [version?.id])
  const [long, expand] = useState(false)
  const description = block?.body ?? ''
  const summary = description.split('\n')[0]
  return (
    <>
      <div className="focus-content outline-content">
        {description && (
          <p className="role-copy">
            {long ? description : summary}
            {summary !== description && (
              <>
                {' '}
                <button className="text-link" onClick={() => expand(!long)}>
                  {long ? 'Less' : 'More'}
                </button>
              </>
            )}
          </p>
        )}
        <div className="miniheading">Design versions</div>
        <div className="stops">
          <button className={!version ? 'here' : ''} aria-pressed={!version} onClick={() => traceVersion()}>
            Today
          </button>
          <div className="stop-track" ref={stops}>
            {project.versions.toReversed().map((v) => {
              const b = v.boards.find((b) => b.id === board.id)
              const name = b && reference(b, id)?.title
              return (
                <button
                  key={v.id}
                  className={v.id === version?.id ? 'here' : ''}
                  title={v.name + (name ? ' · ' + name : ' · Unavailable')}
                  aria-pressed={v.id === version?.id}
                  disabled={!name}
                  onClick={() => traceVersion(v.id)}
                >
                  {versionLabel(project, v.id)}
                </button>
              )
            })}
          </div>
          <button
            title="Compare full versions"
            aria-label="Compare full versions"
            onClick={() => showVersion(version?.id)}
          >
            <GitBranchIcon size={14} />
          </button>
        </div>
        {version && (
          <p className="stop-note">
            <strong>{version.name}</strong> · {version.note}
          </p>
        )}
        {block?.projectLink && (
          <p className="stop-note">
            <button className="text-link" onClick={() => openComponentProject(block.id, 'pinned', board.id)}>
              <LinkIcon size={14} />
              Open {pinLabel(block.projectLink)}
            </button>{' '}
            · {block.projectLink.versionName}
          </p>
        )}
        <div className="miniheading">
          {items.length ? 'Discussion history · ' + rows.length : 'No discussions here yet'}
        </div>
        {items.length > 10 && (
          <input
            className="filter-history"
            type="search"
            placeholder="Filter this history…"
            aria-label="Filter this history"
            value={filter}
            onChange={(e) => {
              changeFilter(e.target.value)
              load(60)
            }}
          />
        )}
        {!!items.length && !rows.length && <p className="soft">No matching passages on this item.</p>}
        {rows.slice(0, limit).map(({ message: m, thread: t, decision }) => (
          <button
            className="source-row"
            key={t.id + '/' + m.id}
            onClick={() =>
              selectThread(t.id, m.id, { itemId: id, boardId: board.id, decisionId: decision?.id })
            }
          >
            {decision ? (
              <CheckCircleIcon className="success" weight="fill" />
            ) : m.proposal || m.edit ? (
              <GitDiffIcon />
            ) : (
              <ChatCircleDotsIcon />
            )}
            <span className="fill">
              <strong className="truncate">{m.edit?.title ?? m.proposal?.title ?? t.title}</strong>
              <small>
                {cut(
                  decision?.quote ||
                    m.edit?.error ||
                    promptPreview(m) ||
                    m.edit?.reason ||
                    m.error ||
                    'Working…',
                )}
              </small>
            </span>
            <time>{date(m.createdAt)}</time>
          </button>
        ))}
        {rows.length > limit && (
          <button className="load-older" onClick={() => load(limit + 60)}>
            Show older passages
          </button>
        )}
      </div>
      <footer className="focus-footer">
        <button onClick={() => open({ kind: 'editItem', id: id! })} disabled={!id}>
          <PencilSimpleIcon />
          {version ? 'Details' : 'Edit'}
        </button>
        <span className="fill" />
        {version ? (
          <button className="accent-link" onClick={() => traceVersion()}>
            Return to today <ArrowRightIcon />
          </button>
        ) : (
          <>
            <button onClick={() => beginQuestion([subject], undefined, 'decision')}>
              <BookmarkSimpleIcon />
              Record decision
            </button>
            <button className="accent-link" onClick={() => beginQuestion([subject])}>
              Ask here <ArrowRightIcon />
            </button>
          </>
        )}
      </footer>
    </>
  )
}

function intent(subject: Reference, kind: 'ask' | 'design' | 'test') {
  if (kind === 'ask')
    beginQuestion(
      [subject],
      'Why does ' + subject.title + ' work this way? Explain the trade-offs and the decisions that led here.',
      'ask',
    )
  else if (kind === 'test')
    beginQuestion(
      [subject],
      'Run a small local experiment to test the assumptions behind ' +
        subject.title +
        '. Report the method, results and limits.',
      'ask',
    )
  else
    beginQuestion(
      [subject],
      'Sketch an alternative to ' +
        subject.title +
        '. Explain the trade-offs and propose the corresponding canvas changes.',
      'design',
    )
}

function Running({ job, consultation }: { job: Job; consultation?: Consultation }) {
  const status = jobStatus(job)
  return (
    <>
      <div aria-live="polite" className="streaming">
        <SpinnerGapIcon className="spin" size={16} />
        <span>{status?.title ?? 'Waiting for T3 Code'}</span>
        <span className="fill" />
        <Button
          label="Stop this agent"
          icon={StopIcon}
          disabled={status?.id === 't3-stop'}
          onClick={() => stopJob(job.id)}
        />
      </div>
      <PendingRequest item={status} consultation={consultation} />
    </>
  )
}

function Source({ record, subject, items }: { record: Passage; subject: Reference; items: Passage[] }) {
  const { message: m, thread: t } = record
  const p = useApp(currentProject)
  const board = useApp(currentBoard)
  const lens = useApp((s) => s.lens)!
  const job = useApp((s) => (m.runId ? s.jobs[m.runId] : undefined))
  const v = p.versions.find((v) => v.id === m.versionId)
  const idx = items.findIndex((row) => row.thread.id === t.id && row.message.id === m.id)
  const body = job?.text || (m.role === 'user' ? promptText(m, false) : m.text)
  const binding = useApp(currentBinding)
  const [refreshing, refresh] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const decisions =
    m.decisions?.filter(
      (d) =>
        d.id === lens.decisionId ||
        d.refs.some((r) => r.boardId === subject.boardId && itemFor(r) === itemFor(subject)),
    ) ?? []
  const decision = decisions.find((d) => d.id === lens.decisionId) ?? decisions.at(-1)
  const [expandedSource, expandSource] = useState<string>()
  const excerpt =
    decision && decision.quote !== body && decision.quote.length < body.length ? decision.quote : undefined
  const excerptId = m.id + '/' + decision?.id
  const result = lens.search?.messageId === m.id && !lens.decisionId ? lens.search : undefined
  const full = expandedSource === excerptId || !!lens.citation
  const assistant = m.role === 'assistant'
  const previous = record.question
  const comparison = m.comparison ?? previous?.comparison
  const at = (i: number) =>
    selectThread(items[i].thread.id, items[i].message.id, {
      boardId: board.id,
      itemId: itemFor(subject),
      search: lens.search,
      inline: true,
    })
  const currentRecord = idx >= 0 && !!itemFor(subject)
  const browse = (step: number) => {
    if (currentRecord) at(idx + step)
    else
      selectThread(t.id, t.messages[t.messages.indexOf(m) + step]?.id, { search: lens.search, inline: true })
  }
  const position = currentRecord ? idx : t.messages.indexOf(m)
  const count = currentRecord ? items.length : t.messages.length
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.scrollTop = 0
    return revealPassage(
      el,
      el.querySelector('.source-text > .md, .source-text.quoted'),
      result?.snippet ?? (full ? excerpt : undefined),
      result?.match,
      lens.citation,
    )
  }, [excerptId, result, full, excerpt, lens.citation])
  const act = job?.activities ?? m.activities ?? []
  const author = assistant
    ? messageRole(m)
    : m.consultation?.direction === 'fromChild'
      ? m.consultation.projectName
      : 'You'
  const time = new Date(m.createdAt)
  const versionOnScreen = useApp(currentVersion)
  return (
    <>
      <PassageActions scope={ref} canvas onKeep={(_, quote) => keepFromMessage(m, t, quote, [subject])} />
      <div className="focus-content" ref={ref}>
        {m.consultation && <ConsultationLink info={m.consultation} threadId={t.id} />}
        {previous && (
          <button
            className="prompt-link"
            title={promptPreview(previous)}
            onClick={() => selectThread(t.id, previous.id, { search: lens.search, inline: true })}
          >
            {cut(promptPreview(previous))}
          </button>
        )}
        {comparison && (
          <div className="reference-line">
            <ComparisonTag pair={comparison} messageId={m.id} />
          </div>
        )}
        {job && <Running job={job} consultation={m.consultation} />}
        {job?.steers?.map((guide) => (
          <div key={guide.id} className="live-steer">
            <Steered />
            <UserPrompt message={guide} />
          </div>
        ))}
        {m.steering && <Steered />}
        {!!act.length && <Activities activities={act} threadId={t.id} />}
        {excerpt && !result?.snippet && !lens.citation && (
          <div className="saved-quote">
            <blockquote data-passage={m.id} data-cite-thread={assistant ? t.id : undefined} data-excerpt="">
              {excerpt}
            </blockquote>
            <button className="text-link" onClick={() => expandSource(full ? undefined : excerptId)}>
              {full ? 'Show excerpt only' : 'Read original passage'}
            </button>
          </div>
        )}
        {(!!body || !!m.citations?.length || !!m.images?.length) && (!excerpt || full || result?.snippet) && (
          <div className={'source-text ' + (assistant ? '' : 'quoted')}>
            {assistant ? (
              <ResponseText text={body} messageId={m.id} threadId={t.id} />
            ) : (
              <UserPrompt message={m} />
            )}
          </div>
        )}
        {!job && m.error && (
          <p className="failure">
            <WarningCircleIcon size={16} />
            {m.error}
          </p>
        )}
        {!job && m.stopped && <p className="stopped">This run stopped.</p>}
        {!job && m.runId && !m.finishedAt && !m.text && !m.error && !m.stopped && (
          <p className="stopped">No result recorded. Check T3 Code before retrying.</p>
        )}
        {previous && previous.consultation?.direction !== 'fromChild' && (m.error || m.stopped) && (
          <button className="text-link" onClick={() => retryMessage(previous)}>
            Edit and retry
          </button>
        )}
        {m.proposal && (
          <button
            className="proposal-link"
            onClick={() =>
              m.proposal?.status === 'pending'
                ? previewProposal(m.id, t.id)
                : m.proposal?.status === 'dismissed'
                  ? decideProposal(m.id, 'pending', t.id)
                  : open({ kind: 'transcript' })
            }
          >
            <GitDiffIcon />
            <span className="fill">
              {m.proposal.status === 'pending'
                ? 'Review ' +
                  m.proposal.changes.length +
                  (m.proposal.changes.length === 1 ? ' change' : ' changes')
                : m.proposal.status === 'dismissed'
                  ? 'Reopen proposal'
                  : 'Applied'}{' '}
              · {m.proposal.title}
            </span>
            <ArrowRightIcon size={15} />
          </button>
        )}
        {!job && <CanvasEditResult message={m} previous={previous} inline />}
        <div className="source-meta">
          <span>{author}</span>
          {!assistant && m.mode === 'edit' && <span>· Full canvas access</span>}
          <span>·</span>
          <time title={time.toLocaleString()}>{date(m.createdAt)}</time>
          {v && v.id !== m.edit?.versionId && (
            <>
              <span>·</span>
              <button
                className="accent-link"
                onClick={() => {
                  const old = v.boards.find((b) => b.id === board.id)
                  viewMessageVersion(v.id, m.id)
                  if (old) {
                    const id = itemFor(subject)
                    set({
                      boardId: old.id,
                      focusId: id && reference(old, id) ? { id } : undefined,
                      related:
                        id && reference(old, id)
                          ? { messageId: m.id, boardId: old.id, items: [id] }
                          : undefined,
                    })
                  }
                }}
              >
                {m.fromDraft ? 'Based on ' : 'View '}
                {versionLabel(p, v.id)} <ArrowSquareOutIcon size={12} />
              </button>
            </>
          )}
          {decision && decisions.length <= 1 && (
            <span className="kept">
              <CheckCircleIcon weight="fill" size={13} />
              Decision
            </span>
          )}
          {decisions.length > 1 && (
            <Menu
              className="kept"
              label="Saved passages"
              valueLabel={decisions.length + ' decisions'}
              items={decisions.toReversed().map((d) => ({
                label: d.refs[0].title,
                info: d.quote.slice(0, 120),
                selected: d === decision,
                onClick: () =>
                  selectThread(t.id, m.id, {
                    ...decisionTarget(d),
                    boardId: subject.boardId,
                    itemId: itemFor(subject),
                    search: lens.search,
                  }),
              }))}
            >
              <CheckCircleIcon weight="fill" size={13} />
              {decisions.length} decisions
              <CaretDownIcon size={12} />
            </Menu>
          )}
          {binding && (!job || jobStatus(job)?.id !== 't3-request') && <T3ThreadLink />}
        </div>
      </div>
      <footer className="focus-footer">
        {count > 1 ? (
          <div
            className="pager"
            title={currentRecord ? 'History on ' + subject.title : 'Messages in this discussion'}
          >
            <Button
              icon={CaretLeftIcon}
              label="Previous passage"
              disabled={position < 1}
              onClick={() => browse(-1)}
            />
            <span>
              {position + 1} of {count}
            </span>
            <Button
              icon={CaretRightIcon}
              label="Next passage"
              disabled={position >= count - 1}
              onClick={() => browse(1)}
            />
          </div>
        ) : (
          <button
            title="See earlier versions and related discussions"
            onClick={() => inspectContext(itemFor(subject))}
          >
            <ClockCounterClockwiseIcon />
            Trace
          </button>
        )}
        <span className="fill" />
        {lens.search && (
          <Button
            icon={ArrowLeftIcon}
            label="Back to search"
            onClick={() => open({ kind: 'search', resume: lens.search })}
          />
        )}
        <button className="accent-link" onClick={() => open({ kind: 'transcript' })}>
          <ListBulletsIcon size={16} />
          <span>Full discussion</span>
        </button>
        <Menu
          className="ib"
          label="Passage options"
          align="end"
          items={[
            {
              label: 'Trace this choice',
              icon: ClockCounterClockwiseIcon,
              onClick: () => inspectContext(itemFor(subject)),
            },
            !versionOnScreen && { label: 'Follow up here', icon: ChatCircleDotsIcon, onClick: focusComposer },
            !!body &&
              !job &&
              (decision
                ? {
                    label: 'Remove decision',
                    icon: BookmarkSimpleIcon,
                    onClick: () => unkeepDecision(t.id, m.id, decision.id),
                  }
                : {
                    label: 'Keep as decision',
                    icon: BookmarkSimpleIcon,
                    onClick: () => keepFromMessage(m, t, undefined, [subject]),
                  }),
            !!body && {
              label: 'Copy passage',
              icon: CopyIcon,
              onClick: () => copy(assistant ? body : promptText(m)),
            },
            !!binding &&
              !job && {
                label: refreshing ? 'Refreshing…' : 'Refresh from T3 Code',
                disabled: refreshing,
                icon: ArrowCounterClockwiseIcon,
                onClick: () => {
                  refresh(true)
                  void attachThread(binding.threadId, binding.environmentId)
                    .catch(report)
                    .finally(() => refresh(false))
                },
              },
            !versionOnScreen && {
              label: 'Explore an alternative',
              icon: GitBranchIcon,
              onClick: () => intent(subject, 'design'),
            },
            !versionOnScreen && {
              label: 'Run an experiment',
              icon: FlaskIcon,
              onClick: () => intent(subject, 'test'),
            },
          ]}
        >
          <DotsThreeIcon weight="bold" size={18} />
        </Menu>
      </footer>
    </>
  )
}

function Review({ review, subjectId }: { review: ProposalView; subjectId?: string }) {
  const p = useApp(currentProject)
  const { proposal } = review
  const idx = review.index
  const board = useApp(currentBoard)
  const list = describeChanges(p.boards, proposal.changes)
  const selected = list.find((d) => d.id === subjectId && d.boardId === board.id)
  const current = board.blocks.find((n) => n.id === subjectId)
  const details = idx !== undefined ? reviewFields(proposal.changes[idx], p.boards, review.boards) : []
  function select(i?: number) {
    const id = proposal.changes[i ?? 0].boardId
    set({ review: { ...review, index: i }, boardId: id })
  }
  return (
    <>
      <div
        className="focus-content review-content"
        key={review.threadId + '/' + review.messageId + '/' + (idx ?? 'all')}
      >
        {idx === undefined ? (
          <>
            <p>{proposal.reason}</p>
            {selected && (
              <button className="review-sample" onClick={() => select(list.indexOf(selected))}>
                <ItemIcon board={board} itemId={subjectId} />
                <span className="fill">
                  <strong className="truncate">{current?.title ?? selected.label}</strong>
                  <small>
                    {current?.body.split('\n')[0] ||
                      (current
                        ? selected.detail
                        : review.before
                          ? 'Not on the canvas yet'
                          : selected.action === 'removed'
                            ? 'Removed from the canvas'
                            : selected.detail)}
                  </small>
                </span>
                <CaretRightIcon size={15} />
              </button>
            )}
            <div className="suggestions">
              {list.map((d, i) => (
                <button key={d.boardId + '/' + d.id} onClick={() => select(i)}>
                  <span className={'diff-mark ' + d.action}>
                    {d.action === 'added' ? '+' : d.action === 'removed' ? '−' : '~'}
                  </span>
                  {d.label}
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="patch-detail">
            <div className="patch-nav">
              <button className="text-link" onClick={() => select()}>
                <CaretLeftIcon size={13} />
                All changes
              </button>
              <span className="fill" />
              {list.length > 1 && (
                <div className="pager">
                  <Button
                    label="Previous change"
                    icon={CaretLeftIcon}
                    disabled={idx === 0}
                    onClick={() => select(idx - 1)}
                  />
                  {idx + 1} of {list.length}
                  <Button
                    label="Next change"
                    icon={CaretRightIcon}
                    disabled={idx === list.length - 1}
                    onClick={() => select(idx + 1)}
                  />
                </div>
              )}
            </div>
            <strong>{list[idx].label}</strong>
            <div className="patch-subject">
              {board.title} · {list[idx].action}
            </div>
            {details.length ? (
              details.map((d) => (
                <div key={d.label}>
                  <small>{d.label}</small>
                  {d.before !== undefined && <del>{d.before}</del>}
                  {d.after !== undefined && <ins>{d.after}</ins>}
                </div>
              ))
            ) : (
              <span>{list[idx].detail}</span>
            )}
          </div>
        )}
      </div>
      <ReviewActions review={review} />
    </>
  )
}

function ReviewActions({ review }: { review: ProposalView }) {
  const { threadId, messageId } = review
  return (
    <footer className="focus-footer">
      <div className="segmented">
        <button aria-pressed={!!review.before} onClick={() => set({ review: { ...review, before: true } })}>
          Before
        </button>
        <button aria-pressed={!review.before} onClick={() => set({ review: { ...review, before: false } })}>
          Proposed
        </button>
      </div>
      <span className="fill" />
      <Menu
        label="More review options"
        className="ib"
        align="end"
        items={[
          {
            label: 'Save proposal as version',
            icon: GitBranchIcon,
            shortcut: 'Ctrl S',
            onClick: () => open({ kind: 'saveAlternative', threadId, messageId }),
          },
          {
            label: 'Revise with agent',
            icon: ChatCircleDotsIcon,
            onClick: () => {
              selectThread(threadId, messageId)
              focusComposer()
            },
          },
          {
            label: 'View original discussion',
            icon: ListBulletsIcon,
            onClick: () => {
              selectThread(threadId, messageId)
              open({ kind: 'transcript' })
            },
          },
          {
            label: 'Dismiss proposal',
            icon: XIcon,
            onClick: () => decideProposal(messageId, 'dismissed', threadId),
          },
        ]}
      >
        <DotsThreeIcon weight="bold" size={17} />
      </Menu>
      <button
        className="btn primary"
        title="Apply the entire proposal as one edit"
        onClick={() => decideProposal(messageId, 'applied', threadId)}
      >
        <CheckIcon size={15} />
        Apply changes
      </button>
    </footer>
  )
}

function ProposalSwitcher({ review, caption }: { review: ProposalView; caption?: string }) {
  const p = useApp(currentProject)
  const boardId = useApp(currentBoard).id
  const { threadId, messageId } = review
  // Keep alternatives in arrival order. A new result can join the list
  // without renumbering the options the designer is already comparing.
  const options = useMemo(
    () =>
      p.threads
        .flatMap((t) =>
          t.messages.flatMap((m) => {
            const active = t.id === threadId && m.id === messageId
            if (
              !active &&
              (t.archived ||
                m.proposal?.status !== 'pending' ||
                !m.proposal.changes.some((c) => c.boardId === boardId))
            )
              return []
            if (!m.proposal) return []
            return [
              {
                active,
                label: m.proposal.title,
                thread: t.title,
                at: m.finishedAt ?? m.createdAt,
                choose: () => previewProposal(m.id, t.id, boardId),
              },
            ]
          }),
        )
        .sort((a, b) => a.at - b.at),
    [p.threads, threadId, messageId, boardId],
  )
  const current = options.findIndex((o) => o.active)
  const saved = p.versions.findLast(
    (v) => v.proposalSource?.messageId === messageId && v.proposalSource.threadId === threadId,
  )
  if (options.length < 2 || current < 0) {
    if (!caption) return null
    return (
      <span className="truncate">
        {caption}
        {saved && (
          <>
            {' '}
            ·{' '}
            <button className="saved-alternative" onClick={() => showVersion(saved.id)}>
              View {versionLabel(p, saved.id)}
            </button>
          </>
        )}
      </span>
    )
  }
  const total = options.length
  const position = current + 1 + ' of ' + total
  return (
    <div className="proposal-choices" role="group" aria-label="Proposals on this canvas">
      <Button
        icon={CaretLeftIcon}
        label="Previous proposal"
        onClick={options[(current + total - 1) % total].choose}
      />
      <Menu
        label="Compare proposals"
        valueLabel={position + ' proposals'}
        items={options.map((o, i) => ({
          label: o.label,
          info: o.thread,
          selected: i === current,
          onClick: o.choose,
        }))}
      >
        {position}
        <span> proposals</span>
        <CaretDownIcon size={12} />
      </Menu>
      <Button icon={CaretRightIcon} label="Next proposal" onClick={options[(current + 1) % total].choose} />
      {caption &&
        (saved ? (
          <button className="saved-alternative" onClick={() => showVersion(saved.id)}>
            View {versionLabel(p, saved.id)}
          </button>
        ) : (
          <small>{caption.replace(' proposed', '')}</small>
        ))}
    </div>
  )
}

export function ReviewBar({ review }: { review: ProposalView }) {
  return (
    <section className="review-bar float" aria-label="Review changes">
      <button
        className="review-return"
        aria-label={'Show change details · ' + review.proposal.title}
        title="Show change details"
        onClick={() => set({ review: { ...review, overview: false } })}
      >
        <ArrowsInSimpleIcon size={18} />
        <span className="truncate">{review.proposal.title}</span>
      </button>
      <ProposalSwitcher review={review} />
      <ReviewActions review={review} />
    </section>
  )
}

// The projection reserves room for a one-line composer. While a turn is
// active, an expanded queue or a multiline draft can use considerably more.
// Keep the response and its navigation in view without moving the diagram.
function useFollowUpArea(area: Area) {
  const following = useApp((s) => {
    if (s.layout !== 'canvas' || s.quiet || locked(s)) return false
    const here = (entry: { threadId: string; projectId: string }) =>
      entry.threadId === s.threadId && entry.projectId === s.projectId
    return Object.values(s.jobs).some(here) || s.queue.some(here)
  })
  const [room, resize] = useState<{ bottom: number; right?: number }>()
  useLayoutEffect(() => {
    if (!following) return
    const composer = document.querySelector<HTMLElement>('main > .composer')
    const main = composer?.parentElement
    if (!composer || !main) return
    const measure = () => {
      const box = composer.getBoundingClientRect()
      const canvas = main.getBoundingClientRect()
      const left = box.left - canvas.left
      // Short landscape screens place the two panels next to one another.
      resize(
        left >= canvas.width / 2
          ? { right: left - 8, bottom: canvas.height - 12 }
          : { bottom: box.top - canvas.top - 10 },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(composer)
    observer.observe(main)
    return () => observer.disconnect()
  }, [following])
  if (!following || !room) return area
  const height = room.right ? room.bottom - 74 : Math.min(area.height, Math.max(128, room.bottom - 68))
  const width = room.right ? Math.min(area.width, room.right - 10) : area.width
  return {
    height,
    width,
    left: room.right ? room.right - width : area.left,
    top: room.right ? 74 : Math.max(68, Math.min(area.top, room.bottom - height)),
  }
}

export function FocusCard({
  area,
  subjectId,
  evidence,
}: {
  area: Area
  subjectId?: string
  evidence: Evidence
}) {
  const lens = useApp((s) => s.lens),
    review = useApp((s) => s.review)
  const t = useApp(currentThread)
  const board = useApp(currentBoard)
  const el = useRef<HTMLDivElement>(null)
  const record = lens?.view === 'source' ? findPassage(t, lens.messageId) : undefined
  const subject = reference(board, subjectId) ?? reference(board)!
  const title = review ? review.proposal.title : subject.title
  const caption = review
    ? review.proposal.changes.length +
      (review.proposal.changes.length === 1 ? ' proposed change' : ' proposed changes')
    : (record?.thread.title ?? 'Design history')
  const close = review ? leavePreview : closeLens
  const rows = evidence.byItem.get(subjectId ?? '') ?? []
  const placement = useFollowUpArea(area)
  useLayoutEffect(() => {
    if (!document.activeElement?.closest('textarea,input,.modal,.proposal-choices'))
      el.current?.focus({ preventScroll: true })
  }, [lens?.itemId, review?.messageId])
  return (
    <div
      ref={el}
      tabIndex={-1}
      role="region"
      aria-label={review ? 'Review changes' : 'Design context'}
      className={'focus-card float ' + (review ? 'reviewing' : '')}
      style={placement}
    >
      <header>
        {review ? (
          <span className="focus-glyph">
            <GitDiffIcon size={23} />
          </span>
        ) : (
          <ItemIcon board={board} itemId={subjectId} />
        )}
        <div className="fill">
          <h2 className="truncate" aria-live={review ? 'polite' : undefined} title={title}>
            {title}
          </h2>
          {review ? (
            <ProposalSwitcher review={review} caption={caption} />
          ) : (
            <span className="truncate">{caption}</span>
          )}
        </div>
        {review && (
          <Button
            icon={CornersOutIcon}
            label="View whole canvas"
            onClick={() => set({ review: { ...review, overview: true } })}
          />
        )}
        {record && (
          <Button
            icon={ClockCounterClockwiseIcon}
            label="Trace this choice"
            onClick={() => inspectContext(subjectId)}
          />
        )}
        <Button icon={XIcon} label={review ? 'Cancel review' : 'Close context'} onClick={close} />
      </header>
      {review ? (
        <Review subjectId={subjectId} review={review} />
      ) : record ? (
        <Source record={record} items={rows} subject={subject} />
      ) : (
        <Outline key={board.id + '/' + subjectId} subject={subject} items={rows} board={board} />
      )}
    </div>
  )
}
export { intent }
