import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

const DEFAULT_API = 'http://127.0.0.1:8787'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const target = env.API_PROXY || DEFAULT_API
  return {
    plugins: [react(), splitMessages(env.VITE_BACKEND === 'local')],
    worker: { plugins: () => [splitMessages(false)] },
    experimental: {
      renderBuiltUrl(filename, { hostType }) {
        if (hostType === 'js') {
          return {
            runtime: `(globalThis.__IR_APP_CONFIG__?.assetBase ? globalThis.__IR_APP_CONFIG__.assetBase + '/' + ${JSON.stringify(filename)} : '/' + ${JSON.stringify(filename)})`,
          }
        }
        if (hostType === 'css') {
          return { relative: true }
        }
        return { relative: false }
      },
    },
    build: { manifest: true, rolldownOptions: { input: {
      main: fileURLToPath(new URL('./index.html', import.meta.url)),
      licenses: fileURLToPath(new URL('./fonts/licenses.html', import.meta.url)),
    } } },
    server: {
      // `/api` is proxied so the cookie session stays same-origin. The Worker rejects cross-origin writes
      // (403 bad_origin), so the Origin header is rewritten to the target's.
      proxy: {
        '/api': {
          target,
          changeOrigin: true,
          configure: (proxy) => {
            proxy.on('proxyReq', (req) => {
              if (req.getHeader('origin')) req.setHeader('origin', new URL(target).origin)
            })
          },
        },
      },
    },
  }
})

// Only the local reader shell needs the menu labels. Load the rest of the
// Legado catalog with its panel. Page and index workers use neither.
function splitMessages(localReader: boolean) {
  return {
    name: 'split-local-messages',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!/\/shared\/messages\.json(?:\?legado)?$/.test(id)) return
      const lazy = id.endsWith('?legado')
      const messages = JSON.parse(code)
      for (const key of Object.keys(messages)) {
        const local = key.startsWith('legado.')
        const deferred = local && !['legado.extensions', 'legado.enable', 'legado.shelf'].includes(key)
        if (deferred !== lazy || (local && !localReader)) delete messages[key]
      }
      return lazy ? 'export default ' + JSON.stringify(messages) : JSON.stringify(messages)
    },
  }
}
