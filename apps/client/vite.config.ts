// SPDX-License-Identifier: AGPL-3.0-only
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The client talks only to the ToWhom backend (I-03). In development and in verify:smoke the Vite server
// proxies the same-origin /api prefix to it; TOWHOM_API_URL points at the backend (default: local towhom-api).
const apiProxy = {
  '/api': {
    target: process.env.TOWHOM_API_URL ?? 'http://127.0.0.1:8080',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

export default defineConfig({
  plugins: [react()],
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
  build: { outDir: 'dist', sourcemap: true },
  // The local store Worker (src/store/worker.ts, ADR-0002) is an ES module worker; sqlite-wasm locates its .wasm itself.
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  test: {
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    environment: 'node',
    // verify:batch (P4.04): test files run in parallel worker threads; half the cores, because the Rust lane
    // (clippy, cargo test) runs at the same time.
    pool: 'threads',
    fileParallelism: true,
    maxWorkers: '50%',
  },
});
