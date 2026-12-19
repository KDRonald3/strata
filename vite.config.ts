import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { iconWeights } from './scripts/icon-weights.ts'

// Start the workspace POST and font download as soon as the HTML arrives.
// The editor imports the same module URL, so the browser reuses its request.
const earlyWorkspace: Plugin = {
  name: 'strata-early-workspace',
  apply: 'build',
  transformIndexHtml(_, { bundle, path }) {
    if (path === '/snapshot.html') return
    const outputs = Object.values(bundle ?? {})
    const startup = outputs.find((item) => item.type === 'chunk' && item.name === 'startup')
    const font = outputs.find((item) => /\/geist-latin-wght-normal-.*\.woff2$/.test(item.fileName))
    if (!startup || !font) return
    return [
      {
        tag: 'script',
        attrs: { type: 'module', async: true, crossorigin: true, src: '/' + startup.fileName },
        injectTo: 'head-prepend',
      },
      {
        tag: 'link',
        attrs: {
          rel: 'preload',
          as: 'font',
          type: 'font/woff2',
          crossorigin: true,
          href: '/' + font.fileName,
        },
        injectTo: 'head-prepend',
      },
    ]
  },
}

export default defineConfig({
  plugins: [react(), earlyWorkspace, iconWeights()],
  build: {
    target: 'es2022',
    rolldownOptions: {
      input: ['index.html', 'snapshot.html'],
      output: {
        codeSplitting: {
          // Cache the stable, shared dependencies separately from workspace edits.
          groups: [
            { name: 'startup', test: /\/src\/lib\/(startup|api)\.ts$/ },
            { name: 'react', test: /node_modules\/(react|react-dom|scheduler)\// },
            { name: 'icons', test: /node_modules\/@phosphor-icons\// },
            { name: 'markdown', test: /node_modules\/(react-markdown|remark-gfm)\// },
            { name: 'schema', test: /node_modules\/zod\// },
          ],
        },
      },
    },
  },
})
