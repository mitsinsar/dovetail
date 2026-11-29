import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './', // relative asset paths so the build runs from any folder or host
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(version) }, // shown in the header badge
  worker: { format: 'es' },
  optimizeDeps: {
    exclude: ['manifold-3d'], // keep the wasm loader untouched
    include: ['occt-import-js'], // CommonJS, loaded lazily from the worker for STEP files
  },
  build: { target: 'es2022' },
});
