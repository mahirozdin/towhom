// SPDX-License-Identifier: AGPL-3.0-only
// P12.09 — E01 six-surface journeys in the browsers (Chromium, Firefox, WebKit: projects of
// playwright.surfaces.config.ts): sign-in + connect in the shipped app, read → compose → send on the mail harness, and
// the surface's capabilities against the published matrix. Scenarios and expectations: journeys-support.ts; the
// Electron shell: journeys-electron.spec.ts.
import { expect } from '@playwright/test';
import {
  MAIL_HARNESS, type MatrixSurface, ProductBackend, mailBackend, publishedMatrix, readComposeSend, reportedCapabilities, signInAndConnect,
} from './journeys-support';
import { test } from './network-change';

test('journey: sign in, connect a mailbox, sign out — shipped app', async ({ page }) => {
  test.setTimeout(90_000);
  const fake = new ProductBackend();
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await signInAndConnect(page, '/', fake, {
    platform: 'web',
    redirectUri: (p) => `${new URL(p.url()).origin}/auth/callback`,
    completeSignIn: async () => undefined,
  });
});

test('journey: read, compose, send — and the capability matrix', async ({ page }, info) => {
  test.setTimeout(90_000);
  const fake = mailBackend();
  await page.route('**/api/v1/**', fake.handle);
  await readComposeSend(page, MAIL_HARNESS, fake);
  expect(await reportedCapabilities(page)).toEqual(publishedMatrix()[info.project.name as MatrixSurface]);
});
