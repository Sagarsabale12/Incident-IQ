import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { defineConfig } from 'vite'
import { getEnvFile } from './server/env.js'

export default defineConfig(() => {
  const path = getEnvFile()
  const settings = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {}
  const port = process.env.PORT || settings.PORT || '3001'
  return {
    esbuild: { jsx: 'automatic' },
    build: {
      rollupOptions: { output: { manualChunks: { markdown: ['react-markdown'] } } },
    },
    server: {
      proxy: {
        // Preserve the browser-facing host for Express's origin check.
        '/api': { target: `http://127.0.0.1:${port}`, changeOrigin: false },
      },
    },
  }
})
