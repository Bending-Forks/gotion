import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// In development the client calls the same origin, as it does behind the Ingress, and Vite forwards the API to the gateway, the
// WebSocket of the session of a page included
const proxy = { '/v1': { target: process.env.GOTION_GATEWAY ?? 'http://localhost:8080', ws: true } }

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { proxy },
  test: { unstubGlobals: true },
})
