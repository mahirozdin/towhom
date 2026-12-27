// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.02a — one screen at a time (docs/development/live-mvp/p22-design.md, docs/product/ux.md "Screens of the signed-in
// app"). The real <App/> signed in against a fake server; expected values from the specification:
//   * an account in the store opens the mail, none opens onboarding, and until the account list answered neither shows;
//   * onboarding stays until it is finished, whatever the account scan stores meanwhile, and never comes back by itself;
//   * Settings and back: the same message, ticks, search and row; nothing of the hidden mail runs meanwhile;
//   * a composer is closed for Settings and opens again where it was, without a false "changed elsewhere";
//   * devices and approvals are in Settings only; a request of the reader that was cut off can be asked again.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateDraftRequest, UpdateDraftRequest } from '../src/generated/api';
import type { MailStoreCaller } from '../src/store/mailbox';
import { ACC, ACC2, SCREEN, cleanUpApps, connectivity, mailbox, openApp, signedIn, storeDevice, unmount, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { account, folder } from './store-support';

cleanUpApps();

const TIMEOUT = 40_000;
const mail = (id: string, minute: number, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba', ...over,
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const MAILS = [mail('m-a', 30), mail('m-b', 20), mail('m-c', 10)];

function world(over: Partial<Net> = {}, mails = MAILS) {
  const net: Net = { online: true, ...over };
  mailbox(net, ACC, { folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-drafts', 'Taslaklar', 'drafts')], mails });
  return net;
}

function hands<A extends Omit<MountedApp, 'store' | 'seen' | 'net' | 'c' | 'tree'>>(app: A) {
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
  };
  const screen = () => [...app.el.querySelectorAll('[data-screen]')].map((x) => x.getAttribute('data-screen'));
  const key = (k: string) => act(async () => {
    const e = new KeyboardEvent('keydown', { key: k, code: `Key${k.toUpperCase()}`, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(e);
  });
  const toSettings = async (page?: string) => {
    await app.openSettings(page);
    expect(screen()).toEqual(['settings']);
  };
  const toMail = async () => {
    await app.backToMail();
    expect(screen()).toEqual(['mail']);
    await app.settle();
  };
  return Object.assign(app, { has, shown, tap, screen, key, toSettings, toMail });
}

const start = async (net: Net) => {
  const app = hands(await openApp(net));
  await app.shown(row('m-a'));
  await app.settle();
  return app;
};

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('which screen (P22.02a)', () => {
  it('an account in the store opens the mail alone, also after a reload', async () => {
    const app = await start(world());
    const alone = (a: { el: HTMLElement }) => {
      expect([...a.el.querySelectorAll('[data-screen]')].map((x) => x.getAttribute('data-screen'))).toEqual(['mail']);
      expect(a.el.querySelector('.onboarding, [data-onboarding], [data-security], .approvals, [data-approvals]')).toBeNull();
      expect(document.querySelectorAll('main')).toHaveLength(1);
      expect(a.el.querySelector('#signed-in-title')?.className).toBe('visually-hidden');
    };
    alone(app);
    await unmount();
    const again = await signedIn(app.store, app.seen, app.net, connectivity());
    await again.until(() => again.el.querySelector(SCREEN) !== null);
    alone(again);
  }, TIMEOUT);

  it('a stored account opens the mail at once without a connection', async () => {
    const app = await start(world());
    const { store, net } = app;
    await unmount();
    net.accounts = null;
    const again = await signedIn(store, app.seen, net, connectivity());
    await again.until(() => again.el.querySelector(SCREEN) !== null);
    expect(again.el.querySelector('[data-screen="mail"]')).not.toBeNull();
  }, TIMEOUT);

  it('without an account only onboarding shows, and it stays until the inbox is opened although the scan stored the account', async () => {
    const app = hands(await openApp(world({ accounts: [] })));
    expect(app.screen()).toEqual(['onboarding']);
    expect(app.has('.workspace')).toBe(false);
    await app.click('iCloud Mail');
    await app.type('#password-email', 'ayse@icloud.com');
    await app.type('#password-secret', 'abcd-efgh-ijkl-mnop');
    await app.submit('#password-secret');
    await app.shown('[data-step="first-inbox"]');
    const stored = async () => (await app.store.call('listAccounts')).map((a) => a.accountId);
    await app.settle();
    expect(await stored()).toEqual([ACC2]);
    await app.settle();
    expect(app.screen()).toEqual(['onboarding']);
    expect(app.has('[data-step="first-inbox"]')).toBe(true);
    expect(app.has('.workspace')).toBe(false);
    await app.click('Continue to your inbox');
    await app.shown('[data-screen="mail"] .workspace');
    expect(app.screen()).toEqual(['mail']);
    expect(app.has('.onboarding')).toBe(false);
    await unmount();
    const again = await signedIn(app.store, app.seen, app.net, connectivity());
    await again.until(() => again.el.querySelector(SCREEN) !== null);
    expect(again.el.querySelector('[data-screen]')?.getAttribute('data-screen')).toBe('mail');
  }, TIMEOUT);

  it('a Microsoft account stored before its approval leaves the page that waits for it', async () => {
    const net = world({ accounts: [] });
    let waiting: string[] = [];
    net.routes?.unshift(
      { method: 'POST', path: '/v1/accounts', answer: () => {
        waiting = [ACC2];
        return { account: { ...account(ACC2), provider_preset: 'outlook_com', connection_state: 'auth_required' }, next: 'oauth_authorization' };
      } },
      { method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: waiting.map((id) => ({ ...account(id), provider_preset: 'outlook_com', connection_state: 'auth_required' })) }) },
    );
    const app = hands(await openApp(net));
    await app.click('Outlook.com / Hotmail');
    await app.type('#ms-email', 'ayse@outlook.com');
    await app.submit('#ms-email');
    await act(async () => app.c.online());
    await app.settle();
    expect((await app.store.call('listAccounts')).map((a) => a.connectionState)).toEqual(['auth_required']);
    expect(app.screen()).toEqual(['onboarding']);
    expect(app.has('[data-guide="microsoft"]')).toBe(true);
  }, TIMEOUT);

  it('a list of accounts that fails says that the app is opening, and offers Sign out after a while', async () => {
    const app = await signedIn(await storeDevice(), [], world({ accounts: null }), connectivity());
    await app.settle();
    expect(app.el.querySelector('[data-screen]')).toBeNull();
    expect(app.el.textContent).toContain('Opening ToWhom…');
    expect(app.el.querySelector('[data-action="sign-out"]')).toBeNull();
    await act(() => new Promise((res) => setTimeout(res, 10_100)));
    expect(app.el.textContent).toContain('This takes longer than usual.');
    await app.press('[data-action="sign-out"]');
    await app.settle();
    expect(app.el.querySelector('[data-session="signed-in"]')).toBeNull();
  }, TIMEOUT);

  it('a list of accounts that keeps failing leaves Settings and "Add account" in reach', async () => {
    const net = world({ accounts: null });
    const c = connectivity();
    const app = hands(await signedIn(await storeDevice(), [], net, c));
    await app.settle();
    await act(() => new Promise((res) => setTimeout(res, 10_100)));
    await app.press('.shell-opening [data-action="settings"]');
    await app.settle();
    expect(app.screen()).toEqual(['settings']);
    for (const [page, section] of [['devices', '[data-section="devices"]'], ['agents', '[data-section="approvals"]']] as const) {
      await app.tap(`[data-settings-page="${page}"]`);
      await app.shown(section);
    }
    // the way back says at once what is still missing, without the wait of the start
    await app.press('[data-action="settings-back"]');
    expect(app.screen()).toEqual([]);
    expect(app.el.textContent).toContain('This takes longer than usual.');
    expect(document.activeElement?.closest('.shell-opening')).not.toBeNull();
    await app.press('.shell-opening [data-action="add-account"]');
    expect(app.screen()).toEqual(['onboarding']);
    expect(app.has('[data-preset="gmail"]')).toBe(true);
    await app.press('[data-action="onboarding-back"]');
    expect(app.screen()).toEqual(['settings']);
    // the list answers again: Settings stays, and the way back leads to the mail
    net.accounts = [ACC];
    await act(async () => c.online());
    await app.settle();
    expect(app.screen()).toEqual(['settings']);
    await app.press('[data-action="settings-back"]');
    await app.shown('[data-screen="mail"] .workspace');
  }, TIMEOUT);

  it('a list of accounts that never answers after a new sign-in leaves Settings, devices and approvals in reach', async () => {
    const net = world();
    let answer: (list: unknown) => void = () => undefined;
    net.routes?.unshift({ method: 'GET', path: '/v1/accounts', answer: () => new Promise((res) => { answer = res; }) });
    const app = hands(await signedIn(await storeDevice(), [], net, connectivity()));
    await app.settle();
    expect(app.screen()).toEqual([]);
    await act(() => new Promise((res) => setTimeout(res, 10_100)));
    await app.press('.shell-opening [data-action="settings"]');
    await app.settle();
    expect(app.screen()).toEqual(['settings']);
    for (const [page, section] of [['devices', '[data-section="devices"]'], ['agents', '[data-section="approvals"]']] as const) {
      await app.tap(`[data-settings-page="${page}"]`);
      await app.shown(section);
    }
    // the late answer changes nothing on screen, and the way back leads to the mail
    await act(async () => answer({ accounts: [account(ACC)] }));
    await app.settle();
    expect(app.screen()).toEqual(['settings']);
    await app.press('[data-action="settings-back"]');
    await app.shown('[data-screen="mail"] .workspace');
  }, TIMEOUT);

  it('a store that cannot open still lets a new member connect a mailbox', async () => {
    const device = await storeDevice();
    const broken = new Proxy(device, { get: (t, k) => (k === 'open' ? () => Promise.reject(new Error('no storage'))
      : (Reflect.get(t, k) as (...a: unknown[]) => unknown).bind(t)) });
    const app = await signedIn(broken, [], world({ accounts: [] }), connectivity());
    for (let i = 0; i < 4 && !app.el.querySelector('[data-screen]'); i++) await app.until(() => app.el.querySelector('[data-screen]') !== null);
    expect(app.el.querySelector('[data-screen="onboarding"]')).not.toBeNull();
  }, TIMEOUT);

  it('"Add account" opens onboarding again and leads back; the last account removed shows it too', async () => {
    const app = await start(world());
    await app.toSettings();
    await app.press('[data-action="add-account"]');
    expect(app.screen()).toEqual(['onboarding']);
    // the way out is in the head of every screen, the way back at the same place
    expect(app.has('.auth-top [data-action="sign-out"]')).toBe(true);
    expect(app.el.querySelector('[data-action="onboarding-back"]')?.textContent).toBe('Back to Settings');
    await app.press('[data-preset="gmail"]');
    await app.press('[data-action="onboarding-back"]');
    expect(app.has('[data-connect="pick"]')).toBe(true);
    await app.press('[data-action="onboarding-back"]');
    expect(app.screen()).toEqual(['settings']);
    await app.manageAccount(ACC);
    await app.tap('[data-action="mailbox-disconnect"]');
    await app.shown('[data-action="mailbox-disconnect-confirm"]:not(:disabled)');
    await app.press('[data-action="mailbox-disconnect-confirm"]');
    await app.shown('[data-screen="onboarding"]');
    expect(app.has('.settings')).toBe(false);
  }, TIMEOUT);
});

describe('Settings and back (P22.02a)', () => {
  it('keeps the open message, the ticks, the search and the row, and nothing of the mail runs meanwhile', async () => {
    const many = Array.from({ length: 40 }, (_, i) => mail(`m-${i}`, 59 - i, { seen: i !== 3 }));
    const net = world({}, [...many, mail('m-a', 1)]);
    const app = hands(await openApp(net));
    await app.shown(row('m-0'));
    await app.toSettings('reading');
    await app.shown('#mark-read-preference');
    await act(async () => {
      const choice = app.el.querySelector<HTMLSelectElement>('#mark-read-preference') as HTMLSelectElement;
      choice.value = 'delay';
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.toMail();
    await app.openSearch();
    await app.type('#mail-search-text', 'Konu');
    await app.submit('#mail-search-text');
    await app.shown('.workspace[data-search="active"]');
    // the headers of every message have to be here before the search finds them
    for (const id of ['m-0', 'm-1', 'm-2', 'm-3']) await app.shown(row(id));
    await app.settle();
    await app.press('.inbox-select[data-select="m-1"]');
    await app.press('.inbox-select[data-select="m-2"]');
    await app.press(row('m-3'));
    await app.shown(reading('m-3'));
    const list = app.el.querySelector<HTMLElement>('.inbox') as HTMLElement;
    await act(async () => {
      list.scrollTop = 200;
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const place = () => ({
      message: app.el.querySelector('.reader-message')?.getAttribute('data-message-id'),
      ticked: [...app.el.querySelectorAll<HTMLInputElement>('.inbox-select:checked')].map((x) => x.dataset['select']),
      search: app.el.querySelector<HTMLInputElement>('#mail-search-text')?.value,
      searching: app.el.querySelector('.workspace')?.getAttribute('data-search'),
      top: app.el.querySelector('.inbox')?.scrollTop,
    });
    const before = place();
    expect(before).toEqual({ message: 'm-3', ticked: ['m-1', 'm-2'], search: 'Konu', searching: 'active', top: 200 });
    await app.toSettings();
    expect(document.activeElement?.id).toBe('settings-title');
    // a browser may forget the place of a list it does not show
    list.scrollTop = 0;
    const actions = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions');
    const sent = actions().length;
    await app.key('j');
    await app.key('e');
    await act(() => new Promise((res) => setTimeout(res, 3500)));
    expect(actions()).toHaveLength(sent);
    await app.toMail();
    expect(place()).toEqual(before);
    expect(document.activeElement).not.toBe(document.body);
    expect(app.has('.settings')).toBe(false);
  }, TIMEOUT);

  it('a typed signature waits while the mail or onboarding is on screen (P22.19)', async () => {
    const app = await start(world());
    const field = () => app.el.querySelector<HTMLTextAreaElement>('#settings-signature:not([readonly])');
    await app.toSettings('signature');
    await app.shown('#settings-signature:not([readonly])');
    await app.type('#settings-signature', 'Ayşe Yılmaz');
    await app.toMail();
    await app.toSettings();
    await app.shown('#settings-signature:not([readonly])');
    expect(field()?.value).toBe('Ayşe Yılmaz');
    await app.press('[data-settings-page="accounts"]');
    await app.press('[data-action="add-account"]');
    await app.tap('[data-action="onboarding-back"]');
    await app.press('[data-settings-page="signature"]');
    await app.shown('#settings-signature:not([readonly])');
    expect(field()?.value).toBe('Ayşe Yılmaz');
  }, TIMEOUT);

  it('devices and approvals are in Settings and nowhere else', async () => {
    const app = await start(world());
    expect(app.has('[data-security], [data-approvals]')).toBe(false);
    await app.toSettings('devices');
    await app.shown('[data-section="devices"] [data-security="sessions"]');
    await app.press('[data-settings-page="agents"]');
    await app.shown('[data-section="approvals"] [data-approvals]');
    await app.toMail();
    expect(app.has('[data-security], [data-approvals]')).toBe(false);
  }, TIMEOUT);

  it('images that were loading are blocked again and can be loaded', async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const net = world();
    let hang = true;
    net.routes?.push(...body('html', '<p>Merhaba</p><img data-towhom-remote="0" alt="">', { remote_images: 1 }),
      { method: 'GET', path: /\/remote-images\//, answer: () => (hang ? new Promise(() => undefined)
        : new Response(png.slice(), { status: 200, headers: { 'Content-Type': 'image/png' } })) });
    const app = await start(net);
    await app.press(row('m-a'));
    await app.tap('[data-action="load-remote"]');
    await app.shown('[data-remote="loading"]');
    await app.toSettings();
    await app.toMail();
    await app.shown('[data-remote="blocked"]');
    hang = false;
    await app.press('[data-action="load-remote"]');
    await app.shown('[data-remote="loaded"]');
  }, TIMEOUT);

  it.each(['done', 'failed'] as const)('an unsubscribe on its way ends as %s, after one request', async (end) => {
    const net = world();
    let answer: (r: unknown) => void = () => undefined;
    net.routes?.push(...body('text', 'Merhaba', { headers: LIST }), {
      method: 'POST', path: /\/unsubscribe$/, answer: () => new Promise((res) => { answer = res; }),
    });
    const app = await start(net);
    await app.press(row('m-a'));
    await app.tap('.reader-message[data-reader="ready"] iframe');
    await app.onOpen('unsubscribe');
    await app.press('[data-action="unsubscribe-confirm"]');
    await app.shown('[data-unsubscribe="sending"]');
    await app.toSettings();
    await act(async () => answer(end === 'done' ? { status: 'accepted', host: 'news.example' } : new Response('{}', { status: 502 })));
    await app.settle();
    await app.toMail();
    await app.shown(`[data-unsubscribe="${end}"]`);
    expect(app.has('[data-action="unsubscribe-retry"]')).toBe(end === 'failed');
    expect(app.seen.filter((s) => s.path.endsWith('/unsubscribe'))).toHaveLength(1);
  }, TIMEOUT);
});

const LIST = [
  { name: 'DKIM-Signature', value: 'v=1; a=rsa-sha256; d=news.example; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; bh=x; b=y' },
  { name: 'List-Unsubscribe', value: '<https://news.example/u?t=1>' },
  { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
];
const body = (kind: string, content: string, over: object = {}) => [
  { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
  { method: 'GET', path: /\/body\?/, answer: () => ({ kind, content, simplified: false, remote_images: 0, inline: [], ...over }) },
];

/** The provider's Drafts: refuses an update that does not name the revision it has. */
function drafts(net: Net) {
  const copies = new Map<string, { revision: number; text: string }>();
  const refused = () => new Response(JSON.stringify({ error: { code: 'conflict', message: 'x', retryable: false, request_id: 'r' } }), { status: 409 });
  const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
  const view = (draftId: string) => ({ draft_id: draftId, account_id: ACC, revision: copies.get(draftId)?.revision, held: false });
  net.routes?.push(
    { method: 'POST', path: '/v1/drafts', answer: (s) => {
      const b = s.body as CreateDraftRequest;
      if (copies.has(b.draft_id)) return refused();
      copies.set(b.draft_id, { revision: 1, text: b.content.body_text });
      return view(b.draft_id);
    } },
    { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => view(id(s)) },
    { method: 'PATCH', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => {
      const b = s.body as UpdateDraftRequest;
      const c = copies.get(id(s));
      if (!c || b.base_revision !== c.revision) return refused();
      copies.set(id(s), { revision: c.revision + 1, text: b.content.body_text });
      return view(id(s));
    } },
  );
  return copies;
}

describe('a composer and Settings (P22.02a)', () => {
  it('opens again with its text where it was and goes on from the revision the runtime reached', async () => {
    const net = world();
    const copies = drafts(net);
    const app = await start(net);
    await app.press('[data-action="compose"]');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-body', 'İlk yarı');
    await act(async () => app.el.querySelector<HTMLElement>('#composer-subject')?.focus());
    await app.toSettings();
    expect(app.has('form.composer')).toBe(false);
    await act(async () => app.c.online());
    await app.until(() => copies.size === 1);
    await app.settle();
    expect([...copies.values()]).toEqual([{ revision: 1, text: 'İlk yarı' }]);
    await app.toMail();
    await app.shown('form.composer');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('İlk yarı');
    expect(document.activeElement?.id).toBe('composer-subject');
    await app.type('#composer-body', 'İlk yarı ve ikinci');
    await app.shown('[data-autosave="saved"]');
    expect(app.has('[data-autosave="conflict"]')).toBe(false);
    expect([...copies.values()]).toEqual([{ revision: 2, text: 'İlk yarı ve ikinci' }]);
    expect((app.seen.find((s) => s.method === 'PATCH')?.body as UpdateDraftRequest).base_revision).toBe(1);
  }, TIMEOUT);

  it('a reply nobody typed in opens again as the same reply and leaves no draft', async () => {
    const net = world();
    net.routes?.push(...body('text', 'Merhaba'));
    const app = await start(net);
    await app.press(row('m-a'));
    await app.shown(`${reading('m-a')}[data-reader="ready"]`);
    await app.press('[data-action="reply"]');
    await app.shown('form.composer');
    const fields = () => [app.el.querySelector('[data-field="to"]')?.getAttribute('data-value'), ...['subject', 'body'].map((f) => app.el.querySelector<HTMLInputElement>(`#composer-${f}`)?.value)];
    // the composer opens at once; whom it answers follows (P22.15)
    const answers = () => fields()[0]?.includes('ayse@example.com') === true;
    await app.until(answers);
    const before = [app.el.querySelector('#composer-title')?.textContent, ...fields()];
    await app.toSettings();
    await app.toMail();
    await app.shown('form.composer');
    await app.until(answers);
    expect([app.el.querySelector('#composer-title')?.textContent, ...fields()]).toEqual(before);
    expect(await app.store.call('listDrafts')).toEqual([]);
  }, TIMEOUT);

  it('a draft deleted meanwhile does not come back', async () => {
    const app = await start(world());
    await app.press('[data-action="compose"]');
    await app.type('#composer-body', 'Gidecek');
    await app.toSettings();
    await app.settle();
    const store = app.store as unknown as MailStoreCaller;
    const [draft] = await store.call('listDrafts');
    await store.call('discardDraft', draft?.draftId as string);
    await app.toMail();
    await app.settle();
    expect(app.has('form.composer')).toBe(false);
  }, TIMEOUT);

  it('a chosen send time is still chosen', async () => {
    const app = await start(world());
    await app.press('[data-action="compose"]');
    await app.type('#composer-body', 'Yarın gitsin');
    await app.press('[data-action="schedule-open"]');
    await app.press('[data-send-time]');
    const at = app.el.querySelector('[data-send-at]')?.getAttribute('data-send-at');
    expect(at).toBeTruthy();
    await app.toSettings();
    await app.toMail();
    await app.shown('form.composer');
    expect(app.el.querySelector('[data-send-at]')?.getAttribute('data-send-at')).toBe(at);
  }, TIMEOUT);
});

describe('the question before a sign-out (P22.02c)', () => {
  it('names at most five messages that wait, then how many more', async () => {
    const app = await start(world());
    const store = app.store as unknown as MailStoreCaller;
    app.net.online = false;
    for (let i = 1; i <= 7; i++) {
      const draftId = `01900000-0000-7000-8000-00000000d00${i}`;
      await store.call('saveDraft', { draftId, accountId: ACC, to: ['can@acme.com.tr'], cc: [], subject: i === 3 ? '' : `Teklif ${i}`, body: 'x' });
      await store.call('queueSend', draftId);
    }
    await app.signOut();
    await app.shown('[role="alertdialog"][aria-modal="true"] .pending-list');
    const rows = [...app.el.querySelectorAll('.pending-list li')].map((x) => x.textContent);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => /^(Teklif \d|\(no subject\))$/.test(r ?? ''))).toBe(true);
    expect(app.el.querySelector('[data-question="sign-out"]')?.textContent).toContain('and 2 more');
    expect(app.el.querySelector('[data-unsent="sends"]')?.textContent).toContain('7');
    expect((document.activeElement as HTMLElement).dataset['action']).toBe('sign-out-cancel');
    await app.press('[data-action="sign-out-cancel"]');
    expect(app.screen()).toEqual(['settings']);
  }, TIMEOUT);
});
