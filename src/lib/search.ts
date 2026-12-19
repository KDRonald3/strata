// The UI keeps the document (including navigation IDs). Only these fields are indexed.
export interface SearchDocument {
  id: string
  title: string
  body: string
  keywords?: readonly string[]
  /** Keep a component's own version number paired with its project name. */
  componentVersions?: readonly string[]
  /** A single reply can contain decisions about different parts of the design. */
  decisionSubjects?: readonly {
    id: string
    quote: string
    refIndex: number
    labels: readonly string[]
  }[]
  /** Milliseconds since the Unix epoch, used to break ties. */
  updatedAt?: number
}

export type HighlightRange = [start: number, end: number]

export interface SearchResult<T extends SearchDocument = SearchDocument> {
  doc: T
  score: number
  directDecision?: boolean
  directVersion?: boolean
  decision?: { id: string; refIndex: number; label: string }
  snippet: string
  /** Half-open UTF-16 offsets into the original title and displayed snippet. */
  titleRanges: HighlightRange[]
  snippetRanges: HighlightRange[]
}

export interface SearchOptions<T extends SearchDocument = SearchDocument> {
  limit?: number
  filter?: (doc: T) => boolean
}

type Token = { word: string; start: number; end: number }
// Packed (document index, weight) pairs avoid allocating an object for
// every distinct word of every message in a long discussion.
type Postings = number[]

const noise = new Set(
  `
  a about again all an and are as at be been behind but by can could did do does for from had
  has have having hey how i if in into is it its just know like looking me might my of on or our
  please remind said say should sir so some something that the their them then there these they
  think this those to us was we were what when where which who will with would you your
  conversation discussed discuss talking talked tell find remember particular use used using
  don doesn isn didn wasn won couldn wouldn shouldn s t m re d ve
`
    .trim()
    .split(/\s+/),
)

// Fold common English inflections without deleting meaningful short identifiers.
function stem(word: string): string {
  if (word.length < 5) return word
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.endsWith('s') && !'siu'.includes(word.at(-2)!)) word = word.slice(0, -1)
  if (word.length >= 6 && word.endsWith('ing')) word = word.slice(0, -3)
  else if (word.length >= 5 && word.endsWith('ed')) word = word.slice(0, -2)
  if (word.endsWith('pp') || word.endsWith('tt') || word.endsWith('nn')) return word.slice(0, -1)
  return word.endsWith('e') && !word.endsWith('ee') ? word.slice(0, -1) : word
}

const wordPattern = /[vV]?\d+(?:\.\d+)+|[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:\+\+|#)?/gu
function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  const pattern = new RegExp(wordPattern)
  let match
  while ((match = pattern.exec(text))) {
    let start = match.index
    // Most code and prose tokens need neither Unicode normalization nor
    // camel-case splitting. Keep offsets in the original string on both paths.
    if (!/[^\x00-\x7f]|[a-z][A-Z]/.test(match[0])) {
      const word = match[0].toLowerCase()
      const version = word[0] === 'v' && word.includes('.')
      tokens.push({ word: version ? word.slice(1) : word, start, end: pattern.lastIndex })
      continue
    }
    for (const part of match[0].split(/(?<=\p{Ll})(?=\p{Lu})/u)) {
      const word = part
        .toLowerCase()
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .replace(/^v(?=\d+\.)/, '')
      const end = start + part.length
      tokens.push({ word, start, end })
      start = end
    }
  }
  return tokens
}

// The index needs words, not highlight offsets. Use one bulk match for
// plain prose, preserving the full tokenizer for code names and Unicode.
function wordsOf(text: string) {
  return /[^\x00-\x7f]|[a-z][A-Z]|[vV]\d+\./.test(text)
    ? tokenize(text).map((t) => t.word)
    : (text.toLowerCase().match(wordPattern) ?? [])
}

// Related terms receive less credit than literal words. Multi-word names are
// indexed as a unit as well as their parts, so "IPC" won't hit every "process".
const rationale =
  'why|reason|reasoning|rationale|decision|decide|chose|choose|chosen|because|tradeoff|trade off|motivation|pick|so that|in order to|settled on|opted for|to avoid|to prevent|instead of|allows us|lets us'.split(
    '|',
  )
const concepts = [
  'kernel|microkernel|micro kernel|monolithic kernel|hybrid kernel|nanokernel',
  'architecture|shape|structure|design|layout|topology|organization|monolithic|modular|hybrid|model',
  'os|operating system',
  'abi|application binary interface',
  'hal|hardware abstraction layer',
  'userspace|user space|user mode|ring 3',
  'kernel space|kernel mode|privileged mode|ring 0',
  'ipc|interprocess communication|inter process communication|message passing|messaging|mailbox|channel',
  'rpc|remote procedure call',
  'io|i o|input output',
  'syscall|system call|trap',
  'scheduler|scheduling|schedule|preemption|preemptive|time slice|timeslice|run queue',
  'thread|task|worker',
  'startup|start up|boot|bootloader|bootstrap|initialization',
  'filesystem|file system|vfs|virtual file system',
  'disk|storage|block device|drive',
  'interrupt|irq|interrupt request|isr',
  'driver|device driver|peripheral',
  'memory|ram|paging|page table|virtual memory|address space|mmu',
  'allocation|allocator|allocate|malloc|heap',
  'isolation|isolate|sandbox|protect|protection|separate|separation|containment',
  'permission|access control|authority|capability|privilege|authorization',
  'failure|crash|fault|panic|error',
  'recover|recovery|restart|restore|reboot',
  'performance|latency|speed|fast|slow|throughput|overhead',
  'concurrent|concurrency|parallel|parallelism',
  'lock|mutex|semaphore|synchronization',
  'experiment|prototype|benchmark|test|simulation',
].map((group) => group.split('|'))
const related = new Map(
  [rationale, ...concepts].flatMap((group) => group.map((word) => [stem(word), group] as const)),
)
const asksWhy = (word: string) => related.get(stem(word)) === rationale
const designWords = new Set(
  'design shape structure architecture layout organization topology way'.split(' ').map(stem),
)

// A topic needs either an explicit name or *different* kinds of evidence.
// "Swap" alone could mean disk paging. Replacement + independence suggests modularity.
function topic(summary: string, name: string, signals: string[], except = '') {
  const keys = (list: string) => list.split('|').map(stem)
  return { summary, names: keys(name), signals: signals.map(keys), except: keys(except) }
}
const topics = [
  topic(
    'Modular software splits into independent components that can be swapped or replaced separately.',
    'modular|modularity|decoupled|pluggable|loosely coupled|loose coupling|composable|plug in architecture|interchangeable|swappable|replaceable',
    [
      'component|subsystem|service|module|kernel|architecture|design|software',
      'independent|independence|independently|autonomous|standalone|self contained',
      'divide|split|separate|decompose|decomposition|granular|granularity|fine grained|break down',
      'swap|replace|substitute|hot swap|plug in',
    ],
    'page|paging|byte|kib|mib|sector|allocation|cache line|block size|time slice|permission|lock',
  ),
  topic(
    'Portable code runs on different hardware and operating systems without a rewrite.',
    'portable|portability|cross platform|platform independent|hardware agnostic|platform agnostic|architecture independent|hardware independent|hardware abstraction layer',
    [
      'cpu|machine|hardware|platform|processor|arm|arm64|x86|risc v',
      'multiple|different|port|same code|same codebase|cross compile|compile for|run on',
    ],
  ),
  topic(
    'Fault containment isolates failures so a crashing service cannot bring down the rest of the system.',
    'fault containment|fault isolation|crash isolation|fault tolerance|fault tolerant|resilience|blast radius',
    [
      'failure|fail|crash|panic|fault|misbehave|corruption|bug|dies',
      'contain|isolate|isolation|sandbox|survive|restart|recover|unaffected|keep running|stay up|take down|bring down|spread',
    ],
    'page fault',
  ),
  topic(
    'IPC lets separate processes exchange messages and data through channels or shared memory.',
    'ipc|interprocess communication|inter process communication|message passing|mailbox|message queue|shared memory|request reply',
    [
      'process|service|thread|worker|task|endpoint|component|subsystem',
      'communicate|send|receive|exchange|talk|signal|notify|relay|pass messages|share data',
    ],
  ),
]
type Topic = (typeof topics)[number]
const topicKeys = (t: Topic) => [...t.names, ...t.signals.flat(), ...t.except]
const multiword = new Set([...related.keys(), ...topics.flatMap(topicKeys)].filter((w) => w.includes(' ')))
const phraseStarts = new Set([...multiword].map((w) => w.split(' ')[0]))
const threeWordStarts = new Set(
  [...multiword]
    .filter((w) => w.indexOf(' ') !== w.lastIndexOf(' '))
    .map((w) => w.slice(0, w.lastIndexOf(' '))),
)

function infer(words: Iterable<string>) {
  const seen = new Set([...words].map(stem))
  const present = (keys: string[]) => keys.some((key) => seen.has(key))
  return topics.flatMap((topic) => {
    const count = topic.signals.filter(present).length
    if (present(topic.names)) return [{ topic, weight: 1 }]
    if (count < 2 || present(topic.except)) return []
    // Two distinct properties (e.g. autonomy and interchangeability) carry
    // more information than a generic subject paired with one property.
    return [{ topic, weight: count > 2 || !present(topic.signals[0]) ? 1 : 0.75 }]
  })
}

function phraseAt(first: string, second?: string, third?: string) {
  if (!second || !phraseStarts.has(first)) return
  const pair = first + ' ' + second
  if (third && threeWordStarts.has(pair)) {
    const word = pair + ' ' + third
    if (multiword.has(stem(word))) return { word, span: 2 }
  }
  if (multiword.has(stem(pair))) return { word: pair, span: 1 }
}

function terms(tokens: Token[], query = false): Token[] {
  const result: Token[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const phrase = phraseAt(token.word, tokens[i + 1]?.word, tokens[i + 2]?.word)
    if (phrase) {
      result.push({ word: phrase.word, start: token.start, end: tokens[i + phrase.span].end })
      if (query) {
        i += phrase.span
        continue
      }
    }
    result.push(token)
  }
  return result
}

const quoted = /["“]([^"”]+)["”]/g
const versionAlias = (label: string) => label.replace(/ v(\d+)$/, ' version $1')
function queryWords(query: string) {
  return new Set(
    terms(tokenize(query.replace(quoted, ' ')), true)
      .map((t) => t.word)
      .filter((w) => !noise.has(w)),
  )
}

/** Short natural-language expansions for the optional local embedding model. */
export function semanticQuery(query: string): string {
  const words = queryWords(query)
  const details = infer(words).map(({ topic }) => topic.summary)
  if (!details.length) {
    const aliases = new Set<string>()
    for (const word of words) {
      const group = related.get(stem(word))
      if (group && group !== rationale) {
        const other = group.find((s) => !words.has(s) && stem(s) !== stem(word))
        if (other) aliases.add(other)
      }
    }
    if (aliases.size) details.push([...aliases].slice(0, 3).join(', '))
  }
  if ([...words].some(asksWhy)) details.push('Decision rationale, alternatives and trade-offs.')
  const text = query.trim()
  if (!details.length) return text
  return text + (/[.!?]$/.test(text) ? ' ' : '. ') + details.slice(0, 3).join(' ')
}

// One insertion, deletion, substitution or transposition. No edit-distance matrix.
function typo(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length > b.length) return typo(b, a)
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1)
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  )
}

function ranges(text: string, matches: Map<string, string>): HighlightRange[] {
  const result: HighlightRange[] = []
  for (const { word, start, end } of terms(tokenize(text))) {
    if (!matches.has(word)) continue
    const last = result.at(-1)
    if (last && last[1] >= start) last[1] = Math.max(last[1], end)
    else result.push([start, end])
  }
  return result
}

function excerpt(body: string, matches: Map<string, string>) {
  const text = body.replace(/\s+/g, ' ').trim()
  const width = 156
  let start = 0
  if (text.length > width && matches.size) {
    // Choose a passage covering the most distinct concepts, not the first keyword.
    const hits = terms(tokenize(text)).filter((t) => matches.has(t.word))
    const window = new Map<string, number>()
    let left = 0
    let best = 0
    for (const hit of hits) {
      const key = matches.get(hit.word)!
      window.set(key, (window.get(key) ?? 0) + 1)
      while (hit.end - hits[left].start > width - 32 && hits[left] !== hit) {
        const first = matches.get(hits[left++].word)!
        if (window.get(first) === 1) window.delete(first)
        else window.set(first, window.get(first)! - 1)
      }
      if (window.size <= best) continue
      best = window.size
      start = Math.max(0, Math.min(text.length - width, hits[left].start - 30))
    }
  }
  const next = text.indexOf(' ', start)
  if (start > 0 && next >= 0 && next - start < 28) start = next + 1
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--
  let end = Math.min(text.length, start + width)
  const prev = text.lastIndexOf(' ', end)
  if (end < text.length && end - prev < 24) end = prev
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--
  const snippet = (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  return { snippet, snippetRanges: ranges(snippet, matches) }
}

export function sameSearchText(a: SearchDocument, b: SearchDocument) {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.body === b.body &&
    a.componentVersions?.length === b.componentVersions?.length &&
    !a.componentVersions?.some((label, i) => label !== b.componentVersions?.[i]) &&
    a.decisionSubjects?.length === b.decisionSubjects?.length &&
    !a.decisionSubjects?.some((s, i) => {
      const other = b.decisionSubjects?.[i]
      return (
        !other ||
        s.id !== other.id ||
        s.quote !== other.quote ||
        s.refIndex !== other.refIndex ||
        s.labels.length !== other.labels.length ||
        s.labels.some((label, j) => label !== other.labels[j])
      )
    }) &&
    a.keywords?.length === b.keywords?.length &&
    !a.keywords?.some((s, i) => b.keywords?.[i] !== s)
  )
}

// Reuse old weights without retaining deleted rows or mutating an index still
// in use. Rows may have moved because a thread was added or reordered.
function reuse<K>(before: Map<K, Postings>, after: Map<K, Postings>, positions: Int32Array) {
  for (const [key, old] of before) {
    let rows = after.get(key)
    for (let i = 0; i < old.length; i += 2) {
      const index = positions[old[i]]
      // Keep an unchanged list intact. Copy only if a row was moved or removed.
      if (!rows) {
        if (index === old[i]) continue
        rows = old.slice(0, i)
      }
      if (index >= 0) rows.push(index, old[i + 1])
    }
    rows ??= old
    if (rows.length) after.set(key, rows)
  }
}

/** Build once per collection. Queries score postings and only excerpt the top results. */
export class SearchIndex<T extends SearchDocument> {
  private readonly docs: T[] = []
  private readonly postings = new Map<string, Postings>()
  private readonly byTopic = new Map<Topic, Postings>()
  private forms = new Map<string, string[]>()
  private vocabulary: string[] = []
  private readonly phrases: string[] = []
  private readonly fields = new Map<string, { words: Set<string>; phrase: string }>()

  constructor(docs: readonly T[]) {
    for (const doc of docs) this.add(doc)
    this.finish()
  }

  private finish(previous?: SearchIndex<T>) {
    this.fields.clear()
    if (
      previous &&
      previous.vocabulary.length === this.postings.size &&
      previous.vocabulary.every((word) => this.postings.has(word))
    ) {
      this.vocabulary = previous.vocabulary
      this.forms = previous.forms
      return
    }
    this.vocabulary = [...this.postings.keys()].sort()
    for (const word of this.vocabulary) {
      const base = stem(word)
      if (!this.forms.has(base)) this.forms.set(base, [])
      this.forms.get(base)!.push(word)
    }
  }

  /** Yield to recent-item requests, cancellation and (in fallback mode) painting. */
  static async prepare<T extends SearchDocument>(
    docs: readonly T[],
    superseded: () => boolean,
    budget = 8,
    previous?: SearchIndex<T>,
  ) {
    const index = new SearchIndex<T>([])
    let oldIds: Map<string, number> | undefined
    const positions = new Int32Array(previous?.docs.length ?? 0).fill(-1)
    let deadline = performance.now() + budget
    for (const doc of docs) {
      // Most edits keep the same document order. Build the lookup table only
      // after an insertion, removal or reorder breaks the alignment.
      let old: number | undefined = index.docs.length
      if (previous && previous.docs[old]?.id !== doc.id) {
        oldIds ??= new Map(previous.docs.map((d, i) => [d.id, i]))
        old = oldIds.get(doc.id)
      }
      if (previous && old !== undefined && positions[old] < 0 && sameSearchText(doc, previous.docs[old])) {
        positions[old] = index.docs.push(doc) - 1
        index.phrases.push(previous.phrases[old])
      } else index.add(doc)
      if (performance.now() < deadline) continue
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (superseded()) return
      deadline = performance.now() + budget
    }
    if (previous && positions.some((i) => i >= 0)) {
      reuse(previous.postings, index.postings, positions)
      reuse(previous.byTopic, index.byTopic, positions)
    }
    index.finish(previous)
    return index
  }

  private add(doc: T) {
    const index = this.docs.push(doc) - 1
    const counts = new Map<string, number>()
    const tokens = wordsOf(doc.body)
    const fields = [' ' + tokens.join(' ') + ' ']
    for (let i = 0; i < tokens.length; i++) {
      const word = tokens[i]
      const phrase = phraseAt(word, tokens[i + 1], tokens[i + 2])
      if (phrase) counts.set(phrase.word, 1 + (counts.get(phrase.word) ?? 0))
      counts.set(word, 1 + (counts.get(word) ?? 0))
    }
    // Saturating term frequency keeps long transcripts from swamping precise hits.
    for (const [word, count] of counts) counts.set(word, (1.7 * count) / (count + 0.54 + tokens.length / 420))
    const addField = (text: string, weight: number) => {
      // Speaker and thread labels repeat across thousands of entries.
      let field = this.fields.get(text)
      if (!field) {
        const tokens = tokenize(text)
        field = {
          words: new Set(terms(tokens).map((t) => t.word)),
          phrase: ' ' + tokens.map((t) => t.word).join(' ') + ' ',
        }
        if (this.fields.size < 512) this.fields.set(text, field)
      }
      fields.push(field.phrase)
      for (const word of field.words) {
        const current = counts.get(word) ?? 0
        counts.set(word, Math.max(current, weight) + Math.min(current, weight) / 4)
      }
    }
    addField(doc.title, 1.75)
    // Thread titles and type labels help find a message, but should not
    // imply that every message in a thread is about the same decision.
    for (const { topic, weight } of infer(counts.keys())) {
      if (!this.byTopic.has(topic)) this.byTopic.set(topic, [])
      this.byTopic.get(topic)!.push(index, weight)
    }
    for (const keyword of doc.keywords ?? []) addField(keyword, 0.9)
    for (const label of doc.componentVersions ?? []) addField(versionAlias(label), 0.9)
    // Delimit fields so a phrase never straddles a title and its message.
    this.phrases.push(fields.join('\0'))
    for (const [word, weight] of counts) {
      const list = this.postings.get(word)
      if (list) list.push(index, weight)
      else this.postings.set(word, [index, weight])
    }
  }

  private variations(word: string) {
    const weights = new Map<string, number>()
    const add = (value: string, weight: number) => {
      if (this.postings.has(value)) weights.set(value, Math.max(weight, weights.get(value) ?? 0))
    }
    const base = stem(word)
    add(word, 1)
    for (const value of this.forms.get(base) ?? []) add(value, 0.92)
    if (word.length >= 3 || (word.length === 2 && !weights.size && !related.has(base))) {
      let lo = 0
      let hi = this.vocabulary.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (this.vocabulary[mid] < word) lo = mid + 1
        else hi = mid
      }
      for (let i = lo; i < lo + 96 && this.vocabulary[i]?.startsWith(word); i++) {
        const term = this.vocabulary[i]
        if (!word.includes('.') || term.startsWith(word + '.')) add(term, 0.78)
      }
    }
    let group = related.get(base)
    if (!weights.size && word.length >= 4 && word.length <= 40 && !/\d/.test(word)) {
      for (const value of this.vocabulary) {
        if (!noise.has(value) && typo(word, value)) add(value, 0.74)
      }
      if (!group && word.length >= 5) {
        for (const [key, values] of related)
          if (typo(word, key)) {
            group = values
            break
          }
      }
    }
    for (const alias of group ?? []) {
      for (const value of this.forms.get(stem(alias)) ?? []) add(value, 0.56)
    }
    return weights
  }

  search(query: string, { filter, limit = 30 }: SearchOptions<T> = {}): SearchResult<T>[] {
    if (limit <= 0 || !this.docs.length) return []
    const quotes = [...query.matchAll(quoted)]
      .map((m) => tokenize(m[1]).map((t) => t.word))
      .filter((q) => q.length)
    const literal = new Set(quotes.flat())
    for (const word of literal) if (!this.postings.has(word)) return []
    const phrases = quotes.map((q) => ' ' + q.join(' ') + ' ')
    const wanted = queryWords(query)
    const intents = infer(wanted)
    for (const word of literal) wanted.add(word)
    if (!wanted.size && query.trim()) return []
    const matches = new Map<string, string>()
    const candidates = new Map<number, { score: number; hits: number }>()
    if (!wanted.size) this.docs.forEach((_, index) => candidates.set(index, { score: 0, hits: 0 }))
    const meaningful = [...wanted].some((w) => !asksWhy(w))
    let askedWhy = false
    for (const word of [...wanted].slice(0, 24)) {
      const best = new Map<number, number>()
      // A question like "Why a kernel?" may boost an explanation, but "why"
      // alone mustn't retrieve all the unrelated decisions in the project.
      const context = meaningful && !literal.has(word) && asksWhy(word)
      if (context && askedWhy) continue
      if (context) askedWhy = true
      const variants = literal.has(word) ? new Map([[word, 1]]) : this.variations(word)
      for (const [value, similarity] of variants) {
        const factor = context ? (value === 'why' ? 0.25 : 1.5) : similarity
        if (!matches.has(value) || value === word) matches.set(value, word)
        const postings = this.postings.get(value)!
        for (let i = 0; i < postings.length; i += 2) {
          const index = postings[i]
          best.set(index, Math.max(best.get(index) ?? 0, factor * postings[i + 1]))
        }
      }
      const rarity = 1 + Math.log10((this.docs.length + 1) / (best.size + 1)) / 2
      for (const [index, value] of best) {
        const candidate = candidates.get(index) ?? { score: 0, hits: 0 }
        candidate.score += value * rarity
        if (!context) candidate.hits++
        candidates.set(index, candidate)
      }
    }

    // Reward the same idea even in a reply that omitted the subject of the
    // question. Shared vocabulary alone is weaker evidence of the intent.
    const thematic = new Set<number>()
    for (const { topic } of intents) {
      const postings = this.byTopic.get(topic)
      if (!postings) continue
      // The first group describes the subject (e.g. "worker"), not its action.
      for (const key of [...topic.names, ...topic.signals.slice(1).flat()]) {
        for (const value of this.forms.get(key) ?? []) {
          if (!matches.has(value)) matches.set(value, key)
        }
      }
      const rarity = 1 + Math.log10((this.docs.length + 1) / (postings.length / 2 + 1)) / 2
      for (let i = 0; i < postings.length; i += 2) {
        const index = postings[i]
        const candidate = candidates.get(index) ?? { score: 0, hits: 0 }
        candidate.hits = Math.max(candidate.hits, Math.min(wanted.size, 3))
        candidate.score += 2.7 * postings[i + 1] * rarity
        candidates.set(index, candidate)
        thematic.add(index)
      }
    }

    // A direct lookup should find the rationale kept on the subject even
    // when the quote itself never names it. Require the whole subject so a
    // broad decision on a component cannot take over a more specific search.
    const subject = [...wanted].filter((w) => !asksWhy(w) && !designWords.has(stem(w)))
    const lookup = !literal.size && !intents.length && subject.length > 0
    const design = [...wanted].some((w) => designWords.has(stem(w)))
    const names = new Map<string, boolean>()
    const named = (label: string) => {
      const known = names.get(label)
      if (known !== undefined) return known
      const words = new Set(terms(tokenize(label)).map(({ word }) => matches.get(word)))
      const match = subject.every((word) => words.has(word))
      names.set(label, match)
      return match
    }
    const ranked: {
      doc: T
      score: number
      hits: number
      index: number
      directDecision: boolean
      directVersion: boolean
    }[] = []
    const requestedVersion =
      !literal.size && subject.some((word) => word !== 'version' && !/^v?\d+$/.test(word))
        ? query.match(/\b(?:v|version\s+)(\d+)\s*$/i)?.[1]
        : undefined
    let mostHits = 0
    const inOrder = !phrases.length && wanted.size > 1 ? ' ' + [...wanted].join(' ') + ' ' : ''
    for (const [index, candidate] of candidates) {
      let { score, hits } = candidate
      const doc = this.docs[index]
      if ((wanted.size && !hits) || (filter && !filter(doc))) continue
      if (phrases.length && !phrases.every((phrase) => this.phrases[index].includes(phrase))) continue
      const directDecision = lookup && !!doc.decisionSubjects?.some((s) => s.labels.some(named))
      // A parent at v2 can still use a v1 child. A lookup for “Kernel v2”
      // should prefer the exact child pin over an incidental parent number.
      const directVersion =
        !!requestedVersion &&
        !!doc.componentVersions?.some(
          (label) => label.endsWith(' v' + requestedVersion) && (named(label) || named(versionAlias(label))),
        )
      if (directVersion) score += 2.4
      if (directDecision) {
        if (design) hits = Math.max(hits, subject.length + 1)
        score += 2.4
      }
      mostHits = Math.max(mostHits, hits)
      let relevance = thematic.size && !thematic.has(index) ? 0.3 : 1
      if (inOrder && this.phrases[index].includes(inOrder)) relevance *= 1.15
      // A requirement or rationale usually helps more than the adjacent
      // question. Keep literal searches independent of this preference.
      if (!literal.size && (askedWhy || thematic.has(index)) && /\?\s*$/.test(doc.body)) relevance *= 0.65
      ranked.push({
        doc,
        score: score * Math.sqrt(hits) * relevance,
        hits,
        index,
        directDecision,
        directVersion,
      })
    }
    const quotedName = quotes.length === 1 && wanted.size === literal.size ? quotes[0].join(' ') : ''
    const sameName = (name: string) =>
      tokenize(name)
        .map((t) => t.word)
        .join(' ') === quotedName
    return ranked
      .filter((r) => r.hits >= mostHits * 0.6)
      .sort(
        (a, b) => b.score - a.score || (b.doc.updatedAt ?? 0) - (a.doc.updatedAt ?? 0) || a.index - b.index,
      )
      .slice(0, limit)
      .map(({ doc, score, directDecision, directVersion }) => {
        // For a subject lookup, surface the passage kept against that item.
        // A match on an unrelated sentence still opens in the full reply.
        const choices =
          directDecision || quotedName
            ? doc.decisionSubjects?.filter((s) => s.labels.some(directDecision ? named : sameName))
            : undefined
        const chosen = choices?.every((s) => s.id === choices[0].id) ? choices[0] : undefined
        return {
          doc,
          score,
          ...(directDecision && { directDecision }),
          ...(directVersion && { directVersion }),
          ...(chosen && { decision: { id: chosen.id, refIndex: chosen.refIndex, label: chosen.labels[0] } }),
          titleRanges: ranges(doc.title, matches),
          ...excerpt(chosen?.quote ?? doc.body, matches),
        }
      })
  }
}
