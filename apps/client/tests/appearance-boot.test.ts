// SPDX-License-Identifier: AGPL-3.0-only
// P22.01a — the first paint has the stored theme (docs/development/live-mvp/p22-design.md). A classic script and a small
// <style> in <head> run before the module script. Expected: the script sets theme, density, text size and language from the
// record and does nothing on a broken one, exactly as readAppearance() reads it; in the built page and in the page of the
// dev server the CSP meta comes first, then the script, then the style; both servers answer the script as JavaScript; it
// is in the app-shell precache; the style holds the ground of every palette. Budget: 1 KB each.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APPEARANCE_KEY, applyAppearance, palettes, readAppearance } from '../src/design';
import { APPEARANCE_BOOT_PATH, appearanceBootScript, firstPaintStyle } from '../src/design/boot';

const CLIENT = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = appearanceBootScript();

function fakeRoot() {
  const attrs: Record<string, string> = {};
  const styles: Record<string, string> = {};
  return {
    attrs,
    styles,
    setAttribute: (k: string, v: string) => void (attrs[k] = v),
    removeAttribute: (k: string) => void Reflect.deleteProperty(attrs, k),
    style: { setProperty: (k: string, v: string) => void (styles[k] = v) },
  };
}

/** Runs the emitted script as the page does, over a storage that holds `value`. */
function boot(value: string | null | (() => never)) {
  const documentElement = fakeRoot();
  const localStorage = { getItem: (k: string) => (typeof value === 'function' ? value() : k === APPEARANCE_KEY ? value : null) };
  new Function('window', 'document', source)({ localStorage }, { documentElement });
  return { attrs: documentElement.attrs, styles: documentElement.styles };
}
const nothing = { attrs: {}, styles: {} };

describe('the script', () => {
  it.each(['light', 'dark'])('sets the stored theme %s', (theme) => {
    expect(boot(JSON.stringify({ v: 1, theme }))).toEqual({ attrs: { 'data-theme': theme }, styles: {} });
  });

  it('sets density, text size and language', () => {
    expect(boot(JSON.stringify({ v: 1, density: 'compact', textScale: 1.2, locale: 'tr' })))
      .toEqual({ attrs: { 'data-density': 'compact', lang: 'tr' }, styles: { '--text-scale': '1.2' } });
  });

  it.each([null, '', '{', 'null', '7', '[]', '{"theme":"dark"}', '{"v":2,"theme":"dark"}'])('does nothing for %j', (value) => {
    expect(boot(value)).toEqual(nothing);
  });

  it('a storage that throws is no error', () => {
    expect(boot(() => { throw new Error('SecurityError'); })).toEqual(nothing);
  });

  it.each([
    { theme: 'DARK', density: 'compact' }, { theme: 'dark', textScale: 9 }, { textScale: 0.1, locale: 'de' }, { textScale: '2', locale: 'en' },
    { theme: 'constructor', density: 'toString', locale: '__proto__' }, { theme: ['dark'], locale: ['tr'], density: ['compact'] }, { textScale: null },
  ])('reads %j as the app does', (o) => {
    const value = JSON.stringify({ v: 1, ...o });
    const read = readAppearance({ getItem: () => value });
    const app = fakeRoot();
    applyAppearance(app, read);
    const { attrs, styles } = boot(value);
    const { lang, ...rest } = attrs;
    expect(rest).toEqual(app.attrs);
    expect(lang).toBe(read.locale);
    expect(styles['--text-scale'] ?? '1').toBe(app.styles['--text-scale']);
  });
});

describe('the first paint style', () => {
  it('holds the ground of every palette and nothing else', () => {
    const css = firstPaintStyle();
    const used = new Set([...css.matchAll(/#[0-9a-f]+/gi)].map((m) => m[0]));
    expect(used).toEqual(new Set([palettes.light.standard.app, palettes.light.more.app, palettes.dark.standard.app, palettes.dark.more.app]));
    expect(css).toContain(`:where(:root[data-theme="dark"]){color-scheme:dark;background:${palettes.dark.standard.app}}`);
  });

  it('script and style stay under 1 KB each', () => {
    expect(source.length).toBeLessThanOrEqual(1024);
    expect(firstPaintStyle().length).toBeLessThanOrEqual(1024);
  });
});

/** Checks a page's <head>: the policy first, then the script, then the style. */
function headOrder(html: string) {
  const head = /<head>([\s\S]*)<\/head>/.exec(html)?.[1] ?? '';
  expect(head.trim().startsWith('<meta http-equiv="Content-Security-Policy"'), head).toBe(true);
  const script = head.indexOf(`<script src="${APPEARANCE_BOOT_PATH}"></script>`);
  const style = head.indexOf('<style data-first-paint');
  expect(script).toBeGreaterThan(0);
  expect(style).toBeGreaterThan(script);
  expect(head).toContain(firstPaintStyle());
}

describe('the built page', () => {
  let out = '';
  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), 'towhom-appearance-'));
    await build({ configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, logLevel: 'silent', build: { outDir: out, emptyOutDir: true, sourcemap: false } });
  }, 120_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('has policy, script and style in this order', () => {
    headOrder(readFileSync(join(out, 'index.html'), 'utf8'));
  });

  it('comes with the script, also in the app-shell precache (an offline start needs it)', () => {
    expect(readFileSync(join(out, APPEARANCE_BOOT_PATH), 'utf8')).toBe(source);
    expect(readFileSync(join(out, 'sw.js'), 'utf8')).toContain(`"${APPEARANCE_BOOT_PATH}"`);
  });
});

describe('the dev server', () => {
  it('has the same order on the app and on a harness page, and answers the script as JavaScript', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'towhom-appearance-dev-'));
    const server = await createServer({
      configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, cacheDir, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true, include: [] },
    });
    try {
      await server.listen();
      const origin = `http://127.0.0.1:${(server.httpServer?.address() as AddressInfo).port}`;
      for (const page of ['/', '/e2e/harness/workspace.html']) {
        headOrder(await (await fetch(origin + page, { headers: { accept: 'text/html' } })).text());
      }
      const script = await fetch(origin + APPEARANCE_BOOT_PATH);
      expect(script.headers.get('content-type')).toMatch(/^text\/javascript/);
      expect(await script.text()).toBe(source);
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 60_000);
});
