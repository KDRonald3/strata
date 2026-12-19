import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { modelDirectory, modelFiles, modelRevision, sha256 } from '../server/semantic.ts'

const dir = modelDirectory()
const base = 'https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/' + modelRevision + '/'

// This setup command is the only place the embedding engine uses a network connection.
async function install(file, digest) {
  const destination = join(dir, file)
  const existing = await readFile(destination).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing && sha256(existing) === digest) return

  console.log('Downloading ' + file)
  const response = await fetch(base + (file.endsWith('.onnx') ? 'onnx/' : '') + file, {
    signal: AbortSignal.timeout(180_000),
  })
  if (!response.ok) throw new Error('Could not download ' + file + ' (HTTP ' + response.status + ')')
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (sha256(bytes) !== digest) throw new Error('Checksum mismatch for ' + file)

  const tmp = destination + '.' + crypto.randomUUID() + '.tmp'
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' })
    await rename(tmp, destination)
  } finally {
    await rm(tmp, { force: true })
  }
}

await mkdir(dir, { recursive: true, mode: 0o700 })
for (const [file, digest] of Object.entries(modelFiles)) await install(file, digest)
console.log('Verified BGE Small v1.5 (MIT) in ' + dir)
