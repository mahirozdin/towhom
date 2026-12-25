// SPDX-License-Identifier: AGPL-3.0-only
// P6.10 — E04 offline + reconnect (docs/quality/acceptance-matrix.md): "pending action survives restart, reconciles
// exactly once", on the web (Chromium, Vite dev server) and in the Electron shell (app://towhom test build), in
// verify:smoke. The real client parts run in the page (store Worker on OPFS, key store of the surface, network layer,
// mail runtime, mail screen; e2e/harness/offline.tsx); the backend is the fake provider (e2e/fake-backend.ts).
// Flow: sync online → connection lost → archive a message and send a composed message (held by Undo Send, P12.02,
// then queued) → restart (reload / relaunch)
// while still offline → both are still pending, once → connection back, first action response lost → the archive is
// applied at the provider exactly once (one resend with the same idempotency key, replayed) and leaves the outbox;
// the queued send reaches the backend exactly once, under its unchanged send key, and leaves the local queue (the
// mail runtime dispatches queued sends on every run, P8 review r1).
// P20.03: the shipped app over the real sign-in (session-support.ts): the restart happens offline, the session goes on
// from its sealed record, the cached mail is there and the queued send leaves once after the connection returns.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import { buildHarness, launchShell, shellEnv, virtualDisplay } from './electron-support';
import { E2EBackend } from './fake-backend';
import { test } from './network-change';
import { SessionBackend, offlineRestart } from './session-support';

const ACCOUNT = 'acc-e2e';
const HARNESS = '/e2e/harness/offline.html';

interface E2EState {
  actions: { state: string; idempotencyKey: string; kind: string; messageIds: string[]; attempts: number }[];
  drafts: { status: string; sendKey: string | null; subject: string }[];
}

const state = (page: Page): Promise<E2EState> => page.evaluate(async () => {
  const h = (globalThis as unknown as { __towhomE2E: { opened: Promise<unknown>; actions(): Promise<E2EState['actions']>; drafts(): Promise<E2EState['drafts']> } }).__towhomE2E;
  await h.opened;
  return { actions: await h.actions(), drafts: await h.drafts() };
});

const rows = (page: Page) => page.locator('.inbox-row');

/** The round trip on one surface. `restart` closes the app and returns the page of the relaunched one. */
async function roundTrip(first: Page, fake: E2EBackend, restart: () => Promise<Page>): Promise<void> {
  const errors: string[] = [];
  const watch = (p: Page) => p.on('pageerror', (e) => errors.push(e.message));
  watch(first);
  let unanswered = 0;
  first.on('requestfailed', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/v1/actions')) unanswered++;
  });

  // 1. online: the snapshot fills the local store
  await expect(first.locator('#app-root')).toHaveAttribute('data-runtime', 'online', { timeout: 20_000 });
  await expect(rows(first)).toHaveCount(3);

  // 2. the connection drops; archive the newest message and send a new one
  fake.online = false;
  await expect(first.locator('#app-root')).toHaveAttribute('data-runtime', 'offline', { timeout: 10_000 });
  const target = await rows(first).first().getAttribute('data-message-id');
  expect(target).toBeTruthy();
  await rows(first).first().click();
  await first.locator('[data-action="archive"]').click();
  await expect(rows(first)).toHaveCount(2);
  await expect(first.locator(`.inbox-row[data-message-id="${target}"]`)).toHaveCount(0);
  await first.getByRole('button', { name: 'New message', exact: true }).click();
  await first.locator('#composer-to').fill('ayse.yilmaz@example.com.tr');
  await first.locator('#composer-subject').fill('Teklif: çğıöşü — 東京');
  await first.locator('#composer-body').fill('Merhaba,\nçevrimdışı yazıldı.');
  // P12.02 Undo Send: the send is held for the chosen window (shortest, 5 s) before it is queued for the dispatcher
  await first.locator('#composer-undo').selectOption('5');
  await first.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(first.locator('form.composer')).toHaveAttribute('data-composer', 'holding');
  await expect(first.locator('form.composer')).toHaveAttribute('data-composer', 'queued', { timeout: 15_000 });
  const before = await state(first);
  expect(before.actions).toHaveLength(1);
  expect(before.actions[0]).toMatchObject({ kind: 'archive', messageIds: [target] });
  const key = before.actions[0]?.idempotencyKey as string;
  expect(before.drafts.filter((d) => d.status === 'pending_send')).toHaveLength(1);
  const sendKey = before.drafts[0]?.sendKey;
  expect(sendKey).toBeTruthy();
  expect(fake.b.received).toHaveLength(0);
  // a long outage: the archive is resent (and fails) more often than the outbox's default budget of 8 sends allows,
  // yet it stays pending with its key (P6 review r1); a send nothing answered uses up no attempt (P20.01)
  await expect.poll(() => unanswered, { timeout: 20_000 }).toBeGreaterThan(8);
  await expect.poll(async () => (await state(first)).actions.map((a) => [a.state, a.idempotencyKey, a.attempts]),
    { timeout: 10_000 }).toEqual([['RETRY_WAIT', key, 0]]);
  expect(fake.b.received).toHaveLength(0);

  // 3. restart while still offline: both are still pending, once, with the same keys
  const page = await restart();
  watch(page);
  await expect(page.locator('#app-root')).toHaveAttribute('data-runtime', 'offline', { timeout: 20_000 });
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator(`.inbox-row[data-message-id="${target}"]`)).toHaveCount(0);
  const after = await state(page);
  expect(after.actions.map((a) => [a.kind, a.idempotencyKey])).toEqual([['archive', key]]);
  expect(after.drafts.map((d) => [d.status, d.sendKey, d.subject])).toEqual([['pending_send', sendKey, 'Teklif: çğıöşü — 東京']]);
  expect(fake.b.received).toHaveLength(0);
  expect(fake.sends).toHaveLength(0);
  expect(fake.foldersOf(target as string)).toEqual([fake.inbox]);

  // 4. connection back; the first answer to the action is lost after the backend applied it
  fake.loseNextActionResponse = true;
  fake.online = true;
  await expect.poll(async () => (await state(page)).actions.length, { timeout: 20_000 }).toBe(0);
  await expect(page.locator('#app-root')).toHaveAttribute('data-runtime', 'online', { timeout: 10_000 });
  expect(fake.b.received.map((r) => r.key)).toEqual([key, key]);
  expect(fake.b.applied.map((r) => r.key)).toEqual([key]);
  expect(fake.foldersOf(target as string)).toEqual([fake.archive]);
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator(`.inbox-row[data-message-id="${target}"]`)).toHaveCount(0);
  await expect(page.locator('.inbox-row[data-pending="true"]')).toHaveCount(0);

  // 5. the queued send went out once under its send key and left the local queue; later runs send nothing again
  await expect.poll(async () => (await state(page)).drafts.length, { timeout: 20_000 }).toBe(0);
  expect(fake.sends.map((x) => x.key)).toEqual([sendKey]);
  const sends = fake.b.received.length;
  await page.waitForTimeout(1500);
  expect(fake.b.received).toHaveLength(sends);
  expect(fake.sends).toHaveLength(1);
  expect(errors).toEqual([]);
}

test('web: offline archive and send survive a reload and reconcile exactly once', async ({ page }) => {
  test.setTimeout(90_000);
  const fake = new E2EBackend(ACCOUNT);
  await page.route('**/api/v1/**', fake.handle);
  await page.goto(HARNESS);
  await roundTrip(page, fake, async () => {
    await page.reload();
    return page;
  });
});

test('web: the shipped app signs in, restarts offline with its mail, and the queued send leaves once (P20.03)', async ({ page }) => {
  test.setTimeout(120_000);
  const fake = new SessionBackend();
  await page.route((url) => url.pathname.startsWith('/api/'), fake.handle);
  await page.goto('/');
  await offlineRestart(page, fake, async () => {
    await page.reload();
    return page;
  });
});

// ── Electron ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Backend of the Electron test build: a loopback origin nothing listens on; the requests are routed to the fake. */
const ELECTRON_BACKEND = 'http://127.0.0.1:9';

test('electron: offline archive and send survive a relaunch and reconcile exactly once', async () => {
  test.setTimeout(180_000);
  const work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-electron-'));
  const x = await virtualDisplay();
  let app: ElectronApplication | null = null;
  try {
    const dist = join(work, 'dist');
    await buildHarness(dist, 'e2e/harness/offline.html', ELECTRON_BACKEND);
    const fake = new E2EBackend(ACCOUNT);
    const env = shellEnv({ dist, userData: join(work, 'profile'), page: HARNESS, work, display: x?.display ?? null });
    const launch = async (): Promise<Page> => {
      app = await launchShell(env);
      await app.context().route(`${ELECTRON_BACKEND}/api/v1/**`, fake.handle);
      const win = await app.firstWindow();
      await win.waitForURL(`app://towhom${HARNESS}`);
      expect(await win.evaluate(() => typeof (globalThis as { towhomShell?: { kind?: string } }).towhomShell?.kind)).toBe('string');
      return win;
    };
    const first = await launch();
    await roundTrip(first, fake, async () => {
      await (app as ElectronApplication | null)?.close();
      return launch();
    });
  } finally {
    await (app as ElectronApplication | null)?.close().catch(() => undefined);
    x?.stop();
    rmSync(work, { recursive: true, force: true });
  }
});

test('electron: the shipped app signs in, relaunches offline with its mail, and the queued send leaves once (P20.03)', async () => {
  test.setTimeout(180_000);
  const work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-session-'));
  const x = await virtualDisplay();
  let app: ElectronApplication | null = null;
  try {
    const dist = join(work, 'dist');
    await buildHarness(dist, 'index.html', ELECTRON_BACKEND);
    const fake = new SessionBackend();
    const env = shellEnv({ dist, userData: join(work, 'profile'), page: '/index.html', work, display: x?.display ?? null });
    const launch = async (): Promise<Page> => {
      app = await launchShell(env);
      await app.context().route(`${ELECTRON_BACKEND}/api/**`, fake.handle);
      // the system browser: record what the app asks the OS to open
      await app.evaluate(({ shell }) => {
        const opened: string[] = [];
        (globalThis as { __opened?: string[] }).__opened = opened;
        shell.openExternal = async (url: string) => void opened.push(url);
      });
      const win = await app.firstWindow();
      await win.waitForURL('app://towhom/index.html');
      return win;
    };
    await offlineRestart(await launch(), fake, async () => {
      await (app as ElectronApplication | null)?.close();
      return launch();
    }, async (f) => {
      const shell = app as unknown as ElectronApplication;
      const opened = () => shell.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);
      await expect.poll(async () => (await opened()).length, { timeout: 15_000 }).toBe(1);
      f.authorize = new URL((await opened())[0] as string);
      await shell.evaluate(({ app: a }, url) => a.emit('open-url', { preventDefault: () => undefined }, url), f.callback());
    });
  } finally {
    await (app as ElectronApplication | null)?.close().catch(() => undefined);
    x?.stop();
    rmSync(work, { recursive: true, force: true });
  }
});
