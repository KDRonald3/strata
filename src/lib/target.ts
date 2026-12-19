import type { T3Target } from './remote.ts'

// Labels can be renamed in T3. The IDs, checkout choice and permissions
// are the parts of the destination that affect how and where work runs.
export function sameTarget(a: T3Target, b: T3Target) {
  return (
    a.environmentId === b.environmentId &&
    a.projectId === b.projectId &&
    a.instanceId === b.instanceId &&
    a.model === b.model &&
    a.runtimeMode === b.runtimeMode &&
    !!a.worktree === !!b.worktree
  )
}
