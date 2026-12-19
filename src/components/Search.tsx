import { memo, startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowBendDownLeftIcon,
  BookmarkSimpleIcon,
  ChatCircleIcon,
  ClockCounterClockwiseIcon,
  CubeIcon,
  MagnifyingGlassIcon,
  TextAlignLeftIcon,
  TreeStructureIcon,
  XIcon,
  CheckCircleIcon,
  GlobeSimpleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  SpinnerGapIcon,
} from '@phosphor-icons/react'
import type { HighlightRange } from '../lib/search'
import { SearchClient } from '../lib/search-client'
import { searchFilters as filters, type SearchFilter as Filter } from '../lib/search-engine'
import type { Hit, VectorHit } from '../lib/documents'
import { post } from '../lib/api'
import { currentProject, open, useApp, viewEntry, set, type SearchReturn } from '../state'
import type { SearchStatus } from '../lib/remote'
import { Button, Modal } from './ui'
const searchClient = new SearchClient()
let lastPreparation = -Infinity
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

// Keep one index alive across openings. Coalesce workspace edits while search
// is closed, then prime the current project's recents after the first paint.
let warmup: ReturnType<typeof setTimeout>
function scheduleWarmup(delay: number) {
  clearTimeout(warmup)
  warmup = setTimeout(() => {
    const { workspace, projectId, dialog } = useApp.getState()
    if (dialog?.kind !== 'search')
      searchClient.query(workspace, { projectId, filter: 'All', text: '' }, () => {})
  }, delay)
}
const unsubscribe = useApp.subscribe((state, previous) => {
  if (state.loaded && (state.workspace !== previous.workspace || state.projectId !== previous.projectId))
    scheduleWarmup(previous.loaded ? 180 : 0)
})
if (useApp.getState().loaded) scheduleWarmup(0)
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    unsubscribe()
    clearTimeout(warmup)
    searchClient.dispose()
  })
const icons = {
  message: TextAlignLeftIcon,
  thread: ChatCircleIcon,
  component: CubeIcon,
  canvas: TreeStructureIcon,
  version: ClockCounterClockwiseIcon,
}

// Search ranges use offsets in the original Markdown. Remove paired delimiters
// from this short preview without moving the indices used to mark matches.
function highlight(text: string, ranges: HighlightRange[], markdown = false) {
  const preview = markdown && /\*\*|`|- /.test(text) ? text.split('') : undefined
  if (preview) {
    for (const pair of text.matchAll(/(?<![\\*`])(\*\*|`)(?=\S)[^*`]+?(?<!\s)\1(?![*`])/g)) {
      const length = pair[1].length
      const end = pair.index + pair[0].length
      preview.fill('', pair.index, pair.index + length)
      preview.fill('', end - length, end)
    }
    for (const bullet of text.matchAll(/(?:^|(?<=[.!?] ))-(?= )/g)) preview[bullet.index] = '•'
  }
  const part = (start: number, end?: number) =>
    preview ? preview.slice(start, end).join('') : text.slice(start, end)
  const result: ReactNode[] = []
  let end = 0
  for (const [start, to] of ranges) {
    result.push(part(end, start), <mark key={start}>{part(start, to)}</mark>)
    end = to
  }
  result.push(part(end))
  return result
}

// Moving the selection only changes the buttons. Avoid repeating Markdown
// highlighting, icon layout and date formatting for all 75 search previews.
const MatchContents = memo(function MatchContents({ hit, allProjects }: { hit: Hit; allProjects: boolean }) {
  const { doc: d, titleRanges, snippet, snippetRanges, matchedVersion } = hit
  const Icon = icons[d.kind]
  return (
    <>
      <Icon size={17} />
      <span className="fill">
        <span className="result-source">
          {allProjects && <span className="truncate">{d.projectName}</span>}
          {d.kind === 'message' ? (
            <>
              <strong className="truncate">{d.source}</strong>
              <span>{d.title}</span>
            </>
          ) : (
            <>
              <strong className="truncate">{highlight(d.title, titleRanges)}</strong>
              <span className="truncate">{d.source}</span>
              {matchedVersion && <span className="matched-version truncate">{matchedVersion}</span>}
            </>
          )}
          {d.decisionLabel ? (
            <span className="result-decision" title={d.decisionLabel}>
              <CheckCircleIcon size={13} weight="fill" />
              <span className="truncate">{d.decisionLabel}</span>
            </span>
          ) : (
            d.pinned && <BookmarkSimpleIcon size={12} weight="fill" />
          )}
          {d.updatedAt && <time>{date.format(d.updatedAt)}</time>}
        </span>
        {snippet && (
          <span className="excerpt">
            {highlight(snippet, snippetRanges, d.kind === 'message' && d.title === 'Assistant')}
          </span>
        )}
      </span>
    </>
  )
})

export function SearchDialog({
  pinned = false,
  initial = '',
  resume,
}: {
  pinned?: boolean
  initial?: string
  resume?: SearchReturn
}) {
  const p = useApp(currentProject)
  const workspace = useApp((s) => s.workspace)
  const status = useApp((s) => s.search)
  // Load the on-demand semantic model while the user forms a new query.
  // Opening a saved result or the list of pins needs no server warmup.
  useEffect(() => {
    if (pinned || initial || resume || !status?.ready || !status.available || !status.indexed) return
    if (performance.now() - lastPreparation < 10000) return
    lastPreparation = performance.now()
    void post('search/status', { prepare: true }).catch(() => {
      lastPreparation = -Infinity
    })
  }, [])
  const [active, choose] = useState<Filter>(resume?.filter ?? (pinned ? 'Pinned' : 'All'))
  const [allProjects, all] = useState(resume?.allProjects ?? false)
  const [query, type] = useState(resume?.query ?? initial)
  const [selected, select] = useState(resume?.selected)
  const ref = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const search = query.trim()
  const semantic = search.length >= 3 && !/["“”]/.test(search) && status?.available
  const scope = useMemo(
    () => ({
      workspace,
      request: { text: search, filter: active, projectId: allProjects ? undefined : p.id },
    }),
    [workspace, search, active, allProjects, p.id],
  )
  const [vectors, result] = useState<{ scope: typeof scope; hits: VectorHit[]; partial: boolean }>()
  const [failure, fail] = useState<typeof scope>()
  const vectorHits = semantic && vectors?.scope === scope && failure !== scope ? vectors.hits : undefined
  const partial = !!vectorHits && vectors?.partial
  const [shown, show] = useState<{ scope: typeof scope; hits: Hit[]; vectors?: VectorHit[] }>()
  const enter = useRef<typeof scope | null>(null)
  const submit = useRef<{ scope: typeof scope; run: () => void } | null>(null)
  const ranked = semantic && status?.ready ? searchClient.peekRanked(workspace, scope.request) : undefined
  const hits = ranked ?? (shown?.scope === scope ? shown.hits : searchClient.peek(workspace, scope.request))
  const entries = hits ?? []
  const index = selected
    ? Math.max(
        0,
        entries.findIndex((h) => h.doc.id === selected),
      )
    : 0
  const loading =
    !hits || (semantic && !ranked && failure !== scope && (!vectorHits || shown?.vectors !== vectorHits))
  useEffect(() => {
    if (ranked) return
    return searchClient.query(workspace, { ...scope.request, vectors: vectorHits, partial }, (hits) =>
      startTransition(() => show({ scope, hits, vectors: vectorHits })),
    )
  }, [workspace, scope, vectorHits, partial, ranked])
  useEffect(() => {
    if (enter.current === scope && !loading) {
      enter.current = null
      if (hits?.[index]) viewEntry(hits[index], query, active, allProjects)
    }
  }, [scope, hits, index, query, active, allProjects, loading])
  useEffect(() => {
    if (!semantic || ranked) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function run() {
      submit.current = null
      clearTimeout(timer)
      try {
        const saved = useApp.getState().saving === 'saved'
        const data = await post<{ hits: VectorHit[]; status: SearchStatus }>(
          'search',
          { query: search, projectId: scope.request.projectId, filter: scope.request.filter },
          AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]),
        )
        if (controller.signal.aborted) return
        // A ready server can still be one edit behind during an optimistic save.
        const partial = !data.status.ready || !saved
        result({ scope, hits: data.hits, partial })
        fail(undefined)
        set({ search: data.status })
        if (partial && data.status.available && !['error', 'conflict'].includes(useApp.getState().saving))
          timer = setTimeout(run, 700)
      } catch {
        if (!controller.signal.aborted) fail(scope)
      }
    }
    // Debounce typing, but send immediately when the user commits a query.
    if (enter.current === scope) void run()
    else {
      submit.current = { scope, run }
      timer = setTimeout(run, 85)
    }
    return () => {
      submit.current = null
      clearTimeout(timer)
      controller.abort()
    }
  }, [scope, search, semantic, ranked])
  function go(i: number) {
    enter.current = null
    select(entries[i]?.doc.id)
    ref.current?.children.item(i)?.scrollIntoView({ block: 'nearest' })
  }
  const originalScope = useRef(scope)
  useEffect(() => {
    if (originalScope.current === scope) return
    select(undefined)
    ref.current?.scrollTo(0, 0)
  }, [scope])
  useEffect(() => {
    if (selected && selected === resume?.selected && entries[index]?.doc.id === selected)
      ref.current?.children.item(index)?.scrollIntoView({ block: 'nearest' })
  }, [index, selected, resume, hits])
  return (
    <Modal header={false} title="Search" className="search-dialog" onClose={() => open()}>
      <div className="search-input">
        <MagnifyingGlassIcon size={21} />
        <input
          aria-label="Search this workspace"
          autoComplete="off"
          ref={input}
          placeholder="Search messages, designs, and versions…"
          value={query}
          maxLength={600}
          aria-controls="matches"
          role="combobox"
          aria-expanded={true}
          aria-activedescendant={entries[index] ? 'match-' + index : undefined}
          onChange={(e) => type(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              if (entries.length)
                go((index + (e.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (loading && (!selected || !entries[index])) {
                enter.current = scope
                if (submit.current?.scope === scope) submit.current.run()
              } else if (entries[index]) viewEntry(entries[index], query, active, allProjects)
            }
          }}
        />
        {loading && <SpinnerGapIcon className="spin" size={17} />}
        {query ? (
          <Button
            label="Clear search"
            icon={XIcon}
            onClick={() => {
              type('')
              input.current?.focus()
            }}
          />
        ) : (
          <button onClick={() => open()}>
            <kbd>Esc</kbd>
          </button>
        )}
      </div>
      <div className="search-filter">
        {filters.map((f) => (
          <button
            className={active === f ? 'on' : ''}
            aria-pressed={active === f}
            key={f}
            onClick={() => {
              choose(f)
              input.current?.focus()
            }}
          >
            {f === 'Pinned' && <BookmarkSimpleIcon size={13} />}
            {f}
          </button>
        ))}
        {workspace.projects.length > 1 && (
          <button
            className={'all-projects ' + (allProjects ? 'on' : '')}
            aria-pressed={allProjects}
            title="Search all projects"
            onClick={() => {
              all(!allProjects)
              input.current?.focus()
            }}
          >
            <GlobeSimpleIcon size={16} />
            <span>All projects</span>
          </button>
        )}
      </div>
      <div className="result-heading">
        {!search
          ? active === 'Pinned'
            ? 'Pinned messages'
            : 'Recently updated'
          : entries.length
            ? entries.length +
              (entries.length === 75 ? '+' : '') +
              ' result' +
              (entries.length === 1 ? '' : 's')
            : loading || partial
              ? 'Searching…'
              : 'No results'}
      </div>
      <div role="listbox" aria-label="Search results" ref={ref} className="matches" id="matches">
        {entries.map((hit, i) => {
          const d = hit.doc
          return (
            <button
              role="option"
              aria-selected={i === index}
              className={'match ' + (index === i ? 'focused' : '')}
              id={'match-' + i}
              key={d.id}
              onMouseMove={() => {
                if (d.id !== entries[index]?.doc.id) enter.current = null
                select(d.id)
              }}
              onClick={() => viewEntry(entries[i], query, active, allProjects)}
            >
              <MatchContents hit={hit} allProjects={allProjects} />
            </button>
          )
        })}
      </div>
      {!entries.length && (
        <div className="empty-results">
          {!hits
            ? 'Preparing local search…'
            : loading || partial
              ? 'Looking for related ideas…'
              : !search && active === 'Pinned'
                ? 'Use the bookmark on a message to keep it here.'
                : !search
                  ? 'No items here yet.'
                  : 'Try fewer words or describe the decision you remember.'}
        </div>
      )}
      <div className="search-footer">
        <span title={status?.error}>
          {status?.available && failure !== scope ? (
            <CheckCircleIcon size={13} />
          ) : (
            <MagnifyingGlassIcon size={13} />
          )}
          {failure === scope || !status?.available
            ? 'Local text search'
            : status.ready
              ? 'Local semantic search'
              : 'Indexing locally'}
        </span>
        <span className="fill" />
        <span>
          <ArrowUpIcon size={12} />
          <ArrowDownIcon size={12} />
          Navigate
        </span>
        <span>
          <ArrowBendDownLeftIcon size={13} />
          Open
        </span>
      </div>
    </Modal>
  )
}
