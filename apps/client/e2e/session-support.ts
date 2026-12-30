// SPDX-License-Identifier: AGPL-3.0-only
// P20.03 — the persisted session in the shipped app (index.html → src/main.tsx), driven over the real sign-in: a fake
// product backend in front of the fake provider (fake-backend.ts) that rotates refresh tokens as the real one does — a
// token presented again with its Idempotency-Key gets the same answer, with another key it is reuse and ends the
// session — so a client that loses or mixes up its stored credentials is signed out and the scenario fails.
// Used by offline.spec.ts (E04, web and Electron) and session.spec.ts (Chromium, Firefox, WebKit).
import { expect, type Page, type Route } from '@playwright/test';
import { API_VERSION } from '../src/generated/api';
import { E2EBackend } from './fake-backend';

export const SESSION_ACCOUNT = 'acc-session';
const ORG = '01900000-0000-7000-8000-0000000005e5';
const minor = (v: string) => v.split('.').slice(0, 2).join('.');
const err = (code: string) => ({ error: { code, message: code, retryable: false, request_id: 'req_session' } });

export class SessionBackend {
  readonly mail = new E2EBackend(SESSION_ACCOUNT);
  authorize: URL | null = null;
  /** Refreshes that reached the server. */
  readonly refreshes: { token: string; key: string }[] = [];
  /** Why the session ended, if it did. */
  ended: string | null = null;
  /** False: the mailbox takes no draft, so it is only on the device, and a sign-out would lose it (P22.47). */
  keepsDrafts = true;
  private generation = 0;
  private readonly answers = new Map<string, unknown>();

  get online(): boolean {
    return this.mail.online;
  }
  set online(on: boolean) {
    this.mail.online = on;
  }

  callback(): string {
    const back = new URL(this.authorize?.searchParams.get('redirect_uri') ?? '');
    back.searchParams.set('code', 'twc_session');
    back.searchParams.set('state', this.authorize?.searchParams.get('state') ?? '');
    return back.href;
  }

  /** What the server says it can do beyond the first version. */
  features: string[] = [];

  private pair() {
    const n = ++this.generation;
    return { access_token: `twa_${n}`, token_type: 'Bearer', expires_in: 600, refresh_token: `twr_${n}`, refresh_expires_in: 2_592_000 };
  }

  readonly handle = async (route: Route): Promise<void> => {
    if (!this.online) return route.abort('internetdisconnected');
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*?\/api(?=\/)/, '');
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
    if (!this.keepsDrafts && path === '/v1/drafts') return reply(503, { error: { code: 'provider_unavailable', message: 'unavailable', retryable: true, request_id: 'req_draft' } });
    if (path === '/health') return reply(200, { status: 'ok', provider: 'fake' });
    if (path === '/v1/capabilities') {
      return reply(200, { instance: { name: 'ToWhom', official: true }, api: { current: API_VERSION, supported: [minor(API_VERSION)] },
        features: this.features, push: { web_push: false, mobile: 'none' } });
    }
    if (path === '/v1/auth/authorize') {
      this.authorize = url;
      const back = this.callback().replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><meta http-equiv="refresh" content="0;url=${back}"><title>Signed in</title>` });
    }
    if (path === '/v1/auth/token') {
      const body = req.postDataJSON() as Record<string, string>;
      if (body['grant_type'] === 'authorization_code') return reply(200, this.pair());
      const token = body['refresh_token'] ?? '';
      const key = req.headers()['idempotency-key'] ?? '';
      this.refreshes.push({ token, key });
      const replay = this.answers.get(`${token} ${key}`);
      if (replay) return reply(200, replay);
      if (this.ended || token !== `twr_${this.generation}`) {
        this.ended ??= `refresh token ${token} presented again with another key`;
        return reply(401, err('unauthorized'));
      }
      const next = this.pair();
      this.answers.set(`${token} ${key}`, next);
      return reply(200, next);
    }
    if (this.ended || req.headers()['authorization'] !== `Bearer twa_${this.generation}`) return reply(401, err('unauthorized'));
    if (path === '/v1/me') return reply(200, { user_id: 'usr-session', locale: 'en', organization_id: ORG, organizations: [] });
    if (path === '/v1/accounts' && req.method() === 'GET') return reply(200, { accounts: [this.mail.b.account] });
    if (path === '/v1/sessions' || path === '/v1/approvals') return reply(200, { sessions: [], approvals: [] });
    if (path === '/v1/reminders') return reply(200, { reminders: [] });
    if (path === '/v1/sends/scheduled') return reply(200, { sends: [] });
    if (path === '/v1/me/working-hours') return reply(200, { enabled: false, days: [], inside_now: true, revision: 0 });
    return this.mail.handle(route);
  };
}

/** Finishes the sign-in outside the app (Electron); the browsers come back by themselves. */
export type CompleteSignIn = (fake: SessionBackend) => Promise<void>;

/** Signs in through the shipped screens; the mailbox's mail is listed afterwards. */
export async function signIn(page: Page, fake: SessionBackend, complete: CompleteSignIn = async () => undefined): Promise<void> {
  await page.getByRole('button', { name: 'Continue in your browser', exact: true }).click();
  await complete(fake);
  await expectMail(page);
}

/** The signed-in app with the three cached messages of the inbox, and never the sign-in form. */
export async function expectMail(page: Page): Promise<void> {
  await expect(page.locator('[data-session="signed-in"]')).toBeVisible({ timeout: 20_000 });
  await page.locator('.tree-item[data-view="all"]').click({ timeout: 20_000 });
  await expect(page.locator('.inbox-row')).toHaveCount(3, { timeout: 20_000 });
  await expect(page.locator('section.signin')).toHaveCount(0);
}

/**
 * Signing out asks about the one draft on this device, and the member stays. The app waits 3 s for the count and then asks
 * without numbers (P20.02), so a busy machine asks again. It has to ask each time: a sign-out without a question ends the
 * session, and nothing here finds its button again. Returns what each question named, in order (nothing without numbers).
 */
export async function asksAboutDraft(page: Page): Promise<string[][]> {
  const asked: string[][] = [];
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(async () => {
    await page.locator('[data-action="sign-out"]').click({ timeout: 5_000 });
    const question = page.getByRole('alertdialog');
    await expect(question).toBeVisible({ timeout: 10_000 });
    const drafts = await question.locator('[data-unsent]').allTextContents();
    await question.getByRole('button', { name: 'Stay signed in', exact: true }).click();
    asked.push(drafts);
    expect(drafts).toEqual(['Drafts: 1']);
  }).toPass({ timeout: 45_000 });
  return asked;
}

/** The shortest undo delay, chosen where the user chooses it. */
export async function shortUndo(page: Page): Promise<void> {
  await page.locator('[data-action="settings"]').click();
  await page.locator('[data-settings-page="reading"]').click();
  await page.locator('#settings-undo-send').selectOption('5');
  await page.locator('[data-action="settings-back"]').click();
}

/** A mail written and sent without a connection; it waits in the local queue. */
export async function sendOffline(page: Page, subject: string): Promise<void> {
  await shortUndo(page);
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  await page.locator('#composer-to').fill('ayse.yilmaz@example.com.tr');
  await page.locator('#composer-subject').fill(subject);
  await page.locator('#composer-body').fill('Merhaba,\nçevrimdışı yazıldı.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  // P21.06: the composer closes; the outgoing bar says that the message waits for the connection
  await expect(page.locator('.outgoing [data-send="waiting"]')).toBeVisible({ timeout: 15_000 });
}

/** The connection is back, and the page hears it. */
export async function reconnect(page: Page, fake: SessionBackend): Promise<void> {
  fake.online = true;
  await page.evaluate(() => void globalThis.dispatchEvent(new Event('online')));
}

/**
 * E04 over the real sign-in: sign in, lose the connection, send a mail, restart while offline (the cached mail is
 * there), reconnect: the mail leaves once and the session is still the same.
 */
export async function offlineRestart(first: Page, fake: SessionBackend, restart: () => Promise<Page>, complete?: CompleteSignIn): Promise<void> {
  const errors: string[] = [];
  first.on('pageerror', (e) => errors.push(e.message));
  await signIn(first, fake, complete);
  fake.online = false;
  await sendOffline(first, 'Teklif: çğıöşü — 東京');
  const page = await restart();
  if (page !== first) page.on('pageerror', (e) => errors.push(e.message));
  await expectMail(page);
  await expect(page.locator('#app-root')).toHaveAttribute('data-backend', 'down');
  expect(fake.mail.sends).toHaveLength(0);
  await expect.poll(async () => {
    await reconnect(page, fake);
    return fake.mail.sends.length;
  }, { timeout: 40_000, intervals: [1000] }).toBe(1);
  await page.waitForTimeout(1000);
  expect(fake.mail.sends).toHaveLength(1);
  expect(fake.refreshes.length).toBeGreaterThan(0);
  expect(fake.ended).toBeNull();
  expect(errors).toEqual([]);
}
