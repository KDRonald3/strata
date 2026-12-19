import { createHash } from 'node:crypto'
import { on } from 'node:events'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { Tokenizer } from '@huggingface/tokenizers'
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { semanticQuery } from '../src/lib/search.ts'
import { dimensions, modelFiles, sha256, type EmbedRequest, type EmbedResponse } from './semantic.ts'

const folder = parentPort ? workerData : process.argv[2]
function load(file: keyof typeof modelFiles) {
  const bytes = readFileSync(join(folder, file))
  if (sha256(bytes) !== modelFiles[file]) throw new Error('Search model checksum mismatch')
  return bytes
}

const tokenizer = new Tokenizer(
  JSON.parse(load('tokenizer.json').toString()),
  JSON.parse(load('tokenizer_config.json').toString()),
)
const options: InferenceSession.SessionOptions = {
  executionProviders: ['cpu'],
  // The on-demand laptop process has no auxiliary ONNX thread spinning
  // between inferences, and need not keep the largest batch's arena alive.
  intraOpNumThreads: parentPort ? 2 : 1,
  interOpNumThreads: 1,
  enableCpuMemArena: !!parentPort,
}

async function openSession() {
  const file = 'model_quantized.onnx'
  if (parentPort || process.platform !== 'linux' || !existsSync('/proc/self/fd'))
    return InferenceSession.create(load(file), options)

  // Avoid holding a second 33 MiB copy of the model in the laptop process.
  // Keep the file open so an atomic cache update cannot swap the verified
  // model between the checksum and ONNX opening it.
  const fd = openSync(join(folder, file), 'r')
  try {
    const chunk = Buffer.allocUnsafe(256 * 1024)
    const hash = createHash('sha256')
    let n
    while ((n = readSync(fd, chunk))) hash.update(chunk.subarray(0, n))
    if (hash.digest('hex') !== modelFiles[file]) throw new Error('Search model checksum mismatch')
    return await InferenceSession.create('/proc/self/fd/' + fd, options)
  } finally {
    closeSync(fd)
  }
}
const session = await openSession()

async function encode(texts: string[], query: boolean) {
  const tokens = texts.map((text) => {
    const content = query
      ? 'Represent this sentence for searching relevant passages: ' + text
      : semanticQuery(text.slice(0, 2048))
    const { ids } = tokenizer.encode(content)
    return ids.length > 512 ? [...ids.slice(0, 511), ids.at(-1)!] : ids
  })
  const length = Math.max(...tokens.map((row) => row.length))
  const shape = [tokens.length, length]
  const input = new BigInt64Array(tokens.length * length)
  const mask = new BigInt64Array(input.length)
  tokens.forEach((row, i) => {
    input.set(row.map(BigInt), i * length)
    mask.fill(1n, i * length, i * length + row.length)
  })
  const { last_hidden_state: output } = await session.run({
    input_ids: new Tensor('int64', input, shape),
    attention_mask: new Tensor('int64', mask, shape),
    token_type_ids: new Tensor('int64', new BigInt64Array(input.length), shape),
  })
  // BGE v1.5 uses the normalized [CLS] embedding (first token) per passage.
  const data = output.data as Float32Array
  const vectors = texts.map((_, i) => {
    const offset = i * length * dimensions
    const vector = data.slice(offset, offset + dimensions)
    const norm = Math.hypot(...vector)
    for (let j = 0; j < dimensions; j++) vector[j] /= norm
    return vector
  })
  output.dispose()
  return vectors
}

function reply(result: EmbedResponse) {
  if (parentPort) parentPort.postMessage(result)
  else if (process.connected) process.send!(result)
}

try {
  if (parentPort || process.connected) {
    const requests = parentPort
      ? on(parentPort, 'message')
      : on(process, 'message', { close: ['disconnect'] })
    reply({ id: 0, vectors: [] })
    for await (const [request] of requests) {
      if (request === null || (!parentPort && !process.connected)) break
      const { id, texts, query } = request as EmbedRequest
      const vectors = await encode(texts, query)
      reply({ id, vectors })
    }
  }
} finally {
  await session.release()
  parentPort?.close()
}
