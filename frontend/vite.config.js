import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { rolldownOptions: { output: { codeSplitting: { groups: [
    { name: "supabase", test: /node_modules\/@supabase\//, priority: 1 },
    // App.jsx with everything it imports up front, as one file. Without this, the await in i18n/index.js makes the
    // bundler cut the start-up code into 14 small files, 4 kB more to download.
    { name: "app", test: /src\/App\.jsx$/ },
  ] } } } },
  resolve: { alias: { '@': path.resolve(import.meta.dirname, './src') } },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.js',
    // Vitest's own two defaults, plus the by-hand end-to-end check, which writes to a real project (PLAN-30).
    exclude: ['**/node_modules/**', '**/.git/**', 'e2e/**'],
    // Half the cores: each worker is a jsdom process, and 16 of them on a memory-tight machine failed to start in time (not a test-timing fix).
    maxWorkers: '50%',
  },
})
