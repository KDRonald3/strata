import { archiveImages, designImages, sameImage, uniqueImages } from './image-references.ts'
import { imageURL, uploadImage } from './images.ts'
import { imageAssetSchema, type Board, type ImageAsset, type Project, type Workspace } from './model.ts'
import { backup, backupDependencies, toCanvas, toMarkdown, type EmbeddedImages } from './portable.ts'

// Embedded files are stored separately after import. Keep a ceiling on the
// JSON being parsed in the browser, independent of the workspace save limit.
export function assertArchiveSize(bytes: number) {
  if (bytes > 256 * 1024 * 1024) throw new Error('The maximum file size with embedded images is 256 MiB.')
}

function encode(bytes: Uint8Array) {
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64() as string
  // A multiple of three keeps padding confined to the final chunk.
  const chunk = 24 * 1024
  let data = ''
  for (let i = 0; i < bytes.length; i += chunk)
    data += btoa(String.fromCharCode(...bytes.subarray(i, i + chunk)))
  return data
}

function decode(data: string): Uint8Array<ArrayBuffer> {
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function')
    return Uint8Array.fromBase64(data)
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function verify(image: ImageAsset, bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const id = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
  if (image.sizeBytes !== bytes.length || image.id !== id)
    throw new Error(`The image “${image.name}” is damaged or incomplete.`)
}

export async function embedImages(references: Iterable<ImageAsset>): Promise<EmbeddedImages> {
  const images = uniqueImages(references)
  let size = 0
  for (const image of images.values()) {
    imageAssetSchema.parse(image)
    size += Math.ceil(image.sizeBytes / 3) * 4
  }
  assertArchiveSize(size)
  const embedded: EmbeddedImages = {}
  // Read one file at a time so a long history doesn't start hundreds of
  // concurrent multi-megabyte requests on the workspace host.
  for (const image of images.values()) {
    const response = await fetch(imageURL(image), { redirect: 'error' })
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== image.mimeType)
      throw new Error(`Could not load “${image.name}” for export. Reconnect to Strata and try again.`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    await verify(image, bytes)
    embedded[image.id] = encode(bytes)
  }
  return embedded
}

export async function restoreImages(images: ReadonlyMap<ImageAsset, string>) {
  // Verify the entire archive before writing anything to the host. Decode
  // again at upload time to avoid keeping a second copy of every image.
  for (const [image, data] of images) {
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = decode(data)
    } catch {
      throw new Error(`Invalid image data for “${image.name}”.`)
    }
    await verify(image, bytes)
  }
  for (const [image, data] of images) {
    const uploaded = await uploadImage(new File([decode(data)], image.name, { type: image.mimeType }))
    if (!sameImage(uploaded, image)) throw new Error(`Incorrect image details for “${image.name}”.`)
  }
}

function archiveFile(text: string) {
  const file = new Blob([text], { type: 'application/json' })
  assertArchiveSize(file.size)
  return file
}

export async function projectFile(project: Project, workspace?: Workspace) {
  const projects = [project, ...backupDependencies(project, workspace)]
  return archiveFile(backup(project, workspace, await embedImages(archiveImages(projects))))
}

export async function canvasFile(board: Board) {
  return archiveFile(toCanvas(board, await embedImages(designImages([board]))))
}

export async function markdownFile(project: Project) {
  const text = toMarkdown(project, await embedImages(designImages(project.boards)))
  return new Blob([text], { type: 'text/markdown' })
}
