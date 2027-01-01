// SPDX-License-Identifier: AGPL-3.0-only
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { build as viteBuild, type InlineConfig, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { APPEARANCE_BOOT_PATH, appearanceBootScript, firstPaintStyle } from './src/design/boot';
import { type AppShellManifest, type BuiltFile, appShellManifest } from './src/sync/appShellWorker';
import { CSP_BOOT_PATH, contentSecurityPolicy, cspBackendFromOrigin, cspBootScript } from './src/sync/csp';

// The client talks only to the ToWhom backend (I-03). In development and in verify:smoke the Vite server
// proxies the same-origin /api prefix to it; TOWHOM_API_URL points at the backend (default: local towhom-api).
const apiProxy = {
  '/api': {
    target: process.env.TOWHOM_API_URL ?? 'http://127.0.0.1:8080',
    changeOrigin: true,
    ws: true, // the live channel (P21.09)
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

// I-03 (P6.03): the page CSP's connect-src names only the backend — 'self' (the /api prefix) plus, for a build
// against a backend on another origin, TOWHOM_BACKEND_ORIGIN over HTTPS + WSS. Injected as the first <head> element.
// P16.21: a mobile build (TOWHOM_SURFACE=mobile, set by apps/shell-capacitor/scripts/native.cjs) carries no static
// meta; its first <head> element is the boot script (CSP_BOOT_PATH, src/sync/csp.ts) that writes the same policy plus
// the server origin the user admitted, because Capacitor serves the bundled page unchanged.
export function backendCsp(backendOrigin = process.env.TOWHOM_BACKEND_ORIGIN, surface = process.env.TOWHOM_SURFACE): Plugin {
  const backend = cspBackendFromOrigin(backendOrigin);
  if (surface !== undefined && surface !== '' && surface !== 'mobile') throw new Error(`unknown TOWHOM_SURFACE: ${surface}`);
  const mobile = surface === 'mobile';
  let dev = false;
  let build = false;
  return {
    name: 'towhom-backend-csp',
    configResolved(config) {
      dev = config.command === 'serve' && !config.isProduction;
      build = config.command === 'build';
    },
    generateBundle() {
      if (!mobile || !build) return;
      this.emitFile({ type: 'asset', fileName: CSP_BOOT_PATH.slice(1), source: cspBootScript({ backend }) });
    },
    transformIndexHtml() {
      if (mobile && build) return [{ tag: 'script', attrs: { src: CSP_BOOT_PATH }, injectTo: 'head-prepend' }];
      return [{
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy({ backend, dev }) },
        injectTo: 'head-prepend',
      }];
    },
  };
}

// P22.01: the stored theme, density, text size and language apply before the first paint. The page CSP allows no inline
// script, so a classic script (src/design/boot.ts) is served beside the app: an emitted asset in a build, so that the
// app-shell precache has it, and answered here on the dev server, whose pages (the e2e harnesses too) name it as well.
// Both tags go to the end of <head>: the policy stays its first element.
export function appearanceBoot(): Plugin {
  let build = false;
  return {
    name: 'towhom-appearance-boot',
    configResolved(config) {
      build = config.command === 'build' && !config.build.lib;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== APPEARANCE_BOOT_PATH) return next();
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(appearanceBootScript());
      });
    },
    generateBundle() {
      if (build) this.emitFile({ type: 'asset', fileName: APPEARANCE_BOOT_PATH.slice(1), source: appearanceBootScript() });
    },
    transformIndexHtml() {
      return [
        { tag: 'script', attrs: { src: APPEARANCE_BOOT_PATH }, injectTo: 'head' },
        { tag: 'style', attrs: { 'data-first-paint': '' }, children: firstPaintStyle(), injectTo: 'head' },
      ];
    },
  };
}

// P10.13: the web service worker (src/sw.ts) is served at /sw.js so its scope is the whole app: in development the
// dev server answers /sw.js with the transformed module; a build writes it as a self-contained dist/sw.js in its own
// pass after the app (so it shares no chunk with the entry bundle, whose §16.1 budget stays the app's alone).
// P16.12: that pass gets the app build's precache manifest (every hashed file it wrote, index.html as /) as the
// `__TOWHOM_APP_SHELL__` constant (src/sync/appShellWorker.ts); the dev server's worker has none and caches nothing.
export const SERVICE_WORKER_PATH = '/sw.js';
export function serviceWorkerEntry(o: { build?: (config: InlineConfig) => Promise<unknown> } = {}): Plugin {
  const build = o.build ?? viteBuild;
  let root = process.cwd();
  let outDir = 'dist';
  let sourcemap: boolean | 'inline' | 'hidden' = false;
  let app = false;
  let manifest: AppShellManifest | null = null;
  return {
    name: 'towhom-service-worker',
    configResolved(config) {
      root = config.root;
      outDir = resolve(config.root, config.build.outDir);
      sourcemap = config.build.sourcemap;
      app = config.command === 'build' && !config.build.ssr && !config.build.lib;
    },
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === SERVICE_WORKER_PATH) req.url = '/src/sw.ts';
        next();
      });
    },
    writeBundle(_options, bundle) {
      if (!app) return;
      const files: BuiltFile[] = Object.values(bundle).map((f) =>
        f.type === 'chunk' ? { fileName: f.fileName, content: f.code } : { fileName: f.fileName, content: f.source });
      manifest = appShellManifest(files);
    },
    async closeBundle() {
      if (!app) return;
      await build({
        configFile: false,
        root,
        logLevel: 'warn',
        define: { __TOWHOM_APP_SHELL__: JSON.stringify(manifest) },
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          sourcemap,
          lib: { entry: resolve(root, 'src/sw.ts'), formats: ['es'], fileName: () => 'sw.js' },
        },
      });
    },
  };
}

export default defineConfig({
  // P22.11: verify:smoke starts a second dev server of the checkout; in one cache each would discard the other's files.
  cacheDir: process.env.TOWHOM_VITE_CACHE_DIR || 'node_modules/.vite',
  plugins: [backendCsp(), appearanceBoot(), serviceWorkerEntry(), react()],
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
  build: { outDir: 'dist', sourcemap: true },
  // The local store Worker (src/store/worker.ts, ADR-0002) is an ES module worker; sqlite-wasm locates its .wasm itself.
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  test: {
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    // for a test that hangs; work of a second takes several on a machine that shares its processors (P22.09)
    testTimeout: 30_000,
    // verify:batch (P4.04): test files run in parallel worker threads; half the cores, because the Rust lane
    // (clippy, cargo test) runs at the same time.
    pool: 'threads',
    fileParallelism: true,
    maxWorkers: '50%',
  },
});
