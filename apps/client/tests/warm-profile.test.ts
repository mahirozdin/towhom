// SPDX-License-Identifier: AGPL-3.0-only
// P17.35 — the browser profile of the web warm-start bench (e2e/warm-profile.ts). Chromium keeps the OPFS directory of an
// in-memory profile (`browser.newContext`) only about ten minutes, and the bench may wait longer than that for its turn:
// its store must be in a profile on disk, a new one each time, and the bench checks that right after seeding.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openWarmProfile, warmProfileGap } from '../e2e/warm-profile';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'warm-profile-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeBrowser(name: string) {
  const calls: { how: 'memory' | 'disk'; dir?: string; options: unknown }[] = [];
  const context = {} as BrowserContext;
  const browser = {
    newContext: async (options: unknown) => {
      calls.push({ how: 'memory', options });
      return context;
    },
    browserType: () => ({
      name: () => name,
      launchPersistentContext: async (d: string, options: unknown) => {
        calls.push({ how: 'disk', dir: d, options });
        return context;
      },
    }),
  } as unknown as Browser;
  return { browser, calls };
}
const viewport = { width: 1280, height: 900 };

describe('openWarmProfile', () => {
  it('Chromium gets a profile on disk, with the launch options of the project, a new one each time', async () => {
    const { browser, calls } = fakeBrowser('chromium');
    const a = await openWarmProfile(browser, { viewport, launchOptions: { executablePath: '/chrome' } }, dir);
    const b = await openWarmProfile(browser, { viewport, launchOptions: { executablePath: '/chrome' } }, dir);
    expect(calls.map((c) => c.how)).toEqual(['disk', 'disk']);
    expect(calls[0]).toMatchObject({ dir: a.dir, options: { viewport, executablePath: '/chrome', headless: true } });
    expect(a.dir).not.toBe(b.dir);
    expect(existsSync(a.dir ?? '')).toBe(true);
    expect(a.dir?.startsWith(dir)).toBe(true);
  });
  it('Firefox keeps the context it is measured in', async () => {
    const { browser, calls } = fakeBrowser('firefox');
    expect((await openWarmProfile(browser, { viewport, launchOptions: {} }, dir)).dir).toBeNull();
    expect(calls).toEqual([{ how: 'memory', options: { viewport } }]);
  });
});

describe('warmProfileGap: a seeded Chromium store is on disk', () => {
  const opfs = () => join(dir, 'Default', 'File System', '000', 't', '00');
  it('passes with store files in the profile', () => {
    mkdirSync(opfs(), { recursive: true });
    writeFileSync(join(opfs(), '00000000'), 'SQLite');
    expect(warmProfileGap(dir)).toBeNull();
  });
  it('fails a profile without store files: missing, no file system, or empty files only', () => {
    expect(warmProfileGap(join(dir, 'none'))).toMatch(/not on disk/);
    expect(warmProfileGap(dir)).toMatch(/not on disk/);
    mkdirSync(opfs(), { recursive: true });
    writeFileSync(join(opfs(), '00000000'), '');
    expect(warmProfileGap(dir)).toMatch(/not on disk/);
  });
  it('has nothing to check for a browser without a profile directory of its own', () => {
    expect(warmProfileGap(null)).toBeNull();
  });
});
