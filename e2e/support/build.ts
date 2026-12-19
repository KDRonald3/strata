import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Test the same static server and CSP as npm start. A private output directory
// avoids changing a running Strata installation or serving a stale local build.
export default async function prepareAssets() {
  const dist = await mkdtemp(join(tmpdir(), 'strata-browser-assets-'))
  const cleanup = () => rm(dist, { recursive: true, force: true })
  try {
    await build({
      root: fileURLToPath(new URL('../../', import.meta.url)),
      logLevel: 'error',
      build: { outDir: dist, emptyOutDir: true },
    })
    process.env.STRATA_E2E_DIST_DIR = dist
    return cleanup
  } catch (error) {
    await cleanup()
    throw error
  }
}
