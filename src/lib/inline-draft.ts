// Loaded only for drafts with inline citations. ProseMirror treats each chip
// as one atomic character, including during IME input, selection and undo.
import { Schema, type DOMOutputSpec, type Node } from 'prosemirror-model'
import { EditorState, TextSelection } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { history, redo, undo } from 'prosemirror-history'
import { imageURL } from './images'
import type { Citation } from './model'
import { citationPosition } from './citation-text'

function icon(path: string): DOMOutputSpec {
  return [
    'http://www.w3.org/2000/svg svg',
    {
      viewBox: '0 0 16 16',
      width: '14',
      height: '14',
      'aria-hidden': 'true',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    },
    ['path', { d: path }],
  ]
}

function chip(item: Citation): DOMOutputSpec {
  const label = (item.comment?.trim() || item.quote).replace(/\s+/g, ' ')
  const compact = label.length <= 64 ? label : label.slice(0, 63).replace(/[\uD800-\uDBFF]$/, '') + '…'
  const button = (action: string, name: string, title = name) => ({
    type: 'button',
    'data-action': action,
    'aria-label': name,
    title,
    'aria-description': item.comment ? item.quote + '\n' + item.comment : item.quote,
  })
  return [
    'span',
    { class: 'citation', contenteditable: 'false' },
    [
      'button',
      button('source', 'Go to quoted passage · ' + compact, item.quote),
      icon('M2 4h4.5v5H2z M6.5 9c0 2.5-1 3.5-3 4M9.5 4H14v5H9.5z M14 9c0 2.5-1 3.5-3 4'),
      ...(item.images?.length
        ? [
            [
              'img',
              { src: imageURL(item.images[0]), alt: item.images.length + ' attached', draggable: 'false' },
            ] as DOMOutputSpec,
          ]
        : []),
      ['span', compact],
    ],
    [
      'button',
      button('edit', 'Edit citation', item.comment || 'Add a comment'),
      icon(
        'M2 14l.7-3.4 8.5-8.5a1.1 1.1 0 0 1 1.6 0l1.1 1.1a1.1 1.1 0 0 1 0 1.6l-8.5 8.5L2 14ZM9.8 3.6l2.6 2.6',
      ),
    ],
    ['button', button('remove', 'Remove citation'), icon('M4 4l8 8M12 4l-8 8')],
  ]
}

const schema = new Schema({
  nodes: {
    doc: { content: 'inline*', whitespace: 'pre', code: true },
    text: { group: 'inline' },
    citation: {
      inline: true,
      atom: true,
      group: 'inline',
      selectable: false,
      attrs: { item: {} },
      toDOM(node) {
        return chip(node.attrs.item)
      },
      leafText(node) {
        return node.attrs.item.comment || node.attrs.item.quote
      },
    },
  },
})

type Content = { text: string; citations: Citation[] }

function makeDoc({ text, citations }: Content) {
  const nodes: Node[] = []
  let from = 0
  for (const item of citations) {
    const to = Math.max(from, citationPosition(item, text))
    if (to > from) nodes.push(schema.text(text.slice(from, to)))
    nodes.push(schema.node('citation', { item }))
    from = to
  }
  if (from < text.length) nodes.push(schema.text(text.slice(from)))
  return schema.node('doc', null, nodes)
}

function content(doc: Node): Content {
  let text = ''
  const citations: Citation[] = []
  doc.forEach((node) => {
    if (node.isText) text += node.text
    else citations.push({ ...node.attrs.item, position: text.length })
  })
  return { text, citations }
}

function makeState(value: Content) {
  const doc = makeDoc(value)
  return EditorState.create({ doc, selection: TextSelection.atEnd(doc), plugins: [history()] })
}

export function inlineDraft(
  field: HTMLElement,
  initial: Content,
  change: (value: Content) => void,
  action: (name: string, citation: Citation, index: number, el: HTMLElement) => void,
  accept: (next: Content) => boolean,
) {
  let value = initial
  const view = new EditorView(
    { mount: field },
    {
      state: makeState(initial),
      attributes: { role: 'textbox', 'aria-label': 'Design instruction', 'aria-multiline': 'true' },
      dispatchTransaction(tr) {
        const next = view.state.apply(tr)
        const edited = tr.docChanged ? content(next.doc) : undefined
        if (edited && !accept(edited)) {
          view.updateState(view.state)
          return
        }
        view.updateState(next)
        field.dataset.caret = String(next.selection.head)
        if (edited) {
          value = edited
          change(value)
        }
      },
      handleKeyDown(view, event) {
        const { state, dispatch } = view
        if (event.isComposing || view.composing) return false
        const key = event.key.toLowerCase()
        if (event.ctrlKey || event.metaKey) {
          if (key === 'z') return (event.shiftKey ? redo : undo)(state, dispatch)
          if (key === 'y') return redo(state, dispatch)
        }
        if (key === 'enter' && event.shiftKey) {
          dispatch(state.tr.insertText('\n').scrollIntoView())
          return true
        }
        if ((key === 'backspace' || key === 'delete') && state.selection.empty) {
          const pos = state.selection.from - (key === 'backspace' ? 1 : 0)
          if (pos >= 0 && state.doc.nodeAt(pos)?.type === schema.nodes.citation) {
            dispatch(state.tr.delete(pos, pos + 1).scrollIntoView())
            return true
          }
        }
        return false
      },
      // Never deserialize source IDs or markup supplied by the clipboard.
      handleDOMEvents: {
        paste(view, e) {
          e.preventDefault()
          const text = e.clipboardData?.getData('text/plain')
          if (text) view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, '\n')).scrollIntoView())
          return true
        },
        drop(_view, event) {
          event.preventDefault()
          return true
        },
        mousedown(_view, event) {
          if (!(event.target as Element).closest('.citation')) return false
          event.preventDefault()
          return true
        },
        click(view, event) {
          const button = (event.target as Element).closest<HTMLElement>('button[data-action]')
          const chip = button?.closest<HTMLElement>('.citation')
          if (!button || !chip) return false
          event.preventDefault()
          const index = Array.from(field.querySelectorAll('.citation')).indexOf(chip)
          const item = value.citations[index]
          if (!item) return true
          if (button.dataset.action === 'remove') {
            // Read the actual node boundary, including on older imported
            // drafts whose stored offsets were out of order.
            const pos = view.posAtDOM(field, Array.from(field.childNodes).indexOf(chip))
            if (view.state.doc.nodeAt(pos)?.type !== schema.nodes.citation) return true
            view.dispatch(view.state.tr.delete(pos, pos + 1))
            view.focus()
          } else action(button.dataset.action!, item, index, chip)
          return true
        },
      },
    },
  )

  function place(caret: number) {
    const pos = Math.max(0, Math.min(caret, view.state.doc.content.size))
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)).scrollIntoView())
    view.focus()
  }
  field.dataset.caret = String(view.state.selection.head)
  return {
    place,
    update(next: Content) {
      if (next.text === value.text && next.citations === value.citations) return
      value = next
      const fresh = makeState(next)
      if (!view.state.doc.eq(fresh.doc)) {
        view.updateState(fresh)
        field.dataset.caret = String(fresh.selection.head)
      }
    },
    destroy: () => view.destroy(),
  }
}
