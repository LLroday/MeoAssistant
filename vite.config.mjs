import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const backendPort = Number(process.env.MEO_BACKEND_PORT || process.env.MEO_ASSISTANT_PORT || 8737);

export default defineConfig({
  root: path.join(rootDir, 'src/ui'),
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api/': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
      },
      '/media/': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
      },
      '/ws': {
        target: `ws://127.0.0.1:${backendPort}`,
        ws: true,
      },
    },
  },
  build: {
    outDir: path.join(rootDir, 'dist/ui'),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('@xyflow/react') || id.includes('d3-')) return 'vendor-xyflow';
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('react-dom') || id.includes('react')) return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
});
