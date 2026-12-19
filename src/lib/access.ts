import { accessSchema, type Access, type T3Target } from './remote'

export const levels: Record<Access, { name: string; note: string }> = {
  'read-only': {
    name: 'Read only',
    note: 'Browse projects and import conversations. Starting an agent requires more access.',
  },
  'approval-required': {
    name: 'Supervised',
    note: 'T3 asks before the agent edits files or runs commands that need approval.',
  },
  'auto-accept-edits': {
    name: 'Accept edits',
    note: 'File changes can run without review. T3 still checks commands.',
  },
  auto: {
    name: 'Auto',
    note: 'T3 reviews commands and file changes automatically and can ask you for decisions.',
  },
  'full-access': {
    name: 'Full access',
    note: 'Agents can run commands and write files without asking. This also grants T3 settings and source control permissions.',
  },
}
export function label(value?: string) {
  const access = accessSchema.safeParse(value)
  return access.success ? levels[access.data].name : 'Unknown permissions'
}

export function targetDescription(target: T3Target) {
  return [
    target.environmentLabel,
    target.projectTitle ?? 'Scratch folder',
    target.model,
    label(target.runtimeMode),
    ...(target.worktree ? ['Separate worktree'] : []),
  ].join(' · ')
}
