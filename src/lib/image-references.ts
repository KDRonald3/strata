import type { Citation, Design, ImageAsset, Project } from './model.ts'

// The composer shows general attachments first, followed by each reply's
// own images. Use the same order in the native T3 upload and proposal tools.
type Attached = { images?: ImageAsset[]; citations?: Citation[] }
export function promptImages({ images, citations }: Attached) {
  if (!citations?.some((c) => c.images?.length)) return images ?? []
  return [...(images ?? []), ...citations.flatMap((c) => c.images ?? [])]
}
export function imageCount({ images, citations }: Attached) {
  return (images?.length ?? 0) + (citations?.reduce((sum, c) => sum + (c.images?.length ?? 0), 0) ?? 0)
}

// A file can be pasted under different names in different places.
export function sameImage(a: ImageAsset, b: ImageAsset): boolean {
  return (
    a.id === b.id &&
    a.mimeType === b.mimeType &&
    a.sizeBytes === b.sizeBytes &&
    a.width === b.width &&
    a.height === b.height
  )
}

export function* designImages(boards: Design): Generator<ImageAsset> {
  for (const board of boards) for (const block of board.blocks) if (block.image) yield block.image
}

// Yield every use, including duplicate IDs. A stale proposal or an old
// snapshot can be the last remaining reference to a file.
export function* projectImages(project: Project): Generator<ImageAsset> {
  yield* designImages(project.boards)
  for (const version of project.versions) yield* designImages(version.boards)
  for (const thread of project.threads)
    for (const message of thread.messages) {
      if (message.images) yield* message.images
      for (const citation of message.citations ?? []) if (citation.images) yield* citation.images
      for (const change of message.proposal?.changes ?? []) {
        if (change.kind !== 'block') continue
        if (change.before?.image) yield change.before.image
        if (change.after?.image) yield change.after.image
      }
    }
}

export function* archiveImages(projects: Project[]): Generator<ImageAsset> {
  for (const project of projects) yield* projectImages(project)
}

export function uniqueImages(references: Iterable<ImageAsset>): Map<string, ImageAsset> {
  const images = new Map<string, ImageAsset>()
  for (const image of references) {
    const previous = images.get(image.id)
    if (!previous) images.set(image.id, image)
    else if (!sameImage(previous, image)) throw new Error(`Conflicting image details for “${image.name}”.`)
  }
  return images
}
