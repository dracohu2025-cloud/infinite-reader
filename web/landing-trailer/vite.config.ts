import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// Trailer-style landing page: full-bleed real product frames, no 3D scene of its own.
// Standalone entry; it never touches web/src/ui/Landing.tsx and is not part of the app build.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/landing-trailer/',
  build: {
    manifest: true,
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: { input: fileURLToPath(new URL('./src/main.ts', import.meta.url)) },
  },
})
