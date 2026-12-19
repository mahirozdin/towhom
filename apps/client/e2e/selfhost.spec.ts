// SPDX-License-Identifier: AGPL-3.0-only
// P16.04 — fresh self-host e2e (blueprint P6 exit gate: "fresh self-host works with official apps"; E03 custom server).
// Runs only from infra/compose/e2e/run.sh (playwright.selfhost.config.ts), against a freshly started production compose
// with a test identity provider and a provisioned Stalwart. Nothing here is faked: every request goes to that stack.
// Expected (docs/self-hosting/deployment.md, ADR-0013, P16.10):
//   * web — the official web client the api serves at / checks its own server (not the official cloud: a custom
//     instance), shows the Setup code field and signs in with the one-time TOWHOM_BOOTSTRAP_CODE migrate printed: the
//     browser goes server → identity provider → server callback → /auth/callback and the app is signed in. Onboarding
//     connects Stalwart (Other → IMAP mail.towhom.test 993 / SMTP 465, implicit TLS, the test CA trusted by the
//     server), the seeded message appears in the inbox and opens with its body, and a message sent to the same
//     mailbox comes back into the inbox through the provider;
//   * Electron — the real shell (app://towhom) on the official build (its page CSP names only the build's own backend,
//     never this server) with a custom server address the user enters: the shell admits exactly that origin into the
//     CSP of the page it serves, the page reloads once and checks the server by itself (P16 review r1); the server is
//     checked cross-origin (the operator lists app://towhom in TOWHOM_CORS_ORIGINS), the sign-in opens in the system browser and returns as the
//     towhom://auth/callback deep link (the instance is already claimed, no setup code), the mailbox connected on the
//     web is there, the seeded message opens and a message sent from the desktop comes back the same way.
// infra/compose/e2e/run.sh then finds both sent messages in the mailbox over IMAPS.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, request, test, type ElectronApplication, type Page } from '@playwright/test';
import { CLIENT, launchShell, shellEnv, virtualDisplay } from './electron-support';

const SERVER = process.env['SELFHOST_URL'] ?? '';
const CODE = process.env['SELFHOST_BOOTSTRAP_CODE'] ?? '';
const MAIL_USER = process.env['SELFHOST_MAIL_USER'] ?? '';
const MAIL_PASSWORD = process.env['SELFHOST_MAIL_PASSWORD'] ?? '';
const SEED_SUBJECT = process.env['SELFHOST_SEED_SUBJECT'] ?? '';
const TOKEN = process.env['SELFHOST_SEED_TOKEN'] ?? '';
const MAIL_HOST = 'mail.towhom.test';

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  // run.sh provides the stack; without it this spec must fail, never pass silently
  for (const [k, v] of Object.entries({ SERVER, CODE, MAIL_USER, MAIL_PASSWORD, SEED_SUBJECT, TOKEN })) {
    expect(v, `SELFHOST_* variable for ${k} (run through infra/compose/e2e/run.sh)`).not.toBe('');
  }
});

/** Records the app's backend calls ("METHOD /path status"), printed when a step fails. */
function recordCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (!/\/v1\//.test(u.pathname)) return;
    const line = `${r.request().method()} ${u.pathname} ${r.status()}`;
    if (r.status() < 400) calls.push(line);
    else void r.text().then((t) => calls.push(`${line} ${t.slice(0, 300)}`), () => calls.push(line));
  });
  page.on('requestfailed', (r) => calls.push(`${r.method()} ${new URL(r.url()).pathname} FAILED ${r.failure()?.errorText ?? ''}`));
  return calls;
}

async function withCalls(calls: string[], step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (e) {
    console.log(`selfhost backend calls (last 60):\n${calls.slice(-60).join('\n')}`);
    throw e;
  }
}

/** Opens the INBOX messages one by one until the reader shows `text` in the body; fails when none does. */
async function openMessageWith(page: Page, text: string): Promise<void> {
  const rows = page.locator('.inbox-row');
  const n = await rows.count();
  const body = page.frameLocator('article.reader iframe.reader-frame').first().locator('body');
  for (let i = 0; i < n; i++) {
    await rows.nth(i).click();
    await expect(page.locator('article.reader')).toHaveAttribute('data-reader', 'ready', { timeout: 30_000 });
    await expect(body).not.toBeEmpty({ timeout: 30_000 });
    if ((await body.innerText()).includes(text)) return;
  }
  throw new Error(`no INBOX message shows "${text}" (${n} messages)`);
}

/**
 * Reads the seeded message and sends one to the same mailbox; it must come back into the INBOX through Stalwart and
 * open with its body. P16.22 (ADR-0028): both rows show their real subject, filled by the production envelope source
 * (POST /v1/accounts/{id}/envelopes after each sync), never "(no subject)".
 */
async function readAndSend(page: Page, surface: 'web' | 'electron', before: number): Promise<void> {
  // the provider's own INBOX (the computed views sort by the decision model; the folder lists everything)
  const inbox = page.getByRole('button', { name: /^INBOX Provider folder/ });
  await expect(inbox).toBeVisible({ timeout: 120_000 });
  await inbox.click();
  const rows = page.locator('.inbox-row');
  await expect(rows).toHaveCount(before, { timeout: 120_000 });
  await expect(rows.filter({ hasText: SEED_SUBJECT })).toHaveCount(1, { timeout: 120_000 });
  await openMessageWith(page, `ilk mesaj: ${TOKEN}`);

  const subject = `Self-host ${surface} ${TOKEN}`;
  const marker = `${surface} üzerinden ${TOKEN}`;
  await page.getByRole('button', { name: 'New message', exact: true }).first().click();
  await page.locator('#composer-to').fill(MAIL_USER);
  await page.locator('#composer-subject').fill(subject);
  await page.locator('#composer-body').fill(`Merhaba, bu mesaj ${marker} kendi sunucumuzdan gönderildi.`);
  const undo = page.locator('#composer-undo');
  if (await undo.count()) await undo.selectOption('5');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const confirm = page.locator('[data-action="confirm-send"]');
  if (await confirm.count()) await confirm.click();
  // SMTP submission → the mailbox → the worker's sync → the client's change feed
  await expect(rows).toHaveCount(before + 1, { timeout: 180_000 });
  await expect(rows.filter({ hasText: subject })).toHaveCount(1, { timeout: 120_000 });
  await openMessageWith(page, marker);
  console.log(`selfhost ${surface}: read the seeded message and sent "${subject}", which came back into the INBOX and opened`);
}

test('web: the official web client signs in with the bootstrap code, connects Stalwart, reads and sends', async ({ browser }) => {
  test.setTimeout(420_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const calls = recordCalls(page);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${SERVER}/`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-backend', 'ok', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const setup = page.locator('#signin-setup-code');
  await expect(setup).toBeVisible({ timeout: 20_000 });
  await setup.fill(CODE);
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();

  const signedIn = page.locator('[data-session="signed-in"]');
  await expect(signedIn).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#signed-in-title')).toHaveAttribute('data-instance-official', 'false');

  // onboarding step 3: the mail server as "Other", IMAP + SMTP over implicit TLS
  await expect(signedIn).toContainText('Step 3 of 6');
  await page.locator('button[data-preset="other"]').click();
  await page.locator('#other-email').fill(MAIL_USER);
  await page.locator('#other-email').press('Enter');
  await expect(page.locator('#other-protocol')).toBeVisible({ timeout: 60_000 });
  await page.locator('#other-protocol').selectOption('imap');
  await page.locator('#other-imap-host').fill(MAIL_HOST);
  await page.locator('#other-imap-port').fill('993');
  await page.locator('#other-imap-security').selectOption('implicit_tls');
  await page.locator('#other-smtp-host').fill(MAIL_HOST);
  await page.locator('#other-smtp-port').fill('465');
  await page.locator('#other-smtp-security').selectOption('implicit_tls');
  const confirmServers = page.locator('#other-confirm');
  if (await confirmServers.count()) await confirmServers.check();
  await page.locator('#other-secret').fill(MAIL_PASSWORD);
  await page.getByRole('button', { name: 'Connect mailbox', exact: true }).click();
  await expect(signedIn).toContainText('Step 4 of 6', { timeout: 90_000 });
  await page.getByRole('button', { name: 'Continue to your inbox', exact: true }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await expect(page.locator('[data-onboarding="done"]')).toBeVisible();

  await withCalls(calls, () => readAndSend(page, 'web', 1));
  expect(errors).toEqual([]);
  await context.close();
});

test('electron: the desktop shell signs in to the custom server through the deep link, reads and sends', async () => {
  test.setTimeout(480_000);
  const work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-selfhost-'));
  const x = await virtualDisplay();
  let app: ElectronApplication | null = null;
  const browserSide = await request.newContext({ ignoreHTTPSErrors: true });
  try {
    // The official desktop build: nothing about this server is built in (no TOWHOM_BACKEND_ORIGIN, no
    // VITE_TOWHOM_BACKEND); the user enters the server address, as a self-hosting user of the shipped app does.
    const dist = join(work, 'dist');
    const prev = { o: process.env['TOWHOM_BACKEND_ORIGIN'], b: process.env['VITE_TOWHOM_BACKEND'] };
    delete process.env['TOWHOM_BACKEND_ORIGIN'];
    delete process.env['VITE_TOWHOM_BACKEND'];
    try {
      const { build } = await import('vite');
      await build({ configFile: join(CLIENT, 'vite.config.ts'), root: CLIENT, logLevel: 'warn',
        build: { outDir: dist, emptyOutDir: true, sourcemap: false } });
    } finally {
      if (prev.o !== undefined) process.env['TOWHOM_BACKEND_ORIGIN'] = prev.o;
      if (prev.b !== undefined) process.env['VITE_TOWHOM_BACKEND'] = prev.b;
    }
    app = await launchShell(shellEnv({ dist, userData: join(work, 'profile'), page: '/index.html', work, display: x?.display ?? null }));
    const serverOrigin = new URL(SERVER).origin;
    await app.evaluate(({ session, shell }, host) => {
      // the run's server certificate comes from Caddy's internal CA: accepted for this host only, the rest is verified
      session.defaultSession.setCertificateVerifyProc((req: { hostname: string }, callback: (result: number) => void) => callback(req.hostname === host ? 0 : -3));
      // the system browser: record what the app asks the OS to open
      const opened: string[] = [];
      (globalThis as { __opened?: string[] }).__opened = opened;
      shell.openExternal = async (url: string) => {
        opened.push(url);
      };
    }, new URL(SERVER).hostname);
    const win = await app.firstWindow();
    await win.waitForURL('app://towhom/index.html');
    const calls = recordCalls(win);
    const errors: string[] = [];
    win.on('pageerror', (e) => errors.push(e.message));

    // The page CSP of the official build: connect-src is the build's own backend only, never this server.
    const connectSrc = () => win.evaluate(() => {
      const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
      return policy.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'connect-src')?.slice(1) ?? [];
    });
    expect(await connectSrc()).toEqual(["'self'"]);
    await win.locator('#signin-server-address').fill(`${SERVER}/api`);
    await win.getByRole('button', { name: 'Connect', exact: true }).click();
    // the shell admits the entered server's origin, the page reloads once and checks it by itself
    await expect(win.getByRole('button', { name: 'Continue in your browser', exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await connectSrc()).toEqual(["'self'", serverOrigin, serverOrigin.replace(/^https:/, 'wss:')]);
    await expect(win.locator('#signin-server-address')).toHaveValue(`${SERVER}/api`);
    await win.getByRole('button', { name: 'Continue in your browser', exact: true }).click();

    // the system browser: server → identity provider → server callback → towhom://auth/callback
    const shellApp = app;
    const opened = () => shellApp.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);
    await expect.poll(async () => (await opened()).length, { timeout: 15_000 }).toBe(1);
    let next = (await opened())[0] as string;
    expect(new URL(next).origin).toBe(serverOrigin);
    expect(new URL(next).searchParams.get('redirect_uri')).toBe('towhom://auth/callback');
    for (let hop = 0; hop < 6 && !next.startsWith('towhom:'); hop++) {
      const res = await browserSide.get(next, { maxRedirects: 0 });
      const location = res.headers()['location'];
      expect(location, `redirect from ${new URL(next).origin}${new URL(next).pathname} (${res.status()})`).toBeTruthy();
      next = new URL(location as string, next).href;
    }
    expect(next).toMatch(/^towhom:\/\/auth\/callback\?/);
    expect(new URL(next).searchParams.get('error')).toBeNull();
    await app.evaluate(({ app: a }, url) => a.emit('open-url', { preventDefault: () => undefined }, url), next);

    const signedIn = win.locator('[data-session="signed-in"]');
    await expect(signedIn).toBeVisible({ timeout: 60_000 });
    await expect(win.locator('#signed-in-title')).toHaveAttribute('data-instance-official', 'false');

    // the seeded message and the one sent from the web
    await withCalls(calls, () => readAndSend(win, 'electron', 2));
    expect(errors).toEqual([]);
  } finally {
    await app?.close().catch(() => undefined);
    await browserSide.dispose();
    x?.stop();
    rmSync(work, { recursive: true, force: true });
  }
});
