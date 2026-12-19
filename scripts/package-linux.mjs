import { build as bundle } from 'esbuild'
import { build as frontend } from 'vite'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, gzipSync, constants } from 'node:zlib'
import { modelDirectory, modelFiles, sha256 } from '../server/semantic.ts'

if (process.platform !== 'linux' || process.arch !== 'x64')
  throw new Error('Build this release on x86-64 Linux.')
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
process.umask(0o077)
await mkdir('.local', { recursive: true })
const work = await mkdtemp('.local/strata-package-')
const root = join(work, 'package')
const archive = '.local/strata-linux-x64.tar.gz'

async function copy(file, destination = file) {
  await cp(file, join(root, destination), { recursive: true })
}

async function packageApp() {
  for (const [file, checksum] of Object.entries(modelFiles)) {
    const path = join(modelDirectory(), file)
    if (sha256(await readFile(path)) !== checksum)
      throw new Error('Run npm run search:prepare to verify ' + file)
    await copy(path, join('model', file))
  }

  // Use private build output even when another installation is serving ./dist.
  await frontend({
    build: { outDir: join(root, 'dist'), license: true },
    logLevel: 'warn',
  })
  // The laptop serves immutable files directly. Pay the compression cost
  // once on the build machine, including when offline or socket-activated.
  const dist = join(root, 'dist')
  for (const name of await readdir(dist, { recursive: true })) {
    if (!/\.(js|css|html|svg|vtt|json)$/.test(name)) continue
    const path = join(dist, name)
    const bytes = await readFile(path)
    const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
    const gz = gzipSync(bytes, { level: 9 })
    if (br.length < bytes.length) await writeFile(path + '.br', br)
    if (gz.length < bytes.length) await writeFile(path + '.gz', gz)
  }
  await bundle({
    entryPoints: ['server/index.ts', 'server/semantic-worker.ts'],
    platform: 'node',
    target: 'node24',
    format: 'esm',
    bundle: true,
    minify: true,
    external: ['onnxruntime-node', 'playwright-core', 'vite'],
    outdir: join(root, 'server'),
    outExtension: { '.js': '.mjs' },
    legalComments: 'inline',
  })

  // Loaded only on a canvas_snapshot call. The headless browser runs
  // from the host’s installation, outside each immutable release.
  await copy('node_modules/playwright-core')

  // ONNX dynamically loads the native CPU binding beside its CommonJS code.
  for (const name of ['onnxruntime-common', 'onnxruntime-node']) {
    const folder = join('node_modules', name)
    await copy(join(folder, 'package.json'))
    const dist = join(folder, name === 'onnxruntime-common' ? 'dist/cjs' : 'dist')
    for (const file of await readdir(dist))
      if (file.endsWith('.js') || file === 'package.json') await copy(join(dist, file))
  }
  // A development machine can also have large, optional CUDA libraries here.
  const native = 'node_modules/onnxruntime-node/bin/napi-v6/linux/x64'
  for (const file of ['libonnxruntime.so.1', 'onnxruntime_binding.node']) await copy(join(native, file))
  await copy('scripts/linux/licenses', 'licenses')
  await copy('LICENSE', 'licenses/strata-LICENSE')
  for (const dependency of ['@huggingface/tokenizers', '@fontsource-variable/geist-mono', 'zod', 'immer'])
    await copy(
      join('node_modules', dependency, 'LICENSE'),
      join('licenses', dependency.replace('/', '-') + '-LICENSE'),
    )
  await rename(join(root, 'dist/.vite/license.md'), join(root, 'licenses/frontend.md'))
  await copy('scripts/open.sh')
  await copy('scripts/strata-reader.mjs')
  for (const name of ['strata.service', 'strata.socket', 'tailscale.sh'])
    await copy('scripts/linux/' + name, 'scripts/' + name)
  await copy('scripts/linux/install.sh', 'install.sh')
  execFileSync('rsvg-convert', ['public/desktop.svg', '-o', join(root, 'strata.png')])

  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort()
  const hashes = []
  for (const file of files) hashes.push(sha256(await readFile(join(root, file))) + '  ' + file)
  await writeFile(join(root, 'SHA256SUMS'), hashes.join('\n') + '\n')
  const temp = join(work, 'strata.tar.gz')
  execFileSync('tar', [
    '--sort=name',
    '--mtime=@0',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--mode=u+rwX,go-rwx',
    '-czf',
    temp,
    '-C',
    root,
    '.',
  ])
  await rename(temp, archive)
  console.log(execFileSync('sha256sum', [archive], { encoding: 'utf8' }).trim())
}

try {
  await packageApp()
} finally {
  await rm(work, { recursive: true, force: true })
}
