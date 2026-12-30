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
//   * folders (P25.09): two browsers of one user agree on a folder, its filter, an undo and its deletion without a reload;
//   * password (P20.13, ADR-0033) — alice's password changes on the mail server: the app says the mailbox needs a
//     sign-in, and the server's own log shows ONE refused login of the worker and the api together, also after the user
//     opened a message and the retry time passed. The new password entered in the app resumes the same account with its
//     scheduled send. With the mail server cut off the network the app says "Sync problems", never "Needs sign-in".
// infra/compose/e2e/run.sh then finds both sent messages in the mailbox over IMAPS.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, request, test, type ElectronApplication, type Browser, type Page } from '@playwright/test';
import { CLIENT, launchShell, shellEnv, virtualDisplay } from './electron-support';
import { shortUndo } from './session-support';

const SERVER = process.env['SELFHOST_URL'] ?? '';
const CODE = process.env['SELFHOST_BOOTSTRAP_CODE'] ?? '';
const MAIL_USER = process.env['SELFHOST_MAIL_USER'] ?? '';
const MAIL_PASSWORD = process.env['SELFHOST_MAIL_PASSWORD'] ?? '';
const SEED_SUBJECT = process.env['SELFHOST_SEED_SUBJECT'] ?? '';
const TOKEN = process.env['SELFHOST_SEED_TOKEN'] ?? '';
const NEW_PASSWORD = process.env['SELFHOST_MAIL_NEW_PASSWORD'] ?? '';
const MAIL_CONTAINER = process.env['SELFHOST_MAIL_CONTAINER'] ?? '';
const MAIL_NETWORK = process.env['SELFHOST_MAIL_NETWORK'] ?? '';
const MAIL_CA = process.env['SELFHOST_MAIL_CA'] ?? '';
const MAIL_HOST = 'mail.towhom.test';

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  // run.sh provides the stack; without it this spec must fail, never pass silently
  for (const [k, v] of Object.entries({ SERVER, CODE, MAIL_USER, MAIL_PASSWORD, SEED_SUBJECT, TOKEN,
    NEW_PASSWORD, MAIL_CONTAINER, MAIL_NETWORK, MAIL_CA })) {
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
  // All Inbox: every message of the provider's INBOX, whatever the decision model says; that folder has no row of its own (P24.07)
  const inbox = page.locator('.tree-item[data-view="all"]');
  await expect(inbox).toBeVisible({ timeout: 120_000 });
  await inbox.click();
  const rows = page.locator('.inbox-row');
  await expect(rows).toHaveCount(before, { timeout: 120_000 });
  await expect(rows.filter({ hasText: SEED_SUBJECT })).toHaveCount(1, { timeout: 120_000 });
  await openMessageWith(page, `ilk mesaj: ${TOKEN}`);

  const subject = `Self-host ${surface} ${TOKEN}`;
  const marker = `${surface} üzerinden ${TOKEN}`;
  await shortUndo(page);
  await page.getByRole('button', { name: 'New message', exact: true }).first().click();
  await page.locator('#composer-to').fill(MAIL_USER);
  await page.locator('#composer-subject').fill(subject);
  await page.locator('#composer-body').fill(`Merhaba, bu mesaj ${marker} kendi sunucumuzdan gönderildi.`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const confirm = page.locator('[data-action="confirm-send"]');
  if (await confirm.count()) await confirm.click();
  // SMTP submission → the mailbox → the worker's sync → the client's change feed
  await expect(rows).toHaveCount(before + 1, { timeout: 180_000 });
  await expect(rows.filter({ hasText: subject })).toHaveCount(1, { timeout: 120_000 });
  await openMessageWith(page, marker);
  console.log(`selfhost ${surface}: read the seeded message and sent "${subject}", which came back into the INBOX and opened`);
}

/**
 * P25.09, row 14: two browsers of one user, nothing reloaded. The first makes a folder, the second gives it a filter on the folder's page
 * and reads its changes, the first follows with line and list and deletes the folder, the second leaves it for the start view.
 */
async function folderInTwoBrowsers(browser: Browser, first: Page): Promise<void> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const second = await context.newPage();
  const errors: string[] = [];
  second.on('pageerror', (e) => errors.push(e.message));
  await second.goto(`${SERVER}/`);
  await second.getByRole('button', { name: 'Continue in your browser', exact: true }).click({ timeout: 30_000 });
  await expect(second.locator('[data-session="signed-in"]')).toBeVisible({ timeout: 60_000 });
  const name = `Klasör ${TOKEN}`;
  const own = (page: Page) => page.locator('[data-kind="user-folder"]', { hasText: name });
  await first.locator('[data-action="folder-new"]').click();
  await first.locator('#folder-name').fill(name);
  await first.locator('[data-action="folder-save"]').click();
  await expect(first.locator('#workspace-list-title')).toHaveText(name);
  await expect(first.locator('.filter-line')).toContainText('No filter.');

  await own(second).click({ timeout: 60_000 });
  await second.locator('[data-action="filter-line"]').click();
  await second.locator('.filter-place .value-input').fill(MAIL_USER);
  await second.keyboard.press('Enter');
  await second.locator('.filter-place [data-action="folder-save"]').click();
  await expect(second.locator('.filter-line')).toContainText(MAIL_USER, { timeout: 30_000 });
  await expect(first.locator('.filter-line')).toContainText(MAIL_USER, { timeout: 60_000 });
  await expect(first.locator('.inbox-row')).not.toHaveCount(0, { timeout: 60_000 });
  expect(await first.locator('.inbox-row').count()).toBe(await second.locator('.inbox-row').count());

  await second.locator('[data-action="folder-page-more"]').click();
  await second.locator('[data-menu-item="changes"]').click();
  await expect(second.locator('.change-what')).toHaveText([`${MAIL_USER} added`, 'Folder created'], { timeout: 30_000 });
  await second.locator('.change-row').first().locator('[data-action="undo-change"]').click();
  await expect(second.locator('.change-said')).toHaveText('Filter change undone.', { timeout: 30_000 });
  await second.locator('[data-action="changes-close"]').click();
  await expect(first.locator('.filter-line')).toContainText('No filter.', { timeout: 60_000 });

  await first.locator('[data-action="folder-page-more"]').click();
  await first.locator('[data-menu-item="delete"]').click();
  await first.locator('[data-action="folder-delete"]').click();
  await expect(own(second)).toHaveCount(0, { timeout: 60_000 });
  await expect(second.locator('.workspace')).not.toHaveAttribute('data-selection', /^user-folder:/);
  expect(errors).toEqual([]);
  await context.close();
  console.log(`selfhost folders: "${name}" made in one browser, filtered and undone in another, deleted in the first; both agreed without a reload`);
}

test('web: the official web client signs in with the bootstrap code, connects Stalwart, reads and sends', async ({ browser }) => {
  test.setTimeout(600_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const calls = recordCalls(page);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${SERVER}/`);
  await expect(page.locator('#app-root')).toHaveAttribute('data-backend', 'ok', { timeout: 30_000 });
  // the server this page comes from is new to this browser: it names itself, with the field for the setup code (P22.37)
  const setup = page.locator('#signin-setup-code');
  await expect(setup).toBeVisible({ timeout: 20_000 });
  await setup.fill(CODE);
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();

  const signedIn = page.locator('[data-session="signed-in"]');
  await expect(signedIn).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#signed-in-title')).toHaveAttribute('data-instance-official', 'false');

  // onboarding step 3: the mail server as "Other", IMAP + SMTP over implicit TLS
  await expect(signedIn).toContainText('Step 3 of 4');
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
  await expect(signedIn).toContainText('Step 4 of 4', { timeout: 90_000 });
  await page.getByRole('button', { name: 'Continue to your inbox', exact: true }).click();
  await expect(signedIn).toHaveAttribute('data-screen', 'mail', { timeout: 60_000 });

  await withCalls(calls, () => readAndSend(page, 'web', 1));
  await withCalls(calls, () => folderInTwoBrowsers(browser, page));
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
    await win.locator('[data-action="server-change"]').click();
    await win.locator('#signin-server-address').fill(`${SERVER}/api`);
    await win.getByRole('button', { name: 'Connect', exact: true }).click();
    // the shell admits the entered server's origin, the page reloads once and checks it by itself
    await expect(win.getByRole('button', { name: 'Continue in your browser', exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await connectSrc()).toEqual(["'self'", serverOrigin, serverOrigin.replace(/^https:/, 'wss:')]);
    await expect(win.locator('.signin-server')).toContainText(new URL(SERVER).host);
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

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
/** Runs provision.py against the run's mail server with the new password. */
function provision(command: string, port: number, ...args: string[]): void {
  const at = docker('port', MAIL_CONTAINER, `${port}/tcp`).split('\n').find((l) => l.startsWith('127.0.0.1:')) as string;
  execFileSync('python3', ['-I', resolve(CLIENT, '../../infra/compose/e2e/provision.py'), command,
    port === 8080 ? `http://${at}` : at.slice('127.0.0.1:'.length), ...args],
  { env: { ...process.env, E2E_MAIL_PASSWORD: NEW_PASSWORD }, timeout: 90_000, stdio: 'pipe' });
}
/** alice's logins in the mail server's own log, whatever the protocol or the process that made them. */
function serverLogins(kind: 'auth.failed' | 'auth.success'): string[] {
  // the server writes its events to stderr, which `docker logs` keeps apart
  const log = spawnSync('docker', ['logs', MAIL_CONTAINER], { encoding: 'utf8', timeout: 60_000 });
  expect(log.status, log.stderr).toBe(0);
  return `${log.stdout}\n${log.stderr}`.split('\n').filter((l) => l.includes(`(${kind})`) && l.includes(`"${MAIL_USER}"`));
}

test('web: a changed mailbox password is refused once, shown, and replaced in the same account', async ({ browser }) => {
  test.setTimeout(1_200_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const calls = recordCalls(page);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${SERVER}/`);
  await expect(page.locator('#signin-setup-code')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();
  await expect(page.locator('[data-session="signed-in"]')).toBeVisible({ timeout: 60_000 });

  await withCalls(calls, async () => {
    const mailbox = page.locator('[data-section="accounts"] [data-account]');
    await expect(mailbox).toHaveCount(1, { timeout: 120_000 });
    await expect(mailbox).toHaveAttribute('data-state', 'connected', { timeout: 120_000 });
    const accountId = await mailbox.getAttribute('data-account');
    await page.locator('.tree-item[data-view="all"]').click();
    const rows = page.locator('.inbox-row');
    const seeded = rows.filter({ hasText: SEED_SUBJECT });
    await expect(seeded).toHaveCount(1, { timeout: 120_000 });
    const before = await rows.count();

    // a send for tomorrow, held by the server
    await page.getByRole('button', { name: 'New message', exact: true }).first().click();
    await page.locator('#composer-to').fill(MAIL_USER);
    await page.locator('#composer-subject').fill(`Yarına ${TOKEN}`);
    await page.locator('#composer-body').fill('Bu mesaj yarın gidecek.');
    await page.locator('[data-action="schedule-open"]').click();
    await page.locator('[data-send-time="tomorrow"]').click();
    await page.locator('[data-action="schedule-send"]').click();
    const confirm = page.locator('[data-action="confirm-send"]');
    if (await confirm.count()) await confirm.click();
    await page.locator('[data-library="scheduled"]').click();
    const scheduled = page.locator('.reminder-item[data-operation-id][data-status="scheduled"]');
    await expect(scheduled).toHaveCount(1, { timeout: 120_000 });
    const operationId = await scheduled.getAttribute('data-operation-id');
    await page.locator('.tree-item[data-view="all"]').click();

    // the password changes at the provider
    expect(serverLogins('auth.success').length, 'the mail server logs sign-ins').toBeGreaterThan(0);
    expect(serverLogins('auth.failed')).toEqual([]);
    provision('password', 8080);
    const changedAt = Date.now();
    await expect(mailbox).toHaveAttribute('data-state', 'auth_required', { timeout: 120_000 });
    const shownAfter = Math.round((Date.now() - changedAt) / 1000);
    await expect(mailbox.locator('.tree-state')).toHaveText('Needs sign-in');
    expect(serverLogins('auth.failed')).toHaveLength(1);
    // The user goes on: a message this page never opened needs the provider, so the api is asked for it …
    const asked = page.waitForResponse((r) => /\/v1\/.*messages/.test(r.url()) && r.status() >= 400, { timeout: 30_000 });
    await seeded.click();
    await asked;
    // … and the worker's claims (5 s) and its retry after a failure (30 s) pass: nobody tries the password again.
    await page.waitForTimeout(45_000);
    expect(serverLogins('auth.failed'), 'refused logins of worker and api together').toHaveLength(1);
    await expect(mailbox).toHaveAttribute('data-state', 'auth_required');

    // the new password, in the same account
    const renew = page.locator(`.mail-list [data-account-id="${accountId}"]`); // over the list since P22.03
    await renew.locator('[data-action="mailbox-reconnect"]').click();
    await renew.locator('input[type="password"]').fill(NEW_PASSWORD);
    await renew.getByRole('button', { name: 'Save the new password', exact: true }).click();
    await expect(mailbox).toHaveAttribute('data-state', 'connected', { timeout: 120_000 });
    await expect(mailbox).toHaveCount(1);
    await expect(mailbox).toHaveAttribute('data-account', accountId as string);
    await page.locator('[data-library="scheduled"]').click();
    await expect(scheduled).toHaveAttribute('data-operation-id', operationId as string);
    await page.locator('.tree-item[data-view="all"]').click();
    const later = `Yeni parola ${TOKEN}`;
    provision('seed', 993, MAIL_CA, later, `sonra-${TOKEN}`);
    await expect(rows).toHaveCount(before + 1, { timeout: 180_000 });
    await expect(rows.filter({ hasText: later })).toHaveCount(1, { timeout: 120_000 });
    await rows.filter({ hasText: later }).click();
    await expect(page.frameLocator('article.reader iframe.reader-frame').first().locator('body'))
      .toContainText(`ilk mesaj: sonra-${TOKEN}`, { timeout: 60_000 });
    expect(serverLogins('auth.failed')).toHaveLength(1);

    // the network is cut: a sync problem, not a sign-in problem
    const seen = new Set<string | null>();
    const cutAt = Date.now();
    let degradedAfter: number;
    docker('network', 'disconnect', MAIL_NETWORK, MAIL_CONTAINER);
    try {
      await expect.poll(async () => {
        const state = await mailbox.getAttribute('data-state');
        seen.add(state);
        return state;
      }, { timeout: 120_000, intervals: [500] }).toBe('degraded'); // two failed attempts: 17–42 s on the live kit (P23.06)
      await expect(mailbox.locator('.tree-state')).toHaveText('Sync problems');
      degradedAfter = Math.round((Date.now() - cutAt) / 1000);
    } finally {
      docker('network', 'connect', '--alias', MAIL_HOST, MAIL_NETWORK, MAIL_CONTAINER);
    }
    await expect.poll(async () => {
      const state = await mailbox.getAttribute('data-state');
      seen.add(state);
      return state;
    }, { timeout: 180_000, intervals: [500] }).toBe('connected');
    expect([...seen].sort()).toEqual(['connected', 'degraded']);
    await page.locator('[data-library="scheduled"]').click(); // the Inbox is open; a list of its own since P22.03
    await expect(scheduled).toHaveAttribute('data-operation-id', operationId as string);
    expect(serverLogins('auth.failed')).toHaveLength(1);
    console.log(`selfhost password: refusal shown after ${shownAfter} s with 1 refused login in the server log; the new password resumed the same account; a cut network showed "Sync problems" after ${degradedAfter} s and all was well again after ${Math.round((Date.now() - cutAt) / 1000)} s`);
  });
  expect(errors).toEqual([]);
  await context.close();
});
