import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development the game server (npm run dev:server in the repo root) runs on :3000.
export default defineConfig({
  plugins: [react()],
  // The verifier imports the server's fairness and game modules from ../src, so it replays with the same code.
  build: { rollupOptions: { input: { main: 'index.html', verify: 'verify.html' } } },
  server: { fs: { allow: ['..'] }, proxy: { '/api': 'http://localhost:3000' } },
})
