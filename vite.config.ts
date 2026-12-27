import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const icons = /[\\/]lucide-react[\\/]/
export default defineConfig({
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 700,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'icons', test: icons, minShareCount: 2 }],
        },
      },
    },
  },
})
