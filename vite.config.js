import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { playlistApiPlugin } from './server/playlistPlugin.js'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), playlistApiPlugin()],
})
