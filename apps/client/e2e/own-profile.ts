// SPDX-License-Identifier: AGPL-3.0-only
// `test` for the shipped app in the three engines (session.spec.ts, back.spec.ts). Playwright's WebKit has no OPFS in its
// default (private) contexts, so it runs on a profile directory with the options of the spec.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base } from '@playwright/test';
import { providePage, ridesOutNetworkChange } from './network-change';

export const test = base.extend({
  context: async ({ context, playwright, browserName, baseURL, launchOptions, locale, timezoneId, reducedMotion }, provide) => {
    if (browserName !== 'webkit') return provide(context);
    const profile = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-webkit-'));
    const own = await playwright.webkit.launchPersistentContext(profile, { ...launchOptions, headless: true, ...(baseURL ? { baseURL } : {}), ...(locale ? { locale } : {}), ...(timezoneId ? { timezoneId } : {}), reducedMotion });
    try {
      await provide(own);
    } finally {
      await own.close();
      rmSync(profile, { recursive: true, force: true });
    }
  },
  page: async ({ context }, provide) => providePage(ridesOutNetworkChange(await context.newPage()), provide),
});
