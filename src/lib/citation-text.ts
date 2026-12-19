import type { Citation, ImageAsset } from './model.ts'

type Prompt = { text: string; citations?: Citation[]; images?: ImageAsset[] }

export function hasWords({ text, citations }: Prompt) {
  return !!text.trim() || !!citations?.some((c) => c.comment?.trim())
}

export function hasPrompt(prompt: Prompt) {
  return hasWords(prompt) || !!prompt.images?.length || !!prompt.citations?.some((c) => c.images?.length)
}

// A chip occupies one editor position but no characters of the user's prose.
// Keep all offsets in UTF-16, the unit used by textarea and DOM selections.
export function citationPosition(c: Citation, text: string) {
  const at = Math.max(0, Math.min(c.position ?? 0, text.length))
  // Old drafts and external backups may bisect a UTF-16 surrogate pair.
  return at && /[\uDC00-\uDFFF]/.test(text.charAt(at)) ? at + 1 : at
}

// Preserve the order of adjacent chips. External backups can contain stale
// offsets that don't follow the order used by the editor.
export function orderedCitations(text: string, items: Citation[]) {
  const compare = (a: Citation, b: Citation) => citationPosition(a, text) - citationPosition(b, text)
  return items.some((item, i) => i > 0 && compare(items[i - 1], item) > 0) ? items.toSorted(compare) : items
}

export function insertCitation({ text, citations = [] }: Prompt, item: Citation, caret: number) {
  const index = citations.findIndex((c, i) => citationPosition(c, text) + i >= caret)
  const at = index < 0 ? citations.length : index
  const position = citationPosition({ ...item, position: caret - at }, text)
  return { items: citations.toSpliced(at, 0, { ...item, position }), index: at }
}

export function trimmedPrompt(text: string, citations?: Citation[]): Prompt {
  const body = text.trim()
  if (!citations?.length || body === text) return { text: body, citations }
  const removed = text.length - text.trimStart().length
  return {
    text: body,
    citations: citations.map((c) =>
      c.position == null ? c : { ...c, position: Math.max(0, Math.min(body.length, c.position - removed)) },
    ),
  }
}

export function promptPreview({ text, citations, images }: Prompt) {
  return (
    (text.trim() ? text : undefined) ||
    citations?.find((c) => c.comment?.trim())?.comment ||
    images?.[0]?.name ||
    citations?.find((c) => c.images?.length)?.images?.[0]?.name ||
    citations?.[0]?.quote ||
    ''
  )
}

// Used when copying a message and when keeping a local decision. A quote is
// displayed as quoted material, separately from the user's own words.
export function promptText({ text, citations }: Prompt, withQuotes = true) {
  if (!citations?.length) return text
  const parts: string[] = []
  let from = 0
  for (const c of orderedCitations(text, citations)) {
    const to = Math.max(from, citationPosition(c, text))
    parts.push(text.slice(from, to).trim())
    if (withQuotes) parts.push(c.quote.replace(/^/gm, '> '))
    if (c.comment) parts.push(c.comment)
    from = to
  }
  parts.push(text.slice(from).trim())
  return parts.filter(Boolean).join('\n\n')
}
