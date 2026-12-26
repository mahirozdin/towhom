// SPDX-License-Identifier: AGPL-3.0-only
// P4.02 acceptance: the client workspace has the blueprint §18.1 `src/` layout, strict TypeScript,
// and its root component renders.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { createWebAdapter } from '../src/platform/web';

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
    // P6.07: the root mounts the app shell inside #app-root (sign-in until a session exists). P20.03: on a surface that
    // can hold a session or another tab, the first render is neutral, because neither has been looked for yet.
    expect(renderToStaticMarkup(<App adapter={createWebAdapter({})} />))
      .toMatch(/^<main id="app-root" data-backend="checking"><div class="auth-shell">[^]*<section class="signin"[^]*<\/main>$/);
    const locks = { request: async () => undefined };
    expect(renderToStaticMarkup(<App adapter={createWebAdapter({ navigator: { locks } })} />))
      .toMatch(/^<main id="app-root" data-backend="checking"><p class="lock-screen" role="status" data-start="starting">[^<]+<\/p><\/main>$/);
  });
});
