// SPDX-License-Identifier: AGPL-3.0-only
// P17.35 — the browser profile that holds the seeded store and the app-shell worker of the web warm-start bench
// (startup.spec.ts). `browser.newContext` is an in-memory profile, and Chromium drops the OPFS directory of such a
// profile about ten minutes after its last use, while localStorage and the key in IndexedDB stay: the next tab opened an
// empty store, no inbox was ever painted and the bench timed out. In verify:smoke a seeded surface waits for its turn
// (bench-turn.ts), on a loaded host longer than that. So Chromium's warm profile is a directory on disk, as a user's is.
// Firefox holds its store through the wait and stays in the context its baseline was measured in.
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, LaunchOptions, ViewportSize } from '@playwright/test';

export interface WarmProfile {
  context: BrowserContext;
  /** The profile directory (a new one under `work`, removed with it); null = the browser's own context. */
  dir: string | null;
}

/** A fresh warm-start profile; closing its context ends it. A Chromium profile keeps its first blank tab, so closing the measured tab never ends the browser. */
export async function openWarmProfile(browser: Browser, o: { viewport: ViewportSize; launchOptions: LaunchOptions }, work: string): Promise<WarmProfile> {
  const type = browser.browserType();
  if (type.name() !== 'chromium') return { context: await browser.newContext({ viewport: o.viewport }), dir: null };
  const dir = mkdtempSync(join(work, 'profile-'));
  return { context: await type.launchPersistentContext(dir, { headless: true, ...o.launchOptions, viewport: o.viewport }), dir };
}

/** Why the seeded store of a Chromium profile would not outlast the wait for the bench turn (its OPFS files are not on disk), or null. */
export function warmProfileGap(dir: string | null): string | null {
  if (dir === null) return null;
  const root = join(dir, 'Default', 'File System');
  let files: string[] = [];
  try {
    files = readdirSync(root, { recursive: true, encoding: 'utf8' });
  } catch {
    // no such directory: reported below
  }
  // <origin>/<type>/<nn>/<nnnnnnnn>: the OPFS files; the directory databases beside them do not count
  const stored = files.some((f) => /(^|[\\/])\d{8}$/.test(f) && (statSync(join(root, f), { throwIfNoEntry: false })?.size ?? 0) > 0);
  return stored ? null : `the seeded store is not on disk (no OPFS file under ${root}): Chromium forgets an in-memory one after about ten minutes`;
}
