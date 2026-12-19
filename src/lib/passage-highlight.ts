// Keep offsets in the rendered answer. An inline link, an emphasis span or
// a copy button should never add Markdown syntax to a user’s selection.
function responseText(root: HTMLElement, separator = '') {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: { node: Text; offset: number }[] = []
  let text = ''
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    // An agent preview can itself sit inside a button. Exclude only controls
    // within the response, such as the action above a code block.
    const control = current.parentElement?.closest('button,[hidden]')
    if (!current.textContent || (control && root.contains(control))) continue
    nodes.push({ node: current as Text, offset: text.length })
    text += current.textContent + separator
  }
  function rangeAt(start: number, end: number) {
    if (start < 0 || end <= start || end > text.length) return
    const a = nodes.findLast((entry) => entry.offset <= start)
    const b = nodes.findLast((entry) => entry.offset < end)
    if (!a || !b) return
    const range = root.ownerDocument.createRange()
    range.setStart(a.node, start - a.offset)
    range.setEnd(b.node, end - b.offset)
    return range
  }
  return { text, nodes, rangeAt }
}

// Selection.toString() includes visual paragraph breaks, tabs between table
// cells and preformatted indentation. Keep it verbatim, using the DOM offsets
// only to locate this occurrence again. A triple-click can end just outside
// the root, so verify the visible words of the intersection, not its parent.
export function selectedPassage(root: HTMLElement, selection: Selection | null = window.getSelection()) {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const source = selection.getRangeAt(0)
  if (!source.intersectsNode(root)) return
  const quote = selection.toString().trim()
  if (!quote) return
  const { text, nodes, rangeAt } = responseText(root)
  let from: number | undefined
  let to = 0
  for (const { node, offset } of nodes) {
    if (!source.intersectsNode(node)) continue
    from ??= offset + (source.startContainer === node ? source.startOffset : 0)
    to = offset + (source.endContainer === node ? source.endOffset : node.length)
  }
  if (from == null) return
  const raw = text.slice(from, to)
  if (raw.replace(/\s+/g, '') !== quote.replace(/\s+/g, '')) return
  const start = to - raw.trimStart().length
  const end = from + raw.trimEnd().length
  const range = rangeAt(start, end)
  if (range) return { quote, start, end, range }
}

type Citation = { quote: string; start?: number; end?: number }

function citationRange(root: HTMLElement, { quote, start, end }: Citation) {
  const { text, rangeAt } = responseText(root)
  if (
    start != null &&
    end != null &&
    start >= 0 &&
    end <= text.length &&
    text.slice(start, end).replace(/\s+/g, '') === quote.replace(/\s+/g, '')
  )
    return rangeAt(start, end)
  // A refreshed source can move a passage. Only relocate a unique literal
  // match. A fuzzy search could point at an unrelated copy of the phrase.
  const index = text.indexOf(quote)
  if (index >= 0 && index === text.lastIndexOf(quote)) return rangeAt(index, index + quote.length)
}

// Search results contain plain text or Markdown. Locate the same words in the
// rendered answer, even across emphasis, code spans and paragraph boundaries.
function passageRange(root: HTMLElement, snippet: string, match?: string) {
  const words = [...snippet.matchAll(/[\p{L}\p{M}\p{N}]+/gu)]
  if (!words.length) return
  const index = match ? snippet.indexOf(match) : 0
  const pivot = Math.max(
    0,
    words.findIndex((word) => word.index + word[0].length > index),
  )
  const { text, rangeAt } = responseText(root, ' ')
  for (const size of [18, 8, 4, 2, 1]) {
    if (size === 1 && !match && words.length > 1) break
    const first = Math.max(0, Math.min(pivot - Math.floor(size / 3), words.length - size))
    const needle = words.slice(first, first + size).map((w) => w[0])
    // The words are alphanumeric. No user-supplied regular expression runs.
    const pattern = new RegExp(
      String.raw`(?<![\p{L}\p{M}\p{N}])` +
        needle.join(String.raw`[^\p{L}\p{M}\p{N}]+`) +
        String.raw`(?![\p{L}\p{M}\p{N}])`,
      'iu',
    )
    const found = pattern.exec(text)
    if (!found) continue
    return rangeAt(found.index, found.index + found[0].length)
  }
}

export function revealPassage(
  scroll: HTMLElement,
  root: HTMLElement | null,
  snippet?: string,
  match?: string,
  citation?: Citation,
) {
  if (!root) return
  const range = citation ? citationRange(root, citation) : snippet && passageRange(root, snippet, match)
  if (!range) return
  // A code fence or wide table can clip a passage in either direction.
  // Bring the first line into its own viewport before scrolling the chat.
  const inner = range.startContainer.parentElement?.closest<HTMLElement>('pre,.table-wrap')
  if (inner && root.contains(inner)) {
    const line = range.getClientRects()[0]
    const panel = inner.getBoundingClientRect()
    if (line && (line.top < panel.top || line.bottom > panel.top + inner.clientHeight))
      inner.scrollTop += line.top - panel.top - 12
    if (line && (line.left < panel.left || line.right > panel.left + inner.clientWidth))
      inner.scrollLeft += line.left - panel.left - 12
  }
  const view = scroll.getBoundingClientRect()
  const box = range.getBoundingClientRect()
  if (box.bottom > view.bottom - 16 || box.top < view.top + 8)
    scroll.scrollTop += box.top - view.top - Math.min(90, view.height * 0.25)
  if (typeof Highlight === 'undefined' || !CSS.highlights) return
  const name = 'strata-passage'
  const marks = CSS.highlights.get(name) ?? new Highlight()
  marks.add(range)
  CSS.highlights.set(name, marks)
  return () => {
    marks.delete(range)
    if (!marks.size && CSS.highlights.get(name) === marks) CSS.highlights.delete(name)
  }
}
