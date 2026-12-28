// ITSM portal front end (React). `npm run build` writes dist/, which the image serves from
// itsm/portal/static (see the Dockerfile). `npm run dev` proxies the API to a running portal
// (default http://localhost:3002, e.g. the kind port-forward from scripts/up.sh).
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = process.env.ITSM_URL || 'http://localhost:3002';

// In dev, serve the same page paths the portal service does.
const pagePaths = {
  name: 'itsm-pages',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url === '/' || req.url.startsWith('/login')) req.url = '/login.html';
      else if (/^\/portal\/[a-z]+\/?(\?|$)/.test(req.url)) req.url = '/portal.html';
      next();
    });
  },
};

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/static/' : '/',
  plugins: [react(), pagePaths],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: { portal: resolve(import.meta.dirname, 'portal.html'), login: resolve(import.meta.dirname, 'login.html') },
    },
  },
  server: {
    port: 5173,
    proxy: { '/api': target, '/auth': target },
  },
}));
