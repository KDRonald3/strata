import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  CaretDownIcon,
  CaretRightIcon,
  CaretUpDownIcon,
  CheckIcon,
  CubeIcon,
  FileArrowUpIcon,
  FolderPlusIcon,
  FolderSimpleIcon,
  PlanetIcon,
  SlidersHorizontalIcon,
  TrashIcon,
  TreeStructureIcon,
} from '@phosphor-icons/react'
import { paint } from '../art/parts'
import type { Project } from '../lib/model'
import { projectPath, projectRows, projectTree, type ProjectRow } from '../lib/project-tree'
import { open, selectProject, selectSubproject, useApp } from '../state'
import { MenuList } from './ui'
import '../project-menu.css'

type Props = { p: Project; compact?: boolean }

export function ProjectMenu({ p, compact = false }: Props) {
  const [trigger, setTrigger] = useState<HTMLButtonElement>()
  const parent = useApp((s) => {
    const step = s.projectTrail.at(-1)
    if (step?.childId === p.id)
      return s.workspace.projects.find((project) => project.id === step.projectId)?.name
  })
  const caption = parent && 'Subproject of ' + parent
  const close = useCallback(() => {
    setTrigger(undefined)
    trigger?.focus({ preventScroll: true })
  }, [trigger])
  return (
    <>
      <button
        type="button"
        aria-label={compact ? 'Switch project · ' + p.name : undefined}
        aria-description={caption}
        aria-haspopup="menu"
        aria-expanded={!!trigger}
        title={caption ? 'Switch project · ' + caption : 'Switch project'}
        className={(compact ? 'crumb-project' : 'project-menu') + ' menu-trigger'}
        onClick={(e) => {
          e.stopPropagation()
          setTrigger(trigger ? undefined : e.currentTarget)
        }}
      >
        {compact ? (
          <>
            {caption && <TreeStructureIcon size={14} />}
            <span className="truncate">{p.name}</span>
          </>
        ) : (
          <>
            <span className="sr-only">Switch project · </span>
            <span
              className="project-icon"
              aria-hidden="true"
              style={{ color: paint[p.color].ink, background: paint[p.color].light }}
            >
              {p.sample ? <PlanetIcon size={20} weight="bold" /> : <span>{p.name[0].toUpperCase()}</span>}
            </span>
            <span className="fill truncate">
              {p.name}
              {caption && (
                <small aria-hidden="true" className="project-caption truncate">
                  {caption}
                </small>
              )}
            </span>
            <CaretUpDownIcon size={15} />
          </>
        )}
      </button>
      {trigger && <ProjectChoices p={p} trigger={trigger} close={close} />}
    </>
  )
}

function ProjectChoices({ p, trigger, close }: Props & { trigger: HTMLButtonElement; close: () => void }) {
  const box = useMemo(() => trigger.getBoundingClientRect(), [trigger])
  const projects = useApp((s) => s.workspace.projects)
  const trail = useApp((s) => s.projectTrail)
  const tree = useMemo(() => projectTree(projects), [projects])
  const [expandedUnder, setExpandedUnder] = useState(() => new Map<string, string | null>())
  const ref = useRef<HTMLDivElement>(null)
  const flat = tree.roots.length === projects.length
  const actions = [
    { label: 'New project', icon: FolderPlusIcon, onClick: () => open({ kind: 'createProject' }) },
    { label: 'Import project', icon: FileArrowUpIcon, onClick: () => open({ kind: 'import' }) },
    {
      label: 'Project settings',
      icon: SlidersHorizontalIcon,
      onClick: () => open({ kind: 'rename', type: 'project', id: p.id }),
    },
    {
      label: 'Delete project',
      icon: TrashIcon,
      danger: true,
      onClick: () => open({ kind: 'delete', type: 'project', id: p.id }),
    },
  ]

  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    menu.style.left = Math.max(8, Math.min(box.left, innerWidth - menu.offsetWidth - 8)) + 'px'
    const top = Math.max(8, Math.min(box.bottom + 6, innerHeight - 218))
    menu.style.top = top + 'px'
    menu.style.maxHeight = Math.min(540, innerHeight - top - 8) + 'px'
    menu.focus({ preventScroll: true })
    menu.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    const outside = (event: Event) => {
      if (!menu.contains(event.target as Node) && !trigger.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', close)
    }
  }, [box, flat, trigger, close])

  if (flat)
    return (
      <MenuList
        label="Switch project"
        box={box}
        close={close}
        items={[
          ...projects.map((item) => ({
            label: item.name,
            info: item.sample ? 'Example project' : undefined,
            icon: FolderSimpleIcon,
            selected: item.id === p.id,
            onClick: () => selectProject(item.id),
          })),
          null,
          ...actions,
        ]}
      />
    )

  const rows = projectRows(tree, p.id, trail, expandedUnder)
  function toggle(row: ProjectRow) {
    const next = new Map(expandedUnder)
    next.set(row.node.project.id, row.expanded ? null : (row.parent?.node.project.id ?? ''))
    setExpandedUnder(next)
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const key = event.key
    if (!['Escape', 'Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key))
      return
    event.preventDefault()
    event.stopPropagation()
    if (key === 'Escape' || key === 'Tab') return close()
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(.project-fold, :disabled)'),
    )
    const index = items.findIndex((item) => item === document.activeElement)
    const row = rows[index]
    if (key === 'ArrowRight' || key === 'ArrowLeft') {
      if (!row) return
      const right = key === 'ArrowRight'
      if (row.node.children.size && row.expanded !== right) toggle(row)
      else if (right && row.expanded) items[index + 1]?.focus()
      else if (!right && row.parent) items[rows.indexOf(row.parent)]?.focus()
      return
    }
    if (key === 'Home') items[0].focus()
    else if (key === 'End' || (key === 'ArrowUp' && index < 0)) items.at(-1)?.focus()
    else items[(index + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      aria-label="Switch project"
      className="menu project-switcher"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKey}
    >
      <div className="project-head" aria-hidden="true">
        <span>Working copies</span>
        <span title="Versions pinned by each parent’s working copy">Pinned</span>
      </div>
      <div className="project-tree" role="group" aria-label="Projects and subprojects">
        {rows.map((row) => {
          const { project, children, parents, duplicateName } = row.node
          const parent = row.parent?.node.project
          const nested = !!parent
          const shared = parents.size > 1
          const versions = [...(row.branch?.versions ?? [])].sort((a, b) => a - b).map((n) => 'v' + n)
          const pins = versions.join(', ')
          const description = [
            parent && 'Subproject of ' + parent.name,
            shared && 'Shared by ' + parents.size + ' projects',
            pins && 'Parent’s working copy pins ' + pins,
            project.sample && 'Example project',
            duplicateName && project.id,
          ]
            .filter(Boolean)
            .join(' · ')
          const Icon = nested ? CubeIcon : FolderSimpleIcon
          return (
            <div
              key={row.key}
              className={'project-row' + (nested ? ' nested' : '')}
              style={{ marginLeft: Math.min(row.depth, 4) * 18 }}
            >
              {children.size > 0 && (
                <button
                  role="menuitem"
                  tabIndex={-1}
                  className="project-fold"
                  aria-label={row.expanded ? 'Collapse subprojects' : 'Expand subprojects'}
                  aria-description={project.name}
                  aria-expanded={row.expanded}
                  title={(row.expanded ? 'Collapse ' : 'Expand ') + project.name}
                  onClick={(e) => {
                    const choice = e.currentTarget.nextElementSibling
                    if (choice instanceof HTMLButtonElement) choice.focus({ preventScroll: true })
                    toggle(row)
                  }}
                >
                  {row.expanded ? (
                    <CaretDownIcon size={12} weight="bold" />
                  ) : (
                    <CaretRightIcon size={12} weight="bold" />
                  )}
                </button>
              )}
              <button
                role="menuitem"
                className="project-choice"
                aria-description={description || undefined}
                aria-current={row.current ? 'page' : undefined}
                title={[project.name, description, 'Open working copy'].filter(Boolean).join(' · ')}
                onClick={() => {
                  close()
                  if (nested) selectSubproject(projectPath(row))
                  else selectProject(project.id)
                }}
              >
                <Icon size={17} color={paint[project.color].ink} weight="duotone" />
                <span className="fill truncate">
                  {project.name}
                  {project.sample && <small aria-hidden="true">Example project</small>}
                  {duplicateName && (
                    <small aria-hidden="true" className="project-code">
                      {project.id.slice(-6)}
                    </small>
                  )}
                </span>
                {row.current && <CheckIcon size={14} color="var(--accent)" weight="bold" />}
                {shared && (
                  <small aria-hidden="true" className="project-shared">
                    Shared
                  </small>
                )}
                {pins && (
                  <span aria-hidden="true" className="project-pins truncate">
                    {pins}
                  </span>
                )}
              </button>
            </div>
          )
        })}
      </div>
      <div className="rule" />
      {actions.map((action) => (
        <button
          key={action.label}
          role="menuitem"
          className={'danger' in action && action.danger ? 'danger' : ''}
          onClick={() => {
            close()
            action.onClick()
          }}
        >
          <action.icon size={16} />
          {action.label}
        </button>
      ))}
    </div>,
    document.body,
  )
}
