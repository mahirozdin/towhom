// SPDX-License-Identifier: AGPL-3.0-only
// P4.02 acceptance: the client workspace has the blueprint §18.1 `src/` layout, strict TypeScript,
// and its root component renders.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';

const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// Blueprint §18.1: apps/client/src/{app,design,features,sync,store,reader,composer,platform,generated}/
const SRC_FOLDERS = ['app', 'design', 'features', 'sync', 'store', 'reader', 'composer', 'platform', 'generated'];

describe('client workspace (P4.02)', () => {
  it.each(SRC_FOLDERS)('has the §18.1 src/%s folder', (folder) => {
    const path = join(clientRoot, 'src', folder);
    expect(existsSync(path) && statSync(path).isDirectory()).toBe(true);
  });

  it('compiles under strict TypeScript', () => {
    const tsconfig = JSON.parse(readFileSync(join(clientRoot, 'tsconfig.json'), 'utf8')) as {
      compilerOptions?: Record<string, unknown>;
    };
    expect(tsconfig.compilerOptions?.strict).toBe(true);
    expect(tsconfig.compilerOptions?.noUncheckedIndexedAccess).toBe(true);
  });

  it('renders the application root', () => {
    // P6.07: the root mounts the app shell inside #app-root (sign-in until a session exists).
    expect(renderToStaticMarkup(<App />)).toMatch(/^<main id="app-root" data-backend="checking"><section class="signin"[^]*<\/main>$/);
  });
});
