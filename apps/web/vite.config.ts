import { PLATFORM_IDS, PLATFORMS } from '@bridge/shared/platform'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// `bun run dev:worker` in apps/worker.
const WORKER = 'http://localhost:8787'

// The Worker only accepts mutations whose Origin is its own APP_ORIGIN.
const toWorker = { target: WORKER, headers: { origin: WORKER } }

// The mode picks the platform (`vite build --mode whatsapp`); unit tests run as WhatsApp.
export default defineConfig(({ mode }) => {
  const platform = PLATFORM_IDS.find((id) => id === (mode === 'test' ? 'whatsapp' : mode))
  if (!platform) throw new Error(`Run Vite with --mode set to one of: ${PLATFORM_IDS.join(', ')}`)
  const { appName, name } = PLATFORMS[platform]
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'platform-html',
        transformIndexHtml: (html) =>
          html
            .replaceAll('%PLATFORM%', platform)
            .replaceAll('%PLATFORM_NAME%', name)
            .replaceAll('%APP_NAME%', appName),
      },
    ],
    define: { __PLATFORM__: JSON.stringify(platform) },
    build: { outDir: `dist/${platform}` },
    server: {
      proxy: { '/api': toWorker, '/mcp': toWorker, '/__dev': toWorker },
    },
    test: {
      include: ['src/**/*.test.{ts,tsx}'],
    },
  }
})
