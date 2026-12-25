// SPDX-License-Identifier: AGPL-3.0-only
// P12.09 — E01 six-surface journeys (docs/quality/acceptance-matrix.md E01: "Sign-in, connect, read, compose and send
// work on web, iOS, Android, macOS, Windows, Linux from the same build of the client codebase"). The machine part runs
// in Chromium, Firefox and WebKit (journeys.spec.ts) and in the Electron shell (journeys-electron.spec.ts), all four in
// verify:smoke (playwright.surfaces.config.ts); iOS, Android and the desktop OSes other than Linux are MV-03.
// Expected:
//   * sign-in + connect, in the shipped app (index.html → src/main.tsx): the start page reaches the backend; Connect
//     verifies the server; "Continue in your browser" opens the server's authorize URL with this surface's platform,
//     device ID, PKCE S256 and exact redirect URI; the redirect back (web: /auth/callback, Electron: the
//     towhom://auth/callback deep link) is redeemed once at POST /v1/auth/token with the verifier; the signed-in view
//     shows the official server and this device in the device list; onboarding connects an iCloud mailbox with its
//     app password (the password goes once to POST /v1/accounts, with the session's bearer token) and runs steps
//     4 → 6 to the end; sign-out revokes the session at the backend (DELETE /v1/sessions/current) and returns to the
//     sign-in screen; nothing else is requested and no page error happens;
//   * read → compose → send, on the mail screen over the real store, runtime and body source (e2e/harness/journey.tsx,
//     because the shipped app opens no mail session yet: TODO P8.33 / P12.13): the snapshot fills the list; opening a
//     message shows its body, fetched through a stream grant, in the sandboxed reader frame; a new message is sent
//     after the Undo Send hold and reaches the backend exactly once;
//   * the surface's adapter reports exactly the capabilities the published matrix lists for it
//     (docs/product/capability-matrix.md).
import { expect, type Page, type Route } from '@playwright/test';
import { API_VERSION } from '../src/generated/api';
import { E2EBackend } from './fake-backend';

export const MAIL_HARNESS = '/e2e/harness/journey.html';
export const JOURNEY_ACCOUNT = 'acc-journey';
const CONNECTED = 'acc-icloud';
const ORG_JOURNEY = '01900000-0000-7000-8000-0000000c0a01';
const CODE = 'twc_journey-one-time';
const ACCESS = 'twa_journey-access';

// ── fake product backend (sign-in, sessions, onboarding) ─────────────────────────────────────────────────────

const apiMinor = (v: string) => v.split('.').slice(0, 2).join('.');
const err = (code: string) => ({ error: { code, message: code, retryable: false, request_id: 'req_journey' } });

/**
 * The backend the shipped app talks to during sign-in and onboarding, answered through request routing (everything
 * under the build's official `/api` base). It records what arrived so the journey can check the protocol.
 */
export class ProductBackend {
  /** What the server says it offers; P21.11: the journeys run with both flags, a server without them is in a11y.spec.ts. */
  features: string[] = ['classification', 'ai'];
  /** The user's custom boxes. */
  boxes: unknown[] = [];
  /** Requests that reached it: "METHOD /path". */
  readonly hits: string[] = [];
  /** Requests it had no answer for. */
  readonly misses: string[] = [];
  authorize: URL | null = null;
  readonly tokenBodies: Record<string, string>[] = [];
  readonly connects: { body: Record<string, unknown>; bearer: string | undefined }[] = [];
  readonly revoked: string[] = [];

  /** The redirect the server's sign-in page sends the browser back with. */
  callback(): string {
    const a = this.authorize;
    if (!a) throw new Error('no authorize request yet');
    const back = new URL(a.searchParams.get('redirect_uri') ?? '');
    back.searchParams.set('code', CODE);
    back.searchParams.set('state', a.searchParams.get('state') ?? '');
    return back.href;
  }

  readonly handle = async (route: Route): Promise<void> => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*?\/api(?=\/)/, '');
    const method = req.method();
    this.hits.push(`${method} ${path}`);
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
    const bearer = req.headers()['authorization'];
    const authed = bearer === `Bearer ${ACCESS}`;
    const session = { session_id: 'ses-journey', device_id: this.authorize?.searchParams.get('device_id') ?? '',
      platform: this.authorize?.searchParams.get('platform') ?? '', authenticated_at: '2026-12-13T09:00:00Z',
      expires_at: '2027-01-12T09:00:00Z', current: true };
    if (method === 'GET' && path === '/health') return reply(200, { status: 'ok', provider: 'fake' });
    if (method === 'GET' && path === '/v1/capabilities') {
      return reply(200, { instance: { name: 'ToWhom', official: true }, api: { current: API_VERSION, supported: [apiMinor(API_VERSION)] },
        features: this.features, push: { web_push: false, mobile: 'none' } });
    }
    if (method === 'GET' && path === '/v1/auth/authorize') {
      // the server's sign-in page: the user signs in there and the page sends the browser back to the redirect URI
      // (a page, not a 302: WebKit's request routing cannot answer a navigation with a redirect status)
      this.authorize = url;
      const back = this.callback().replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return route.fulfill({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' },
        body: `<!doctype html><meta http-equiv="refresh" content="0;url=${back}"><title>Signed in</title>` });
    }
    if (method === 'POST' && path === '/v1/auth/token') {
      const body = req.postDataJSON() as Record<string, string>;
      this.tokenBodies.push(body);
      if (body['code'] !== CODE || this.tokenBodies.length > 1) return reply(400, err('bad_request'));
      return reply(200, { access_token: ACCESS, token_type: 'Bearer', expires_in: 600, refresh_token: 'twr_journey', refresh_expires_in: 2_592_000 });
    }
    if (!authed) return reply(401, err('unauthorized'));
    if (method === 'GET' && path === '/v1/sessions') return reply(200, { sessions: this.revoked.length ? [] : [session] });
    if (method === 'DELETE' && path.startsWith('/v1/sessions/')) {
      const id = decodeURIComponent(path.slice('/v1/sessions/'.length));
      this.revoked.push(id);
      return reply(200, { session_id: id === 'current' ? session.session_id : id, current: id === 'current' });
    }
    const account = { account_id: CONNECTED, kind: 'personal', protocol: 'imap', provider_preset: 'icloud', connection_state: 'connected', revision: 1 };
    // P8.33 / P8 review r1: the signed-in app runs the mail runtimes — `GET /v1/me` names the organization, the
    // account list seeds the local store (the connected mailbox once onboarding connected it), and its change feed.
    if (method === 'GET' && path === '/v1/me') {
      return reply(200, { user_id: 'usr-journey', locale: 'en', organization_id: ORG_JOURNEY, organizations: [] });
    }
    if (method === 'GET' && path === '/v1/accounts') return reply(200, { accounts: this.connects.length ? [account] : [] });
    if (method === 'GET' && path === `/v1/accounts/${CONNECTED}/changes`) return reply(200, { changes: [], next_cursor: 'c1', has_more: false });
    if (method === 'POST' && path === '/v1/accounts') {
      this.connects.push({ body: req.postDataJSON() as Record<string, unknown>, bearer });
      return reply(201, { account: { ...account, connection_state: 'pending' }, next: 'none' });
    }
    if (method === 'GET' && path === `/v1/accounts/${CONNECTED}/snapshot`) return reply(200, { account, folders: [], messages: [], cursor: 'c1' });
    if (method === 'GET' && path === `/v1/accounts/${CONNECTED}/backfill`) {
      return reply(200, { account_id: CONNECTED, status: 'running', stage: 'recent', stage_done: 40, stage_total: 100, stages_done: 0,
        stages_total: 2, fetched: 40, skipped: 0 });
    }
    if (method === 'GET' && path === '/v1/ai/consent') return reply(200, { granted: false, version: '1' });
    if (method === 'GET' && path === '/v1/entitlements') return reply(200, { managed_ai_credits: false, ai_trial_days: 0 });
    if (method === 'GET' && /^\/v1\/accounts\/[^/]+\/sender-addresses$/.test(path)) {
      return reply(200, { declarable: true, addresses: [{ address: 'ayse@icloud.com', source: 'account', status: 'verified', usable: true }] });
    }
    if (method === 'GET' && path === '/v1/smart-boxes') return reply(200, { boxes: this.boxes });
    // the signed-in shell polls the approval queue (UX-16, P14.03); a fresh account has none
    if (method === 'GET' && path === '/v1/approvals') return reply(200, { approvals: [] });
    // The signed-in shell polls reminders, scheduled sends and working hours (P12.10).
    if (method === 'GET' && path === '/v1/reminders') return reply(200, { reminders: [] });
    if (method === 'GET' && path === '/v1/sends/scheduled') return reply(200, { sends: [] });
    if (method === 'GET' && path === '/v1/me/working-hours') return reply(200, { enabled: false, days: [], inside_now: true, revision: 0 });
    // P22.02: the way out is in Settings, which reads its lists when it opens
    if (method === 'GET' && path === '/v1/me/notification-previews') return reply(200, { granted: false, allowed_by_policy: true });
    if (method === 'GET' && path === '/v1/ai/byok-keys') return reply(200, { keys: [] });
    if (method === 'GET' && path === '/v1/models') return reply(200, { revision: 1, models: [] });
    if (method === 'GET' && path === '/v1/agent-grants') return reply(200, { grants: [] });
    if (method === 'GET' && path === '/v1/webhooks') return reply(200, { webhooks: [] });
    if (method === 'GET' && path === '/v1/telemetry/consent') return reply(200, { opted_in: false });
    this.misses.push(`${method} ${path}`);
    return reply(404, err('not_found'));
  };
}

/** How a surface finishes the sign-in after the app opened the authorize URL outside itself. */
export interface SignInSurface {
  /** The platform the surface reports at sign-in (`web`; Electron: the desktop OS). */
  platform: string;
  /** The exact redirect URI it registers. */
  redirectUri(page: Page): string;
  /**
   * Called right after "Continue in your browser". Web: nothing (the routed authorize answer redirects the tab).
   * Electron: take the URL the shell opened in the system browser and deliver the redirect as a deep link.
   */
  completeSignIn(fake: ProductBackend): Promise<void>;
  /**
   * Called once the start page reached the backend, before Connect. Android (P12.14): stand in for the system browser
   * view by recording what the app asks the Browser plugin to open.
   */
  beforeSignIn?(page: Page): Promise<void>;
}

/** Sign-in, connect a mailbox and sign out in the shipped app at `appUrl`. */
export async function signInAndConnect(page: Page, appUrl: string, fake: ProductBackend, surface: SignInSurface): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(appUrl);
  await expect(page.locator('#app-root')).toHaveAttribute('data-backend', 'ok', { timeout: 20_000 });
  await surface.beforeSignIn?.(page);

  // sign-in: verify the (official) server, continue in the system browser
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();
  await surface.completeSignIn(fake);
  await expect.poll(() => fake.authorize?.href ?? '', { timeout: 15_000 }).not.toBe('');
  const q = (fake.authorize as URL).searchParams;
  expect(q.get('platform')).toBe(surface.platform);
  expect(q.get('device_id')?.length ?? 0).toBeGreaterThan(0);
  expect(q.get('code_challenge_method')).toBe('S256');
  expect(q.get('redirect_uri')).toBe(surface.redirectUri(page));

  // signed in: the code was redeemed once with the verifier; without a mailbox onboarding is the one screen (P22.02)
  const signedIn = page.locator('[data-session="signed-in"]');
  await expect(signedIn).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#signed-in-title')).toHaveAttribute('data-instance-official', 'true');
  expect(fake.tokenBodies).toHaveLength(1);
  expect(fake.tokenBodies[0]).toMatchObject({ grant_type: 'authorization_code', code: CODE, redirect_uri: surface.redirectUri(page) });
  expect(fake.tokenBodies[0]?.['code_verifier']?.length ?? 0).toBeGreaterThanOrEqual(43);
  // onboarding step 3: iCloud with an app password, sent once with the session's token
  await expect(signedIn).toContainText('Step 3 of 6');
  await page.getByRole('button', { name: 'iCloud Mail', exact: true }).click();
  await page.locator('#password-email').fill('ayse.yilmaz@icloud.com');
  await page.locator('#password-secret').fill('abcd-efgh-ijkl-mnop');
  await page.locator('#password-secret').press('Enter');
  await expect(signedIn).toContainText('Step 4 of 6');
  expect(fake.connects).toEqual([{
    body: { provider_preset: 'icloud', protocol: 'imap', email: 'ayse.yilmaz@icloud.com', auth_method: 'app_password', secret: 'abcd-efgh-ijkl-mnop' },
    bearer: `Bearer ${ACCESS}`,
  }]);
  // steps 4 → 6, skipping what is optional
  await page.getByRole('button', { name: 'Continue to your inbox', exact: true }).click();
  await expect(signedIn).toContainText('Step 5 of 6');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(signedIn).toContainText('Step 6 of 6');
  await page.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await expect(page.locator('.onboarding')).toHaveCount(0);
  expect(fake.connects).toHaveLength(1);
  // P8 review r1: the mail runtimes learn the connected mailbox from the account list and start syncing it.
  await expect.poll(() => fake.hits.includes(`GET /v1/accounts/${CONNECTED}/snapshot`), { timeout: 45_000 }).toBe(true);

  // P20.02: with the store open and nothing unsent the sign-out asks nothing; its button is in Settings, beside this device
  // in the device list. Playwright's WebKit has no OPFS in this
  // context, so its store never opens: the mail cannot show, the way out comes while the app is still opening, and the app
  // asks, because it cannot count what would be lost.
  const counts = page.context().browser()?.browserType().name() !== 'webkit';
  if (counts) {
    await expect(signedIn).toHaveAttribute('data-screen', 'mail', { timeout: 45_000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.locator('[data-security="sessions"] li[data-current="true"]')).toBeVisible();
  }

  // sign-out revokes the session at the backend and returns to the sign-in screen
  await page.locator('[data-action="sign-out"]').click();
  if (!counts) await page.getByRole('button', { name: 'Sign out and delete', exact: true }).click();
  await expect(page.locator('section.signin')).toBeVisible();
  await expect(signedIn).toHaveCount(0);
  await expect.poll(() => fake.revoked).toEqual(['current']);

  expect(fake.misses).toEqual([]);
  expect(errors).toEqual([]);
}

// ── read → compose → send ────────────────────────────────────────────────────────────────────────────────────

export const BODY = 'Merhaba Ayşe,\nperşembe 10:00 toplantısı için gündem ekte değil, burada: bütçe ve 東京 ofisi.';

/** The fake provider of the mail half: three inbox messages with plain-text bodies. */
export function mailBackend(): E2EBackend {
  const fake = new E2EBackend(JOURNEY_ACCOUNT);
  for (const id of fake.b.messages.keys()) fake.bodies.set(id, BODY);
  return fake;
}

type Drafts = { status: string; subject: string }[];
const drafts = (page: Page): Promise<Drafts> => page.evaluate(async () => {
  const h = (globalThis as unknown as { __towhomE2E: { opened: Promise<unknown>; drafts(): Promise<Drafts> } }).__towhomE2E;
  await h.opened;
  return h.drafts();
});

/** Read a message, compose a new one and send it, on the mail harness at `harnessUrl`. */
export async function readComposeSend(page: Page, harnessUrl: string, fake: E2EBackend): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(harnessUrl);
  await expect(page.locator('#app-root')).toHaveAttribute('data-runtime', 'online', { timeout: 20_000 });
  const rows = page.locator('.inbox-row');
  await expect(rows).toHaveCount(3);

  // read: the body comes through a stream grant and shows in the sandboxed reader frame
  await rows.first().click();
  const reader = page.locator('article.reader');
  await expect(reader).toHaveAttribute('data-reader', 'ready', { timeout: 15_000 });
  const frame = reader.locator('iframe.reader-frame').first();
  await expect(frame).toHaveAttribute('sandbox', 'allow-same-origin');
  await expect(page.frameLocator('article.reader iframe.reader-frame').first().locator('body')).toContainText('bütçe ve 東京 ofisi');
  expect(fake.hits.filter((p) => p.endsWith('/stream-grant'))).toHaveLength(1);

  // compose and send: held for the Undo Send window, then sent exactly once
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  await page.locator('#composer-to').fill('mehmet.ozturk@example.com.tr');
  await page.locator('#composer-subject').fill('Gündem: perşembe 10:00');
  await page.locator('#composer-body').fill('Merhaba Mehmet,\ngündem için teşekkürler. — Ayşe');
  const undo = page.locator('#composer-undo');
  if (await undo.count()) await undo.selectOption('5');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const confirm = page.locator('[data-action="confirm-send"]');
  if (await confirm.count()) await confirm.click();
  await expect.poll(() => fake.sends.length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await drafts(page)).length, { timeout: 20_000 }).toBe(0);
  await page.waitForTimeout(1000);
  expect(fake.sends).toHaveLength(1);
  expect(errors).toEqual([]);
}

// ── capability matrix (published table: e2e/capability-matrix.ts) ──────────────────────────────────────────────

export { type MatrixSurface, publishedMatrix } from './capability-matrix';

/** What the adapter of the page's surface reports (read from the mail harness). */
export const reportedCapabilities = (page: Page): Promise<Record<string, boolean>> => page.evaluate(() =>
  (globalThis as unknown as { __towhomE2E: { capabilities(): Record<string, boolean> } }).__towhomE2E.capabilities());
