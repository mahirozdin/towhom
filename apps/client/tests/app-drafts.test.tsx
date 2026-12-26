// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.05 — drafts of the shipped app: nothing typed is lost (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md
// "Compose", docs/architecture/sync.md "Drafts"). The real <App/> against a fake server; expected values from the spec:
//   * text left behind (another message, a closed app) is a draft on this device, also with a half-typed address; it
//     reaches the provider's Drafts by the next run, once, and never while an address is unfinished;
//   * a composer nobody edited leaves nothing; a draft that moved on another device is never written over;
//   * the Drafts view opens a draft where the user stopped; Delete can be undone for 10 s, then one DELETE goes out;
//   * a sign-out and a disconnect name what would be lost; a public computer warns before the page is left.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import type { CreateDraftRequest, UpdateDraftRequest } from '../src/generated/api';
import type { LocalDraft } from '../src/store/drafts';
import { ACC, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 30_000;
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const refused = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: code, retryable: false, request_id: 'req_1' } }), { status });

interface Copy { revision: number; held: boolean; refuses?: boolean; subject: string; text: string; to: string[] }

/** The provider's Drafts behind the backend's draft endpoints: one copy per draft, with its revision. */
class DraftServer {
  readonly copies = new Map<string, Copy>();

  constructor(net: Net) {
    const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
    const view = (draftId: string) => ({
      draft_id: draftId, account_id: ACC, revision: this.copies.get(draftId)?.revision, held: this.copies.get(draftId)?.held,
    });
    const known = (s: Seen, run: (c: Copy) => unknown) => {
      const c = this.copies.get(id(s));
      return c ? run(c) : refused(404, 'not_found');
    };
    (net.routes ??= []).push(
      { method: 'POST', path: '/v1/drafts', answer: (s) => {
        const b = s.body as CreateDraftRequest;
        if (this.copies.has(b.draft_id)) return refused(409, 'conflict');
        this.copies.set(b.draft_id, { revision: 1, held: false, subject: b.content.subject, text: b.content.body_text, to: b.content.to });
        return view(b.draft_id);
      } },
      { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => known(s, () => view(id(s))) },
      { method: 'PATCH', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => known(s, (c) => {
        const b = s.body as UpdateDraftRequest;
        if (c.held || b.base_revision !== c.revision) return refused(409, 'conflict');
        Object.assign(c, { revision: c.revision + 1, subject: b.content.subject, text: b.content.body_text, to: b.content.to });
        return view(id(s));
      }) },
      { method: 'DELETE', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => known(s, (c) => {
        if (c.held) return refused(409, 'conflict');
        if (c.refuses) return refused(400, 'bad_request'); // P21.13: e.g. a mailbox without a Trash folder
        this.copies.delete(id(s));
        return { draft_id: id(s) };
      }) },
    );
  }
}

const world = (over: Partial<Net> = {}) => {
  const net: Net = { online: true, ...over };
  const box = mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-drafts', 'Taslaklar', 'drafts')], mails: [mail('m-a', 30), mail('m-b', 20)],
  });
  return { net, box, server: new DraftServer(net) };
};

/** What the tests do with a mounted app. */
function hands(app: MountedApp, server: DraftServer) {
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
  };
  const asked = (method: string) => app.seen.filter((s) => s.method === method && s.path.startsWith('/v1/drafts') && !s.path.endsWith('/send'));
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const value = (selector: string) => app.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  /** One run of the runtimes, as after a reconnect. */
  const run = async () => {
    await act(async () => app.c.online());
    await app.settle();
  };
  const all = async () => {
    await tap('.tree-item[data-view="all"]');
    await shown(row('m-a'));
  };
  const compose = async (fields: { to?: string; cc?: string; subject?: string; body?: string }) => {
    await tap('[data-action="compose"]');
    if (fields.cc !== undefined) await tap('[data-action="show-cc"]');
    for (const [k, v] of Object.entries(fields)) await app.type(`#composer-${k}`, v);
  };
  return Object.assign(app, { server, has, shown, tap, asked, drafts, value, wait, run, all, compose });
}

async function start(over: Partial<Net> = {}, o: Parameters<typeof openApp>[1] = {}) {
  const w = world(over);
  const app = hands(await openApp(w.net, o), w.server);
  await app.all();
  return app;
}

/** Mounts the app again on the same device (a reload). */
async function again(app: { store: MailRuntimeStore; net: Net; seen: Seen[]; server: DraftServer }) {
  await unmount();
  const c = connectivity();
  const b = await signedIn(app.store, app.seen, app.net, c);
  await b.until(() => b.el.querySelector('[data-screen="mail"] .workspace') !== null);
  const next = hands(Object.assign(b, { store: app.store, seen: app.seen, net: app.net, c, tree: () => [] }) as MountedApp, app.server);
  await next.all();
  return next;
}

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('the last save on leaving (P21.05a)', () => {
  it('text left with Close is a draft, reaches the provider by one run, and only once', async () => {
    const app = await start();
    await app.compose({ to: 'can@acme.com.tr', subject: 'Çğış 東京', body: 'Yarım kalan mektup' });
    await app.tap('[data-action="composer-close"]');
    await app.shown('.composer', false);
    expect(await app.drafts()).toMatchObject([{ status: 'draft', to: ['can@acme.com.tr'], subject: 'Çğış 東京', body: 'Yarım kalan mektup' }]);
    expect(app.asked('POST')).toHaveLength(0);
    await app.run();
    await app.run();
    expect(app.asked('POST')).toHaveLength(1);
    expect(app.asked('PATCH')).toHaveLength(0);
    expect([...app.server.copies.values()]).toMatchObject([{ revision: 1, subject: 'Çğış 東京', text: 'Yarım kalan mektup' }]);
  }, TIMEOUT);

  it('a half-typed address keeps the text on this device, asks the provider for nothing, and Send names it', async () => {
    const app = await start();
    await app.compose({ to: 'can@acme.com.tr, half@', body: 'Merhaba' });
    await app.tap(row('m-a'));
    await app.run();
    expect(await app.drafts()).toMatchObject([{ status: 'draft', body: 'Merhaba', raw: { to: 'can@acme.com.tr, half@' } }]);
    expect(app.asked('POST')).toHaveLength(0);
    await app.compose({ to: 'half@', body: 'İkinci' });
    await app.tap('.composer button[type="submit"]');
    await app.settle();
    expect(app.el.querySelector('.composer [role="alert"]')?.textContent).toBe('One of the addresses is not a valid email address.');
    expect((await app.drafts()).map((d) => d.status)).toEqual(['draft', 'draft']);
  }, TIMEOUT);

  it('an app closed right after the last key has the text when it opens again', async () => {
    const app = await start();
    await app.compose({ body: 'Kapanmadan önce' });
    const next = await again(app);
    expect(await next.drafts()).toMatchObject([{ body: 'Kapanmadan önce' }]);
  }, TIMEOUT);

  it('saves by itself while the composer is open: online at the provider, offline once after the reconnect', async () => {
    const app = await start();
    await app.compose({ body: 'İlk' });
    await app.until(() => app.asked('POST').length > 0);
    await app.until(() => app.has('[data-autosave="saved"]'));
    expect(app.asked('POST')).toHaveLength(1);
    // its own run never saves what the open composer owns
    await app.run();
    expect(app.asked('PATCH')).toHaveLength(0);

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    app.net.online = false;
    await app.type('#composer-body', 'İlk ve ikinci');
    await app.until(() => app.has('[data-autosave="offline"]'));
    await app.tap('[data-action="composer-close"]');
    await app.run();
    expect(app.asked('PATCH')).toHaveLength(0);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    app.net.online = true;
    await app.run();
    await app.run();
    expect(app.asked('POST')).toHaveLength(1);
    expect(app.asked('PATCH')).toHaveLength(1);
    expect([...app.server.copies.values()]).toMatchObject([{ revision: 2, text: 'İlk ve ikinci' }]);
  }, TIMEOUT);

  it('a reply opened and left untouched is no draft', async () => {
    const app = await start();
    await app.tap(row('m-a'));
    await app.tap('[data-action="reply"]');
    await app.shown('.composer');
    await app.settle();
    await app.tap(row('m-b'));
    await app.settle();
    expect(await app.drafts()).toEqual([]);
  }, TIMEOUT);

  it('a hidden page saves at once', async () => {
    const app = await start();
    await app.compose({ body: 'Sekme arkada' });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await app.settle();
    expect(await app.drafts()).toMatchObject([{ body: 'Sekme arkada' }]);
    await app.type('#composer-body', 'Sekme arkada ve kapandı');
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    await app.settle();
    expect(await app.drafts()).toMatchObject([{ body: 'Sekme arkada ve kapandı' }]);
  }, TIMEOUT);

  it.each(['composer-close', 'composer-minimize'])('a file still being read when the composer goes away (%s) is in the draft', async (action) => {
    const app = await start();
    await app.compose({ body: 'Ek geliyor' });
    let read: (b: ArrayBuffer) => void = () => undefined;
    const file = { name: 'rapor.pdf', type: 'application/pdf', size: 3, arrayBuffer: () => new Promise<ArrayBuffer>((res) => { read = res; }) };
    await act(async () => {
      const input = app.el.querySelector<HTMLInputElement>('#composer-attach');
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.tap(`[data-action="${action}"]`);
    await act(async () => read(new Uint8Array([1, 2, 3]).buffer));
    await app.settle();
    expect(await app.drafts()).toMatchObject([{ body: 'Ek geliyor', attachments: [{ name: 'rapor.pdf', size: 3 }] }]);
  }, TIMEOUT);

  it('signing out right after the last key asks first', async () => {
    const app = await start();
    await app.compose({ body: 'Daha bitmedi' });
    await app.signOut();
    await app.shown('[data-question="sign-out"] [data-unsent="drafts"]');
    await app.press('[data-action="sign-out-cancel"]');
    await app.backToMail();
    await app.shown('.composer');
    expect(app.value('#composer-body')).toBe('Daha bitmedi');
  }, TIMEOUT);
});

const DRAFTS = '[data-section="views"] [data-library="drafts"]';
const DRAFT_ROW = '.draft-row';
/** What the rows of the Drafts view say. */
const listed = (app: { el: HTMLElement }) => [...app.el.querySelectorAll(DRAFT_ROW)].map((r) => [
  r.querySelector('.inbox-sender')?.textContent, r.querySelector('.inbox-subject')?.textContent,
]);

describe('the Drafts view (P21.05b)', () => {
  it('lists what is unfinished and opens it where the user stopped: text, recipients, format, attachments', async () => {
    const app = await start();
    await app.shown(DRAFTS);
    expect(app.has(`${DRAFTS} .tree-count`)).toBe(false);
    await app.compose({ to: 'can@acme.com.tr', cc: 'half@', subject: 'Çğış 東京' });
    await act(async () => {
      const input = app.el.querySelector<HTMLInputElement>('#composer-attach');
      Object.defineProperty(input, 'files', { value: [new File(['abc'], 'rapor.pdf', { type: 'application/pdf' })], configurable: true });
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.tap('[data-action="format-more"]');
    await app.tap('[data-action="format-rich"]');
    await app.shown('[data-editor="ready"]');
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { getData: (t: string) => (t === 'text/html' ? '<b>Kalın</b> metin' : t === 'text/plain' ? 'Kalın metin' : ''), files: [] } });
      app.el.querySelector('#composer-body')?.dispatchEvent(paste);
    });
    await app.tap('[data-action="composer-close"]');
    await app.shown('.composer', false);
    await app.compose({});
    await app.type('#composer-body', 'x');
    await app.tap(DRAFTS);
    await app.until(() => listed(app).length === 2);
    expect(listed(app)).toEqual([['No recipient', '(no subject)'], ['can@acme.com.tr, half@', 'Çğış 東京']]);
    expect(app.el.querySelector(`${DRAFTS} .tree-count`)?.textContent).toBe('2');
    expect(app.el.querySelector(DRAFTS)?.getAttribute('aria-current')).toBe('page');
    expect(app.el.querySelectorAll('.tree-item[aria-current="page"]')).toHaveLength(1);
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe('Drafts');

    await act(async () => app.el.querySelectorAll<HTMLElement>(DRAFT_ROW)[1]?.click());
    await app.shown('.composer [data-editor="ready"]');
    expect([app.el.querySelector('[data-field="to"]')?.getAttribute('data-value'), app.el.querySelector('[data-field="cc"]')?.getAttribute('data-value'), app.value('#composer-subject')]).toEqual(['can@acme.com.tr', 'half@', 'Çğış 東京']);
    await app.until(() => app.el.querySelector('#composer-body')?.textContent === 'Kalın metin');
    expect(app.el.querySelector('#composer-body strong, #composer-body b')?.textContent).toBe('Kalın');
    expect(app.el.querySelector('.composer-attachments-files')?.textContent).toContain('rapor.pdf');

    // the draft goes on under the same ID, and choosing it again keeps the composer
    await app.press('[data-field="cc"] .chip-name'); // the wrong one goes back into the input
    await app.type('#composer-cc', 'cc@acme.com.tr');
    await act(async () => app.el.querySelector<HTMLElement>(`${DRAFT_ROW}[aria-current="true"]`)?.click());
    expect(app.el.querySelector('[data-field="cc"]')?.getAttribute('data-value')).toBe('cc@acme.com.tr');
    await app.until(() => app.asked('POST').length === 1);
    expect(await app.drafts()).toHaveLength(2);
  }, TIMEOUT);

  it('a queued send is not listed; the list follows the store', async () => {
    const app = await start();
    await app.compose({ to: 'can@acme.com.tr', body: 'Gidiyor' });
    await app.tap(row('m-a'));
    await app.tap(DRAFTS);
    await app.until(() => listed(app).length === 1);
    await app.tap(DRAFT_ROW);
    await app.shown('.composer');
    await app.tap('.composer button[type="submit"]');
    await app.until(() => app.has('.outgoing [data-send="held"]') || app.has('[data-part="review"]'));
    if (app.has('[data-action="confirm-send"]')) await app.press('[data-action="confirm-send"]');
    await app.until(() => listed(app).length === 0);
    expect(listed(app)).toEqual([]);
    expect(app.el.querySelector('.mail-list')?.textContent).toContain('No drafts on this device.');
  }, TIMEOUT);

  it('a draft that was changed on another device says so and is not written over', async () => {
    const app = await start();
    await app.compose({ body: 'Benim metnim' });
    await app.until(() => app.has('[data-autosave="saved"]'));
    await app.tap(row('m-a'));
    const copy = [...app.server.copies.values()][0] as Copy;
    Object.assign(copy, { revision: 5, text: 'Öteki cihazın metni' });
    await app.tap(DRAFTS);
    await app.tap(DRAFT_ROW);
    await app.shown('.composer');
    await app.type('#composer-body', 'Benim yeni metnim');
    await app.shown('[data-autosave="conflict"]');
    expect(app.asked('PATCH').map((s) => (s.body as UpdateDraftRequest).base_revision)).toEqual([1]);
    expect(copy.text).toBe('Öteki cihazın metni');
    // it stays a conflict: nothing is asked again, and the text is still here
    await app.tap('.tree-item[data-view="all"]');
    await app.run();
    await app.tap(DRAFTS);
    await app.tap(DRAFT_ROW);
    await app.shown('[data-autosave="conflict"]');
    expect(app.value('#composer-body')).toBe('Benim yeni metnim');
    expect(app.asked('PATCH')).toHaveLength(1);
  }, TIMEOUT);
});

const UNDO = '.mail-notice [data-action="undo"]';

describe('deleting a draft (P21.05c)', () => {
  /** The Drafts view with these drafts, each already at the provider. */
  const withDrafts = async (...bodies: string[]) => {
    const app = await start();
    for (const body of bodies) {
      await app.compose({ subject: body, body });
      await app.tap(row('m-a'));
    }
    await app.run();
    await app.until(() => app.server.copies.size === bodies.length);
    await app.tap(DRAFTS);
    await app.until(() => listed(app).length === bodies.length);
    return app;
  };
  const remove = async (app: Awaited<ReturnType<typeof withDrafts>>, subject: string) => {
    const at = [...app.el.querySelectorAll<HTMLElement>('.draft-list > li')].find((li) => li.textContent?.includes(subject));
    await act(async () => at?.querySelector<HTMLElement>('[data-action="delete-draft"]')?.click());
  };

  it('Undo brings it back and nothing was asked; without Undo one DELETE goes out after 10 s', async () => {
    const app = await withDrafts('kalsın', 'gitsin');
    await remove(app, 'kalsın');
    await app.until(() => listed(app).length === 1);
    expect(app.el.querySelector('.mail-notice [role="status"]')?.textContent).toBe('Draft deleted.');
    await app.run();
    await app.tap(UNDO);
    await app.until(() => listed(app).length === 2);
    expect(app.has('.mail-notice')).toBe(false);
    expect((await app.drafts()).map((d) => [d.status, d.body]).sort()).toEqual([['draft', 'gitsin'], ['draft', 'kalsın']]);
    expect(app.asked('DELETE')).toHaveLength(0);

    await remove(app, 'gitsin');
    await app.wait(8000);
    await app.run();
    expect(app.asked('DELETE')).toHaveLength(0);
    expect(app.has(UNDO)).toBe(true);
    await app.wait(2500);
    await app.until(() => app.asked('DELETE').length > 0);
    await app.settle();
    await app.run();
    expect(app.asked('DELETE')).toHaveLength(1);
    expect(app.has(UNDO)).toBe(false);
    expect((await app.drafts()).map((d) => d.body)).toEqual(['kalsın']);
    expect([...app.server.copies.values()].map((c) => c.text)).toEqual(['kalsın']);
  }, 60_000);

  it('a deletion the provider refuses for good is asked once and the draft is listed again', async () => {
    const app = await withDrafts('kalır');
    for (const c of app.server.copies.values()) c.refuses = true;
    await remove(app, 'kalır');
    await app.until(() => listed(app).length === 0);
    await app.wait(10_500);
    await app.until(() => app.asked('DELETE').length > 0 && listed(app).length === 1);
    await app.run();
    await app.run();
    expect(app.asked('DELETE')).toHaveLength(1);
    expect((await app.drafts()).map((d) => [d.status, d.body])).toEqual([['draft', 'kalır']]);
    expect(app.server.copies.size).toBe(1);
  }, 60_000);

  it('offline the request waits; a draft open in the composer closes with it and comes back whole', async () => {
    const app = await withDrafts('açık');
    await app.tap(DRAFT_ROW);
    await app.shown('.composer');
    await app.type('#composer-body', 'açık ve değişti');
    await remove(app, 'açık');
    await app.shown('.composer', false);
    await app.until(() => listed(app).length === 0);
    await app.tap(UNDO);
    await app.until(() => listed(app).length === 1);
    expect(await app.drafts()).toMatchObject([{ status: 'draft', body: 'açık ve değişti' }]);

    app.net.online = false;
    await remove(app, 'açık');
    await app.wait(10_500);
    await app.run();
    expect(app.asked('DELETE')).toHaveLength(0);
    expect(await app.drafts()).toMatchObject([{ status: 'deleted' }]);
    // a reload does not bring it back, and the request still goes out
    app.net.online = true;
    const next = await again(app);
    await next.until(() => next.asked('DELETE').length > 0);
    await next.settle();
    expect(next.asked('DELETE')).toHaveLength(1);
    expect(await next.drafts()).toEqual([]);
  }, 60_000);

  it('by keyboard: every control has a name, and the focus stays in the workspace', async () => {
    const app = await withDrafts('Çğış 東京');
    const inside = () => app.el.querySelector('.workspace')?.contains(document.activeElement) === true && document.activeElement !== document.body;
    const open = app.el.querySelector<HTMLElement>(DRAFT_ROW);
    const del = app.el.querySelector<HTMLElement>('[data-action="delete-draft"]');
    expect([open?.tagName, del?.tagName, del?.getAttribute('aria-label')]).toEqual(['BUTTON', 'BUTTON', 'Delete draft: Çğış 東京']);
    del?.focus();
    await act(async () => (document.activeElement as HTMLElement).click());
    await app.until(() => listed(app).length === 0);
    expect(inside()).toBe(true);
    const undo = app.el.querySelector<HTMLElement>(UNDO);
    expect([undo?.tagName, undo?.textContent]).toEqual(['BUTTON', 'Undo']);
    undo?.focus();
    await act(async () => (document.activeElement as HTMLElement).click());
    await app.until(() => listed(app).length === 1);
    expect(inside()).toBe(true);
    app.el.querySelector<HTMLElement>(DRAFT_ROW)?.focus();
    await act(async () => (document.activeElement as HTMLElement).click());
    await app.shown('.composer');
    expect(inside()).toBe(true);
  }, TIMEOUT);

  it('a draft changed elsewhere goes only from this device', async () => {
    const app = await withDrafts('bende');
    const copy = [...app.server.copies.values()][0] as Copy;
    Object.assign(copy, { revision: 9, text: 'öteki cihaz' });
    await app.tap(DRAFT_ROW);
    await app.shown('.composer');
    await app.type('#composer-body', 'bende yeni');
    await app.shown('[data-autosave="conflict"]');
    await remove(app, 'bende');
    await app.until(() => app.has('.mail-notice'));
    expect(app.el.querySelector('.mail-notice [role="status"]')?.textContent).toContain('changed on another device stays');
    await app.wait(10_500);
    await app.until(() => app.has('.mail-notice') === false);
    await app.run();
    expect(await app.drafts()).toEqual([]);
    expect(app.asked('DELETE')).toHaveLength(0);
    expect(copy.text).toBe('öteki cihaz');
  }, 60_000);

  it('signing out while the request waits asks first', async () => {
    const app = await withDrafts('bekleyen');
    await remove(app, 'bekleyen');
    await app.until(() => listed(app).length === 0);
    await app.signOut();
    await app.shown('[data-question="sign-out"]');
    expect(app.has('[data-unsent="drafts"]')).toBe(false);
    expect(app.el.querySelector('[data-unsent="actions"]')?.textContent).toBe('Mail actions not done yet: 1');
  }, TIMEOUT);
});

describe('disconnecting a mailbox (P21.05b)', () => {
  it('names the drafts and queued mails that go with it; Cancel keeps them', async () => {
    const app = await start();
    await app.compose({ body: 'Kesilmeden önce' });
    await app.manageAccount(ACC);
    await app.tap(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect"]`);
    await app.shown('[role="alertdialog"] [data-unsent="drafts"]');
    expect(app.el.querySelector('[role="alertdialog"] [data-unsent="drafts"]')?.textContent).toBe('Drafts: 1');
    expect(app.has('[role="alertdialog"] [data-unsent="sends"]')).toBe(false);
    await app.press('[data-action="mailbox-disconnect-cancel"]');
    expect(await app.drafts()).toHaveLength(1);
    expect(app.seen.some((s) => s.method === 'DELETE')).toBe(false);
  }, TIMEOUT);

  it('names nothing when nothing would go', async () => {
    const app = await start();
    await app.manageAccount(ACC);
    await app.tap(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect"]`);
    await app.shown('[data-action="mailbox-disconnect-confirm"]:not(:disabled)');
    expect(app.has('[role="alertdialog"] [data-unsent]')).toBe(false);
  }, TIMEOUT);
});

describe('a public computer (P21.05a)', () => {
  /** Whether the page asks before it is left. */
  const warns = () => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it('warns while text exists only here, and says that drafts are not kept', async () => {
    const app = await start({}, { publicComputer: true });
    expect(warns()).toBe(false);
    await app.tap('[data-action="compose"]');
    expect(app.el.querySelector('.composer')?.textContent).toContain('Drafts are not kept on this computer');
    expect(warns()).toBe(false);
    await app.type('#composer-body', 'Yalnız burada');
    expect(warns()).toBe(true);
    // at the provider: nothing is lost any more
    await app.until(() => app.has('[data-autosave="saved"]'));
    await app.settle();
    expect(warns()).toBe(false);
    app.net.online = false;
    await app.type('#composer-body', 'Yalnız burada, yeni satır');
    await app.tap(row('m-a'));
    await app.settle();
    expect(warns()).toBe(true);
  }, TIMEOUT);

  it('any other computer neither warns nor says so', async () => {
    const app = await start();
    await app.compose({ body: 'Bu cihazda kalır' });
    expect(app.el.querySelector('.composer')?.textContent).not.toContain('Drafts are not kept');
    expect(warns()).toBe(false);
  }, TIMEOUT);
});
