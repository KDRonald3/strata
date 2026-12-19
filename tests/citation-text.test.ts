import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  citationPosition,
  hasPrompt,
  insertCitation,
  orderedCitations,
  promptPreview,
  promptText,
  trimmedPrompt,
} from '../src/lib/citation-text.ts'
import type { Citation } from '../src/lib/model.ts'

const quote: Citation = { threadId: 'discussion', messageId: 'first', quote: 'Memory\nmanagement' }

test('inline insertions distinguish either side of each adjacent chip', () => {
  const text = 'start end'
  const left = { ...quote, position: 6, comment: 'Before' }
  const right = { ...quote, position: 6, comment: 'After' }
  for (const i of [0, 1, 2]) {
    const { items, index } = insertCitation({ text, citations: [left, right] }, quote, 6 + i)
    assert.equal(index, i)
    assert.equal(items[i].position, 6)
    assert.deepEqual(items.toSpliced(i, 1), [left, right])
  }
  const next = insertCitation({ text, citations: [left, right] }, quote, text.length + 2)
  assert.equal(next.items[2].position, text.length)
})

test('trimming a request moves chips without changing their quote offsets', () => {
  const items = [0, 2, 6, 15].map((position) => ({ ...quote, position, start: 11, end: 28 }))
  const sent = trimmedPrompt('  Part A   ', items)
  assert.equal(sent.text, 'Part A')
  assert.deepEqual(
    sent.citations?.map((c) => c.position),
    [0, 0, 4, 6],
  )
  assert.ok(sent.citations?.every((c) => c.start === 11 && c.end === 28))
  assert.deepEqual(
    items.map((c) => c.position),
    [0, 2, 6, 15],
  )
})

test('a comment can be the whole request, while references alone do not launch work', () => {
  const blank = { text: '  ', citations: [quote, { ...quote, comment: '\n  ' }] }
  assert.equal(hasPrompt(blank), false)
  const prompt = { text: '  ', citations: [quote, { ...quote, comment: 'Split the allocator.' }] }
  assert.ok(hasPrompt(prompt))
  assert.equal(promptPreview(prompt), 'Split the allocator.')
  assert.equal(promptText(prompt, false), 'Split the allocator.')
})

test('stale positions and emoji round-trip in document order without breaking the user’s text', () => {
  const text = '🎨 board'
  const last = { ...quote, position: 100, comment: 'At the end' }
  const first = { ...quote, position: 1, comment: 'After emoji' }
  const next = { ...quote, position: 2, comment: 'Adjacent' }
  assert.equal(citationPosition(first, text), 2)
  assert.deepEqual(orderedCitations(text, [last, first, next]), [first, next, last])
  const prompt = { text, citations: [last, first, next] }
  assert.equal(promptText(prompt, false), '🎨\n\nAfter emoji\n\nAdjacent\n\nboard\n\nAt the end')
  assert.equal(promptText({ text: '', citations: [first] }), '> Memory\n> management\n\nAfter emoji')
  assert.equal(insertCitation({ text }, quote, 1).items[0].position, 2)
})
