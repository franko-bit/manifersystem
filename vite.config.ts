import { loadEnv, defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import maniferApi from './api/manifer'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('FIREBASE_') && !process.env[key]) {
      process.env[key] = value
    }
  }

  return {
    plugins: [
      react(),
      {
        name: 'manifer-api',
        configureServer(server) {
          server.middlewares.use('/api/manifer', (request, response, next) => {
            void maniferApi(request, response).catch(next)
          })
        },
        configurePreviewServer(server) {
          server.middlewares.use('/api/manifer', (request, response, next) => {
            void maniferApi(request, response).catch(next)
          })
        },
      },
    ],
  }
})
