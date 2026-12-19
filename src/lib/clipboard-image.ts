import type { ImageAsset } from './model'
import { imageURL } from './images'

// Browsers support PNG on the system clipboard, including when the original
// pasted file was a JPEG or WebP. Conversion is only necessary on explicit copy.
export async function clipboardPNG(image: ImageAsset) {
  const response = await fetch(imageURL(image))
  if (!response.ok) throw new Error('The image could not be loaded.')
  const blob = await response.blob()
  if (image.mimeType === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Cannot prepare this image for the clipboard.')
    context.drawImage(bitmap, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((png) =>
        png ? resolve(png) : reject(new Error('Could not convert this image to PNG.')),
      ),
    )
  } finally {
    bitmap.close()
  }
}
