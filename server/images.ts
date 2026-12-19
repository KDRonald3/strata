import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { crc32 } from 'node:zlib'
import { uniqueImages } from '../src/lib/image-references.ts'
import {
  imageAssetSchema,
  maxImageBytes,
  maxImageDimension,
  maxImagePixels,
  type ImageAsset,
} from '../src/lib/model.ts'
import { respond } from './encoding.ts'

const invalid = 'The image is damaged or unsupported. Paste a still PNG, JPEG or WebP image.'
const tooLarge = `Choose an image up to ${maxImageBytes / 1024 / 1024} MiB.`
const missing = 'The image is missing from this workspace. Paste it again or restore the original backup.'
const mismatch = 'The image details do not match the saved file. Paste it again.'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error(invalid)
}

function dimensions(width: number, height: number) {
  check(width > 0 && height > 0)
  if (width > maxImageDimension || height > maxImageDimension || width * height > maxImagePixels)
    throw new Error('This image is too large to open safely. Resize it and try again.')
  return { width, height }
}

// The browser applies EXIF orientation when drawing a phone photo. Read only
// the first directory's inline orientation tag, never nested metadata.
function rotated(exif: Buffer) {
  if (exif.toString('latin1', 0, 6) === 'Exif\0\0') exif = exif.subarray(6)
  if (exif.length < 10) return false
  const order = exif.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return false
  const read = (offset: number, size = 2) =>
    order === 'II' ? exif.readUIntLE(offset, size) : exif.readUIntBE(offset, size)
  const directory = read(4, 4)
  if (read(2) !== 42 || directory < 8 || directory + 2 > exif.length) return false
  const end = directory + 2 + read(directory) * 12
  if (end > exif.length) return false
  for (let i = directory + 2; i < end; i += 12) {
    if (read(i) !== 0x112 || read(i + 2) !== 3 || read(i + 4, 4) !== 1) continue
    const orientation = read(i + 8)
    return orientation >= 5 && orientation <= 8
  }
  return false
}

function displaySize(size: ReturnType<typeof dimensions>, swap: boolean) {
  return swap ? { width: size.height, height: size.width } : size
}

// Inspect the encoded container rather than decoding a potentially huge bitmap
// on the workspace host. Animated formats can exceed the single-frame limit.
function png(bytes: Buffer) {
  check(bytes.length >= 57 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
  const size = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  let payload = 0
  let ended = false
  let palette = false
  let swap = false
  for (let i = 8; i + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(i)
    const end = i + 8 + length
    check(end + 4 <= bytes.length)
    const type = bytes.toString('latin1', i + 4, i + 8)
    check(crc32(bytes.subarray(i + 4, end)) === bytes.readUInt32BE(end))
    if (i === 8) {
      check(type === 'IHDR' && length === 13)
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      }
      check(depths[bytes[25]]?.includes(bytes[24]) && !bytes[26] && !bytes[27] && bytes[28] <= 1)
    } else if (type === 'IDAT') {
      check(!ended && (bytes[25] !== 3 || palette))
      payload += length
    } else if (type === 'IEND') {
      check(!length && payload >= 8 && end + 4 === bytes.length)
      return displaySize(size, swap)
    } else if (type === 'PLTE') {
      check(!palette && !payload && length > 0 && length <= 768 && length % 3 === 0)
      palette = true
    } else {
      check(/^[a-z][a-zA-Z]{3}$/.test(type) && !['acTL', 'fcTL', 'fdAT'].includes(type))
      if (type === 'eXIf') swap ||= rotated(bytes.subarray(i + 8, end))
      if (payload) ended = true
    }
    i = end + 4
  }
  throw new Error(invalid)
}

function jpeg(bytes: Buffer) {
  check(bytes[0] === 0xff && bytes[1] === 0xd8)
  let frame: ReturnType<typeof dimensions> | undefined
  let scanned = false
  let swap = false
  let i = 2
  while (i < bytes.length) {
    check(bytes[i] === 0xff)
    while (bytes[i] === 0xff) i++
    const marker = bytes[i++]
    if (marker === 0xd9) {
      check(frame && scanned && i === bytes.length)
      return displaySize(frame, swap)
    }
    check(i + 2 <= bytes.length && marker >= 0xc0 && !(marker >= 0xd0 && marker <= 0xd8))
    const length = bytes.readUInt16BE(i)
    check(length >= 2 && i + length <= bytes.length)
    if (marker === 0xe1) swap ||= rotated(bytes.subarray(i + 2, i + length))
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      check(marker <= 0xc2 && !frame && length >= 11 && bytes[i + 2] === 8)
      check(length === 8 + 3 * bytes[i + 7])
      frame = dimensions(bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3))
    }
    i += length
    if (marker !== 0xda) continue
    check(frame && length >= 8 && length === 6 + 2 * bytes[i - length + 2])
    // Entropy-coded scans escape literal 0xff bytes and may use restart
    // markers. A progressive JPEG has more than one such scan.
    const start = i
    while (true) {
      i = bytes.indexOf(0xff, i)
      check(i >= 0 && i + 1 < bytes.length)
      const next = bytes[i + 1]
      if (next !== 0 && (next < 0xd0 || next > 0xd7)) break
      i += 2
    }
    check(i > start)
    scanned = true
  }
  throw new Error(invalid)
}

function webp(bytes: Buffer) {
  check(
    bytes.length >= 26 &&
      bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString('latin1', 8, 12) === 'WEBP',
  )
  let canvas: ReturnType<typeof dimensions> | undefined
  let frame: ReturnType<typeof dimensions> | undefined
  let swap = false
  let i = 12
  while (i + 8 <= bytes.length) {
    const type = bytes.toString('latin1', i, i + 4)
    const length = bytes.readUInt32LE(i + 4)
    i += 8
    check(i + length <= bytes.length)
    if (type === 'VP8X') {
      check(i === 20 && length === 10 && !(bytes[i] & 0xc3))
      canvas = dimensions(1 + bytes.readUIntLE(i + 4, 3), 1 + bytes.readUIntLE(i + 7, 3))
    } else if (type === 'VP8L') {
      check(!frame && length > 5 && bytes[i] === 0x2f)
      const bits = bytes.readUInt32LE(i + 1)
      check(bits >>> 29 === 0)
      frame = dimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff))
    } else if (type === 'VP8 ') {
      check(!frame && length > 10 && !(bytes[i] & 1) && bytes.readUIntBE(i + 3, 3) === 0x9d012a)
      check(bytes.readUIntLE(i, 3) >>> 5 <= length - 10)
      frame = dimensions(bytes.readUInt16LE(i + 6) & 0x3fff, bytes.readUInt16LE(i + 8) & 0x3fff)
    } else if (type === 'EXIF') swap ||= rotated(bytes.subarray(i, i + length))
    else check(type !== 'ANIM' && type !== 'ANMF')
    i += length + (length & 1)
  }
  check(
    i === bytes.length &&
      frame &&
      (!canvas || (canvas.width === frame.width && canvas.height === frame.height)),
  )
  return displaySize(frame, swap)
}

type Stored = Omit<ImageAsset, 'id' | 'name'>
function matches(image: ImageAsset, row: Stored) {
  if (
    row.width !== image.width ||
    row.height !== image.height ||
    row.sizeBytes !== image.sizeBytes ||
    row.mimeType !== image.mimeType
  )
    throw new Error(mismatch)
}

function checkedMime(type: string): ImageAsset['mimeType'] {
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/webp') return type
  throw new Error(invalid)
}

// Uploaded bytes live outside every JSON snapshot, including the SQLite
// board journal. A draft on another device or a browser Undo can still own a
// reference after the corresponding item disappears from today's design.
export class ImageStore {
  private readonly metadata
  private readonly load
  private readonly insert
  constructor(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS images (
      id TEXT PRIMARY KEY, mimeType TEXT NOT NULL, width INTEGER NOT NULL,
      height INTEGER NOT NULL, data BLOB NOT NULL
    )`)
    this.metadata = db.prepare(
      'SELECT mimeType,width,height,length(data) AS sizeBytes FROM images WHERE id=?',
    )
    this.load = db.prepare(
      'SELECT mimeType,width,height,length(data) AS sizeBytes,data FROM images WHERE id=?',
    )
    this.insert = db.prepare(
      'INSERT INTO images (id,mimeType,width,height,data) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
    )
  }

  put(bytes: Buffer, type: string, fileName: string): ImageAsset {
    if (bytes.length > maxImageBytes) throw new Error(tooLarge)
    const mimeType = checkedMime(type)
    const size = mimeType === 'image/png' ? png(bytes) : mimeType === 'image/jpeg' ? jpeg(bytes) : webp(bytes)
    const name = fileName.trim() || 'Pasted image.' + (type === 'image/jpeg' ? 'jpg' : type.slice(6))
    if (/[\\/\x00-\x1f\x7f]/.test(name) || name.length > 150 || name === '.' || name === '..')
      throw new Error('Choose an image with a simple filename.')
    const image = imageAssetSchema.parse({
      id: digest(bytes),
      name,
      mimeType,
      sizeBytes: bytes.length,
      ...size,
    })
    this.insert.run(image.id, mimeType, image.width, image.height, bytes)
    return image
  }

  private file(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) return
    const row = this.load.get(id) as (Stored & { data: Uint8Array }) | undefined
    if (!row) return
    const { data, ...metadata } = row
    return { ...metadata, bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength) }
  }

  get(id: string) {
    const row = this.file(id)
    if (row) return { bytes: row.bytes, mimeType: row.mimeType }
  }

  read(image: ImageAsset): Buffer {
    const row = this.file(image.id)
    if (!row) throw new Error(missing)
    matches(image, row)
    if (digest(row.bytes) !== image.id) throw new Error(mismatch)
    return row.bytes
  }

  // A single metadata lookup per distinct image, even when every historical
  // version uses the same screenshot. Canvas moves skip this entirely.
  validate(assets: Iterable<ImageAsset>) {
    for (const asset of uniqueImages(assets).values()) {
      const row = this.metadata.get(asset.id) as Stored | undefined
      if (!row) throw new Error(missing)
      matches(asset, row)
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.method === 'POST' && path === '/api/images') {
      if (req.headers['x-strata'] !== '1') return respond(res, { error: 'Open Strata locally.' }, 403)
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
        throw new Error('Unsupported image encoding.')
      const type = checkedMime(req.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '')
      const encoded = req.headers['x-strata-image-name']
      let name: string
      try {
        name = typeof encoded === 'string' ? decodeURIComponent(encoded) : ''
      } catch {
        throw new Error('Invalid image filename.')
      }
      const tooBig = () => {
        // The browser may abandon the rest of this upload as soon as it
        // sees 413. A subsequent request needs a fresh connection.
        res.setHeader('Connection', 'close')
        req.resume()
        respond(res, { error: tooLarge }, 413)
      }
      if (Number(req.headers['content-length']) > maxImageBytes) return tooBig()
      let size = 0
      const chunks: Buffer[] = []
      for await (const part of req.iterator({ destroyOnReturn: false })) {
        size += part.length
        if (size > maxImageBytes) return tooBig()
        chunks.push(part)
      }
      const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
      return respond(res, this.put(bytes, type, name))
    }
    const match = path.match(/^\/api\/images\/([a-f0-9]{64})$/)
    if (!match || (req.method !== 'GET' && req.method !== 'HEAD'))
      return respond(res, { error: 'Image not found.' }, 404)
    const tag = '"' + match[1] + '"'
    const cached = req.headers['if-none-match']
      ?.split(',')
      .some((v) => v.trim() === '*' || v.trim().replace(/^W\//, '') === tag)
    const row =
      req.method === 'HEAD' || cached
        ? (this.metadata.get(match[1]) as Stored | undefined)
        : this.file(match[1])
    if (!row) return respond(res, { error: 'Image not found.' }, 404)
    res.writeHead(cached ? 304 : 200, {
      'Content-Type': checkedMime(row.mimeType),
      'Content-Length': row.sizeBytes,
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, max-age=86400, immutable',
      ETag: tag,
    })
    res.end(!cached && 'bytes' in row ? row.bytes : undefined)
  }
}
