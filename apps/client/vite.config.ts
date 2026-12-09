// SPDX-License-Identifier: AGPL-3.0-only
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: true },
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
