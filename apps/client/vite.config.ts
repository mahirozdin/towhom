// SPDX-License-Identifier: AGPL-3.0-only
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { contentSecurityPolicy, cspBackendFromOrigin } from './src/sync/csp';

// The client talks only to the ToWhom backend (I-03). In development and in verify:smoke the Vite server
// proxies the same-origin /api prefix to it; TOWHOM_API_URL points at the backend (default: local towhom-api).
const apiProxy = {
  '/api': {
    target: process.env.TOWHOM_API_URL ?? 'http://127.0.0.1:8080',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

// I-03 (P6.03): the page CSP's connect-src names only the backend — 'self' (the /api prefix) plus, for a build
// against a backend on another origin, TOWHOM_BACKEND_ORIGIN over HTTPS + WSS. Injected as the first <head> element.
export function backendCsp(backendOrigin = process.env.TOWHOM_BACKEND_ORIGIN): Plugin {
  const backend = cspBackendFromOrigin(backendOrigin);
  let dev = false;
  return {
    name: 'towhom-backend-csp',
    configResolved(config) {
      dev = config.command === 'serve' && !config.isProduction;
    },
    transformIndexHtml() {
      return [{
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy({ backend, dev }) },
        injectTo: 'head-prepend',
      }];
    },
  };
}

export default defineConfig({
  plugins: [backendCsp(), react()],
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
