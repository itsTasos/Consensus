import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./packages/dashboard/', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('./dist/dashboard/', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: { output: { manualChunks: { graph: ['cytoscape'] } } },
  },
  server: { proxy: { '/api': { target: 'http://127.0.0.1:7319', ws: true, changeOrigin: true } } },
});
