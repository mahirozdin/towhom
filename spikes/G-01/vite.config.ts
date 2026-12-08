// SPDX-License-Identifier: AGPL-3.0-only
// One build for every shell: relative asset paths so the same dist/ loads from an http origin
// (browser), the app:// protocol (Electron) and https://localhost (Capacitor) without changes.
import { randomUUID } from 'node:crypto';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  define: {
    __BUILD_ID__: JSON.stringify(randomUUID()),
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  // G-02 (P1.04): the store Worker is an ES module worker; sqlite-wasm locates sqlite3.wasm itself.
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
});
