import { sameDesign } from '../lib/merge'
import { useState, type FormEvent } from 'react'
import { CheckIcon, ArrowSquareOutIcon, ArrowsLeftRightIcon } from '@phosphor-icons/react'
import { currentBoard, currentBoards, editDesign, locked, open, selectBoard, set, get } from '../state'
import { samePin } from '../lib/component-projects'
import { resolvePartPath } from '../lib/flow-parts'
import { PartPicker } from './Flows'
import { applyChanges } from '../lib/changes'
import { errorText } from '../lib/api'
import { imageURL } from '../lib/images'
import { colors, glyphs, type Block, type Color, type Edge } from '../lib/model'
import { Part, paint, glyphNames } from '../art/parts'
import { Modal, Select } from './ui'

export function Swatches({ value, onChange }: { value: Color; onChange: (c: Color) => void }) {
  return (
    <div className="swatches">
      {colors.map((color) => (
        <button
          key={color}
          type="button"
          title={color}
          onClick={() => onChange(color)}
          aria-pressed={value === color}
          aria-label={color}
          style={{ background: paint[color].pale, color: paint[color].ink }}
        >
          {value === color && <CheckIcon size={14} weight="bold" />}
        </button>
      ))}
    </div>
  )
}

export function Inspector({ id, created, newFlow }: { id: string; created?: Block; newFlow?: Edge }) {
  const board = currentBoard()
  const [source] = useState(() => ({
    boardId: board.id,
    projectId: get().projectId,
    blocks: board.blocks,
    block: board.blocks.find((n) => n.id === id),
    edge: board.edges.find((e) => e.id === id),
  }))
  const original = source.block
  const [error, fail] = useState('')
  const [n, block] = useState(created ?? original)
  const [e, edge] = useState(newFlow ?? source.edge)
  const patch = (data: Partial<Block>) => block((n) => (n ? { ...n, ...data } : n))
  const wire = (data: Partial<Edge>) => edge((e) => (e ? { ...e, ...data } : e))
  const readOnly = locked()
  const cancel = () => open()
  if (!e && !n)
    return (
      <Modal title="Item removed" onClose={cancel}>
        <div className="modal-body">This item is no longer on the canvas.</div>
      </Modal>
    )
  const name = e ? 'connection' : n!.kind === 'group' ? 'frame' : n!.kind
  const title = newFlow ? 'New flow' : (readOnly ? 'View ' : created ? 'Add ' : 'Edit ') + name
  const options = board.blocks.filter((n) => n.kind !== 'drawing').map((n) => ({ name: n.title, id: n.id }))
  const boards = currentBoards()
  function save(event: FormEvent) {
    event.preventDefault()
    if (readOnly || (n && !n.title.trim()) || (e?.from === e?.to && e)) return
    try {
      if (source.projectId !== get().projectId || source.boardId !== currentBoard().id)
        throw new Error('The original canvas is no longer open.')
      if (e)
        for (const end of ['from', 'to'] as const) {
          const path = e[end === 'from' ? 'fromPart' : 'toPart']
          if (!path) continue
          const pin = currentBoard().blocks.find((n) => n.id === e[end])?.projectLink
          const prior = source.blocks.find((n) => n.id === e[end])?.projectLink
          if (!samePin(prior, pin) || resolvePartPath(get().workspace, pin, path) !== path)
            throw new Error('The linked project changed. Reopen the connection to choose its part again.')
        }
      const patch = applyChanges(
        currentBoards(),
        n
          ? [
              {
                kind: 'block',
                boardId: source.boardId,
                before: source.block ?? null,
                after: { ...n, title: n.title.trim() },
              },
            ]
          : [
              {
                kind: 'edge',
                boardId: source.boardId,
                before: source.edge ?? null,
                after: { ...e!, label: e!.label.trim() },
              },
            ],
      )
      if (!sameDesign(patch, currentBoards()))
        editDesign((boards) => {
          boards.splice(0, boards.length, ...patch)
        })
      set({ selection: [id] })
      open()
    } catch (e) {
      fail(
        errorText(e).replace(
          'Ask for an updated proposal against the current design.',
          'Copy your edits, close this window and reopen the item.',
        ),
      )
    }
  }
  return (
    <Modal title={title} onClose={cancel} className="inspector">
      <form
        onSubmit={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save(event)
        }}
      >
        <fieldset disabled={readOnly} className="modal-body">
          {n && (
            <>
              <div className="item-title">
                {n.image && (
                  <img
                    className="sample-part"
                    src={imageURL(n.image)}
                    alt={n.image.name}
                    style={{ objectFit: 'contain' }}
                  />
                )}
                {n.kind === 'component' && (
                  <div className="sample-part">
                    <Part color={n.color} glyph={n.glyph} size={50} />
                  </div>
                )}
                <label className="field fill">
                  Name
                  <input
                    data-focus
                    value={n.title}
                    maxLength={150}
                    onChange={(ev) => patch({ title: ev.target.value })}
                    required
                  />
                </label>
              </div>
              {n.image && (
                <p className="inspector-pin">
                  {n.image.name} · {n.image.width} × {n.image.height} px
                </p>
              )}
              {n.projectLink && (
                <p className="inspector-pin">
                  Subproject ·{' '}
                  <strong>
                    {n.projectLink.projectName} v{n.projectLink.versionNumber}
                  </strong>{' '}
                  · {n.projectLink.versionName}
                </p>
              )}
              {n.kind !== 'drawing' && (
                <label className="field">
                  {n.kind === 'note' ? 'Note' : 'Description'}
                  <textarea
                    rows={4}
                    value={n.body}
                    placeholder={
                      n.image
                        ? 'What should we notice in this image?'
                        : 'Responsibilities, constraints, and design decisions…'
                    }
                    maxLength={100000}
                    onChange={(ev) => patch({ body: ev.target.value })}
                  />
                </label>
              )}
              {n.kind === 'component' && (
                <>
                  <div className="field">
                    Symbol
                    <div className="glyphs">
                      {glyphs.map((g) => (
                        <button
                          key={g}
                          type="button"
                          title={glyphNames[g]}
                          aria-label={glyphNames[g]}
                          aria-pressed={g === n.glyph}
                          className={g === n.glyph ? 'on' : ''}
                          onClick={() => patch({ glyph: g })}
                        >
                          <Part glyph={g} color={n.color} size={32} />
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="inline fields">
                    <Select
                      label="Display"
                      value={n.style ?? 'tile'}
                      options={[
                        { id: 'tile', name: 'Card' },
                        { id: 'icon', name: 'Icon only' },
                        { id: 'compact', name: 'Compact' },
                      ]}
                      onChange={(value) =>
                        patch({
                          style: value as Block['style'],
                          height: value === 'icon' ? Math.max(120, n.height) : value === 'compact' ? 56 : 80,
                        })
                      }
                    />
                    <Select
                      label="Link to canvas"
                      value={n.linkedBoardId ?? ''}
                      options={[
                        { id: '', name: 'None' },
                        ...boards.filter((b) => b.id !== board.id).map((b) => ({ id: b.id, name: b.title })),
                      ]}
                      onChange={(value) => patch({ linkedBoardId: value || undefined })}
                    />
                  </div>
                </>
              )}
              {!n.image && (
                <div className="field">
                  Color
                  <Swatches value={n.color} onChange={(color) => patch({ color })} />
                </div>
              )}
            </>
          )}
          {e && (
            <>
              <label className="field">
                Connection label
                <input
                  data-focus
                  value={e.label}
                  maxLength={200}
                  placeholder="e.g. Read frames"
                  onChange={(ev) => wire({ label: ev.target.value })}
                />
              </label>
              <div className="inline fields">
                <Select
                  label="From"
                  value={e.from}
                  options={options}
                  onChange={(from) => wire({ from, fromSide: undefined, fromPart: undefined })}
                />
                <button
                  type="button"
                  aria-label="Reverse connection"
                  className="ib swap"
                  onClick={() =>
                    wire({
                      from: e.to,
                      to: e.from,
                      fromSide: e.toSide,
                      toSide: e.fromSide,
                      fromPart: e.toPart,
                      toPart: e.fromPart,
                    })
                  }
                >
                  <ArrowsLeftRightIcon />
                </button>
                <Select
                  label="To"
                  value={e.to}
                  options={options}
                  onChange={(to) => wire({ to, toSide: undefined, toPart: undefined })}
                />
              </div>
              <PartPicker
                end="From"
                block={source.blocks.find((b) => b.id === e.from)}
                path={e.fromPart}
                onChange={(fromPart) => wire({ fromPart })}
              />
              <PartPicker
                end="To"
                block={source.blocks.find((b) => b.id === e.to)}
                path={e.toPart}
                onChange={(toPart) => wire({ toPart })}
              />
              <div className="inline fields">
                <Select
                  label="Line"
                  value={e.path ?? 'elbow'}
                  options={[
                    { id: 'elbow', name: 'Elbow' },
                    { id: 'straight', name: 'Straight' },
                    { id: 'curve', name: 'Curve' },
                  ]}
                  onChange={(v) => wire({ path: v as Edge['path'] })}
                />
                <Select
                  label="Arrow"
                  value={e.arrow ?? 'end'}
                  options={[
                    { id: 'end', name: 'At end' },
                    { id: 'both', name: 'Both ends' },
                    { id: 'none', name: 'None' },
                  ]}
                  onChange={(v) => wire({ arrow: v as Edge['arrow'] })}
                />
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!e.dashed}
                  onChange={(ev) => wire({ dashed: ev.target.checked })}
                />
                Dashed line
              </label>
              <div className="field">
                Color
                <Swatches value={e.color ?? 'slate'} onChange={(color) => wire({ color })} />
              </div>
            </>
          )}
          {error && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
        </fieldset>
        <div className="modal-footer">
          {n?.linkedBoardId && !created && n.linkedBoardId === original?.linkedBoardId && (
            <button type="button" className="btn ghost" onClick={() => selectBoard(n.linkedBoardId!)}>
              <ArrowSquareOutIcon />
              Open canvas
            </button>
          )}
          <span className="fill" />
          <button type="button" className="btn ghost" onClick={cancel}>
            {readOnly ? 'Close' : 'Cancel'}
          </button>
          {!readOnly && (
            <button
              className="btn primary"
              disabled={(!!n && !n.title.trim()) || (!!e && e.from === e.to)}
              type="submit"
            >
              {newFlow ? 'Add flow' : created ? 'Add ' + name : 'Save changes'}
            </button>
          )}
        </div>
      </form>
    </Modal>
  )
}
