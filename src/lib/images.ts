import { ApiError } from './api'
import { imageAssetSchema, maxImageBytes, maxPromptImages, type ImageAsset } from './model'

export { linkedImageError } from './model'

const formats = ['image/png', 'image/jpeg', 'image/webp']
const extensions: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

function fileType(file: File) {
  return file.type.toLowerCase() || extensions[file.name.split('.').at(-1)?.toLowerCase() ?? ''] || ''
}

export function imageURL(image: ImageAsset) {
  if (!/^[a-f0-9]{64}$/.test(image.id)) throw new Error('Invalid image reference.')
  return '/api/images/' + image.id
}

export function imageTitle(image: ImageAsset) {
  return image.name.replace(/\.(png|jpe?g|webp)$/i, '').trim() || 'Pasted image'
}

// Clipboard screenshots may also carry HTML and a source URL. Take only
// actual local files, once, and never fetch the URL from pasted markup.
export function imageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const files = Array.from(transfer.files)
  if (!files.length)
    for (const item of Array.from(transfer.items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) files.push(file)
    }
  return files.filter((file) => fileType(file).startsWith('image/'))
}

export function chooseImages(): Promise<File[]> {
  return new Promise((resolve) => {
    const picker = document.createElement('input')
    picker.type = 'file'
    picker.accept = formats.join(',')
    picker.multiple = true
    picker.onchange = () => resolve(Array.from(picker.files ?? []))
    picker.oncancel = () => resolve([])
    picker.click()
  })
}

function validateFile(file: File) {
  const type = fileType(file)
  if (!formats.includes(type)) throw new Error('Choose a still PNG, JPEG or WebP image.')
  if (!file.size) throw new Error('This image is empty. Try pasting it again.')
  if (file.size > maxImageBytes) throw new Error('Choose an image up to 10 MiB.')
  return type
}

export async function uploadImage(file: File): Promise<ImageAsset> {
  const type = validateFile(file)
  const name = file.name
    .replace(/[\/\\\x00-\x1f\x7f]/g, '-')
    .trim()
    .slice(0, 150)
    .replace(/[\uD800-\uDFFF]/gu, '-')
  const response = await fetch('/api/images', {
    method: 'POST',
    headers: {
      'X-Strata': '1',
      'Content-Type': type,
      'X-Strata-Image-Name': encodeURIComponent(name),
    },
    body: file,
    redirect: 'error',
  })
  if (!response.headers.get('content-type')?.includes('application/json'))
    throw new Error('Could not save the image. Check the Strata connection and try again.')
  const result = await response.json()
  if (!response.ok) throw new ApiError(result.error || 'The image could not be saved.', response.status)
  return imageAssetSchema.parse(result)
}

export function checkImageCount(count: number) {
  if (count > maxPromptImages) throw new Error('Choose up to ' + maxPromptImages + ' images at a time.')
}

export async function uploadImages(files: File[]): Promise<ImageAsset[]> {
  checkImageCount(files.length)
  files.forEach(validateFile)
  const images = []
  // Keep peak memory on the workspace host to one file per paste. The
  // server checks dimensions before we ask the browser to decode pixels.
  for (const file of files) {
    const image = await uploadImage(file)
    const url = URL.createObjectURL(file)
    try {
      const preview = new Image()
      preview.src = url
      await preview.decode()
    } catch {
      throw new Error('This image could not be opened. Try pasting a different copy.')
    } finally {
      URL.revokeObjectURL(url)
    }
    images.push(image)
  }
  return images
}
