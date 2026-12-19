import type { Activity, Job } from './model.ts'

// Text appends and activity slots are stable only while a run is active.
// The initial event, sync on reconnect, and final answer are full snapshots.
export type JobProgress = {
  type: 'progress'
  id: string
  offset: number
  text: string
  changes?: [number, Activity][]
}

export function applyJobProgress(job: Job | undefined, update: JobProgress): Job | undefined {
  // A reconnect can see part of a batch before it is published. Replace
  // that exact overlap once. A missing prefix needs a fresh sync instead.
  if (
    !job ||
    job.id !== update.id ||
    job.state !== 'running' ||
    !Number.isSafeInteger(update.offset) ||
    update.offset < 0 ||
    update.offset > job.text.length ||
    typeof update.text !== 'string' ||
    !update.text.startsWith(job.text.slice(update.offset))
  )
    return
  let activities = job.activities
  if (update.changes) {
    activities = activities.slice()
    for (const [index, activity] of update.changes) {
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index > activities.length ||
        !activity ||
        (index < activities.length && activities[index].id !== activity.id)
      )
        return
      activities[index] = activity
    }
  }
  return { ...job, text: job.text.slice(0, update.offset) + update.text, activities }
}
