// SPDX-License-Identifier: AGPL-3.0-only
// P6.10 — E04 offline + reconnect (docs/quality/acceptance-matrix.md): "pending action survives restart, reconciles
// exactly once", on the web (Chromium, Vite dev server) and in the Electron shell (app://towhom test build), in
// verify:smoke. The real client parts run in the page (store Worker on OPFS, key store of the surface, network layer,
// mail runtime, mail screen; e2e/harness/offline.tsx); the backend is the fake provider (e2e/fake-backend.ts).
// Flow: sync online → connection lost → archive a message and send a composed message → restart (reload / relaunch)
// while still offline → both are still pending, once → connection back, first action response lost → the archive is
// applied at the provider exactly once (one resend with the same idempotency key, replayed) and leaves the outbox;
// the queued send is still exactly one, with its send key unchanged (its server leg is the send chain, TODO P8.09).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { E2EBackend } from './fake-backend';

const ACCOUNT = 'acc-e2e';
const HARNESS = '/e2e/harness/offline.html';
const CLIENT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = join(CLIENT, '..', 'shell-electron');

interface E2EState {
  actions: { state: string; idempotencyKey: string; kind: string; messageIds: string[] }[];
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
  await first.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(first.locator('form.composer')).toHaveAttribute('data-composer', 'queued');
  const before = await state(first);
  expect(before.actions).toHaveLength(1);
  expect(before.actions[0]).toMatchObject({ kind: 'archive', messageIds: [target] });
  const key = before.actions[0]?.idempotencyKey as string;
  expect(before.drafts.filter((d) => d.status === 'pending_send')).toHaveLength(1);
  const sendKey = before.drafts[0]?.sendKey;
  expect(sendKey).toBeTruthy();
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

  // 5. later runs send nothing again; the queued send stays exactly one with its key
  const sends = fake.b.received.length;
  await page.waitForTimeout(1500);
  expect(fake.b.received).toHaveLength(sends);
  expect((await state(page)).drafts.map((d) => [d.status, d.sendKey])).toEqual([['pending_send', sendKey]]);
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

// ── Electron ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Backend of the Electron test build: a loopback origin nothing listens on; the requests are routed to the fake. */
const ELECTRON_BACKEND = 'http://127.0.0.1:9';

/** A virtual X display for the shell on Linux (the host may have DISPLAY set without a running X server). */
async function virtualDisplay(): Promise<{ display: string; stop(): void } | null> {
  if (process.platform !== 'linux') return null;
  const x: ChildProcess = spawn('Xvfb', ['-displayfd', '3', '-nolisten', 'tcp', '-screen', '0', '1280x800x24'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const n = await new Promise<string>((resolve, reject) => {
    let out = '';
    x.stdio[3]?.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('\n')) resolve(out.trim());
    });
    x.on('error', reject);
    x.on('exit', (code) => reject(new Error(`Xvfb exited (${code})`)));
  });
  return { display: `:${n}`, stop: () => void x.kill() };
}

async function buildHarness(outDir: string): Promise<void> {
  const prev = { b: process.env['VITE_TOWHOM_BACKEND'], o: process.env['TOWHOM_BACKEND_ORIGIN'] };
  process.env['VITE_TOWHOM_BACKEND'] = `${ELECTRON_BACKEND}/api`;
  process.env['TOWHOM_BACKEND_ORIGIN'] = ELECTRON_BACKEND;
  try {
    const { build } = await import('vite');
    await build({
      configFile: join(CLIENT, 'vite.config.ts'),
      root: CLIENT,
      logLevel: 'warn',
      build: { outDir, emptyOutDir: true, sourcemap: false, rollupOptions: { input: join(CLIENT, 'e2e', 'harness', 'offline.html') } },
    });
  } finally {
    if (prev.b === undefined) delete process.env['VITE_TOWHOM_BACKEND'];
    else process.env['VITE_TOWHOM_BACKEND'] = prev.b;
    if (prev.o === undefined) delete process.env['TOWHOM_BACKEND_ORIGIN'];
    else process.env['TOWHOM_BACKEND_ORIGIN'] = prev.o;
  }
}

test('electron: offline archive and send survive a relaunch and reconcile exactly once', async () => {
  test.setTimeout(180_000);
  const work = mkdtempSync(join(process.env['TMPDIR'] ?? tmpdir(), 'towhom-e2e-electron-'));
  const x = await virtualDisplay();
  let app: ElectronApplication | null = null;
  try {
    const dist = join(work, 'dist');
    await buildHarness(dist);
    const electronBin = createRequire(join(SHELL, 'package.json'))('electron') as unknown as string;
    if (!existsSync(electronBin)) {
      // a fresh install: unpack the pinned runtime from the shared Electron cache, as the shell's own scripts do
      const r = spawnSync(join(SHELL, 'node_modules', '.bin', 'install-electron'), { cwd: SHELL, stdio: 'inherit' });
      expect(r.status, 'install-electron').toBe(0);
    }
    const fake = new E2EBackend(ACCOUNT);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'WAYLAND_DISPLAY') env[k] = v;
    Object.assign(env, {
      E2E_CLIENT_DIST: dist, E2E_USER_DATA: join(work, 'profile'), E2E_PAGE: HARNESS,
      // a session bus nobody listens on: a locked host keyring would otherwise hang safeStorage (and the main
      // process) on an unlock prompt no one can answer (see apps/shell-electron/tests/electron.test.cjs)
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(work, 'no-session-bus')}`,
      ...(x ? { DISPLAY: x.display, XDG_SESSION_TYPE: 'x11', ELECTRON_OZONE_PLATFORM_HINT: 'x11' } : {}),
    });
    // --no-sandbox: this Linux host blocks unprivileged user namespaces (see apps/shell-electron/tests/electron.test.cjs).
    const launch = async (): Promise<Page> => {
      app = await _electron.launch({
        executablePath: electronBin, args: ['--no-sandbox', join(SHELL, 'tests', 'fixtures', 'e2e-main.cjs')], env,
      });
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
