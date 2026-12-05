import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Project page: https://tenguu0.github.io/solana-paper-perps/
  base: '/solana-paper-perps/',
})
