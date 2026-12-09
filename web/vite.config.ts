import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development the game server (npm run dev:server in the repo root) runs on :3000.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://localhost:3000' } },
})
