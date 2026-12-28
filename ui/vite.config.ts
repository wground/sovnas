import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// scripts/build.mjs runs this once for each page, and it goes straight into
// the desk.  File names stay fixed and lowercase (clay paths are knots); a
// ?v=<hash> tells browsers about new builds.
const page = process.env.PAGE || 'index';

export default defineConfig({
  plugins: [react()],
  base: '/apps/sovnas/',
  define: { __V__: JSON.stringify(process.env.V || 'dev') },
  server: {
    proxy: {
      '/~': 'http://localhost:8081',
      '/apps/sovnas/api': 'http://localhost:8081',
      '/apps/sovnas/pub/': 'http://localhost:8081',
      '/session.js': 'http://localhost:8081',
    },
  },
  build: {
    outDir: process.env.OUT || '../desk/web',
    emptyOutDir: page === 'index',
    copyPublicDir: page === 'index',
    assetsInlineLimit: 0,
    modulePreload: false,
    rollupOptions: {
      input: `${page}.html`,
      output: {
        entryFileNames: `assets/${page}.js`,
        assetFileNames: `assets/${page}[extname]`,
        inlineDynamicImports: true,
      },
    },
  },
});
