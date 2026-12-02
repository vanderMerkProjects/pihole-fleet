import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
  },
  server: {
    port: Number(process.env.VITE_PORT ?? 5173),
    proxy: {
      '/api': `http://localhost:${process.env.PORT ?? 8080}`,
      '/auth': `http://localhost:${process.env.PORT ?? 8080}`,
      '/health': `http://localhost:${process.env.PORT ?? 8080}`,
    },
  },
});
